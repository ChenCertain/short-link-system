// 短链管理路由

import { Hono } from 'hono';
import type { Env, JWTPayload } from '../types';
import {
  jsonResponse,
  generateShortCode,
  hashPassword,
  validateAlias,
  isSafeHttpUrl,
  parseIntClamped,
  normalizeHost,
} from '../utils';
import { authMiddleware, requireRole, logAudit } from '../middleware';
import { invalidateLinkCache, setLinkTombstone, clearLinkTombstone } from '../cache';
import {
  getManagedGroupIds,
  getVisibleGroupIds,
  expandGroupIdsWithDescendants,
  isGroupMember,
  isGroupAdminOf,
  isGroupVisibleToUser,
  resolveReviewGroupId,
  getGroupReviewerEmails,
  getSuperAdminEmails,
  hasGroupPermission,
  filterGroupsWithPermission,
  getGroupPermissionsForGroups,
} from '../permissions';

const links = new Hono<{ Bindings: Env; Variables: { user: JWTPayload } }>();

// 返回给前端的短链字段：显式列出，避免 SELECT * 把 password 哈希带到接口响应里。
// status 采用「惰性过期」派生：读取时按 expires_at 计算，不再为了标记过期而执行
// 一次全表 UPDATE（列表接口因此没有写放大，也不会被刷成写放大入口）。
function linkPublicColumns(now: number): string {
  return `sl.id, sl.short_code, sl.target_url, sl.name, sl.custom_alias,
  CASE WHEN sl.status = 'active' AND sl.expires_at IS NOT NULL AND sl.expires_at < ${now}
       THEN 'expired' ELSE sl.status END AS status,
  sl.redirect_type, sl.created_by, sl.group_id, sl.domain_id, sl.expires_at, sl.click_count,
  sl.review_status, sl.review_note, sl.reviewed_by, sl.reviewed_at, sl.review_group_id,
  sl.created_at, sl.updated_at,
  CASE WHEN sl.password IS NOT NULL AND sl.password <> '' THEN 1 ELSE 0 END AS has_password`;
}

/** 读取系统设置中的默认跳转类型（缺失或非法时回退 302） */
async function getDefaultRedirectType(db: D1Database): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT value FROM system_config WHERE key = 'default_redirect_type'")
      .first<{ value: string }>();
    return row?.value === '301' ? 301 : 302;
  } catch {
    return 302;
  }
}

/**
 * 站点管理后台的访问地址（用于邮件里的「前往审核」按钮）：
 * 优先用当前请求的来源，便于多实例部署时指向正确站点。
 */
function getSiteOrigin(env: Env, request: Request): string {
  try {
    const url = new URL(request.url);
    return url.origin;
  } catch {
    const host = normalizeHost(env.PAGES_DOMAIN || '');
    return host ? `https://${host}` : '';
  }
}

// ========== 获取短链列表 ==========
links.get('/', authMiddleware, async (c) => {
  const currentUser = c.get('user');
  const nowSec = Math.floor(Date.now() / 1000);
  // page 上限收敛到 1000：原先允许 1_000_000 页，OFFSET 可达千万级，
  // 单次请求就能让 D1 扫描并丢弃大量行（免鉴权刷请求的放大面）。
  const page = parseIntClamped(c.req.query('page'), 1, 1, 1_000);
  const pageSize = parseIntClamped(c.req.query('pageSize'), 20, 1, 100);
  const search = c.req.query('search') || '';
  const status = c.req.query('status') || '';
  const groupId = c.req.query('groupId');
  const domainId = c.req.query('domainId');
  const creatorId = c.req.query('creatorId');
  const offset = (page - 1) * pageSize;

  // 列表与计数共用同一套 JOIN，保证关键词可以命中创建人、域名
  const fromClause = `
    FROM short_links sl
    LEFT JOIN domains d ON sl.domain_id = d.id
    LEFT JOIN users u ON sl.created_by = u.id
    LEFT JOIN project_groups pg ON sl.group_id = pg.id
  `;
  let query = `
    SELECT ${linkPublicColumns(nowSec)}, d.domain as domain_name, u.name as creator_name, u.email as creator_email,
      pg.name as group_name
    ${fromClause}
  `;
  let countQuery = `SELECT COUNT(*) as total ${fromClause}`;
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  // 记录当前用户可见的项目组（含子组），用于列表过滤
  let visibleGroupIds: number[] = [];

  const isSuperAdmin = currentUser.role === 'super_admin';
  let managedIds: number[] = [];
  if (!isSuperAdmin) {
    // 普通用户 / 项目组管理员：自己创建的 + 具备「查看组内短链」权限的可见组（所在组及子组、管理组及子组）的
    managedIds = await expandManagedGroupIds(c.env.DB, currentUser.user_id);
    const allVisibleGroupIds = await getVisibleGroupIds(c.env.DB, currentUser.user_id);
    // 关闭「查看组内短链」后，组内他人短链不再出现在列表中
    visibleGroupIds = await filterGroupsWithPermission(
      c.env.DB,
      currentUser.user_id,
      allVisibleGroupIds,
      'link.view.group',
    );
    const groupPlaceholders = visibleGroupIds.length > 0
      ? ` OR sl.group_id IN (${visibleGroupIds.map(() => '?').join(',')})`
      : '';
    conditions.push(`(sl.created_by = ?${groupPlaceholders})`);
    params.push(currentUser.user_id, ...visibleGroupIds);
  }
  // super_admin 无额外条件

  if (search) {
    // 关键词模糊匹配：短码、别名、名称、目标链接、创建人（姓名/邮箱）、域名
    const like = `%${search}%`;
    conditions.push(
      `(sl.short_code LIKE ? OR sl.custom_alias LIKE ? OR sl.name LIKE ? OR sl.target_url LIKE ?
        OR u.name LIKE ? OR u.email LIKE ? OR d.domain LIKE ?)`,
    );
    params.push(like, like, like, like, like, like, like);
  }

  if (status) {
    // 惰性过期口径：库里仍是 active 但 expires_at 已过的行，对外算 expired。
    // 过滤条件必须与 linkPublicColumns() 的派生口径保持一致，否则筛选会漏行。
    if (status === 'expired') {
      conditions.push(
        "(sl.status = 'expired' OR (sl.status = 'active' AND sl.expires_at IS NOT NULL AND sl.expires_at < ?))",
      );
      params.push(nowSec);
    } else if (status === 'active') {
      conditions.push("(sl.status = 'active' AND (sl.expires_at IS NULL OR sl.expires_at >= ?))");
      params.push(nowSec);
    } else {
      conditions.push('sl.status = ?');
      params.push(status);
    }
  }

  if (groupId) {
    const selected = parseInt(groupId);
    if (Number.isFinite(selected)) {
      // 选择父组时，连同其所有子组的短链一并展示
      const selfAndChildren = await expandGroupIdsWithDescendants(c.env.DB, [selected]);
      // 非超管只保留自己可见 / 可管理的组，避免越权探测
      const allowed = isSuperAdmin
        ? selfAndChildren
        : selfAndChildren.filter((id) => visibleGroupIds.includes(id) || managedIds.includes(id));
      if (allowed.length === 0) {
        return jsonResponse({ links: [], total: 0, page, pageSize });
      }
      conditions.push(`sl.group_id IN (${allowed.map(() => '?').join(',')})`);
      params.push(...allowed);
    }
  }

  if (domainId) {
    const parsedDomainId = Number.parseInt(domainId, 10);
    if (Number.isFinite(parsedDomainId)) {
      conditions.push('sl.domain_id = ?');
      params.push(parsedDomainId);
    }
  }

  if (creatorId) {
    const parsedCreatorId = Number.parseInt(creatorId, 10);
    if (Number.isFinite(parsedCreatorId)) {
      conditions.push('sl.created_by = ?');
      params.push(parsedCreatorId);
    }
  }

  // 过期状态不再在这里批量落库（原先每个列表请求都执行一次全表 UPDATE，
  // 属免鉴权之外的写放大面）；改为读取时派生 + 跳转时惰性落库（见 redirect.ts）。
  const whereClause = conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '';
  query += whereClause + ' ORDER BY sl.created_at DESC LIMIT ? OFFSET ?';
  countQuery += whereClause;

  const list = await c.env.DB.prepare(query).bind(...params, pageSize, offset).all();
  const countResult = await c.env.DB.prepare(countQuery).bind(...params).first<{ total: number }>();

  // 列表里每条短链的编辑 / 删除按钮必须与 PUT /:id、DELETE /:id 的真实校验同口径，
  // 否则会出现「按钮可见但点下去 403」（或反过来该操作的按钮不显示）。
  // 组内权限按行逐条 hasGroupPermission() 调用会退化为「行数 × 祖链层数」次串行查询，
  // 这里对本页出现的组做一次批量解析（语义与 getGroupPermissions 一致）。
  const listGroupIds = [
    ...new Set(
      list.results
        .map((row) => (row as { group_id: number | null }).group_id)
        .filter((id): id is number => typeof id === 'number' && id > 0),
    ),
  ];
  const groupPerms: Record<number, Record<string, boolean>> =
    isSuperAdmin || listGroupIds.length === 0
      ? {}
      : await getGroupPermissionsForGroups(c.env.DB, currentUser.user_id, listGroupIds);

  // 与 canManageLink() 完全同口径：个人短链仅创建者；组内短链看 own/any 两档权限
  const canByPermission = (
    item: { created_by: number; group_id: number | null },
    kind: 'update' | 'delete',
  ): boolean => {
    if (isSuperAdmin) return true;
    const own = item.created_by === currentUser.user_id;
    if (item.group_id === null) return own;
    const perms = groupPerms[item.group_id] || {};
    const ownKey = kind === 'update' ? 'link.update.own' : 'link.delete.own';
    const anyKey = kind === 'update' ? 'link.update.any' : 'link.delete.any';
    if (own && perms[ownKey] === true) return true;
    return perms[anyKey] === true;
  };

  // 标记当前用户是否有权修改/删除该短链，前端据此决定操作按钮是否展示。
  // can_manage 保留为粗粒度标记（创建者 / 组管理员 / 超管），兼容旧调用方。
  const rows = list.results.map((row) => {
    const item = row as { created_by: number; group_id: number | null };
    const canManage = isSuperAdmin
      || item.created_by === currentUser.user_id
      || (item.group_id !== null && managedIds.includes(item.group_id));
    return {
      ...row,
      can_manage: canManage,
      can_edit: canByPermission(item, 'update'),
      can_delete: canByPermission(item, 'delete'),
    };
  });

  return jsonResponse({
    links: rows,
    total: countResult?.total || 0,
    page,
    pageSize,
  });
});

