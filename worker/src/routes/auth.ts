// 认证路由：管理员初始化、登录、验证码验证

import { Hono } from 'hono';
import type { Env } from '../types';
import {
  jsonResponse,
  generateVerifyCode,
  hashPassword,
  verifyPassword,
  signJWT,
  getRequestIP,
  hashIP,
  timingSafeEqual,
  validatePasswordStrength,
  insertVerificationCode,
  findVerificationCode,
  consumeVerificationCode,
  recordVerificationFailure,
} from '../utils';
import { logAudit } from '../middleware';
import { getManagedGroupIds, getGlobalPermissions, getGroupPermissionsForGroups } from '../permissions';
import {
  rateLimitConfig,
  hitRateLimit,
  getRateLimit,
  incrementRateLimit,
  clearRateLimit,
  authFailBucket,
  authRequestBucket,
  sendIpKey,
  type AuthScope,
} from '../ratelimit';

const auth = new Hono<{ Bindings: Env }>();

// 未登录场景下的统一失败文案：不区分「账号不存在 / 口令错误 / 账号已禁用」，
// 否则 /send-code 就是一个不受限的账号存在性与状态枚举 oracle（审计 C-1）。
const LOGIN_FAILED_MESSAGE = '邮箱或密码错误';
// 需要账号存在才能给出的引导类错误（前端据此切换流程），保留独立文案。
const PASSWORD_NOT_SET_MESSAGE = '该账户尚未设置密码，请先在登录页设置密码';

/** 认证失败写审计：只落原因与邮箱哈希，绝不落明文口令 / 验证码（审计 C-7） */
async function auditAuthFailure(
  db: D1Database,
  request: Request,
  action: 'login_failed' | 'send_code_failed' | 'init_failed' | 'email_change_failed',
  reason: string,
  email?: string | null,
): Promise<void> {
  // 邮箱可能不是字符串（攻击者可以提交任意 JSON），这里做类型收敛后再哈希
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const emailHash = normalizedEmail ? await hashIP(normalizedEmail, 'audit-email-salt') : null;
  await logAudit(db, null, action, request, 'auth', undefined, JSON.stringify({ reason, email_hash: emailHash }));
}

// ========== 认证入口限流（两级桶，按入口隔离）==========
// 1) 请求量桶：每个请求先自增后判定，原子，只用于压并发洪水（审计 C-5）；
// 2) 失败桶：只在校验真正失败时自增，成功只清自己这个桶。
//    人机验证失败、邮件发送失败（500）、参数缺失等非凭据失败都不消耗失败额度，
//    也不会牵连其他入口——避免同一出口 IP 下（NAT / 办公网）互相误锁（回归 R2）。
type AuthGuard = { ip: string; rl: ReturnType<typeof rateLimitConfig> };

function authGuardOf(env: Env, request: Request): AuthGuard {
  return { ip: getRequestIP(request), rl: rateLimitConfig(env) };
}

/** 入口检查：请求量桶（先自增后判定）+ 失败桶（只读判定）。超限返回 429 响应 */
async function checkAuthRateLimit(env: Env, request: Request, scope: AuthScope): Promise<Response | null> {
  const { ip, rl } = authGuardOf(env, request);
  const reqStatus = await hitRateLimit(env.DB, authRequestBucket(scope, ip), rl.authReqLimit, rl.authFailWindow);
  if (reqStatus.blocked) {
    return jsonResponse(
      { error: `请求过于频繁，请 ${reqStatus.retryAfter} 秒后再试`, code: 'RATE_LIMITED' },
      429,
    );
  }
  const failStatus = await getRateLimit(env.DB, authFailBucket(scope, ip), rl.authFailLimit, rl.authFailWindow);
  if (failStatus.blocked) {
    return jsonResponse(
      { error: `尝试次数过多，请 ${failStatus.retryAfter} 秒后再试`, code: 'RATE_LIMITED' },
      429,
    );
  }
  return null;
}

