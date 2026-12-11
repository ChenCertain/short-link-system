// 项目组路由（支持子组、域名分配、成员管理）
//
// 权限约定：
// - 超级管理员：拥有全部权限
// - 项目组管理员（user_group_relations.role = 'admin'）：默认拥有该组全部组内权限，
//   可在自己管理的组下创建子组、为子组绑定父组已有域名、添加/移除成员、
//   设置子组管理员（授予 admin 身份）、为组内/子组成员单独配置权限；
//   继承自父组的域名不能在子组解绑
// - 普通成员：默认可创建短链、查看组内短链、编辑/删除自己的短链
// - 以上默认值均可在「成员权限」中被单独覆盖（user_group_relations.permissions）

import { Hono } from 'hono';
import type { Env, JWTPayload } from '../types';
import { jsonResponse, parseIntClamped } from '../utils';
import { authMiddleware, logAudit } from '../middleware';
import {
  isGroupAdminOf,
  isDirectGroupAdminOf,
  isGroupVisibleToUser,
  getManageableDomainIds,
  isDomainBoundToAncestor,
  getGroupPermissions,
  getGroupPermissionsForMembers,
  hasGroupPermission,
  getManagedGroupIds,
  getManagedScopeIds,
  parsePermissionJson,
  buildPermissionMap,
  chunkArray,
  GROUP_PERMISSION_KEYS,
} from '../permissions';

const groups = new Hono<{ Bindings: Env; Variables: { user: JWTPayload } }>();

groups.use('*', authMiddleware);

interface GroupRow {
  id: number;
  name: string;
  description: string | null;
  parent_id: number | null;
  created_by: number;
  created_at: number;
  updated_at: number;
  created_by_email?: string;
  member_count?: number;
  link_count?: number;
  my_role?: 'admin' | 'member';
}

// ========== 获取项目组树（含子组） ==========
groups.get('/', async (c) => {
  const currentUser = c.get('user');

  const allGroups = await c.env.DB.prepare(
    `SELECT pg.*, u.email as created_by_email,
      (SELECT COUNT(*) FROM user_group_relations WHERE group_id = pg.id) as member_count,
      (SELECT COUNT(*) FROM short_links WHERE group_id = pg.id) as link_count
     FROM project_groups pg
     JOIN users u ON pg.created_by = u.id
     ORDER BY COALESCE(pg.parent_id, 0) ASC, pg.created_at ASC`
  ).all<GroupRow>();

  const rows = allGroups.results;

  // 超级管理员：看到全部
  if (currentUser.role === 'super_admin') {
    return jsonResponse({ groups: buildGroupTree(rows) });
  }

  // 普通用户 / 组管理员：自己所在组 + 自己管理组的后代 + 所有祖先
  const rels = await c.env.DB.prepare(
    'SELECT group_id, role FROM user_group_relations WHERE user_id = ?'
  ).bind(currentUser.user_id).all<{ group_id: number; role: 'admin' | 'member' }>();

  const byId = new Map(rows.map((g) => [g.id, g]));
  // 建一次「父 → 子」索引，避免 BFS 每层全表扫描
  const childrenOf = new Map<number, number[]>();
  for (const g of rows) {
    if (g.parent_id === null) continue;
    const list = childrenOf.get(g.parent_id);
    if (list) list.push(g.id);
    else childrenOf.set(g.parent_id, [g.id]);
  }
  const visible = new Set<number>();
  const myRoleByGroup = new Map<number, 'admin' | 'member'>();

  for (const rel of rels.results) {
    myRoleByGroup.set(rel.group_id, rel.role);

    // 父组级（无论成员还是管理员）都能看到全部子组：向下展开所有后代
    const stack = [rel.group_id];
    while (stack.length) {
      const gid = stack.pop() as number;
      if (visible.has(gid)) continue;
      visible.add(gid);
      for (const child of childrenOf.get(gid) || []) stack.push(child);
    }

    // 添加所有祖先，保证树结构可展示。
    // visited 集合截断循环父子链（A→B→A），链的终点只由数据决定：不再有 20 层静默丢祖先。
    const visitedAncestors = new Set<number>();
    let cur = byId.get(rel.group_id)?.parent_id ?? null;
    while (cur !== null && !visitedAncestors.has(cur)) {
      visitedAncestors.add(cur);
      visible.add(cur);
      cur = byId.get(cur)?.parent_id ?? null;
    }
  }

  const filtered = rows
    .filter((g) => visible.has(g.id))
    .map((g) => ({ ...g, my_role: myRoleByGroup.get(g.id) }));

  return jsonResponse({ groups: buildGroupTree(filtered) });
});

