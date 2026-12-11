// IP 维度限流（D1 计数）
//
// 为什么用 D1 而不是 KV：KV 读取带边缘缓存（cacheTtl 最小 60s），
// 计数会出现「读旧值 → 覆盖写」丢计数的问题；D1 强一致，适合做限流计数。
// 认证入口用两级桶，互相隔离：
//   1) authRequestBucket（按入口）：每个请求先自增后判定，原子，只压并发洪水；
//   2) authFailBucket（按入口）：只在校验真正失败时自增，成功只清自己这个桶——
//      人机验证失败 / 邮件发送失败 / 500 这类非凭据失败不会消耗失败额度。
// 未执行迁移 0011（rate_limits 表不存在）时全部静默降级为不限流，
// 与代码库中其余「迁移未执行时降级」的策略保持一致。

import type { Env } from './types';
import { parseIntClamped } from './utils';

export interface RateLimitStatus {
  blocked: boolean;
  /** 距离窗口重置的剩余秒数（仅 blocked 时有意义） */
  retryAfter: number;
}

/** 读取限流配置：默认值可被环境变量覆盖（运维调优 / 自动化测试用） */
export function rateLimitConfig(env: Pick<Env,
  'RATE_LIMIT_LOGIN_FAIL_MAX' | 'RATE_LIMIT_LOGIN_FAIL_WINDOW' |
  'RATE_LIMIT_SEND_IP_MAX' | 'RATE_LIMIT_SEND_IP_WINDOW'
>) {
  const authFailLimit = parseIntClamped(env.RATE_LIMIT_LOGIN_FAIL_MAX, 10, 3, 10000);
  return {
    // 同一 IP 在窗口内、同一入口的「口令 / 验证码校验失败」次数上限，成功即清零。
    // 环境变量名沿用历史命名（RATE_LIMIT_LOGIN_FAIL_*），语义是「失败次数」而不是「尝试次数」。
    authFailLimit,
    authFailWindow: parseIntClamped(env.RATE_LIMIT_LOGIN_FAIL_WINDOW, 900, 30, 86400),
    // 同一 IP 在窗口内、同一入口的「请求量」上限（先自增后判定，只用于压并发洪水，
    // 不区分成功失败）。给失败阈值的 4 倍，保证正常的重试 / NAT 共享出口不会被误锁。
    authReqLimit: Math.min(Math.max(authFailLimit * 4, 10), 10000),
    // 同一 IP 在窗口内发送验证码次数上限（在「同邮箱 60 秒一次」之外叠加）
    sendIpLimit: parseIntClamped(env.RATE_LIMIT_SEND_IP_MAX, 20, 3, 10000),
    sendIpWindow: parseIntClamped(env.RATE_LIMIT_SEND_IP_WINDOW, 600, 30, 86400),
  };
}

/**
 * 认证入口：彼此的失败计数完全隔离。
 * - login：/verify-login（口令 + 验证码）
 * - send：/send-code（登录场景下的口令校验）
 * - setup：/setup-password（首次设置密码）
 * - init：/init（首次初始化）
 * 之前这些入口共用 `authfail:<ip>`，导致「刷了几次登录」会把同一出口 IP 的
 * 其他用户一起锁死（NAT / 办公网），也让发码失败牵连登录（回归 R2）。
 */
export type AuthScope = 'login' | 'send' | 'setup' | 'init';

/** 口令 / 验证码失败次数桶（按入口隔离；只在校验真正失败时自增，成功只清自己这个桶） */
export function authFailBucket(scope: AuthScope, ip: string): string {
  return `authfail:${scope}:${ip}`;
}

/** 认证请求量桶（按入口隔离；先自增后判定，只防并发洪水与探测风暴） */
export function authRequestBucket(scope: AuthScope, ip: string): string {
  return `authreq:${scope}:${ip}`;
}

/** 验证码发送计数桶（邮件量维度，跨入口共用） */
export function sendIpKey(ip: string): string {
  return `sendip:${ip}`;
}

/**
 * 原子「先自增后判定」：单条 UPSERT 完成「窗口内 +1 / 窗口过期重置」并返回新计数，
 * 因此在同一窗口内并发发起 N 次请求时，第 limit+1 次起必然被拦，
 * 不存在「先查后计」被并发绕过的窗口（审计 C-5）。
 * 表不存在或 SQL 不被支持时降级：先尝试 UPDATE/INSERT 两步，全部失败才放行。
 */