/** 记一次真实的凭据校验失败（只影响当前入口的失败桶） */
async function recordAuthFailure(env: Env, request: Request, scope: AuthScope): Promise<void> {
  const { ip, rl } = authGuardOf(env, request);
  await incrementRateLimit(env.DB, authFailBucket(scope, ip), rl.authFailWindow);
}

/** 校验成功：只清零当前入口的失败桶（不动请求量桶，也不动其他入口的桶） */
async function clearAuthFailures(env: Env, request: Request, scope: AuthScope): Promise<void> {
  const { ip } = authGuardOf(env, request);
  await clearRateLimit(env.DB, authFailBucket(scope, ip));
}

// ========== 初始化令牌（审计 C-2）==========
// 配置 INIT_TOKEN 后，/init 与 send-code(purpose=init_admin) 都必须携带一致的令牌，
// 避免「迁移执行完成 → 站长首次初始化」这段时间被任意邮箱抢占最高权限账户。
function configuredInitToken(env: Env): string | null {
  const token = (env.INIT_TOKEN || '').trim();
  if (!token || token.startsWith('REPLACE_WITH')) return null;
  return token;
}

/** 校验初始化令牌；未配置时直接放行（保持既有部署行为不变） */
function checkInitToken(env: Env, request: Request, provided?: unknown): Response | null {
  const expected = configuredInitToken(env);
  if (!expected) return null;
  const fromBody = typeof provided === 'string' ? provided.trim() : '';
  const fromHeader = (request.headers.get('X-Init-Token') || '').trim();
  const supplied = fromBody || fromHeader;
  if (!supplied || !timingSafeEqual(supplied, expected)) {
    return jsonResponse({ error: '初始化令牌无效或缺失', code: 'INIT_TOKEN_REQUIRED' }, 403);
  }
  return null;
}

// 是否启用了 Turnstile：未配置或仍是模板占位符时视为未启用，自动跳过人机验证
function turnstileEnabled(env: Env): boolean {
  const secret = (env.TURNSTILE_SECRET_KEY || '').trim();
  return secret !== '' && !secret.startsWith('REPLACE_WITH');
}

// 返回给前端渲染的 Site Key，占位符或空值时返回空串（前端不渲染组件）
function turnstileSiteKey(env: Env): string {
  const key = (env.TURNSTILE_SITE_KEY || '').trim();
  return key.startsWith('REPLACE_WITH') ? '' : key;
}

// Turnstile 验证
async function verifyTurnstile(token: string, secret: string): Promise<boolean> {
  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      secret,
      response: token,
    }),
  });
  const data = (await resp.json()) as { success?: boolean };
  return data.success === true;
}

// ========== 系统初始化状态检查 ==========
auth.get('/init-status', async (c) => {
  const result = await c.env.DB.prepare(
    "SELECT value FROM system_config WHERE key = 'initialized'"
  ).first<{ value: string }>();
  const initialized = result?.value === 'true';
  const siteNameResult = await c.env.DB.prepare(
    "SELECT value FROM system_config WHERE key = 'site_name'"
  ).first<{ value: string }>();
  return jsonResponse({
    initialized,
    site_name: siteNameResult?.value || '短链管理系统',
    turnstile_site_key: turnstileSiteKey(c.env),
  });
});