// 构建项目组树
function buildGroupTree(flatList: GroupRow[]): Record<string, unknown>[] {
  const map = new Map<number, Record<string, unknown> & { children: Record<string, unknown>[] }>();
  const roots: Record<string, unknown>[] = [];

  for (const item of flatList) {
    map.set(item.id, { ...item, children: [] });
  }

  for (const item of flatList) {
    const node = map.get(item.id)!;
    const parentId = item.parent_id;
    if (parentId && map.has(parentId)) {
      map.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

// ========== 获取项目组详情（成员、域名、短链） ==========
groups.get('/:id', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');

  const group = await c.env.DB.prepare(
    `SELECT pg.*, u.email as created_by_email FROM project_groups pg
     JOIN users u ON pg.created_by = u.id WHERE pg.id = ?`
  ).bind(groupId).first();

  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  // 可见性：超管 / 本组成员 / 祖先组成员（父组可见子组）
  const isSuperAdmin = currentUser.role === 'super_admin';
  if (!isSuperAdmin) {
    const member = await c.env.DB.prepare(
      'SELECT id FROM user_group_relations WHERE user_id = ? AND group_id = ?'
    ).bind(currentUser.user_id, groupId).first();
    if (!member && !(await isGroupVisibleToUser(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足' }, 403);
    }
  }

  const canManage = isSuperAdmin || await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId);

  // 当前用户在该组的有效权限（前端据此显示按钮）
  const permissions = isSuperAdmin
    ? buildPermissionMap(GROUP_PERMISSION_KEYS, GROUP_PERMISSION_KEYS, {})
    : await getGroupPermissions(c.env.DB, currentUser.user_id, groupId);

  // 成员（附带最后登录 IP、组内权限覆盖项、组内短链数量）
  const membersSql = `SELECT u.id, u.email, u.name, u.role, u.status, u.last_login_ip, u.last_login_at,
      ugr.role as group_role, ugr.created_at as joined_at,
      ugr.permissions as permissions_override, ugr.permissions_updated_at,
      (SELECT COUNT(*) FROM short_links WHERE created_by = u.id AND group_id = ugr.group_id) AS link_count
     FROM user_group_relations ugr
     JOIN users u ON ugr.user_id = u.id
     WHERE ugr.group_id = ?
     ORDER BY CASE ugr.role WHEN 'admin' THEN 0 ELSE 1 END, ugr.created_at ASC`;
  type MemberRow = {
    id: number;
    email: string;
    name: string | null;
    role: string;
    status: string;
    last_login_ip: string | null;
    last_login_at: number | null;
    group_role: 'admin' | 'member';
    joined_at: number;
    permissions_override: string | null;
    permissions_updated_at: number | null;
    link_count: number;
  };
  let members: { results: MemberRow[] };
  try {
    members = await c.env.DB.prepare(membersSql).bind(groupId).all<MemberRow>();
  } catch {
    // 迁移未执行（permissions 列不存在）时降级
    members = await c.env.DB.prepare(
      membersSql.replace(
        'ugr.permissions as permissions_override, ugr.permissions_updated_at',
        'NULL AS permissions_override, NULL AS permissions_updated_at',
      ),
    ).bind(groupId).all<MemberRow>();
  }

  // 每个成员在该组的有效权限与生效身份（用于前端显示与配置弹窗初始值 / 默认基线）
  const memberPermissions: Record<number, Record<string, boolean>> = {};
  const memberPermissionRole: Record<number, 'admin' | 'member' | null> = {};
  if (canManage) {
    const batch = await getGroupPermissionsForMembers(
      c.env.DB,
      members.results.map((member) => member.id),
      groupId,
    );
    for (const member of members.results) {
      memberPermissions[member.id] = batch[member.id]?.permissions || {};
      memberPermissionRole[member.id] = batch[member.id]?.role ?? null;
    }
  }

  // 项目组可用域名（短链类型且启用）
  const domains = await c.env.DB.prepare(
    `SELECT d.id, d.domain, d.type, d.status, d.is_default_short_link
     FROM domains d
     JOIN group_domain_relations gdr ON d.id = gdr.domain_id
     WHERE gdr.group_id = ? AND d.type IN ('short_link', 'both')
     ORDER BY d.is_default_short_link DESC, d.id ASC`
  ).bind(groupId).all();

  // 项目组内的短链（返回编辑所需字段，并标记当前用户是否可操作）
  // 服务端真分页：linksPage（默认 1）/ linksPageSize（默认 20，最大 100），参数统一夹取，
  // 避免 ?linksPageSize=abc 之类把 NaN 绑进 D1 导致 500。
  // 注意：这里的 LIMIT/OFFSET 只影响详情展示；权限判定与删除校验里的 COUNT(*) 必须保持全量。
  const linksPage = parseIntClamped(c.req.query('linksPage'), 1, 1, 1_000);
  const linksPageSize = parseIntClamped(c.req.query('linksPageSize'), 20, 1, 100);
  const linksOffset = (linksPage - 1) * linksPageSize;
  const canViewGroupLinks = isSuperAdmin || permissions['link.view.group'] === true;
  const linkTotalRow = await c.env.DB.prepare(
    canViewGroupLinks
      ? 'SELECT COUNT(*) as total FROM short_links WHERE group_id = ?'
      : 'SELECT COUNT(*) as total FROM short_links WHERE group_id = ? AND created_by = ?'
  )
    .bind(...(canViewGroupLinks ? [groupId] : [groupId, currentUser.user_id]))
    .first<{ total: number }>();
  const linksTotal = linkTotalRow?.total || 0;

  // 没有「查看组内短链」权限时只能看到自己创建的：这条过滤必须下推到 SQL，
  // 否则会「先取一页再在内存里过滤」，导致实际返回条数少于 pageSize、页数与 links_total 对不上。
  const linksScopeFilter = canViewGroupLinks ? '' : ' AND sl.created_by = ?';

  const links = await c.env.DB.prepare(
    `SELECT sl.id, sl.short_code, sl.target_url, sl.name, sl.custom_alias, sl.status,
      sl.redirect_type, sl.created_by, sl.group_id, sl.domain_id, sl.expires_at,
      sl.click_count, sl.created_at, sl.updated_at, sl.review_status, sl.review_note,
      sl.review_group_id, d.domain as domain_name,
      u.name as creator_name, u.email as creator_email
     FROM short_links sl
     LEFT JOIN domains d ON sl.domain_id = d.id
     LEFT JOIN users u ON sl.created_by = u.id
     WHERE sl.group_id = ?${linksScopeFilter}
     ORDER BY sl.created_at DESC, sl.id DESC
     LIMIT ${linksPageSize} OFFSET ${linksOffset}`
  ).bind(...(canViewGroupLinks ? [groupId] : [groupId, currentUser.user_id])).all<{ created_by: number }>();

  // 子组：父组级（成员或管理员）都可查看全部子组
  const subGroups = await c.env.DB.prepare(
    'SELECT id, name, description FROM project_groups WHERE parent_id = ?'
  ).bind(groupId).all();

  // 成员 IP / 生效权限属于敏感信息：必须同时是「该组（含父组继承）的管理员」且具备
  // 「配置成员权限」权限才可见，仅有权限覆盖项的普通成员拿不到他人的登录 IP 与权限明细
  const canViewMemberDetail =
    isSuperAdmin || (canManage && permissions['group.member.permission'] === true);

  return jsonResponse({
    group,
    members: members.results.map((member) => ({
      ...member,
      last_login_ip: canViewMemberDetail ? member.last_login_ip : null,
      last_login_at: canViewMemberDetail ? member.last_login_at : null,
      permissions_override: canViewMemberDetail ? parsePermissionJson(member.permissions_override) : {},
      permissions: canViewMemberDetail ? memberPermissions[member.id] || {} : {},
      permission_role: canViewMemberDetail
        ? memberPermissionRole[member.id] ?? member.group_role
        : member.group_role,
    })),
    domains: domains.results,
    links: links.results.map((row) => {
      const own = row.created_by === currentUser.user_id;
      const canEditAny = isSuperAdmin || permissions['link.update.any'] === true;
      const canEditOwn = isSuperAdmin || permissions['link.update.own'] === true;
      const canDeleteAny = isSuperAdmin || permissions['link.delete.any'] === true;
      const canDeleteOwn = isSuperAdmin || permissions['link.delete.own'] === true;
      return {
        ...row,
        can_manage: canEditAny || (own && canEditOwn),
        can_edit: canEditAny || (own && canEditOwn),
        can_delete: canDeleteAny || (own && canDeleteOwn),
      };
    }),
    // 组内短链分页元信息：总数按全量 COUNT(*) 统计，truncated 表示当前页之后还有剩余
    links_total: linksTotal,
    links_page: linksPage,
    links_page_size: linksPageSize,
    links_truncated: linksTotal > linksPage * linksPageSize,
    subGroups: subGroups.results,
    can_manage: canManage,
    // 是否可查看成员 IP / 权限明细（前端据此隐藏敏感信息）
    can_view_member_detail: canViewMemberDetail,
    // 是否该组的「直接」管理员（用于前端区分同级管理员：同级之间不能互相改身份/权限/移除）
    is_direct_admin: !isSuperAdmin && (await isDirectGroupAdminOf(c.env.DB, currentUser.user_id, groupId)),
    permissions,
    is_super_admin: isSuperAdmin,
  });
});

// ========== 项目组可用短链域名（创建短链时选择用） ==========
groups.get('/:id/available-domains', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');

  const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  // 可见性：超管 / 本组成员 / 祖先组成员（父组可见子组）
  if (currentUser.role !== 'super_admin') {
    const isMember = await c.env.DB.prepare(
      'SELECT id FROM user_group_relations WHERE user_id = ? AND group_id = ?'
    ).bind(currentUser.user_id, groupId).first();
    if (!isMember && !(await isGroupVisibleToUser(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足' }, 403);
    }
  }

  const domains = await c.env.DB.prepare(
    `SELECT d.id, d.domain, d.is_default_short_link
     FROM domains d
     JOIN group_domain_relations gdr ON d.id = gdr.domain_id
     WHERE gdr.group_id = ? AND d.type IN ('short_link', 'both') AND d.status = 'active'
     ORDER BY d.is_default_short_link DESC, d.id ASC`
  ).bind(groupId).all();

  return jsonResponse({ domains: domains.results });
});

// ========== 可绑定到该组的域名（超管：全部短链域名；组管理员：自己管理范围内已绑定的域名） ==========
groups.get('/:id/bindable-domains', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足，只有项目组管理员可以绑定域名' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.domain.manage'))) {
      return jsonResponse({ error: '你没有管理组域名的权限' }, 403);
    }
  }

  // 已绑定到该组的域名不再返回
  const notBoundHere = 'd.id NOT IN (SELECT domain_id FROM group_domain_relations WHERE group_id = ?)';

  if (isSuperAdmin) {
    const rows = await c.env.DB.prepare(
      `SELECT d.id, d.domain, d.status FROM domains d
       WHERE d.type IN ('short_link', 'both') AND ${notBoundHere}
       ORDER BY CASE WHEN d.status = 'active' THEN 0 ELSE 1 END, d.domain ASC`,
    ).bind(groupId).all();

    return jsonResponse({ domains: rows.results });
  }

  // 组管理员只能复用「自己管理范围内已经绑定过」的域名（父组已有的域名）
  const allowedIds = await getManageableDomainIds(c.env.DB, currentUser.user_id);
  if (allowedIds.length === 0) {
    return jsonResponse({ domains: [] });
  }

  const rows: { id: number; domain: string; status: string }[] = [];
  // 分块绑定：管理范围内域名较多时，单条语句的绑定参数会超过 D1 上限
  for (const chunk of chunkArray(allowedIds)) {
    const placeholders = chunk.map(() => '?').join(',');
    const result = await c.env.DB.prepare(
      `SELECT d.id, d.domain, d.status FROM domains d
       WHERE d.id IN (${placeholders}) AND d.type IN ('short_link', 'both') AND d.status = 'active'
         AND ${notBoundHere}
       ORDER BY d.domain ASC`,
    ).bind(...chunk, groupId).all<{ id: number; domain: string; status: string }>();
    rows.push(...result.results);
  }
  rows.sort((a, b) => a.domain.localeCompare(b.domain));

  return jsonResponse({ domains: rows });
});