// ========== 列表筛选项（按当前用户权限范围返回） ==========
links.get('/filter-options', authMiddleware, async (c) => {
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  const visibleGroupIds = isSuperAdmin ? [] : await getVisibleGroupIds(c.env.DB, currentUser.user_id);
  // 「查看组内短链」被关闭的组，其组内他人短链不参与筛选统计，避免泄露创建人信息
  const readableGroupIds = isSuperAdmin
    ? []
    : await filterGroupsWithPermission(c.env.DB, currentUser.user_id, visibleGroupIds, 'link.view.group');
  const groupPlaceholders = visibleGroupIds.map(() => '?').join(',');
  const readablePlaceholders = readableGroupIds.map(() => '?').join(',');

  // 项目组
  const groups = isSuperAdmin
    ? await c.env.DB.prepare('SELECT id, name, parent_id FROM project_groups ORDER BY COALESCE(parent_id, 0), name')
        .all<{ id: number; name: string; parent_id: number | null }>()
    : visibleGroupIds.length > 0
      ? await c.env.DB.prepare(
          `SELECT id, name, parent_id FROM project_groups WHERE id IN (${groupPlaceholders})
           ORDER BY COALESCE(parent_id, 0), name`
        ).bind(...visibleGroupIds).all<{ id: number; name: string; parent_id: number | null }>()
      : { results: [] as { id: number; name: string; parent_id: number | null }[] };

  // 域名：超管看全部可用短链域名，普通用户只看所在组绑定的域名
  const domains = isSuperAdmin
    ? await c.env.DB.prepare(
        `SELECT DISTINCT d.id, d.domain FROM domains d
         WHERE d.type IN ('short_link', 'both') AND d.status = 'active'
         ORDER BY d.domain`
      ).all<{ id: number; domain: string }>()
    : visibleGroupIds.length > 0
      ? await c.env.DB.prepare(
          `SELECT DISTINCT d.id, d.domain FROM domains d
           JOIN group_domain_relations gdr ON gdr.domain_id = d.id
           WHERE gdr.group_id IN (${groupPlaceholders})
             AND d.type IN ('short_link', 'both') AND d.status = 'active'
           ORDER BY d.domain`
        ).bind(...visibleGroupIds).all<{ id: number; domain: string }>()
      : { results: [] as { id: number; domain: string }[] };

  // 创建人：仅统计当前用户可见范围内的短链创建者
  const creators = isSuperAdmin
    ? await c.env.DB.prepare(
        `SELECT DISTINCT u.id, u.name, u.email FROM short_links sl
         JOIN users u ON u.id = sl.created_by
         ORDER BY u.name LIMIT 500`
      ).all<{ id: number; name: string; email: string }>()
    : await c.env.DB.prepare(
        `SELECT DISTINCT u.id, u.name, u.email FROM short_links sl
         JOIN users u ON u.id = sl.created_by
         WHERE sl.created_by = ?
           ${readableGroupIds.length > 0 ? `OR sl.group_id IN (${readablePlaceholders})` : ''}
         ORDER BY u.name LIMIT 500`
         ).bind(currentUser.user_id, ...readableGroupIds).all<{ id: number; name: string; email: string }>();

  return jsonResponse({
    groups: groups.results,
    domains: domains.results,
    creators: creators.results,
  });
});

// ========== 待审核短链列表（管理员） ==========
// 注意：必须注册在 /:id 之前，避免被详情路由吞掉
links.get('/pending-reviews', authMiddleware, async (c) => {
  const currentUser = c.get('user');

  let sql = `
    SELECT ${linkPublicColumns(Math.floor(Date.now() / 1000))}, d.domain as domain_name, u.name as creator_name, u.email as creator_email,
      pg.name as group_name, rg.name as review_group_name
    FROM short_links sl
    LEFT JOIN domains d ON sl.domain_id = d.id
    LEFT JOIN users u ON sl.created_by = u.id
    LEFT JOIN project_groups pg ON sl.group_id = pg.id
    LEFT JOIN project_groups rg ON sl.review_group_id = rg.id
    WHERE sl.review_status = 'pending'
  `;
  const params: (string | number)[] = [];

  if (currentUser.role !== 'super_admin') {
    // 可见范围：自己管理的组（含子组）+ 自己所在的组，再按「审核组内短链」权限过滤
    const managedIds = await expandManagedGroupIds(c.env.DB, currentUser.user_id);
    const relations = await c.env.DB.prepare(
      'SELECT group_id FROM user_group_relations WHERE user_id = ?'
    ).bind(currentUser.user_id).all<{ group_id: number }>();
    const candidates = [...new Set([...managedIds, ...relations.results.map((r) => r.group_id)])];

    // 一次性算出具备「审核组内短链」权限的组（避免逐组串行查询）
    const reviewIds = await filterGroupsWithPermission(
      c.env.DB,
      currentUser.user_id,
      candidates,
      'link.review',
    );
    if (reviewIds.length === 0) {
      return jsonResponse({ links: [] });
    }
    sql += ` AND sl.review_group_id IN (${reviewIds.map(() => '?').join(',')})`;
    params.push(...reviewIds);
  }

  sql += ' ORDER BY sl.created_at ASC LIMIT 200';

  const list = await c.env.DB.prepare(sql).bind(...params).all();
  return jsonResponse({ links: list.results });
});