// ========== 管理员初始化 ==========
auth.post('/init', async (c) => {
  const body = await c.req.json<{
    email: string;
    password: string;
    name: string;
    turnstile_token: string;
    verify_code: string;
    init_token?: string;
  }>();

  // 认证入口限流：请求量桶（先自增后判定）+ 失败桶（只读判定），入口为 init
  const initRateLimited = await checkAuthRateLimit(c.env, c.req.raw, 'init');
  if (initRateLimited) return initRateLimited;

  // 初始化令牌：配置 INIT_TOKEN 时缺失/错误一律拒绝（含「系统已初始化」之后的重放）
  const initTokenError = checkInitToken(c.env, c.req.raw, body?.init_token);
  if (initTokenError) {
    await auditAuthFailure(c.env.DB, c.req.raw, 'init_failed', 'init_token_invalid', body?.email);
    return initTokenError;
  }

  // 检查是否已初始化
  const result = await c.env.DB.prepare(
    "SELECT value FROM system_config WHERE key = 'initialized'"
  ).first<{ value: string }>();
  if (result?.value === 'true') {
    return jsonResponse({ error: '系统已初始化' }, 400);
  }

  if (typeof body.email !== 'string' || typeof body.password !== 'string'
    || typeof body.name !== 'string' || typeof body.verify_code !== 'string'
    || !body.email.trim() || !body.password || !body.name.trim() || !body.verify_code) {
    return jsonResponse({ error: '请填写所有必填字段' }, 400);
  }
  const email = body.email.trim().toLowerCase();
  const name = body.name.trim();
  const password = body.password;

  const passwordError = validatePasswordStrength(password, email);
  if (passwordError) {
    return jsonResponse({ error: passwordError }, 400);
  }

  // Turnstile 验证（未启用时自动跳过）
  if (turnstileEnabled(c.env)) {
    if (!body.turnstile_token) {
      await auditAuthFailure(c.env.DB, c.req.raw, 'init_failed', 'turnstile_missing', email);
      return jsonResponse({ error: '请完成人机验证' }, 400);
    }
    const turnstileValid = await verifyTurnstile(body.turnstile_token, c.env.TURNSTILE_SECRET_KEY);
    if (!turnstileValid) {
      await auditAuthFailure(c.env.DB, c.req.raw, 'init_failed', 'turnstile_invalid', email);
      return jsonResponse({ error: '人机验证失败' }, 400);
    }
  }

  // 验证码验证（初始化阶段系统里还没有用户，验证码不绑定账号）
  const codeRecord = await findVerificationCode(c.env.DB, {
    email,
    purpose: 'init_admin',
    userId: null,
  });

  if (!codeRecord || codeRecord.code !== body.verify_code) {
    if (codeRecord) await recordVerificationFailure(c.env.DB, codeRecord.id);
    // 只有「验证码猜错」才算一次凭据失败；人机验证失败 / 参数缺失不计入
    await recordAuthFailure(c.env, c.req.raw, 'init');
    await auditAuthFailure(c.env.DB, c.req.raw, 'init_failed', 'verify_code_invalid', email);
    return jsonResponse({ error: '验证码错误或已过期' }, 400);
  }

  // 原子消费验证码：并发提交同一验证码时只有一次能成功
  const consumed = await consumeVerificationCode(c.env.DB, codeRecord.id);
  if (!consumed) {
    return jsonResponse({ error: '验证码已使用，请重新获取' }, 400);
  }

  // 原子占用「已初始化」标记：并发初始化时只有一个请求能创建管理员
  const now = Math.floor(Date.now() / 1000);
  const claimed = await c.env.DB.prepare(
    "UPDATE system_config SET value = 'true', updated_at = ? WHERE key = 'initialized' AND value = 'false'"
  ).bind(now).run();
  if (Number(claimed.meta.changes || 0) === 0) {
    return jsonResponse({ error: '系统已初始化' }, 400);
  }

  // 创建管理员账户：初始化时创建的这个超级管理员是「最高权限账户」（is_root = 1）
  const passwordHash = await hashPassword(password);
  let userId: number;
  try {
    try {
      const created = await c.env.DB.prepare(
        'INSERT INTO users (email, password_hash, name, role, status, is_root) VALUES (?, ?, ?, ?, ?, 1)'
      ).bind(email, passwordHash, name, 'super_admin', 'active').run();
      userId = Number(created.meta.last_row_id);
    } catch {
      // 迁移 0009 未执行时降级
      const created = await c.env.DB.prepare(
        'INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)'
      ).bind(email, passwordHash, name, 'super_admin', 'active').run();
      userId = Number(created.meta.last_row_id);
    }
  } catch (err) {
    // 创建失败时释放初始化标记，避免系统卡在「已初始化但没有管理员」的状态
    await c.env.DB.prepare("UPDATE system_config SET value = 'false' WHERE key = 'initialized'").run().catch(() => undefined);
    throw err;
  }

  // 初始化成功：只清零本入口（init）的失败桶
  await clearAuthFailures(c.env, c.req.raw, 'init');

  // 记录审计日志
  await logAudit(c.env.DB, userId as number, 'init_admin', c.req.raw, 'system', undefined, JSON.stringify({ email }));

  // 签发 JWT（新账户 token_version 为默认 0）
  const token = await signJWT(
    { user_id: userId as number, email, role: 'super_admin', token_version: 0 },
    c.env.JWT_SECRET
  );

  return jsonResponse({
    success: true,
    token,
    user: { id: userId, email, name, role: 'super_admin', is_root: true },
  });
});