// ========== 创建项目组（超级管理员可建顶级组，项目组管理员仅可在自己管理的组下建子组） ==========
groups.post('/', async (c) => {
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';
  const body = await c.req.json<{
    name: string;
    description?: string;
    parent_id?: number;
  }>();

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) {
    return jsonResponse({ error: '请填写项目组名称' }, 400);
  }
  if (name.length > 100) {
    return jsonResponse({ error: '项目组名称最长 100 个字符' }, 400);
  }
  if (body.parent_id !== undefined && (!Number.isInteger(body.parent_id) || body.parent_id <= 0)) {
    return jsonResponse({ error: '父项目组 ID 不正确' }, 400);
  }

  if (body.parent_id) {
    const parent = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(body.parent_id).first();
    if (!parent) {
      return jsonResponse({ error: '父项目组不存在' }, 400);
    }
  }

  // 非超管只能在「自己担任管理员的组」下创建子组，避免越权建组
  if (!isSuperAdmin) {
    if (!body.parent_id) {
      return jsonResponse({ error: '只有超级管理员可以创建顶级项目组' }, 403);
    }
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, body.parent_id))) {
      return jsonResponse({ error: '只能在自己管理的项目组下创建子组' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, body.parent_id, 'group.create_child'))) {
      return jsonResponse({ error: '你没有在该项目组下创建子组的权限' }, 403);
    }
  }

  const description = typeof body.description === 'string' ? body.description.trim() : null;
  const result = await c.env.DB.prepare(
    'INSERT INTO project_groups (name, description, parent_id, created_by) VALUES (?, ?, ?, ?)'
  ).bind(name, description || null, body.parent_id || null, currentUser.user_id).run();

  const groupId = result.meta.last_row_id;

  await logAudit(c.env.DB, currentUser.user_id, 'create_group', c.req.raw, 'group', groupId as number, JSON.stringify(body));

  return jsonResponse({ success: true, id: groupId }, 201);
});