// ========== 审核短链（通过 / 驳回） ==========
links.post('/:id/review', authMiddleware, async (c) => {
  const linkId = parseInt(c.req.param('id'));
  if (!Number.isFinite(linkId)) return jsonResponse({ error: '无效的短链 ID' }, 400);
  const currentUser = c.get('user');
  const body = await c.req
    .json<{ approved?: unknown; note?: unknown } | null>()
    .catch(() => null);
  // approved 必须是布尔值：以前用 !!body.approved，字符串 "false" 会被当成通过
  if (!body || typeof body.approved !== 'boolean') {
    return jsonResponse({ error: 'approved 必须是布尔值' }, 400);
  }

  const link = await c.env.DB.prepare(
    'SELECT id, short_code, name, target_url, created_by, group_id, domain_id, review_status, review_group_id FROM short_links WHERE id = ?'
  ).bind(linkId).first<{ id: number; short_code: string; name: string; target_url: string; created_by: number; group_id: number | null; domain_id: number | null; review_status: string; review_group_id: number | null }>();

  if (!link) {
    return jsonResponse({ error: '短链不存在' }, 404);
  }

  // 审核权限：超级管理员可审核全部（兜底）；其余用户需具备审核组的「审核组内短链」权限。
  // 与「待审核列表」的可见范围保持一致：只要组内拥有该权限即可操作，不强制要求是组管理员。
  if (currentUser.role !== 'super_admin') {
    const allowed = link.review_group_id
      ? await hasGroupPermission(c.env.DB, currentUser.user_id, link.review_group_id, 'link.review')
      : false;
    if (!allowed) {
      return jsonResponse({ error: '你没有审核该短链的权限' }, 403);
    }
  }
  if (link.review_status !== 'pending') {
    return jsonResponse({ error: '该短链不在待审核状态' }, 400);
  }

  // 不能审核自己创建的短链：否则创建者自己就是审核人，「需审核」形同虚设
  if (link.created_by === currentUser.user_id) {
    return jsonResponse({ error: '不能审核自己创建的短链' }, 403);
  }

  const approved = body.approved;
  const note = typeof body.note === 'string' ? body.note.trim() || null : null;
  const now = Math.floor(Date.now() / 1000);

  await c.env.DB.prepare(
    `UPDATE short_links
     SET review_status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(approved ? 'approved' : 'rejected', note, currentUser.user_id, now, now, linkId).run();

  await logAudit(c.env.DB, currentUser.user_id, approved ? 'approve_link' : 'reject_link', c.req.raw, 'link', linkId, JSON.stringify({ note }));

  // 审核结果立即生效：清跳转缓存 + 写/清下线墓碑。
  // 驳回时写墓碑，边缘即使还缓存着"已通过"的旧行也不会再 302；
  // 通过时清墓碑，避免此前被驳回留下的墓碑把刚通过的短链挡住。
  c.executionCtx.waitUntil(invalidateLinkCache(c.env, link.short_code));
  c.executionCtx.waitUntil(
    approved
      ? clearLinkTombstone(c.env, link.short_code, link.domain_id)
      : setLinkTombstone(c.env, link.short_code, link.domain_id, 'rejected', note)
  );

  // 邮件通知创建者
  const creator = await c.env.DB.prepare('SELECT email FROM users WHERE id = ?')
    .bind(link.created_by)
    .first<{ email: string }>();
  if (creator?.email) {
    const { sendReviewResultEmail } = await import('../services/email');
    // 通过时附带短链完整地址，方便直接复制使用
    const domainRow = link.domain_id
      ? await c.env.DB.prepare('SELECT domain FROM domains WHERE id = ?')
        .bind(link.domain_id)
        .first<{ domain: string }>()
      : null;
    const shortUrl = domainRow?.domain
      ? `https://${domainRow.domain}/${link.short_code}`
      : getSiteOrigin(c.env, c.req.raw) + `/${link.short_code}`;
    // 审核人信息（姓名 + 邮箱），展示在结果邮件里便于追溯
    const reviewer = await c.env.DB.prepare('SELECT name, email FROM users WHERE id = ?')
      .bind(currentUser.user_id)
      .first<{ name: string; email: string }>();
    c.executionCtx.waitUntil(
      sendReviewResultEmail(creator.email, {
        approved,
        linkName: link.name,
        shortCode: link.short_code,
        note,
        shortUrl,
        targetUrl: link.target_url,
        reviewerName: reviewer?.name || null,
        reviewerEmail: reviewer?.email || currentUser.email,
        reviewedAt: now,
      }, c.env)
    );
  }

  return jsonResponse({ success: true, review_status: approved ? 'approved' : 'rejected' });
});