// ========== 发送验证码 ==========
auth.post('/send-code', async (c) => {
  const body = await c.req.json<{
    email: string;
    purpose?: 'login' | 'init_admin' | 'set_password';
    turnstile_token: string;
    password?: string;
    init_token?: string;
  }>();

  if (typeof body.email !== 'string' || !body.email.trim()) {
    return jsonResponse({ error: '请输入邮箱' }, 400);
  }
  if (body.password !== undefined && typeof body.password !== 'string') {
    return jsonResponse({ error: '密码格式不正确' }, 400);
  }
  // 邮箱大小写不敏感：统一转小写后查询，避免用户输入大写字母就无法登录
  const email = body.email.trim().toLowerCase();

  const purpose = body.purpose || 'login';
  if (!['login', 'init_admin', 'set_password'].includes(purpose)) {
    return jsonResponse({ error: '验证码用途不正确' }, 400);
  }

  // 认证入口限流：请求量桶（先自增后判定）+ 失败桶（只读判定），入口为 send。
  // 之前该接口对「账号不存在 / 口令错误」不做任何计数，等于给了一个无限速的
  // 在线口令猜测与账号枚举 oracle（审计 C-1）；现在只对真正的口令失败计数。
  const sendRateLimited = await checkAuthRateLimit(c.env, c.req.raw, 'send');
  if (sendRateLimited) return sendRateLimited;

  // 初始化场景：先校验初始化令牌（配置 INIT_TOKEN 时），再检查系统是否已初始化
  if (purpose === 'init_admin') {
    const initTokenError = checkInitToken(c.env, c.req.raw, body.init_token);
    if (initTokenError) {
      await auditAuthFailure(c.env.DB, c.req.raw, 'init_failed', 'init_token_invalid', email);
      return initTokenError;
    }
    const initResult = await c.env.DB.prepare(
      "SELECT value FROM system_config WHERE key = 'initialized'"
    ).first<{ value: string }>();
    if (initResult?.value === 'true') {
      return jsonResponse({ error: '系统已初始化' }, 400);
    }
  }

  // Turnstile 验证（未启用时自动跳过）
  if (turnstileEnabled(c.env)) {
    if (!body.turnstile_token) {
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', 'turnstile_missing', email);
      return jsonResponse({ error: '请完成人机验证' }, 400);
    }
    const turnstileValid = await verifyTurnstile(body.turnstile_token, c.env.TURNSTILE_SECRET_KEY);
    if (!turnstileValid) {
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', 'turnstile_invalid', email);
      return jsonResponse({ error: '人机验证失败' }, 400);
    }
  }

  // 发信额度（先自增后判定）：同一 IP 在窗口内的发码次数硬上限，防止换邮箱批量发信 / 轰炸信箱
  const rl = rateLimitConfig(c.env);
  const ipSendKey = sendIpKey(getRequestIP(c.req.raw));
  const ipStatus = await hitRateLimit(c.env.DB, ipSendKey, rl.sendIpLimit, rl.sendIpWindow);
  if (ipStatus.blocked) {
    return jsonResponse(
      { error: `当前 IP 请求验证码过于频繁，请 ${ipStatus.retryAfter} 秒后再试`, code: 'RATE_LIMITED_IP' },
      429,
    );
  }

  // 账号维度的校验放在限额之后：超限时连「账号是否存在」都无法探测
  let userId: number | null = null;
  if (purpose === 'set_password') {
    // 首次设置密码场景：账户必须存在且尚未设置密码
    const user = await c.env.DB.prepare(
      'SELECT id, password_hash, status FROM users WHERE email = ?'
    ).bind(email).first<{ id: number; password_hash: string | null; status: string }>();

    if (!user || user.status === 'disabled') {
      // 不区分「不存在 / 已禁用」，避免账号状态枚举
      await recordAuthFailure(c.env, c.req.raw, 'send');
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', user ? 'account_disabled' : 'account_missing', email);
      return jsonResponse({ error: '账户不存在或已被禁用，请联系管理员开通' }, 400);
    }
    if (user.password_hash) {
      return jsonResponse({ error: '该账户已设置密码，请直接登录', code: 'PASSWORD_ALREADY_SET' }, 400);
    }
    userId = user.id;
  } else if (purpose === 'login') {
    // 登录场景：验证邮箱+密码
    if (!body.password) {
      return jsonResponse({ error: '请输入密码' }, 400);
    }
    const user = await c.env.DB.prepare(
      'SELECT * FROM users WHERE email = ?'
    ).bind(email).first<{ id: number; password_hash: string; status: string }>();

    if (!user) {
      await recordAuthFailure(c.env, c.req.raw, 'send');
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', 'account_missing', email);
      return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
    }
    if (user.status === 'disabled') {
      await recordAuthFailure(c.env, c.req.raw, 'send');
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', 'account_disabled', email);
      return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
    }
    if (!user.password_hash) {
      // 该账户还没设过密码：前端据此切到「设置密码」流程（PASSWORD_NOT_SET 是功能码，不是泄露）
      return jsonResponse({ error: PASSWORD_NOT_SET_MESSAGE, code: 'PASSWORD_NOT_SET' }, 400);
    }
    const passwordValid = await verifyPassword(body.password, user.password_hash);
    if (!passwordValid) {
      await recordAuthFailure(c.env, c.req.raw, 'send');
      await auditAuthFailure(c.env.DB, c.req.raw, 'send_code_failed', 'password_invalid', email);
      return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
    }
    userId = user.id;
  }

  // 限流：同一邮箱 60 秒内只能发送一次
  const rateKey = `rate:sendcode:${email}`;
  const rateLimited = await c.env.KV.get(rateKey);
  if (rateLimited) {
    return jsonResponse({ error: '验证码发送过于频繁，请 60 秒后重试' }, 429);
  }

  // 生成验证码
  const code = generateVerifyCode();
  const expiresAt = Math.floor(Date.now() / 1000) + 600; // 10分钟过期

  // 存入数据库：绑定申请账号（迁移 0012），换绑邮箱时他人邮箱的验证码无法被复用
  await insertVerificationCode(c.env.DB, { email, code, purpose, expiresAt, userId });

  // 设置限流
  await c.env.KV.put(rateKey, '1', { expirationTtl: 60 });

  // 发送邮件
  const { sendVerificationEmail, isSmtpConfigured } = await import('../services/email');
  const verifyPurpose = purpose === 'set_password' ? 'set_password'
    : purpose === 'init_admin' ? 'init_admin'
      : 'login';
  const sent = await sendVerificationEmail(email, code, c.env, verifyPurpose);
  if (!sent) {
    return jsonResponse({ error: '邮件发送失败，请稍后重试' }, 500);
  }

  // 发码成功属于一次合法动作：只清零本入口（send）的失败桶；邮件发送失败（500）不计入
  await clearAuthFailures(c.env, c.req.raw, 'send');

  // 仅在「本机访问 + 未配置 SMTP」时把验证码一并返回，方便本地调试；线上永远不会返回
  const host = new URL(c.req.url).hostname;
  const isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  const devMode = !isSmtpConfigured(c.env) && isLocalhost;
  return jsonResponse({
    success: true,
    message: devMode ? '本地调试模式：验证码已自动填充' : '验证码已发送至邮箱',
    ...(devMode ? { dev_code: code } : {}),
  });
});