// ========== 更新项目组信息（超级管理员，或该组的管理员，含父组管理员） ==========
groups.put('/:id', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';
  const body = await c.req.json<{ name?: string; description?: string }>();

  const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  if (!isSuperAdmin && !(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
    return jsonResponse({ error: '只能修改自己管理的项目组' }, 403);
  }

  const name = body.name === undefined ? undefined : String(body.name).trim();
  if (name !== undefined && !name) {
    return jsonResponse({ error: '请填写项目组名称' }, 400);
  }
  if (name !== undefined && name.length > 100) {
    return jsonResponse({ error: '项目组名称最长 100 个字符' }, 400);
  }
  if (body.description !== undefined && body.description !== null && typeof body.description !== 'string') {
    return jsonResponse({ error: '项目组描述格式不正确' }, 400);
  }

  const updates: string[] = [];
  const params: (string | number | null)[] = [];

  if (name !== undefined) { updates.push('name = ?'); params.push(name); }
  if (body.description !== undefined) {
    updates.push('description = ?');
    params.push(body.description ? body.description.trim() || null : null);
  }

  if (updates.length === 0) {
    return jsonResponse({ error: '没有需要更新的字段' }, 400);
  }

  updates.push('updated_at = ?');
  params.push(Math.floor(Date.now() / 1000), groupId);

  await c.env.DB.prepare(`UPDATE project_groups SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();

  await logAudit(c.env.DB, currentUser.user_id, 'update_group', c.req.raw, 'group', groupId, JSON.stringify(body));

  return jsonResponse({ success: true });
});

// ========== 删除项目组（超级管理员；组管理员可删除自己管理组下的子组） ==========
groups.delete('/:id', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  const group = await c.env.DB.prepare('SELECT id, name, parent_id FROM project_groups WHERE id = ?')
    .bind(groupId)
    .first<{ id: number; name: string; parent_id: number | null }>();
  if (!group) return jsonResponse({ error: '项目组不存在' }, 404);

  if (!isSuperAdmin) {
    // 组管理员：只能删除「自己管理组的严格下级组」，且需要该组内具备删除子组权限
    const directManaged = await getManagedGroupIds(c.env.DB, currentUser.user_id);
    if (directManaged.includes(groupId)) {
      return jsonResponse({ error: '不能删除自己直接管理的项目组，请联系超级管理员' }, 403);
    }
    const scopeIds = await getManagedScopeIds(c.env.DB, currentUser.user_id);
    if (!scopeIds.includes(groupId)) {
      return jsonResponse({ error: '只能删除自己管理的项目组下的子组' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.delete'))) {
      return jsonResponse({ error: '没有删除子组的权限' }, 403);
    }
  }

  const subGroups = await c.env.DB.prepare('SELECT COUNT(*) as count FROM project_groups WHERE parent_id = ?').bind(groupId).first<{ count: number }>();
  if (subGroups && subGroups.count > 0) {
    return jsonResponse({ error: '请先删除子项目组' }, 400);
  }

  const linkCount = await c.env.DB.prepare('SELECT COUNT(*) as count FROM short_links WHERE group_id = ?')
    .bind(groupId)
    .first<{ count: number }>();
  if (linkCount && linkCount.count > 0) {
    return jsonResponse({ error: `组内还有 ${linkCount.count} 条短链，请先转移或删除后再删除项目组` }, 400);
  }

  await c.env.DB.prepare('DELETE FROM project_groups WHERE id = ?').bind(groupId).run();

  await logAudit(c.env.DB, currentUser.user_id, 'delete_group', c.req.raw, 'group', groupId, group.name);

  return jsonResponse({ success: true });
});

// ========== 可添加成员候选列表（超级管理员或项目组管理员） ==========
groups.get('/:id/member-candidates', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');

  const isSuperAdmin = currentUser.role === 'super_admin';
  if (!isSuperAdmin && !(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
    return jsonResponse({ error: '权限不足' }, 403);
  }

  const keyword = (c.req.query('search') || '').trim();

  // 项目组管理员不允许浏览全站用户：必须输入对方完整邮箱做精确匹配，且最多返回这一条。
  // 这样既能完成「把某人加进组」，又杜绝枚举/浏览全部用户的越权行为。
  if (!isSuperAdmin) {
    if (!keyword || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(keyword)) {
      return jsonResponse({ users: [], exact_email_required: true });
    }

    const row = await c.env.DB.prepare(
      `SELECT u.id, u.name, u.email FROM users u
       WHERE u.status = 'active'
         AND u.email = ? COLLATE NOCASE
         AND u.id NOT IN (SELECT user_id FROM user_group_relations WHERE group_id = ?)
       LIMIT 1`
    ).bind(keyword, groupId).first<{ id: number; name: string; email: string }>();

    return jsonResponse({ users: row ? [row] : [], exact_email_required: true });
  }

  const like = `%${keyword}%`;

  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.name, u.email FROM users u
     WHERE u.status = 'active'
       AND u.id NOT IN (SELECT user_id FROM user_group_relations WHERE group_id = ?)
       AND (? = '' OR u.name LIKE ? OR u.email LIKE ?)
     ORDER BY u.name ASC
     LIMIT 50`
  ).bind(groupId, keyword, like, like).all<{ id: number; name: string; email: string }>();

  return jsonResponse({ users: rows.results });
});