// ========== 创建短链（需登录） ==========
links.post('/', authMiddleware, async (c) => {
  const currentUser = c.get('user');
  const body = await c.req.json<{
    target_url: string;
    name?: string;
    custom_alias?: string;
    group_id?: number;
    domain_id?: number;
    password?: string;
    expires_at?: number;
    redirect_type?: number;
  }>();

  if (typeof body.target_url !== 'string' || !body.target_url.trim()) {
    return jsonResponse({ error: '请填写目标链接' }, 400);
  }
  body.target_url = body.target_url.trim();

  // 验证 URL（仅允许 http/https，拒绝 javascript:、data: 等协议）
  if (!isSafeHttpUrl(body.target_url)) {
    return jsonResponse({ error: '目标链接格式不正确，仅支持 http:// 或 https://' }, 400);
  }
  if (body.name !== undefined && typeof body.name !== 'string') {
    return jsonResponse({ error: '名称格式不正确' }, 400);
  }
  if (body.custom_alias !== undefined && typeof body.custom_alias !== 'string') {
    return jsonResponse({ error: '自定义别名格式不正确' }, 400);
  }
  if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length > 128)) {
    return jsonResponse({ error: '访问密码格式不正确（最长 128 个字符）' }, 400);
  }
  if (body.group_id !== undefined && (!Number.isInteger(body.group_id) || body.group_id <= 0)) {
    return jsonResponse({ error: '项目组 ID 不正确' }, 400);
  }
  if (body.domain_id !== undefined && (!Number.isInteger(body.domain_id) || body.domain_id <= 0)) {
    return jsonResponse({ error: '域名 ID 不正确' }, 400);
  }
  if (body.expires_at !== undefined && (!Number.isInteger(body.expires_at) || body.expires_at <= 0)) {
    return jsonResponse({ error: '过期时间格式不正确' }, 400);
  }
  if (body.redirect_type !== undefined && body.redirect_type !== 301 && body.redirect_type !== 302) {
    return jsonResponse({ error: '跳转类型只能是 301 或 302' }, 400);
  }

  // 如果指定了项目组，检查权限
  if (body.group_id) {
    const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(body.group_id).first();
    if (!group) {
      return jsonResponse({ error: '项目组不存在' }, 400);
    }
    if (currentUser.role !== 'super_admin' && !await isGroupMember(c.env.DB, currentUser.user_id, body.group_id)
      && !await isGroupAdminOf(c.env.DB, currentUser.user_id, body.group_id)) {
      return jsonResponse({ error: '您不在该项目组中' }, 403);
    }
    // 组内创建短链需要「创建短链」权限（可由组管理员按人配置）
    if (currentUser.role !== 'super_admin'
      && !(await hasGroupPermission(c.env.DB, currentUser.user_id, body.group_id, 'link.create'))) {
      return jsonResponse({ error: '你没有在该项目组创建短链的权限' }, 403);
    }
  }

  // 域名：项目组短链只能使用该项目组已绑定的可用域名
  if (body.group_id) {
    const available = await c.env.DB.prepare(
      `SELECT d.id, d.domain FROM domains d
       JOIN group_domain_relations gdr ON d.id = gdr.domain_id
       WHERE gdr.group_id = ? AND d.type IN ('short_link', 'both') AND d.status = 'active'
       ORDER BY d.is_default_short_link DESC, d.id ASC`
    ).bind(body.group_id).all<{ id: number; domain: string }>();

    if (available.results.length === 0) {
      return jsonResponse({ error: '该项目组暂无可用域名，请联系超级管理员绑定域名' }, 400);
    }
    if (body.domain_id) {
      if (!available.results.some((d) => d.id === body.domain_id)) {
        return jsonResponse({ error: '该项目组未绑定该域名' }, 400);
      }
    } else {
      body.domain_id = available.results[0].id;
    }
  } else if (body.domain_id) {
    // 未选择项目组：域名必须可用；普通用户只能使用自己所在项目组绑定的域名
    const domain = await c.env.DB.prepare(
      "SELECT id FROM domains WHERE id = ? AND type IN ('short_link', 'both') AND status = 'active'"
    ).bind(body.domain_id).first();
    if (!domain) {
      return jsonResponse({ error: '域名不可用' }, 400);
    }
    if (currentUser.role !== 'super_admin') {
      const allowedIds = await getAccessibleDomainIds(c.env.DB, currentUser.user_id);
      if (!allowedIds.includes(body.domain_id)) {
        return jsonResponse({ error: '无权使用该域名' }, 403);
      }
    }
  } else if (currentUser.role === 'super_admin') {
    // 超级管理员未指定域名：使用平台默认短链域名（未设置则留空）
    const defaultDomain = await c.env.DB.prepare(
      "SELECT id FROM domains WHERE is_default_short_link = 1 AND type IN ('short_link', 'both') AND status = 'active' LIMIT 1"
    ).first<{ id: number }>();
    if (defaultDomain) {
      body.domain_id = defaultDomain.id;
    }
  } else {
    // 普通用户未指定域名：仅在其所在项目组的域名中取默认域名（未设置则留空）
    const allowedIds = await getAccessibleDomainIds(c.env.DB, currentUser.user_id);
    if (allowedIds.length > 0) {
      const defaultDomain = await c.env.DB.prepare(
        `SELECT id FROM domains
         WHERE id IN (${allowedIds.map(() => '?').join(',')})
           AND is_default_short_link = 1 AND type IN ('short_link', 'both') AND status = 'active'
         LIMIT 1`
      ).bind(...allowedIds).first<{ id: number }>();
      if (defaultDomain) {
        body.domain_id = defaultDomain.id;
      }
    }
  }

  // 生成短码
  const aliasInput = body.custom_alias?.trim();
  if (aliasInput) {
    const aliasError = validateAlias(aliasInput);
    if (aliasError) {
      return jsonResponse({ error: aliasError }, 400);
    }
    body.custom_alias = aliasInput;
  }
  let shortCode = aliasInput || generateShortCode(6);

  // 检查短码冲突（同一域名内唯一；不同域名互不影响）
  let aliasConflict = await findAliasConflict(c.env.DB, shortCode, body.domain_id ?? null);
  let attempts = 0;
  while (aliasConflict && !body.custom_alias && attempts < 10) {
    shortCode = generateShortCode(6);
    aliasConflict = await findAliasConflict(c.env.DB, shortCode, body.domain_id ?? null);
    attempts++;
  }
  if (aliasConflict) {
    if (body.custom_alias) {
      const domainName = body.domain_id ? await getDomainName(c.env.DB, body.domain_id) : '';
      return jsonResponse(
        { error: domainName ? `该别名已被域名 ${domainName} 下的短链使用` : '该自定义别名已被使用' },
        400
      );
    }
    return jsonResponse({ error: '短码生成失败，请重试' }, 500);
  }

  // 密码保护
  let passwordHash = null;
  if (body.password) {
    passwordHash = await hashPassword(body.password);
  }

  // 显式指定优先；未指定时使用「系统设置 → 默认跳转类型」，而不是写死 302
  const redirectType = body.redirect_type === 301 || body.redirect_type === 302
    ? body.redirect_type
    : await getDefaultRedirectType(c.env.DB);

  // 是否需要审核（超级管理员创建的短链始终直接通过）
  let requireReview = false;
  let reviewGroupId: number | null = null;
  if (currentUser.role !== 'super_admin') {
    const owner = await c.env.DB.prepare('SELECT require_review, review_by FROM users WHERE id = ?')
      .bind(currentUser.user_id)
      .first<{ require_review: number; review_by: string }>();
    requireReview = !!owner?.require_review;
    if (requireReview) {
      // 审核人：auto = 从所属组向上找最近有审核权限的管理员；parent = 从父组开始向上找；super_admin = 超管
      reviewGroupId = owner?.review_by === 'super_admin'
        ? null
        : await resolveReviewGroupId(
            c.env.DB,
            body.group_id || null,
            owner?.review_by === 'parent' ? 'parent' : 'auto',
          );
    }
  }
  const reviewStatus = requireReview ? 'pending' : 'approved';

  let result: D1Result;
  try {
    result = await c.env.DB.prepare(
      `INSERT INTO short_links (short_code, target_url, name, custom_alias, status, redirect_type, password, created_by, group_id, domain_id, expires_at, review_status, review_group_id)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      shortCode, body.target_url, body.name || '', body.custom_alias || null,
      redirectType, passwordHash, currentUser.user_id, body.group_id || null,
      body.domain_id ?? null, body.expires_at ?? null, reviewStatus, reviewGroupId
    ).run();
  } catch {
    // 并发创建时仍可能撞唯一索引，返回可读的冲突提示而不是 500
    return jsonResponse(
      { error: body.custom_alias ? '该自定义别名已被使用' : '短码生成冲突，请重试' },
      409,
    );
  }

  const linkId = result.meta.last_row_id;

  await logAudit(c.env.DB, currentUser.user_id, 'create_link', c.req.raw, 'link', linkId as number, JSON.stringify({ short_code: shortCode, target_url: body.target_url, review_status: reviewStatus, review_group_id: reviewGroupId }));

  // 待审核：邮件提醒对应的审核人（组管理员优先，否则超级管理员）
  if (requireReview) {
    const recipients = reviewGroupId
      ? await getGroupReviewerEmails(c.env.DB, reviewGroupId)
      : await getSuperAdminEmails(c.env.DB);

    if (recipients.length > 0) {
      const { sendReviewRequestEmail } = await import('../services/email');
      const applicant = await c.env.DB.prepare('SELECT name, email FROM users WHERE id = ?')
        .bind(currentUser.user_id)
        .first<{ name: string; email: string }>();
      const payload = {
        applicantName: applicant?.name || currentUser.email,
        applicantEmail: applicant?.email || currentUser.email,
        linkName: body.name || '',
        shortCode,
        targetUrl: body.target_url,
        reviewUrl: `${getSiteOrigin(c.env, c.req.raw)}/dashboard/review`,
      };
      c.executionCtx.waitUntil(
        Promise.all(recipients.map((email) => sendReviewRequestEmail(email, payload, c.env)))
      );
    }
  }

  // 获取域名
  const domain = body.domain_id
    ? await c.env.DB.prepare('SELECT domain FROM domains WHERE id = ?').bind(body.domain_id).first<{ domain: string }>()
    : null;

  // 新建的短链可能复用了刚被删除/驳回的别名：清掉同 key 的下线墓碑，
  // 否则新短链会在墓碑 TTL（120s）内被误判成已下线。
  c.executionCtx.waitUntil(clearLinkTombstone(c.env, shortCode, body.domain_id ?? null));

  const fullUrl = domain ? `https://${domain.domain}/${shortCode}` : `/${shortCode}`;

  return jsonResponse({
    success: true,
    id: linkId,
    short_code: shortCode,
    short_url: fullUrl,
    review_status: reviewStatus,
  }, 201);
});