// ========== 登录验证 ==========
auth.post('/verify-login', async (c) => {
  const body = await c.req.json<{
    email: string;
    password: string;
    verify_code: string;
  }>();

  if (typeof body.email !== 'string' || typeof body.password !== 'string'
    || typeof body.verify_code !== 'string'
    || !body.email.trim() || !body.password || !body.verify_code) {
    return jsonResponse({ error: '请填写所有必填字段' }, 400);
  }
  const email = body.email.trim().toLowerCase();

  // 认证入口限流：请求量桶（先自增后判定）+ 失败桶（只读判定），入口为 login。
  // 与 /send-code 完全独立：用户在登录页多试几次不会连带锁死发码，反之亦然（回归 R2）。
  const loginRateLimited = await checkAuthRateLimit(c.env, c.req.raw, 'login');
  if (loginRateLimited) return loginRateLimited;

  // 验证用户
  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE email = ?'
  ).bind(email).first<{
    id: number;
    email: string;
    password_hash: string;
    name: string;
    role: string;
    status: string;
    is_root?: number;
    token_version?: number;
  }>();

  if (!user) {
    await recordAuthFailure(c.env, c.req.raw, 'login');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', 'account_missing', email);
    return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
  }
  if (user.status === 'disabled') {
    await recordAuthFailure(c.env, c.req.raw, 'login');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', 'account_disabled', email);
    return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
  }

  if (!user.password_hash) {
    return jsonResponse(
      { error: PASSWORD_NOT_SET_MESSAGE, code: 'PASSWORD_NOT_SET' },
      400
    );
  }

  const passwordValid = await verifyPassword(body.password, user.password_hash);
  if (!passwordValid) {
    await recordAuthFailure(c.env, c.req.raw, 'login');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', 'password_invalid', email);
    return jsonResponse({ error: LOGIN_FAILED_MESSAGE }, 400);
  }

  // 验证码验证：只接受绑定到该账号的登录验证码（迁移 0012）
  const codeRecord = await findVerificationCode(c.env.DB, {
    email,
    purpose: 'login',
    userId: user.id,
  });

  if (!codeRecord || codeRecord.code !== body.verify_code) {
    if (codeRecord) await recordVerificationFailure(c.env.DB, codeRecord.id);
    await recordAuthFailure(c.env, c.req.raw, 'login');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', 'verify_code_invalid', email);
    return jsonResponse({ error: '验证码错误或已过期' }, 400);
  }

  // 原子消费验证码，避免并发重放
  const consumed = await consumeVerificationCode(c.env.DB, codeRecord.id);
  if (!consumed) {
    return jsonResponse({ error: '验证码已使用，请重新获取' }, 400);
  }

  // 登录成功：只清零 login 入口的失败桶（不动发码 / 初始化等其它入口的桶）
  await clearAuthFailures(c.env, c.req.raw, 'login');

  // 记录最后登录时间与登录 IP
  const loginIp = getRequestIP(c.req.raw);
  const loginAt = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare(
    'UPDATE users SET last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?'
  ).bind(loginAt, loginIp, loginAt, user.id).run();

  // 签发 JWT（历史 project_admin 角色统一按 user 处理；带上当前 token_version 以便改密后失效）
  const role = user.role === 'super_admin' ? 'super_admin' : 'user';
  const token = await signJWT(
    { user_id: user.id, email: user.email, role, token_version: Number(user.token_version ?? 0) },
    c.env.JWT_SECRET
  );

  // 记录审计日志（IP / 归属地由审计表独立列承载，详情里不再重复记录 IP）
  await logAudit(c.env.DB, user.id, 'login', c.req.raw, undefined, undefined);

  // 管理中的项目组（登录后立即用于前端菜单权限渲染）
  const managedGroupIds = role === 'super_admin' ? [] : await getManagedGroupIds(c.env.DB, user.id);

  return jsonResponse({
    success: true,
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      status: user.status,
      is_root: Number(user.is_root || 0) === 1,
      managed_group_ids: managedGroupIds,
    },
  });
});