// ========== 添加成员（超级管理员，或该项目组/其父组的管理员） ==========
groups.post('/:id/members', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');
  const body = await c.req.json<{ user_id: number; role?: 'admin' | 'member' }>();

  const isSuperAdmin = currentUser.role === 'super_admin';
  const isGroupAdmin = isSuperAdmin ? false : await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId);
  if (!isSuperAdmin && !isGroupAdmin) {
    return jsonResponse({ error: '权限不足，只有超级管理员或项目组管理员可以添加成员' }, 403);
  }
  if (!isSuperAdmin && !(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.member.add'))) {
    return jsonResponse({ error: '你没有添加成员的权限' }, 403);
  }

  if (!body.user_id) {
    return jsonResponse({ error: '请指定用户' }, 400);
  }

  // 不能把自己加入项目组：
  // 一方面「自己给自己发授权」本身就是提权路径，另一方面自建关系会改变同级管理员判定
  // （isDirectGroupAdminOf），让权限链上的收紧项在子组里失效。
  if (body.user_id === currentUser.user_id) {
    return jsonResponse({ error: '不能把自己加入项目组' }, 400);
  }

  const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  // 只允许加入启用状态的账号，禁用账号不能获得新的组成员身份
  const user = await c.env.DB.prepare('SELECT id, status FROM users WHERE id = ?')
    .bind(body.user_id)
    .first<{ id: number; status: string }>();
  if (!user) {
    return jsonResponse({ error: '用户不存在' }, 404);
  }
  if (user.status === 'disabled') {
    return jsonResponse({ error: '该账号已被禁用，不能加入项目组' }, 400);
  }

  // 组管理员默认只能添加普通成员；拥有「设置成员身份」权限时可以直接添加子组管理员。
  // 与自己直接管理的组平级时不能任命管理员（否则同级管理员互相任命后，谁也无法再移除对方，
  // 只能等超级管理员收尾），这条规则与成员创建接口（members.ts）保持一致。
  const canGrantAdmin =
    isSuperAdmin || (await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.member.role'));
  if (body.role === 'admin' && !canGrantAdmin) {
    return jsonResponse({ error: '你没有设置组管理员的权限' }, 403);
  }
  if (body.role === 'admin' && !isSuperAdmin) {
    const managed = await getManagedGroupIds(c.env.DB, currentUser.user_id);
    if (managed.includes(groupId)) {
      return jsonResponse({ error: '同级组内只能添加普通成员，组管理员请在子组内设置' }, 403);
    }
  }
  const role: 'admin' | 'member' = body.role === 'admin' ? 'admin' : 'member';

  try {
    await c.env.DB.prepare(
      'INSERT INTO user_group_relations (user_id, group_id, role) VALUES (?, ?, ?)'
    ).bind(body.user_id, groupId, role).run();
  } catch {
    return jsonResponse({ error: '用户已在项目组中' }, 400);
  }

  await logAudit(c.env.DB, currentUser.user_id, 'add_group_member', c.req.raw, 'group', groupId, JSON.stringify(body));

  return jsonResponse({ success: true });
});