export async function hitRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitStatus> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - windowSeconds;
  try {
    const row = await db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, 1, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE WHEN rate_limits.window_start > ? THEN rate_limits.count + 1 ELSE 1 END,
           window_start = CASE WHEN rate_limits.window_start > ? THEN rate_limits.window_start ELSE excluded.window_start END,
           updated_at = excluded.updated_at
         RETURNING count, window_start`,
      )
      .bind(key, now, now, windowStart, windowStart)
      .first<{ count: number; window_start: number }>();
    if (!row) return { blocked: false, retryAfter: 0 };
    if (row.count > limit) {
      return { blocked: true, retryAfter: Math.max(1, row.window_start + windowSeconds - now) };
    }
    return { blocked: false, retryAfter: 0 };
  } catch {
    // 迁移 0011 未执行（表不存在）或运行时不支持 RETURNING：退回两步计数，
    // 仍是「先自增后判定」，只是并发下可能少计几次（不会多计、不会放行已超限的请求）
    return hitRateLimitFallback(db, key, limit, windowSeconds);
  }
}

async function hitRateLimitFallback(
  db: D1Database,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitStatus> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - windowSeconds;
  try {
    const updated = await db
      .prepare(
        'UPDATE rate_limits SET count = count + 1, updated_at = ? WHERE bucket_key = ? AND window_start > ?',
      )
      .bind(now, key, windowStart)
      .run();
    if (Number(updated.meta.changes || 0) === 0) {
      await db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, 1, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`,
        )
        .bind(key, now, now)
        .run();
    }
    const row = await db
      .prepare('SELECT count, window_start FROM rate_limits WHERE bucket_key = ?')
      .bind(key)
      .first<{ count: number; window_start: number }>();
    if (!row) return { blocked: false, retryAfter: 0 };
    if (row.count > limit) {
      return { blocked: true, retryAfter: Math.max(1, row.window_start + windowSeconds - now) };
    }
    return { blocked: false, retryAfter: 0 };
  } catch {
    // 表不存在：与既有策略一致，静默降级为不限流
    return { blocked: false, retryAfter: 0 };
  }
}

/**
 * 查询某个「失败次数桶」当前是否已超阈值；表不存在或查询失败时按「未限流」处理。
 * 与 incrementRateLimit 配对使用：入口处只读检查，校验失败时才自增（见文件头说明）。
 */
export async function getRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitStatus> {
  const now = Math.floor(Date.now() / 1000);
  try {
    const row = await db
      .prepare('SELECT count, window_start FROM rate_limits WHERE bucket_key = ?')
      .bind(key)
      .first<{ count: number; window_start: number }>();
    if (!row || now - row.window_start >= windowSeconds) {
      return { blocked: false, retryAfter: 0 };
    }
    if (row.count >= limit) {
      return { blocked: true, retryAfter: Math.max(1, row.window_start + windowSeconds - now) };
    }
    return { blocked: false, retryAfter: 0 };
  } catch {
    // 迁移 0011 未执行（rate_limits 表不存在）时降级为不限流
    return { blocked: false, retryAfter: 0 };
  }
}

/** 记一次失败：窗口内累加；窗口已过或首次出现则重置为 1（只在校验失败时调用） */
export async function incrementRateLimit(
  db: D1Database,
  key: string,
  windowSeconds: number,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  try {
    const updated = await db
      .prepare(
        'UPDATE rate_limits SET count = count + 1, updated_at = ? WHERE bucket_key = ? AND window_start > ?',
      )
      .bind(now, key, now - windowSeconds)
      .run();
    if (Number(updated.meta.changes || 0) === 0) {
      // 首次出现或窗口已过期：重置计数
      await db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, count, window_start, updated_at) VALUES (?, 1, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`,
        )
        .bind(key, now, now)
        .run();
    }
  } catch {
    // 迁移未执行时静默降级，不影响主流程
  }
}

/** 清零计数（验证成功时调用） */
export async function clearRateLimit(db: D1Database, key: string): Promise<void> {
  try {
    await db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(key).run();
  } catch {
    // 迁移未执行时静默降级
  }
}