// ========== 首次设置密码 ==========
// 管理员创建用户时可以不填密码，用户凭邮箱验证码在这里自行设置密码并直接登录
auth.post('/setup-password', async (c) => {
  const body = await c.req.json<{
    email: string;
    password: string;
    verify_code: string;
  }>();

  if (typeof body.email !== 'string' || typeof body.password !== 'string'
    || typeof body.verify_code !== 'string'
    || !body.email.trim() || !body.password || !body.verify_code) {
    return jsonResponse({ error: '请填写所有必填字段' }, 400);
  }
  const email = body.email.trim().toLowerCase();
  const passwordError = validatePasswordStrength(body.password, email);
  if (passwordError) {
    return jsonResponse({ error: passwordError }, 400);
  }

  // 认证入口限流：请求量桶（先自增后判定）+ 失败桶（只读判定），入口为 setup。
  // 与登录 / 发码独立：首次设置密码时试错不会把人锁在登录页外（回归 R2）。
  const setupRateLimited = await checkAuthRateLimit(c.env, c.req.raw, 'setup');
  if (setupRateLimited) return setupRateLimited;

  const user = await c.env.DB.prepare(
    'SELECT * FROM users WHERE email = ?'
  ).bind(email).first<{
    id: number;
    email: string;
    password_hash: string | null;
    name: string;
    role: string;
    status: string;
    is_root?: number;
    token_version?: number;
  }>();

  if (!user || user.status === 'disabled') {
    await recordAuthFailure(c.env, c.req.raw, 'setup');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', user ? 'account_disabled' : 'account_missing', email);
    return jsonResponse({ error: '账户不存在或已被禁用，请联系管理员开通' }, 400);
  }
  if (user.password_hash) {
    return jsonResponse({ error: '该账户已设置密码，请直接登录', code: 'PASSWORD_ALREADY_SET' }, 400);
  }

  // 验证码验证：只接受绑定到该账号的设置密码验证码（迁移 0012）
  const codeRecord = await findVerificationCode(c.env.DB, {
    email,
    purpose: 'set_password',
    userId: user.id,
  });

  if (!codeRecord || codeRecord.code !== body.verify_code) {
    if (codeRecord) await recordVerificationFailure(c.env.DB, codeRecord.id);
    await recordAuthFailure(c.env, c.req.raw, 'setup');
    await auditAuthFailure(c.env.DB, c.req.raw, 'login_failed', 'verify_code_invalid', email);
    return jsonResponse({ error: '验证码错误或已过期' }, 400);
  }

  const consumed = await consumeVerificationCode(c.env.DB, codeRecord.id);
  if (!consumed) {
    return jsonResponse({ error: '验证码已使用，请重新获取' }, 400);
  }

  const passwordHash = await hashPassword(body.password);
  const loginIp = getRequestIP(c.req.raw);
  const loginAt = Math.floor(Date.now() / 1000);

  await c.env.DB.prepare(
    'UPDATE users SET password_hash = ?, last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?'
  ).bind(passwordHash, loginAt, loginIp, loginAt, user.id).run();

  // 设置成功：只清零 setup 入口的失败桶
  await clearAuthFailures(c.env, c.req.raw, 'setup');

  const role = user.role === 'super_admin' ? 'super_admin' : 'user';
  const token = await signJWT(
    { user_id: user.id, email: user.email, role, token_version: Number(user.token_version ?? 0) },
    c.env.JWT_SECRET,
  );

  await logAudit(c.env.DB, user.id, 'setup_password', c.req.raw, 'user', user.id);

  const managedGroupIds = role === 'super_admin' ? [] : await getManagedGroupIds(c.env.DB, user.id);

  return jsonResponse({
    success: true,
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      status: user.status,
      is_root: Number(user.is_root || 0) === 1,
      managed_group_ids: managedGroupIds,
    },
  });
});