// ========== 修改成员组内身份（仅超级管理员） ==========
groups.put('/:id/members/:userId', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  const userId = parseInt(c.req.param('userId'));
  if (!Number.isFinite(groupId) || !Number.isFinite(userId)) {
    return jsonResponse({ error: '无效的 ID' }, 400);
  }

  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足，只有超级管理员或项目组管理员可以调整成员身份' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.member.role'))) {
      return jsonResponse({ error: '你没有设置成员身份的权限' }, 403);
    }
    if (userId === currentUser.user_id) {
      return jsonResponse({ error: '不能修改自己的组内身份' }, 400);
    }
  }

  const body = await c.req.json<{ role?: 'admin' | 'member' }>();
  if (body.role !== 'admin' && body.role !== 'member') {
    return jsonResponse({ error: '身份只能是 admin 或 member' }, 400);
  }

  const target = await c.env.DB.prepare(
    'SELECT role FROM user_group_relations WHERE user_id = ? AND group_id = ?'
  ).bind(userId, groupId).first<{ role: string }>();
  if (!target) {
    return jsonResponse({ error: '该用户不在项目组中' }, 404);
  }

  // 同级组管理员之间不能互相调整身份（升/降都不行），需由上级管理员或超级管理员处理
  if (!isSuperAdmin && target.role === 'admin') {
    if (await isDirectGroupAdminOf(c.env.DB, currentUser.user_id, groupId)) {
      return jsonResponse({ error: '同级组管理员的身份需要由上级管理员或超级管理员调整' }, 403);
    }
  }

  if (target.role === body.role) {
    return jsonResponse({ success: true });
  }

  await c.env.DB.prepare(
    'UPDATE user_group_relations SET role = ? WHERE user_id = ? AND group_id = ?'
  ).bind(body.role, userId, groupId).run();

  await logAudit(
    c.env.DB,
    currentUser.user_id,
    'update_group_member_role',
    c.req.raw,
    'group',
    groupId,
    JSON.stringify({ user_id: userId, from: target.role, to: body.role }),
  );

  return jsonResponse({ success: true });
});

// ========== 移除成员（超级管理员或该项目组管理员） ==========
groups.delete('/:id/members/:userId', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  const userId = parseInt(c.req.param('userId'));
  if (!Number.isFinite(groupId) || !Number.isFinite(userId)) {
    return jsonResponse({ error: '无效的 ID' }, 400);
  }
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';
  const isGroupAdmin = isSuperAdmin ? false : await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId);

  if (!isSuperAdmin && !isGroupAdmin) {
    return jsonResponse({ error: '权限不足' }, 403);
  }
  if (!isSuperAdmin && !(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.member.remove'))) {
    return jsonResponse({ error: '你没有移除成员的权限' }, 403);
  }

  // 组管理员不能移除自己（避免误操作丢管理权）；超级管理员可以把自己移出组
  if (userId === currentUser.user_id && !isSuperAdmin) {
    return jsonResponse({ error: '不能移除自己，请联系上级管理员或超级管理员' }, 400);
  }

  const target = await c.env.DB.prepare(
    'SELECT role FROM user_group_relations WHERE user_id = ? AND group_id = ?'
  ).bind(userId, groupId).first<{ role: string }>();
  if (!target) {
    return jsonResponse({ error: '该用户不在项目组中' }, 404);
  }

  // 同级组管理员不能移除其他管理员（避免互相踢人），上级（父组）管理员可以移除子组管理员
  if (!isSuperAdmin && target.role === 'admin') {
    if (await isDirectGroupAdminOf(c.env.DB, currentUser.user_id, groupId)) {
      return jsonResponse({ error: '同级组管理员需由上级管理员或超级管理员移除' }, 403);
    }
  }

  await c.env.DB.prepare('DELETE FROM user_group_relations WHERE user_id = ? AND group_id = ?').bind(userId, groupId).run();

  await logAudit(c.env.DB, currentUser.user_id, 'remove_group_member', c.req.raw, 'group', groupId, JSON.stringify({ user_id: userId }));

  return jsonResponse({ success: true });
});

// ========== 绑定域名到项目组（超管任意；组管理员仅限自己管理范围内已有的域名） ==========
groups.post('/:id/domains', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  if (!Number.isFinite(groupId)) return jsonResponse({ error: '无效的项目组 ID' }, 400);
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';
  const body = await c.req.json<{ domain_id: number }>();

  if (!body.domain_id) {
    return jsonResponse({ error: '请指定域名' }, 400);
  }

  const group = await c.env.DB.prepare('SELECT id FROM project_groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: '项目组不存在' }, 404);
  }

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足，只有项目组管理员可以绑定域名' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.domain.manage'))) {
      return jsonResponse({ error: '你没有管理组域名的权限' }, 403);
    }
    // 只能复用自己管理范围内已绑定的域名，不能凭空绑定全站域名
    const allowedIds = await getManageableDomainIds(c.env.DB, currentUser.user_id);
    if (!allowedIds.includes(body.domain_id)) {
      return jsonResponse({ error: '只能为子组添加自己管理范围内已绑定的域名' }, 403);
    }
  }

  const domain = await c.env.DB.prepare(
    "SELECT id FROM domains WHERE id = ? AND type IN ('short_link', 'both') AND status = 'active'"
  ).bind(body.domain_id).first<{ id: number }>();
  if (!domain) {
    return jsonResponse({ error: '域名不存在、类型不匹配或尚未验证通过' }, 404);
  }

  try {
    await c.env.DB.prepare(
      'INSERT INTO group_domain_relations (group_id, domain_id) VALUES (?, ?)'
    ).bind(groupId, body.domain_id).run();
  } catch {
    return jsonResponse({ error: '域名已绑定到该项目组' }, 400);
  }

  await logAudit(c.env.DB, currentUser.user_id, 'bind_group_domain', c.req.raw, 'group', groupId, JSON.stringify(body));

  return jsonResponse({ success: true });
});

// ========== 解绑域名（超管任意；组管理员仅可解绑非继承自父组的域名） ==========
groups.delete('/:id/domains/:domainId', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  const domainId = parseInt(c.req.param('domainId'));
  if (!Number.isFinite(groupId) || !Number.isFinite(domainId)) {
    return jsonResponse({ error: '无效的 ID' }, 400);
  }
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足，只有项目组管理员可以解绑域名' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.domain.manage'))) {
      return jsonResponse({ error: '你没有管理组域名的权限' }, 403);
    }
    // 继承自父组的域名由父组统一管理，子组管理员不能直接移除
    if (await isDomainBoundToAncestor(c.env.DB, groupId, domainId)) {
      return jsonResponse({ error: '该域名继承自父组，请在父组解除绑定' }, 403);
    }
  }

  await c.env.DB.prepare('DELETE FROM group_domain_relations WHERE group_id = ? AND domain_id = ?').bind(groupId, domainId).run();

  await logAudit(c.env.DB, currentUser.user_id, 'unbind_group_domain', c.req.raw, 'group', groupId, JSON.stringify({ domain_id: domainId }));

  return jsonResponse({ success: true });
});