// ========== 获取短链详情 ==========
links.get('/:id', authMiddleware, async (c) => {
  const linkId = parseInt(c.req.param('id'));
  if (!Number.isFinite(linkId)) return jsonResponse({ error: '无效的短链 ID' }, 400);
  const currentUser = c.get('user');

  const link = await c.env.DB.prepare(
    `SELECT ${linkPublicColumns(Math.floor(Date.now() / 1000))}, d.domain as domain_name, u.name as creator_name, u.email as creator_email,
      pg.name as group_name
     FROM short_links sl
     LEFT JOIN domains d ON sl.domain_id = d.id
     LEFT JOIN users u ON sl.created_by = u.id
     LEFT JOIN project_groups pg ON sl.group_id = pg.id
     WHERE sl.id = ?`
  ).bind(linkId).first();

  if (!link) {
    return jsonResponse({ error: '短链不存在' }, 404);
  }

  // 权限检查
  if (!await canAccessLink(c.env.DB, currentUser, link as { created_by: number; group_id: number | null })) {
    return jsonResponse({ error: '权限不足' }, 403);
  }
  // 组内他人短链：还需具备「查看组内短链」权限（管理员默认拥有，可被单独关闭）
  const target = link as { created_by: number; group_id: number | null };
  if (
    currentUser.role !== 'super_admin' &&
    target.created_by !== currentUser.user_id &&
    target.group_id !== null &&
    !(await hasGroupPermission(c.env.DB, currentUser.user_id, target.group_id, 'link.view.group'))
  ) {
    return jsonResponse({ error: '没有查看该短链的权限' }, 403);
  }

  return jsonResponse({ link });
});