// ========== 获取当前用户信息 ==========
auth.get('/me', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: '未登录' }, 401);
  }
  const { verifyJWT, assertJwtSecret } = await import('../utils');
  try {
    assertJwtSecret(c.env.JWT_SECRET);
  } catch {
    return jsonResponse({ error: '服务端未正确配置 JWT_SECRET，暂时无法提供服务' }, 500);
  }
  const token = authHeader.substring(7);
  const payload = await verifyJWT(token, c.env.JWT_SECRET);
  if (!payload) {
    return jsonResponse({ error: '登录已过期' }, 401);
  }

  const meSql = `SELECT id, email, name, role, status, require_review, review_by, last_login_at, last_login_ip, created_at, is_root, token_version
     FROM users WHERE id = ?`;
  let user: { id: number; role: string; status: string; is_root?: number; token_version?: number } | null = null;
  try {
    user = await c.env.DB.prepare(meSql)
      .bind(payload.user_id)
      .first<{ id: number; role: string; status: string; is_root?: number; token_version?: number }>();
  } catch {
    // 迁移 0009 / 0012 未执行时降级
    user = await c.env.DB.prepare(meSql.replace(', is_root, token_version', ', 0 AS is_root, 0 AS token_version'))
      .bind(payload.user_id)
      .first<{ id: number; role: string; status: string; is_root?: number; token_version?: number }>();
  }

  if (!user) {
    return jsonResponse({ error: '用户不存在' }, 404);
  }
  // 改口令后旧令牌立即失效（与 authMiddleware 保持一致的判定）
  if (Number(user.token_version ?? 0) !== Number(payload.token_version ?? 0)) {
    return jsonResponse({ error: '登录状态已失效，请重新登录', code: 'TOKEN_REVOKED' }, 401);
  }
  if (user.status === 'disabled') {
    return jsonResponse({ error: '账户已被禁用' }, 403);
  }

  // 管理中的项目组（含作为组管理员的组），供前端决定可见菜单
  const managedGroupIds = await getManagedGroupIds(c.env.DB, user.id);
  // 全局权限（用户管理 / 操作审计等由超级管理员逐人配置）
  const globalPermissions = await getGlobalPermissions(c.env.DB, user.id);

  // 各项目组内的有效权限（用于前端按钮级门控）
  // 批量计算：两次查询替代「组数 × 祖链层数」的串行查询
  const relations = await c.env.DB.prepare(
    'SELECT group_id FROM user_group_relations WHERE user_id = ?'
  ).bind(user.id).all<{ group_id: number }>();
  const permissionGroupIds = [...new Set([...relations.results.map((r) => r.group_id), ...managedGroupIds])];
  const permsByGroup = await getGroupPermissionsForGroups(c.env.DB, user.id, permissionGroupIds);
  const groupPermissions: Record<string, Record<string, boolean>> = {};
  for (const gid of permissionGroupIds) {
    groupPermissions[String(gid)] = permsByGroup[gid] || {};
  }

  return jsonResponse({
    user: {
      ...user,
      role: user.role === 'super_admin' ? 'super_admin' : 'user',
      is_root: Number(user.is_root || 0) === 1,
      managed_group_ids: managedGroupIds,
      permissions: { global: globalPermissions, groups: groupPermissions },
    },
  });
});

export default auth;