// ========== 成员资料概览（超级管理员，或该项目组管理员） ==========
groups.get('/:id/members/:userId/overview', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  const userId = parseInt(c.req.param('userId'));
  if (!Number.isFinite(groupId) || !Number.isFinite(userId)) {
    return jsonResponse({ error: '无效的 ID' }, 400);
  }
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足' }, 403);
    }
    // 成员资料包含最后登录 IP 等敏感信息，仅对具备「配置成员权限」的管理员开放
    const allowed = await hasGroupPermission(
      c.env.DB,
      currentUser.user_id,
      groupId,
      'group.member.permission',
    );
    if (!allowed) {
      return jsonResponse({ error: '你没有查看成员资料的权限' }, 403);
    }
  }

  const member = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.status, u.last_login_ip, u.last_login_at, u.created_at,
      ugr.role as group_role, ugr.created_at as joined_at
     FROM user_group_relations ugr
     JOIN users u ON ugr.user_id = u.id
     WHERE ugr.group_id = ? AND ugr.user_id = ?`
  ).bind(groupId, userId).first();

  if (!member) {
    return jsonResponse({ error: '该用户不在项目组中' }, 404);
  }

  // 可见范围：超管为全部组，组管理员为自己管理的组及子组。
  // 管理范围为空时不能再拼 `IN ()`（SQL 语法错误 → 500），直接返回空结果。
  const scopeIds = isSuperAdmin ? null : await getManagedScopeIds(c.env.DB, currentUser.user_id);
  if (scopeIds && scopeIds.length === 0) {
    return jsonResponse({
      user: { ...(member as Record<string, unknown>), last_login_location: null },
      groups: [],
      link_summary: { total: 0, active: 0, clicks: 0 },
      links: [],
      scope_group_ids: [],
    });
  }
  const scopeIdsSafe = scopeIds ?? [];

  type GroupRowOfMember = { id: number; name: string; parent_id: number | null; group_role: string; joined_at: number };
  const groups: { results: GroupRowOfMember[] } = { results: [] };
  // 分块绑定：管理范围内组数量大时，单条语句的绑定参数会超过 D1 上限
  for (const chunk of isSuperAdmin ? [[]] : chunkArray(scopeIdsSafe)) {
    const scopeFilter = chunk.length > 0 ? ` AND pg.id IN (${chunk.map(() => '?').join(',')})` : '';
    const rows = await c.env.DB.prepare(
      `SELECT pg.id, pg.name, pg.parent_id, ugr.role as group_role, ugr.created_at as joined_at
       FROM user_group_relations ugr
       JOIN project_groups pg ON ugr.group_id = pg.id
       WHERE ugr.user_id = ?${scopeFilter}
       ORDER BY pg.id ASC`
    ).bind(userId, ...chunk).all<GroupRowOfMember>();
    groups.results.push(...rows.results);
  }
  groups.results.sort((a, b) => a.id - b.id);

  // 组路径
  const allGroups = await c.env.DB.prepare('SELECT id, name, parent_id FROM project_groups').all<{
    id: number;
    name: string;
    parent_id: number | null;
  }>();
  const groupMap = new Map(allGroups.results.map((g) => [g.id, g]));
  // 组路径：迭代向上收集祖先，visited 集合保护循环父子链（A→B→A），路径长度只由数据决定。
  // 不再用 depth > 20 硬截断——旧实现对第 21 层以上的祖先静默返回 ''，深层组的路径展示会丢层级。
  // 组已被删除（parent_id 指向不存在的行）时与旧实现一致：只展示到断开处为止。
  const pathOf = (id: number): string => {
    const names: string[] = [];
    const visited = new Set<number>();
    let current: number | null = id;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const row = groupMap.get(current);
      if (!row) break;
      names.unshift(row.name);
      current = row.parent_id ?? null;
    }
    return names.join(' / ');
  };

  type LinkRowOfMember = {
    id: number;
    short_code: string;
    target_url: string;
    name: string;
    status: string;
    click_count: number;
    created_at: number;
    group_id: number;
    domain_name: string | null;
    group_name: string;
  };
  let summaryTotal = 0;
  let summaryActive = 0;
  let summaryClicks = 0;
  let linkRows: LinkRowOfMember[] = [];

  // 与上面的组列表一致按块查询，避免大范围下绑定参数超限
  for (const chunk of isSuperAdmin ? [[]] : chunkArray(scopeIdsSafe)) {
    const scopeFilter = chunk.length > 0 ? ` AND pg.id IN (${chunk.map(() => '?').join(',')})` : '';

    const summary = await c.env.DB.prepare(
      `SELECT COUNT(*) as total,
        SUM(CASE WHEN sl.status = 'active' THEN 1 ELSE 0 END) as active,
        SUM(sl.click_count) as clicks
       FROM short_links sl
       JOIN project_groups pg ON sl.group_id = pg.id
       WHERE sl.created_by = ?${scopeFilter}`
    ).bind(userId, ...chunk).first<{ total: number; active: number; clicks: number }>();
    summaryTotal += summary?.total || 0;
    summaryActive += summary?.active || 0;
    summaryClicks += summary?.clicks || 0;

    const links = await c.env.DB.prepare(
      `SELECT sl.id, sl.short_code, sl.target_url, sl.name, sl.status, sl.click_count, sl.created_at,
        sl.group_id, d.domain as domain_name, pg.name as group_name
       FROM short_links sl
       JOIN project_groups pg ON sl.group_id = pg.id
       LEFT JOIN domains d ON sl.domain_id = d.id
       WHERE sl.created_by = ?${scopeFilter}
       ORDER BY sl.created_at DESC LIMIT 10`
    ).bind(userId, ...chunk).all<LinkRowOfMember>();
    linkRows.push(...links.results);
  }
  linkRows = linkRows.sort((a, b) => b.created_at - a.created_at).slice(0, 10);

  // 最后登录 IP 的归属地（取该用户该 IP 最近一条带归属地的审计记录）
  const lastLoginIp = (member as unknown as { last_login_ip?: string | null }).last_login_ip;
  let lastLoginLocation: string | null = null;
  if (lastLoginIp) {
    try {
      const row = await c.env.DB.prepare(
        `SELECT location FROM audit_logs WHERE user_id = ? AND ip = ? AND location IS NOT NULL
         ORDER BY timestamp DESC, id DESC LIMIT 1`,
      )
        .bind(userId, lastLoginIp)
        .first<{ location: string }>();
      lastLoginLocation = row?.location ?? null;
    } catch {
      // 迁移 0008 未执行时无归属地
    }
  }

  return jsonResponse({
    user: { ...(member as Record<string, unknown>), last_login_location: lastLoginLocation },
    groups: groups.results.map((row) => ({ ...row, path: pathOf(row.id) || row.name })),
    link_summary: {
      total: summaryTotal,
      active: summaryActive,
      clicks: summaryClicks,
    },
    links: linkRows,
    scope_group_ids: scopeIds,
  });
});

// ========== 配置成员在该组的权限（超级管理员，或具备 group.member.permission 的组管理员） ==========
groups.put('/:id/members/:userId/permissions', async (c) => {
  const groupId = parseInt(c.req.param('id'));
  const userId = parseInt(c.req.param('userId'));
  if (!Number.isFinite(groupId) || !Number.isFinite(userId)) {
    return jsonResponse({ error: '无效的 ID' }, 400);
  }
  const currentUser = c.get('user');
  const isSuperAdmin = currentUser.role === 'super_admin';

  if (!isSuperAdmin) {
    if (!(await isGroupAdminOf(c.env.DB, currentUser.user_id, groupId))) {
      return jsonResponse({ error: '权限不足' }, 403);
    }
    if (!(await hasGroupPermission(c.env.DB, currentUser.user_id, groupId, 'group.member.permission'))) {
      return jsonResponse({ error: '你没有配置成员权限的权限' }, 403);
    }
    if (userId === currentUser.user_id) {
      return jsonResponse({ error: '不能修改自己的权限' }, 400);
    }
  }

  const body = await c.req.json<{ permissions?: Record<string, boolean> }>();
  const incoming = body.permissions || {};

  const target = await c.env.DB.prepare(
    'SELECT role, permissions FROM user_group_relations WHERE user_id = ? AND group_id = ?'
  ).bind(userId, groupId).first<{ role: string; permissions: string | null }>();
  if (!target) {
    return jsonResponse({ error: '该用户不在项目组中' }, 404);
  }

  // 同级组管理员之间不能互相修改权限（上级管理员与超管可以）
  if (!isSuperAdmin && target.role === 'admin') {
    if (await isDirectGroupAdminOf(c.env.DB, currentUser.user_id, groupId)) {
      return jsonResponse({ error: '同级组管理员的权限需要由上级管理员或超级管理员调整' }, 403);
    }
  }

  // 逐键比对操作者在本组的有效权限：不能授出自己没有的权限，
  // 否则被上级收紧某项权限的管理员只要给他人（或代理账号）开同一项权限，
  // 就能绕过收紧（例如让代理去审核自己创建的短链）。
  const operatorPerms = isSuperAdmin
    ? buildPermissionMap(GROUP_PERMISSION_KEYS, GROUP_PERMISSION_KEYS, {})
    : await getGroupPermissions(c.env.DB, currentUser.user_id, groupId);

  const requested: Record<string, boolean> = {};
  const deniedKeys: string[] = [];
  for (const key of GROUP_PERMISSION_KEYS) {
    if (incoming[key] === undefined) continue;
    const value = incoming[key] === true;
    if (value && operatorPerms[key] !== true) deniedKeys.push(key);
    requested[key] = value;
  }
  if (deniedKeys.length > 0) {
    return jsonResponse(
      { error: `不能授予自己没有的权限：${deniedKeys.join('、')}`, keys: deniedKeys },
      403,
    );
  }

  // 在既有覆盖项上合并：只提交部分键时不再静默清空其它已配置的开关
  const overrides: Record<string, boolean> = parsePermissionJson(target.permissions);
  for (const key of GROUP_PERMISSION_KEYS) {
    if (requested[key] !== undefined) overrides[key] = requested[key];
  }

  await c.env.DB.prepare(
    'UPDATE user_group_relations SET permissions = ?, permissions_updated_at = ? WHERE user_id = ? AND group_id = ?'
  ).bind(JSON.stringify(overrides), Math.floor(Date.now() / 1000), userId, groupId).run();

  await logAudit(
    c.env.DB,
    currentUser.user_id,
    'update_group_member_permissions',
    c.req.raw,
    'group',
    groupId,
    JSON.stringify({ user_id: userId, permissions: overrides }),
  );

  const effective = await getGroupPermissions(c.env.DB, userId, groupId);
  return jsonResponse({ success: true, permissions: overrides, effective });
});

export default groups;