// ========== 更新短链 ==========
links.put('/:id', authMiddleware, async (c) => {
  const linkId = parseInt(c.req.param('id'));
  if (!Number.isFinite(linkId)) return jsonResponse({ error: '无效的短链 ID' }, 400);
  const currentUser = c.get('user');
  const body = await c.req.json<{
    target_url?: string;
    name?: string;
    status?: 'active' | 'disabled';
    password?: string;
    expires_at?: number | null;
    redirect_type?: number;
    group_id?: number | null;
    domain_id?: number | null;
    short_code?: string;
  }>();

  if (body.short_code !== undefined && typeof body.short_code !== 'string') {
    return jsonResponse({ error: '自定义别名格式不正确' }, 400);
  }
  if (body.name !== undefined && typeof body.name !== 'string') {
    return jsonResponse({ error: '名称格式不正确' }, 400);
  }
  if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length > 128)) {
    return jsonResponse({ error: '访问密码格式不正确（最长 128 个字符）' }, 400);
  }
  if (body.status !== undefined && body.status !== 'active' && body.status !== 'disabled') {
    return jsonResponse({ error: '状态只能是 active 或 disabled' }, 400);
  }
  if (body.redirect_type !== undefined && body.redirect_type !== 301 && body.redirect_type !== 302) {
    return jsonResponse({ error: '跳转类型只能是 301 或 302' }, 400);
  }
  if (body.expires_at !== undefined && body.expires_at !== null
    && (!Number.isInteger(body.expires_at) || body.expires_at <= 0)) {
    return jsonResponse({ error: '过期时间格式不正确' }, 400);
  }
  if (body.group_id !== undefined && body.group_id !== null
    && (!Number.isInteger(body.group_id) || body.group_id <= 0)) {
    return jsonResponse({ error: '项目组 ID 不正确' }, 400);
  }
  if (body.domain_id !== undefined && body.domain_id !== null
    && (!Number.isInteger(body.domain_id) || body.domain_id <= 0)) {
    return jsonResponse({ error: '域名 ID 不正确' }, 400);
  }

  const link = await c.env.DB.prepare('SELECT * FROM short_links WHERE id = ?').bind(linkId).first<{
    id: number;
    created_by: number;
    group_id: number | null;
    domain_id: number | null;
    short_code: string;
    target_url: string;
    status: string;
    expires_at: number | null;
    review_status: string;
    review_group_id: number | null;
  }>();
  if (!link) {
    return jsonResponse({ error: '短链不存在' }, 404);
  }

  // 权限检查：仅创建者、所属项目组管理员、超级管理员可修改
  if (!await canManageLink(c.env.DB, currentUser, link)) {
    return jsonResponse({ error: '权限不足，只有创建者或项目组管理员可以修改' }, 403);
  }

  // 目标项目组：仅在「所属项目组真的发生变化」时校验创建权限与域名归属。
  // 前端编辑弹窗总会带上 group_id，若每次都要求 link.create，编辑自己短链的权限会被误伤。
  const targetGroupId = body.group_id !== undefined ? body.group_id ?? null : link.group_id;
  const groupChanged = targetGroupId !== link.group_id;

  // 目标域名覆盖：undefined = 本次不改动；null = 明确置空
  let domainOverride: number | null | undefined;

  // 变更所属项目组时校验成员身份，并确保域名仍属于新项目组的可用域名
  if (groupChanged && targetGroupId !== null) {
    if (currentUser.role !== 'super_admin'
      && !await isGroupMember(c.env.DB, currentUser.user_id, targetGroupId)
      && !await isGroupAdminOf(c.env.DB, currentUser.user_id, targetGroupId)) {
      return jsonResponse({ error: '您不在该项目组中' }, 403);
    }
    if (currentUser.role !== 'super_admin'
      && !(await hasGroupPermission(c.env.DB, currentUser.user_id, targetGroupId, 'link.create'))) {
      return jsonResponse({ error: '你没有在该项目组创建短链的权限' }, 403);
    }

    const available = await c.env.DB.prepare(
      `SELECT d.id FROM domains d
       JOIN group_domain_relations gdr ON d.id = gdr.domain_id
       WHERE gdr.group_id = ? AND d.type IN ('short_link', 'both') AND d.status = 'active'
       ORDER BY d.is_default_short_link DESC, d.id ASC`
    ).bind(targetGroupId).all<{ id: number }>();

    if (available.results.length === 0) {
      return jsonResponse({ error: '该项目组暂无可用域名，请联系超级管理员绑定域名' }, 400);
    }
    // 原域名不在新项目组可用域名内时，自动切换为该组默认可用域名
    if (!available.results.some((d) => d.id === link.domain_id)) {
      domainOverride = available.results[0].id;
    }
  } else if (groupChanged && targetGroupId === null) {
    // 移出项目组：不再是组短链，必须同时释放组域名。
    // 否则会出现「个人短链继续占用项目组域名」——已脱离该组的管理与统计口径，
    // 却仍在别人的域名下投放。
    if (link.domain_id !== null) domainOverride = null;
  }

  // 显式清空域名（domain_id = null）会把短链落到「无域名桶」，
  // 而该桶在任何未登记 Host 上都能解析，等于绕过域名归属校验。
  // 因此只允许超级管理员显式清空；普通用户只能改成自己有权使用的域名。
  if (body.domain_id === null && currentUser.role !== 'super_admin') {
    return jsonResponse({ error: '无权清空短链域名，请改为选择有权使用的域名' }, 403);
  }

  // 目标域名（用于别名唯一性、域名权限校验与跳转域名变更判定）
  const targetDomainId = body.domain_id !== undefined
    ? body.domain_id ?? null
    : (domainOverride !== undefined ? domainOverride : link.domain_id);

  // 修改域名：必须可用，且只允许选择有权限的域名
  if (body.domain_id !== undefined && body.domain_id !== null) {
    const domain = await c.env.DB.prepare(
      "SELECT id FROM domains WHERE id = ? AND type IN ('short_link', 'both') AND status = 'active'"
    ).bind(body.domain_id).first();
    if (!domain) {
      return jsonResponse({ error: '域名不可用' }, 400);
    }
    if (currentUser.role !== 'super_admin') {
      if (targetGroupId) {
        const bound = await c.env.DB.prepare(
          'SELECT id FROM group_domain_relations WHERE group_id = ? AND domain_id = ?'
        ).bind(targetGroupId, body.domain_id).first();
        if (!bound) {
          return jsonResponse({ error: '该项目组未绑定该域名' }, 403);
        }
      } else {
        const allowedIds = await getAccessibleDomainIds(c.env.DB, currentUser.user_id);
        if (!allowedIds.includes(body.domain_id)) {
          return jsonResponse({ error: '无权使用该域名' }, 403);
        }
      }
    }
  }

  const updates: string[] = [];
  const params: (string | number | null)[] = [];

  // 修改别名（短码）：格式校验
  const targetAlias = body.short_code !== undefined ? body.short_code.trim() : link.short_code;
  if (body.short_code !== undefined) {
    if (!targetAlias) {
      return jsonResponse({ error: '自定义别名不能为空' }, 400);
    }
    const aliasError = validateAlias(targetAlias);
    if (aliasError) {
      return jsonResponse({ error: aliasError }, 400);
    }
    if (targetAlias !== link.short_code) {
      updates.push('short_code = ?'); params.push(targetAlias);
      updates.push('custom_alias = ?'); params.push(targetAlias);
    }
  }

  // 别名或所属域名任一变化，都要检查目标域名内是否已被占用
  if (targetAlias !== link.short_code || targetDomainId !== link.domain_id) {
    const conflict = await findAliasConflict(c.env.DB, targetAlias, targetDomainId, linkId);
    if (conflict) {
      const domainName = targetDomainId ? await getDomainName(c.env.DB, targetDomainId) : '';
      return jsonResponse(
        { error: domainName ? `该别名已被域名 ${domainName} 下的短链使用` : '该自定义别名已被使用' },
        400
      );
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  let targetUrlChanged = false;
  if (body.target_url !== undefined) {
    if (typeof body.target_url !== 'string' || !body.target_url.trim()) {
      return jsonResponse({ error: '请填写目标链接' }, 400);
    }
    const targetUrl = body.target_url.trim();
    if (!isSafeHttpUrl(targetUrl)) {
      return jsonResponse({ error: '目标链接格式不正确，仅支持 http:// 或 https://' }, 400);
    }
    targetUrlChanged = targetUrl !== link.target_url;
    if (targetUrlChanged) {
      updates.push('target_url = ?');
      params.push(targetUrl);
    }
  }
  if (body.name !== undefined) { updates.push('name = ?'); params.push(body.name); }
  if (body.redirect_type !== undefined) {
    updates.push('redirect_type = ?');
    params.push(body.redirect_type === 301 ? 301 : 302);
  }

    // 状态与有效期一起处理：过期短链必须能恢复，且不能出现 status 被重复赋值。
  // 有效期的最终值（本次提交的或库里的）决定"能不能重新启用"。
  // 注意「过期」有两种落库形态：status 已被刷成 expired，或 status 仍是 active 但
  // expires_at 已过（惰性过期，靠读取时派生）。两者都必须能恢复。
  const expiredNow = link.status === 'expired'
    || (link.status === 'active' && link.expires_at !== null && link.expires_at < nowSec);
  let nextExpiresAt = body.expires_at !== undefined ? (body.expires_at ?? null) : link.expires_at;
  let nextStatus: 'active' | 'disabled' | null = body.status ?? null;

  if (expiredNow) {
    const expiresInFuture = nextExpiresAt === null || nextExpiresAt > nowSec;
    if (nextStatus === 'active' && !expiresInFuture) {
      // 编辑弹窗没有有效期字段，用户只能点「启用」。此时"启用"的唯一合理语义是
      // 取消过期——清掉已经过去的有效期，否则启用后跳转侧仍按过期拦成 410。
      nextExpiresAt = null;
    } else if (nextStatus === null && body.expires_at !== undefined && expiresInFuture) {
      // 只把有效期改到未来（或清空）也应视为恢复启用
      nextStatus = 'active';
    }
  }
  if (nextStatus !== null) {
    updates.push('status = ?');
    params.push(nextStatus);
  }
  if (body.expires_at !== undefined || nextExpiresAt !== link.expires_at) {
    updates.push('expires_at = ?');
    params.push(nextExpiresAt);
  }
  if (body.group_id !== undefined) {
    updates.push('group_id = ?');
    params.push(targetGroupId);
  }
  // 域名：显式指定优先，其次跟随项目组自动切换 / 移出项目组时释放
  if (body.domain_id !== undefined) {
    updates.push('domain_id = ?');
    params.push(body.domain_id ?? null);
  } else if (domainOverride !== undefined) {
    updates.push('domain_id = ?');
    params.push(domainOverride);
  }
  if (body.password !== undefined) {
    if (body.password) {
      const hash = await hashPassword(body.password);
      updates.push('password = ?'); params.push(hash);
    } else {
      updates.push('password = ?'); params.push(null);
    }
  }

  if (updates.length === 0) {
    return jsonResponse({ error: '没有需要更新的字段' }, 400);
  }

  // ===== 审核状态机 =====
  // 1) rejected：用户修改后自动重新提交（既有行为）
  // 2) approved 且本次改了「投放内容」（目标地址 / 短码 / 域名）且该创建者受审核策略约束：
  //    必须回到 pending，否则「先过一个无害地址、过审后再改成钓鱼地址」可整条绕过审核门禁。
  // 3) pending 且换了项目组：审核归属组要跟着重算，
  //    否则 A 组审核人批的其实是已经投放到 B 组域名上的短链。
  const owner = await c.env.DB.prepare('SELECT require_review, review_by FROM users WHERE id = ?')
    .bind(link.created_by)
    .first<{ require_review: number; review_by: string }>();
  const reviewMode: 'auto' | 'parent' = owner?.review_by === 'parent' ? 'parent' : 'auto';
  const wantsReview = !!owner?.require_review;
  const contentChanged = targetUrlChanged
    || targetAlias !== link.short_code
    || targetDomainId !== link.domain_id;

  let transition: 'none' | 'resubmit' | 'recheck' = 'none';
  if (link.review_status === 'rejected') {
    transition = 'resubmit';
  } else if (link.review_status === 'approved' && contentChanged && wantsReview) {
    transition = 'recheck';
  }
  const reviewGroupNeedsUpdate =
    transition !== 'none' || (link.review_status === 'pending' && groupChanged);

  let nextReviewGroupId: number | null = link.review_group_id;
  if (transition !== 'none') {
    updates.push("review_status = 'pending'", 'review_note = NULL', 'reviewed_by = NULL', 'reviewed_at = NULL');
  }
  if (reviewGroupNeedsUpdate) {
    nextReviewGroupId = owner?.review_by === 'super_admin'
      ? null
      : await resolveReviewGroupId(c.env.DB, targetGroupId, reviewMode);
    updates.push('review_group_id = ?');
    params.push(nextReviewGroupId);
  }

  updates.push('updated_at = ?');
  params.push(nowSec, linkId);

  try {
    await c.env.DB.prepare(`UPDATE short_links SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  } catch {
    // 并发下别名可能被其他请求占用
    return jsonResponse({ error: '该别名已被使用，请更换后重试' }, 409);
  }

  await logAudit(
    c.env.DB,
    currentUser.user_id,
    transition !== 'none' ? 'resubmit_link' : 'update_link',
    c.req.raw,
    'link',
    linkId,
    JSON.stringify(body)
  );

  // 重新提交 / 触发重审时再次通知审核人
  if (transition !== 'none') {
    const recipients = nextReviewGroupId
      ? await getGroupReviewerEmails(c.env.DB, nextReviewGroupId)
      : await getSuperAdminEmails(c.env.DB);

    if (recipients.length > 0) {
      const detail = await c.env.DB.prepare(
        'SELECT name, short_code, target_url FROM short_links WHERE id = ?'
      ).bind(linkId).first<{ name: string; short_code: string; target_url: string }>();

      const applicant = await c.env.DB.prepare('SELECT name, email FROM users WHERE id = ?')
        .bind(link.created_by)
        .first<{ name: string; email: string }>();

      if (detail && applicant) {
        const { sendReviewRequestEmail } = await import('../services/email');
        c.executionCtx.waitUntil(
          Promise.all(
            recipients.map((email) =>
              sendReviewRequestEmail(
                email,
                {
                  applicantName: applicant.name,
                  applicantEmail: applicant.email,
                  linkName: detail.name || '',
                  shortCode: detail.short_code,
                  targetUrl: detail.target_url,
                  reviewUrl: `${getSiteOrigin(c.env, c.req.raw)}/dashboard/review`,
                },
                c.env
              )
            )
          )
        );
      }
    }
  }

  // 短码或配置变更后立即失效跳转缓存（新旧短码都清）
  c.executionCtx.waitUntil(invalidateLinkCache(c.env, link.short_code, body.short_code));

  // 下线墓碑：本次改完后如果短链处于「不可访问」状态，就写墓碑，让边缘立刻停止 302；
  // 改回可访问状态（重新启用 / 重新过审）则清墓碑。
  // 新旧 (短码, 域名) 两个 key 都要处理：改短码或换域名后，旧 key 上的缓存同样可能残留。
  const finalStatus = nextStatus ?? link.status;
  const finalReviewStatus = transition !== 'none' ? 'pending' : link.review_status;
  const tombstoneState: 'cleared' | 'pending' | 'rejected' | 'disabled' =
    finalReviewStatus === 'pending' ? 'pending'
      : finalReviewStatus === 'rejected' ? 'rejected'
        : finalStatus === 'disabled' ? 'disabled'
          : 'cleared';
  const tombstoneTargets = new Map<string, { code: string; domainId: number | null }>();
  for (const target of [
    { code: link.short_code, domainId: link.domain_id },
    { code: targetAlias, domainId: targetDomainId },
  ]) {
    tombstoneTargets.set(`${target.code}:${target.domainId ?? 'null'}`, target);
  }
  c.executionCtx.waitUntil(
    Promise.all(
      [...tombstoneTargets.values()].map((target) =>
        tombstoneState === 'cleared'
          ? clearLinkTombstone(c.env, target.code, target.domainId)
          : setLinkTombstone(c.env, target.code, target.domainId, tombstoneState)
      )
    )
  );

  return jsonResponse({ success: true, review_status: transition !== 'none' ? 'pending' : link.review_status });
});

// ========== 删除短链 ==========
links.delete('/:id', authMiddleware, async (c) => {
  const linkId = parseInt(c.req.param('id'));
  if (!Number.isFinite(linkId)) return jsonResponse({ error: '无效的短链 ID' }, 400);
  const currentUser = c.get('user');

  const link = await c.env.DB.prepare('SELECT * FROM short_links WHERE id = ?').bind(linkId).first<{ id: number; created_by: number; group_id: number | null; domain_id: number | null; short_code: string }>();
  if (!link) {
    return jsonResponse({ error: '短链不存在' }, 404);
  }

  if (!await canManageLink(c.env.DB, currentUser, link, 'delete')) {
    return jsonResponse({ error: '权限不足，你没有删除该短链的权限' }, 403);
  }

  await c.env.DB.prepare('DELETE FROM short_links WHERE id = ?').bind(linkId).run();

  // 删除后立即释放别名缓存，并写「已删除」墓碑：
  // 行已经不在 D1 里了，但边缘缓存的旧行还会被读到，墓碑让这次读取直接给 404。
  c.executionCtx.waitUntil(invalidateLinkCache(c.env, link.short_code));
  c.executionCtx.waitUntil(setLinkTombstone(c.env, link.short_code, link.domain_id, 'deleted'));

  await logAudit(c.env.DB, currentUser.user_id, 'delete_link', c.req.raw, 'link', linkId);

  return jsonResponse({ success: true });
});


// ========== 批量导入（管理员） ==========
// 分批处理思路：先用「批内去重 + 一次分片查询」把所有候选短码的占用情况查清，
// 再按 25 条一组 DB.batch 落库，最后按原始顺序逐条返回结果。
// 原先每条都要 1~2 次串行查询（冲突时最多 11 次），500 条就能打出数千次 D1 往返，
// 一旦撞上 Worker 子请求上限，用户看到 500 而已经写入的数据又没法回滚。
const BATCH_IMPORT_MAX = 500;
const BATCH_IMPORT_CHUNK = 25;
const BATCH_IMPORT_CHECK_CHUNK = 50;

type BatchImportResult = { success: boolean; short_code?: string; error?: string; target_url: string };
type BatchImportCandidate = {
  index: number;
  shortCode: string;
  alias: string | null;
  targetUrl: string;
  name: string;
};

links.post('/batch-import', authMiddleware, requireRole('super_admin'), async (c) => {
  const currentUser = c.get('user');
  const body = await c.req.json<{ links: { target_url: string; name?: string; custom_alias?: string }[] }>();

  if (!body.links || !Array.isArray(body.links) || body.links.length === 0) {
    return jsonResponse({ error: '没有要导入的短链' }, 400);
  }
  if (body.links.length > BATCH_IMPORT_MAX) {
    return jsonResponse({ error: `单次最多导入 ${BATCH_IMPORT_MAX} 条短链` }, 400);
  }

  // 获取默认域名与默认跳转类型
  const defaultDomain = await c.env.DB.prepare(
    "SELECT id FROM domains WHERE is_default_short_link = 1 AND type IN ('short_link', 'both') AND status = 'active' LIMIT 1"
  ).first<{ id: number }>();
  const defaultRedirectType = await getDefaultRedirectType(c.env.DB);
  const domainId = defaultDomain?.id || null;

  const results: (BatchImportResult | null)[] = new Array(body.links.length).fill(null);
  const candidates: BatchImportCandidate[] = [];

  // 第一步：逐条做格式校验，不合法的直接落结果，合法的进候选队列
  body.links.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      results[index] = { success: false, error: '数据格式错误', target_url: '' };
      return;
    }
    const targetUrl = typeof item.target_url === 'string' ? item.target_url.trim() : '';
    if (!targetUrl || !isSafeHttpUrl(targetUrl)) {
      results[index] = { success: false, error: 'URL格式错误，仅支持 http:// 或 https://', target_url: targetUrl };
      return;
    }
    if (item.name !== undefined && typeof item.name !== 'string') {
      results[index] = { success: false, error: '名称格式不正确', target_url: targetUrl };
      return;
    }
    if (item.custom_alias !== undefined && typeof item.custom_alias !== 'string') {
      results[index] = { success: false, error: '别名格式不正确', target_url: targetUrl };
      return;
    }
    const aliasInput = item.custom_alias?.trim();
    if (aliasInput) {
      const aliasError = validateAlias(aliasInput);
      if (aliasError) {
        results[index] = { success: false, error: aliasError, target_url: targetUrl };
        return;
      }
    }
    candidates.push({
      index,
      shortCode: aliasInput || '',
      alias: aliasInput || null,
      targetUrl,
      name: item.name || '',
    });
  });

  // 第二步：批内去重（自定义别名重复直接报错；随机码先在内存里避开彼此）
  const usedCodes = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.alias) {
      if (usedCodes.has(candidate.alias)) {
        results[candidate.index] = { success: false, error: '本次导入中存在重复别名', target_url: candidate.targetUrl };
        continue;
      }
      usedCodes.add(candidate.alias);
      continue;
    }
    let code = generateShortCode(6);
    for (let attempt = 0; attempt < 20 && usedCodes.has(code); attempt++) {
      code = generateShortCode(6);
    }
    if (usedCodes.has(code)) {
      results[candidate.index] = { success: false, error: '短码生成冲突，请重试', target_url: candidate.targetUrl };
      continue;
    }
    candidate.shortCode = code;
    usedCodes.add(code);
  }

  // 第三步：分片查询库内已占用的短码（每片 50 个占位符，避免参数过多）
  const occupied = new Set<string>();
  const codesToCheck = [...usedCodes];
  for (let i = 0; i < codesToCheck.length; i += BATCH_IMPORT_CHECK_CHUNK) {
    const slice = codesToCheck.slice(i, i + BATCH_IMPORT_CHECK_CHUNK);
    const rows = await c.env.DB.prepare(
      `SELECT short_code FROM short_links
       WHERE COALESCE(domain_id, 0) = COALESCE(?, 0)
         AND short_code IN (${slice.map(() => '?').join(',')})`
    )
      .bind(domainId, ...slice)
      .all<{ short_code: string }>();
    for (const row of rows.results) occupied.add(row.short_code);
  }

  // 第四步：随机码撞库时换码重试，自定义别名撞库直接报错
  const ready: BatchImportCandidate[] = [];
  for (const candidate of candidates) {
    if (results[candidate.index]) continue;
    if (!occupied.has(candidate.shortCode)) {
      ready.push(candidate);
      continue;
    }
    if (candidate.alias) {
      results[candidate.index] = { success: false, error: '别名已存在', target_url: candidate.targetUrl };
      continue;
    }
    let code = candidate.shortCode;
    for (let attempt = 0; attempt < 5 && occupied.has(code); attempt++) {
      code = generateShortCode(6);
    }
    if (occupied.has(code)) {
      results[candidate.index] = { success: false, error: '短码生成冲突，请重试', target_url: candidate.targetUrl };
      continue;
    }
    candidate.shortCode = code;
    occupied.add(code);
    ready.push(candidate);
  }

  // 第五步：分批落库；某批失败（并发抢占别名）时退化为逐条写入，保证逐条结果准确
  const insertSql = `INSERT INTO short_links (short_code, target_url, name, custom_alias, status, redirect_type, created_by, domain_id)
     VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`;
  const insertOne = (candidate: BatchImportCandidate) =>
    c.env.DB.prepare(insertSql).bind(
      candidate.shortCode,
      candidate.targetUrl,
      candidate.name,
      candidate.alias,
      defaultRedirectType,
      currentUser.user_id,
      domainId,
    );

  for (let i = 0; i < ready.length; i += BATCH_IMPORT_CHUNK) {
    const chunk = ready.slice(i, i + BATCH_IMPORT_CHUNK);
    try {
      await c.env.DB.batch(chunk.map(insertOne));
      for (const candidate of chunk) {
        results[candidate.index] = {
          success: true,
          short_code: candidate.shortCode,
          target_url: candidate.targetUrl,
        };
      }
    } catch {
      for (const candidate of chunk) {
        try {
          await insertOne(candidate).run();
          results[candidate.index] = {
            success: true,
            short_code: candidate.shortCode,
            target_url: candidate.targetUrl,
          };
        } catch {
          results[candidate.index] = {
            success: false,
            error: '该别名已被占用',
            target_url: candidate.targetUrl,
          };
        }
      }
    }
  }

  await logAudit(c.env.DB, currentUser.user_id, 'batch_import_links', c.req.raw, 'link', undefined, JSON.stringify({ count: body.links.length }));

  // 显式指定了自定义别名的条目可能是刚删除/刚驳回过的别名：清掉同 key 的墓碑。
  // 只处理自定义别名（随机短码不可能与旧短链撞名），避免 500 条随机码产生无谓的 KV 删除。
  const tombstoneCodes = ready.filter((candidate) => candidate.alias);
  if (tombstoneCodes.length > 0) {
    c.executionCtx.waitUntil(
      Promise.all(tombstoneCodes.map((candidate) => clearLinkTombstone(c.env, candidate.shortCode, domainId)))
    );
  }

  return jsonResponse({
    results: results.map((item) => item ?? { success: false, error: '未处理', target_url: '' }),
  });
});

// 展开用户管理的项目组：管理组自身 + 其所有子组
async function expandManagedGroupIds(db: D1Database, userId: number): Promise<number[]> {
  const managed = await getManagedGroupIds(db, userId);
  if (managed.length === 0) return [];
  return expandGroupIdsWithDescendants(db, managed);
}

// 别名冲突检测：同一域名内唯一（domain_id 为空视为同一「无域名」分组）
async function findAliasConflict(
  db: D1Database,
  shortCode: string,
  domainId: number | null,
  excludeId?: number
): Promise<{ id: number } | null> {
  const row = await db
    .prepare(
      `SELECT id FROM short_links
       WHERE short_code = ? AND COALESCE(domain_id, 0) = COALESCE(?, 0)
       ${excludeId ? 'AND id != ?' : ''}
       LIMIT 1`
    )
    .bind(...(excludeId ? [shortCode, domainId, excludeId] : [shortCode, domainId]))
    .first<{ id: number }>();
  return row || null;
}

async function getDomainName(db: D1Database, domainId: number): Promise<string> {
  const row = await db.prepare('SELECT domain FROM domains WHERE id = ?').bind(domainId).first<{ domain: string }>();
  return row?.domain || '';
}

/** 普通用户可使用的域名：所在项目组（含子组）绑定的、可用的短链域名 */
async function getAccessibleDomainIds(db: D1Database, userId: number): Promise<number[]> {
  const groupIds = await getVisibleGroupIds(db, userId);
  if (groupIds.length === 0) return [];

  const rows = await db
    .prepare(
      `SELECT DISTINCT d.id FROM domains d
       JOIN group_domain_relations gdr ON gdr.domain_id = d.id
       WHERE gdr.group_id IN (${groupIds.map(() => '?').join(',')})
         AND d.type IN ('short_link', 'both') AND d.status = 'active'`
    )
    .bind(...groupIds)
    .all<{ id: number }>();

  return rows.results.map((r) => r.id);
}

// 检查用户是否有权查看短链（创建者 / 所在项目组及父组成员 / 项目组管理员 / 超级管理员）
async function canAccessLink(db: D1Database, user: JWTPayload, link: { created_by: number; group_id: number | null }): Promise<boolean> {
  if (user.role === 'super_admin') return true;
  if (link.created_by === user.user_id) return true;

  if (link.group_id) {
    if (await isGroupMember(db, user.user_id, link.group_id)) return true;
    if (await isGroupAdminOf(db, user.user_id, link.group_id)) return true;
    if (await isGroupVisibleToUser(db, user.user_id, link.group_id)) return true;
  }

  return false;
}

// 检查用户是否有权修改/删除短链
// 个人短链：仅创建者本人
// 项目组短链：创建者需「编辑/删除自己的短链」权限，其他人需「编辑/删除组内任意短链」权限
async function canManageLink(
  db: D1Database,
  user: JWTPayload,
  link: { created_by: number; group_id: number | null },
  kind: 'update' | 'delete' = 'update',
): Promise<boolean> {
  if (user.role === 'super_admin') return true;
  const own = link.created_by === user.user_id;
  if (!link.group_id) return own;
  if (own && (await hasGroupPermission(db, user.user_id, link.group_id, kind === 'update' ? 'link.update.own' : 'link.delete.own'))) {
    return true;
  }
  return hasGroupPermission(db, user.user_id, link.group_id, kind === 'update' ? 'link.update.any' : 'link.delete.any');
}

export default links;
