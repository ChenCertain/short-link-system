// 跳转解析前置缓存（KV）：热链接命中时省掉一次 D1 往返
import type { Env } from './types';

// 逻辑过期时间（秒）。增删改审核都会主动失效，这里只作兜底（同时控制 KV 写次数）
export const LINK_CACHE_TTL = 600;
// KV 边缘缓存时间（秒，最小 60）：同一边缘节点的重复读取不落到中央存储
export const LINK_CACHE_EDGE_TTL = 60;

/**
 * 按「短码 + 访问域名」生成缓存 key。
 * 别名在不同域名下相互独立，缓存也必须按域名隔离，否则会串到别的域名的短链。
 * host 为空（理论上不会出现）时统一用 '-' 占位。
 */
export function linkCacheKey(code: string, host: string): string {
  return `link:${code}:${host || '-'}`;
}

/** 某短码在所有域名下的缓存 key 前缀（真正的字面前缀，可用于 KV.list） */
export function linkCacheKeyPrefix(code: string): string {
  return `link:${code}:`;
}

/**
 * 短链变更后失效跳转缓存。
 * 传入短码即可清掉该短码在**所有域名**下的缓存，
 * 覆盖「改了别名」「换了域名」「域名被删导致 domain_id 置空」等场景，不会漏清。
 */
export async function invalidateLinkCache(
  env: Env,
  ...codes: (string | null | undefined)[]
): Promise<void> {
  const list = [...new Set(codes.filter((code): code is string => !!code))];
  if (list.length === 0) return;
  try {
    await Promise.all(list.map((code) => deleteByPrefix(env, linkCacheKeyPrefix(code))));
  } catch {
    // 缓存失效失败不影响主流程，等待 TTL 自然过期
  }
}

/** 按 key 前缀列出并删除所有匹配的 KV 条目（处理 list 分页） */
async function deleteByPrefix(env: Env, prefix: string): Promise<void> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.KV.list({ prefix, cursor });
    names.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  if (names.length > 0) {
    await Promise.all(names.map((name) => env.KV.delete(name)));
  }
}

// ==========================================================
// 下线墓碑（tombstone）
//
// 问题：驳回 / 停用 / 删除 / 域名停用后，KV 里缓存的旧行不会被"删除"立刻带走——
// 读缓存时带了 cacheTtl（边缘缓存 60s），即使中央存储的 key 已经删掉，
// 边缘仍会在这 60s 内继续返回旧值，跳转侧于是继续 302 到旧目标。
//
// 做法：另写一个"该短码已下线"的短命墓碑键。读取侧先读墓碑、再看缓存值，
// 墓碑可见就直接给出提示页，不再采信缓存里的旧状态。墓碑键在写之前边缘从未缓存过，
// 所以这次读取会落到中央存储（因此读取时**不能**带 cacheTtl，否则空结果会被边缘缓存住），
// 也就不会继承旧值那 60s 的边缘缓存窗口。
//
// TTL 取 120s：必须覆盖最长 60s 的边缘缓存窗口，同时保证到期自动消失，
// 不会留下永久脏数据（下线是终态时 D1 本身已经拦得住，墓碑只是补上这段窗口）。
// ==========================================================
export const LINK_TOMBSTONE_TTL = 120;

/** 墓碑原因：与跳转侧原有的提示页文案一一对应 */
export type LinkTombstoneReason = 'pending' | 'rejected' | 'disabled' | 'deleted' | 'domain_disabled';

const TOMBSTONE_REASONS: LinkTombstoneReason[] = [
  'pending',
  'rejected',
  'disabled',
  'deleted',
  'domain_disabled',
];

export interface LinkTombstone {
  reason: LinkTombstoneReason;
  /** 驳回原因（仅 rejected 使用），展示在提示页上 */
  note: string | null;
  /** 写入时间（Unix 秒），仅用于排查 */
  at: number;
}

/**
 * 墓碑 key：按「短码 + 域名 id」隔离，避免 A 域名下线的 abc 把 B 域名同名短链一起打死。
 * domain_id 为空（无域名短链）统一用 'null' 占位。
 */
export function linkTombstoneKey(code: string, domainId: number | null): string {
  return `tomb:${code}:${domainId ?? 'null'}`;
}

/** 标记某个短链已下线（写入失败不影响主流程，主流程还有 D1 兜底） */
export async function setLinkTombstone(
  env: Env,
  code: string,
  domainId: number | null,
  reason: LinkTombstoneReason,
  note?: string | null,
): Promise<void> {
  try {
    const value: LinkTombstone = {
      reason,
      note: note ? note.slice(0, 200) : null,
      at: Math.floor(Date.now() / 1000),
    };
    await env.KV.put(linkTombstoneKey(code, domainId), JSON.stringify(value), {
      expirationTtl: LINK_TOMBSTONE_TTL,
    });
  } catch {
    // 写墓碑失败时退回原有语义：缓存失效 + D1 状态门禁，最多有 ≤60s 的残留窗口
  }
}

/**
 * 读取墓碑。必须**不带** cacheTtl：带边缘缓存的话，"暂时没有墓碑"这个空结果
 * 会被边缘缓存 60s，刚写下的墓碑反而读不到，等于白做。
 */
export async function getLinkTombstone(
  env: Env,
  code: string,
  domainId: number | null,
): Promise<LinkTombstone | null> {
  try {
    const raw = await env.KV.get(linkTombstoneKey(code, domainId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LinkTombstone> | null;
    if (!parsed || typeof parsed.reason !== 'string') return null;
    if (!TOMBSTONE_REASONS.includes(parsed.reason as LinkTombstoneReason)) return null;
    return {
      reason: parsed.reason as LinkTombstoneReason,
      note: typeof parsed.note === 'string' && parsed.note ? parsed.note : null,
      at: typeof parsed.at === 'number' ? parsed.at : 0,
    };
  } catch {
    // 墓碑损坏（脏数据 / 手工改库）时按"没有墓碑"处理，走原有的 D1 状态门禁
    return null;
  }
}

/** 短链重新启用 / 重新过审 / 重新创建后清掉墓碑，避免新状态被旧墓碑拦住 */
export async function clearLinkTombstone(
  env: Env,
  code: string | null | undefined,
  domainId: number | null,
): Promise<void> {
  if (!code) return;
  try {
    await env.KV.delete(linkTombstoneKey(code, domainId));
  } catch {
    // 清墓碑失败最多造成 LINK_TOMBSTONE_TTL 秒的可访问延迟，到期自动恢复
  }
}

