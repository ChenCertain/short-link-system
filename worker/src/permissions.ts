// 权限与审核归属计算
// 说明：系统只有两种全局角色（super_admin / user），
// 「项目组管理员」由 user_group_relations.role = 'admin' 表达，不再使用 project_admin 角色。

/** 用户作为管理员管理的项目组 id 列表（不含父组继承） */
export async function getManagedGroupIds(db: D1Database, userId: number): Promise<number[]> {
  const rows = await db
    .prepare("SELECT group_id FROM user_group_relations WHERE user_id = ? AND role = 'admin'")
    .bind(userId)
    .all<{ group_id: number }>();
  return rows.results.map((r) => r.group_id);
}

/** 用户是否属于该组 */
export async function isGroupMember(db: D1Database, userId: number, groupId: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM user_group_relations WHERE user_id = ? AND group_id = ?')
    .bind(userId, groupId)
    .first();
  return !!row;
}

/** 用户是否是该组的管理员（含父组管理员，父组管理员可管理子组） */
export async function isGroupAdminOf(db: D1Database, userId: number, groupId: number): Promise<boolean> {
  // 一次读出 parent 映射 + 带 visited 的链构建，再按链批量查一次管理员关系；
  // 不再有「第 20 层之后静默失权」的层级硬上限（见 buildGroupChain）。
  const parentOf = await loadParentMap(db);
  return userHasAdminInChain(db, userId, buildGroupChain(parentOf, groupId));
}

/**
 * 用户是否是该组的「直接」管理员（关系记录直接挂在当前组上）。
 * 用于区分「同级管理员」与「上级（父组）管理员」：
 * 同级管理员之间不能互相修改身份 / 权限 / 移出，必须由上级管理员或超级管理员处理。
 */
export async function isDirectGroupAdminOf(db: D1Database, userId: number, groupId: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM user_group_relations WHERE user_id = ? AND group_id = ? AND role = 'admin'")
    .bind(userId, groupId)
    .first();
  return !!row;
}

/** 把一组项目组 id 展开为「自身 + 所有后代组」 */
export async function expandGroupIdsWithDescendants(db: D1Database, rootIds: number[]): Promise<number[]> {
  if (rootIds.length === 0) return [];

  const all = await db
    .prepare('SELECT id, parent_id FROM project_groups')
    .all<{ id: number; parent_id: number | null }>();

  // 建一次「父 → 子」索引后做栈遍历，避免每轮全表扫描（原实现为 O(层数 × 全表)）
  const childrenOf = new Map<number, number[]>();
  for (const g of all.results) {
    if (g.parent_id === null) continue;
    const list = childrenOf.get(g.parent_id);
    if (list) list.push(g.id);
    else childrenOf.set(g.parent_id, [g.id]);
  }

  const result = new Set<number>(rootIds);
  const stack = [...rootIds];
  while (stack.length > 0) {
    const id = stack.pop() as number;
    for (const child of childrenOf.get(id) || []) {
      if (!result.has(child)) {
        result.add(child);
        stack.push(child);
      }
    }
  }
  return [...result];
}

/** 用户可见的项目组：自己加入的组 + 自己管理的组，均包含全部子组 */
export async function getVisibleGroupIds(db: D1Database, userId: number): Promise<number[]> {
  const rels = await db
    .prepare('SELECT group_id, role FROM user_group_relations WHERE user_id = ?')
    .bind(userId)
    .all<{ group_id: number; role: string }>();

  const roots = new Set<number>();
  for (const rel of rels.results) roots.add(rel.group_id);
  if (roots.size === 0) return [];

  return expandGroupIdsWithDescendants(db, [...roots]);
}

/** 用户管理范围内的项目组：担任管理员的组 + 全部子组 */
export async function getManagedScopeIds(db: D1Database, userId: number): Promise<number[]> {
  const managed = await getManagedGroupIds(db, userId);
  return expandGroupIdsWithDescendants(db, managed);
}

/** 用户管理范围内已经绑定的短链域名 id（父组已有的域名，子组管理员可继续授权给子组） */
export async function getManageableDomainIds(db: D1Database, userId: number): Promise<number[]> {
  const groupIds = await getManagedScopeIds(db, userId);
  if (groupIds.length === 0) return [];
  const domainIds = new Set<number>();
  // 分块绑定：组数量大时单条语句的绑定参数会超过 D1 上限（导致整个接口 500）
  for (const chunk of chunkArray(groupIds)) {
    const rows = await db
      .prepare(
        `SELECT DISTINCT domain_id FROM group_domain_relations
         WHERE group_id IN (${chunk.map(() => '?').join(',')})`,
      )
      .bind(...chunk)
      .all<{ domain_id: number }>();
    for (const row of rows.results) domainIds.add(row.domain_id);
  }
  return [...domainIds];
}

/** 读取项目组的父组 id */
export async function getParentId(db: D1Database, groupId: number): Promise<number | null> {
  const group = await db
    .prepare('SELECT parent_id FROM project_groups WHERE id = ?')
    .bind(groupId)
    .first<{ parent_id: number | null }>();
  return group?.parent_id ?? null;
}

/** 域名是否绑定在某个严格祖先组上（继承来的域名不应由子组管理员直接解绑） */
export async function isDomainBoundToAncestor(
  db: D1Database,
  groupId: number,
  domainId: number,
): Promise<boolean> {
  const parentOf = await loadParentMap(db);
  const parentId = parentOf.get(groupId) ?? null;
  if (parentId === null) return false;
  return isDomainBoundInChain(db, domainId, buildGroupChain(parentOf, parentId));
}

/**
 * 用户是否能查看某个项目组：超级管理员、该组成员，
 * 或任一祖先组的成员 / 管理员（父组可见子组）
 */
export async function isGroupVisibleToUser(db: D1Database, userId: number, groupId: number): Promise<boolean> {
  const parentOf = await loadParentMap(db);
  return userHasRelationInChain(db, userId, buildGroupChain(parentOf, groupId));
}

/** 组内是否存在「具备审核权限」的管理员（组管理员默认拥有 link.review，可被单独关闭） */
async function groupHasReviewer(db: D1Database, groupId: number): Promise<boolean> {
  const admins = await db
    .prepare("SELECT user_id FROM user_group_relations WHERE group_id = ? AND role = 'admin'")
    .bind(groupId)
    .all<{ user_id: number }>();
  for (const admin of admins.results) {
    if (await hasGroupPermission(db, admin.user_id, groupId, 'link.review')) return true;
  }
  return false;
}

/**
 * 计算短链的审核归属项目组：
 * 按 review_by 模式从所属组（或父组）向上找第一个「存在有审核权限管理员」的组；
 * 找不到则返回 null，表示由超级管理员审核。
 */
export async function resolveReviewGroupId(
  db: D1Database,
  groupId: number | null,
  mode: 'auto' | 'parent' = 'auto',
): Promise<number | null> {
  if (!groupId) return null;
  const parentOf = await loadParentMap(db);
  const start = mode === 'parent' ? parentOf.get(groupId) ?? null : groupId;
  if (start === null) return null;
  // 逐层判定「该层是否有具备审核权限的管理员」必须保留（要返回具体是哪一层），
  // 但链的终点只由数据决定，循环父子链由 visited 截断（见 buildGroupChain）。
  for (const current of buildGroupChain(parentOf, start)) {
    if (await groupHasReviewer(db, current)) return current;
  }
  return null;
}

/** 收集某个项目组的审核人邮箱（该组及祖先组中「具备审核权限」的管理员），去重 */
export async function getGroupReviewerEmails(db: D1Database, groupId: number): Promise<string[]> {
  const emails = new Set<string>();
  const parentOf = await loadParentMap(db);
  for (const current of buildGroupChain(parentOf, groupId)) {
    const admins = await db
      .prepare(
        `SELECT u.id, u.email FROM user_group_relations ugr
         JOIN users u ON ugr.user_id = u.id
         WHERE ugr.group_id = ? AND ugr.role = 'admin' AND u.status = 'active'`
      )
      .bind(current)
      .all<{ id: number; email: string }>();
    for (const admin of admins.results) {
      if (await hasGroupPermission(db, admin.id, current, 'link.review')) emails.add(admin.email);
    }
  }
  return [...emails];
}

/** 超级管理员邮箱列表 */
export async function getSuperAdminEmails(db: D1Database): Promise<string[]> {
  const rows = await db
    .prepare("SELECT email FROM users WHERE role = 'super_admin' AND status = 'active'")
    .all<{ email: string }>();
  return rows.results.map((r) => r.email);
}

// ==========================================================
// 细粒度权限
// 组内权限（scope = group）：作用域为「某个项目组」，成员 / 组管理员有不同默认值
// 全局权限（scope = global）：由超级管理员为单个用户在「用户管理」中配置
// ==========================================================

export type PermissionScope = 'group' | 'global';

export interface PermissionDef {
  key: string;
  label: string;
  description: string;
  scope: PermissionScope;
  category: string;
}

export const PERMISSION_DEFS: PermissionDef[] = [
  // ---- 短链 ----
  { key: 'link.create', label: '创建短链', description: '在组内创建短链', scope: 'group', category: '短链' },
  { key: 'link.view.group', label: '查看组内短链', description: '查看项目组内全部短链与详情', scope: 'group', category: '短链' },
  { key: 'link.view.data', label: '查看短链数据', description: '查看组内短链的点击趋势、来源、地区与访问明细（含访问者 IP）', scope: 'group', category: '短链' },
  { key: 'link.update.own', label: '编辑自己的短链', description: '编辑自己创建的短链', scope: 'group', category: '短链' },
  { key: 'link.delete.own', label: '删除自己的短链', description: '删除自己创建的短链', scope: 'group', category: '短链' },
  { key: 'link.update.any', label: '编辑组内任意短链', description: '编辑组内他人创建的短链', scope: 'group', category: '短链' },
  { key: 'link.delete.any', label: '删除组内任意短链', description: '删除组内他人创建的短链', scope: 'group', category: '短链' },
  { key: 'link.review', label: '审核组内短链', description: '通过 / 驳回组内待审核短链', scope: 'group', category: '短链' },
  // ---- 项目组管理 ----
  { key: 'group.create_child', label: '创建子组', description: '在该组下创建子项目组', scope: 'group', category: '项目组管理' },
  { key: 'group.delete', label: '删除子组', description: '删除自己管理组下的子项目组（组内需已清空）', scope: 'group', category: '项目组管理' },
  { key: 'group.domain.manage', label: '管理组域名', description: '为组绑定 / 解绑可用域名', scope: 'group', category: '项目组管理' },
  { key: 'group.member.add', label: '添加成员', description: '向组内添加成员', scope: 'group', category: '成员管理' },
  { key: 'group.member.remove', label: '移除成员', description: '将成员移出项目组', scope: 'group', category: '成员管理' },
  { key: 'group.member.role', label: '设置成员身份', description: '设置成员为组管理员（含子组管理员）', scope: 'group', category: '成员管理' },
  { key: 'group.member.permission', label: '配置成员权限', description: '为组内 / 子组成员单独开关权限', scope: 'group', category: '成员管理' },
  { key: 'group.user.create', label: '创建用户', description: '在组内 / 子组内创建新用户', scope: 'group', category: '成员管理' },
  // ---- 全局 ----
  { key: 'user.manage', label: '用户管理', description: '查看用户列表、用户详情与操作记录，配置全局权限', scope: 'global', category: '全局管理' },
  { key: 'audit.view', label: '操作审计', description: '查看全站操作审计日志', scope: 'global', category: '全局管理' },
];

export const GROUP_PERMISSION_KEYS: string[] = PERMISSION_DEFS.filter((p) => p.scope === 'group').map((p) => p.key);
export const GLOBAL_PERMISSION_KEYS: string[] = PERMISSION_DEFS.filter((p) => p.scope === 'global').map((p) => p.key);

/** 普通成员默认权限 */
export const MEMBER_DEFAULT_PERMISSIONS: string[] = [
  'link.create',
  'link.view.group',
  'link.update.own',
  'link.delete.own',
];
/** 组管理员默认拥有全部组内权限 */
export const ADMIN_DEFAULT_PERMISSIONS: string[] = GROUP_PERMISSION_KEYS;

/** 解析 JSON 权限字段，非法内容按空对象处理 */
export function parsePermissionJson(raw: string | null | undefined): Record<string, boolean> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** 默认值 + 覆盖项 → 完整权限表 */
export function buildPermissionMap(
  keys: string[],
  defaults: string[],
  overrides: Record<string, boolean>,
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const key of keys) {
    map[key] = overrides[key] !== undefined ? overrides[key] : defaults.includes(key);
  }
  return map;
}

// 祖链深度不再有硬上限：链的终点由 parent_id 为 NULL 决定（原实现为 MAX_CHAIN_DEPTH = 20，
// 超过 20 层的关系会被静默丢弃，等于深层组的继承权限无声失效）。

/** 数组分块，避免单条 SQL 的绑定参数超过 D1 上限 */
export function chunkArray<T>(items: T[], size = 80): T[][] {
  if (size <= 0) return [items];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

type GroupRelation = {
  user_id: number;
  group_id: number;
  role: 'admin' | 'member';
  permissions: string | null;
};

/** 一次读出全部组的父子关系，供链式计算复用 */
async function loadParentMap(db: D1Database): Promise<Map<number, number | null>> {
  const rows = await db
    .prepare('SELECT id, parent_id FROM project_groups')
    .all<{ id: number; parent_id: number | null }>();
  const parentOf = new Map<number, number | null>();
  for (const row of rows.results) parentOf.set(row.id, row.parent_id);
  return parentOf;
}

/**
 * 由组 id 向父组展开祖链（含自身），不再有层级硬上限。
 *
 * visited 集合同时解决循环父子链（A→B→A）：同一个组在链上只会出现一次，
 * 第二次遇到即停止。因此循环链既不会死循环，也不会让环内两组沿着环路
 * 反复「互相继承」——每个组只贡献一次自己的关系记录。
 */
function buildGroupChain(parentOf: Map<number, number | null>, groupId: number): number[] {
  const chain: number[] = [];
  const visited = new Set<number>();
  let current: number | null = groupId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    chain.push(current);
    current = parentOf.get(current) ?? null;
  }
  return chain;
}

/** 该用户在祖链上是否存在「管理员」关系（按链分块一次查询，不再逐层串行） */
async function userHasAdminInChain(db: D1Database, userId: number, chainIds: number[]): Promise<boolean> {
  for (const chunk of chunkArray(chainIds)) {
    const placeholders = chunk.map(() => '?').join(',');
    const row = await db
      .prepare(
        `SELECT id FROM user_group_relations
         WHERE user_id = ? AND role = 'admin' AND group_id IN (${placeholders})
         LIMIT 1`,
      )
      .bind(userId, ...chunk)
      .first();
    if (row) return true;
  }
  return false;
}

/** 该用户在祖链上是否存在任意成员关系（可见性判断用） */
async function userHasRelationInChain(db: D1Database, userId: number, chainIds: number[]): Promise<boolean> {
  for (const chunk of chunkArray(chainIds)) {
    const placeholders = chunk.map(() => '?').join(',');
    const row = await db
      .prepare(
        `SELECT id FROM user_group_relations
         WHERE user_id = ? AND group_id IN (${placeholders})
         LIMIT 1`,
      )
      .bind(userId, ...chunk)
      .first();
    if (row) return true;
  }
  return false;
}

/** 该域名是否绑定在祖链中的任一组上（域名解绑校验用） */
async function isDomainBoundInChain(db: D1Database, domainId: number, chainIds: number[]): Promise<boolean> {
  for (const chunk of chunkArray(chainIds)) {
    const placeholders = chunk.map(() => '?').join(',');
    const row = await db
      .prepare(
        `SELECT id FROM group_domain_relations
         WHERE domain_id = ? AND group_id IN (${placeholders})
         LIMIT 1`,
      )
      .bind(domainId, ...chunk)
      .first();
    if (row) return true;
  }
  return false;
}

/**
 * 读取指定组集合内的成员关联（迁移 0007 未执行、缺 permissions 列时降级为无覆盖项）。
 * 传入 userId 时只取该用户的关联，避免把大组的全部关系搬进内存。
 */
async function loadGroupRelations(
  db: D1Database,
  groupIds: number[],
  userId?: number,
): Promise<GroupRelation[]> {
  if (groupIds.length === 0) return [];
  const result: GroupRelation[] = [];
  for (const chunk of chunkArray(groupIds)) {
    const placeholders = chunk.map(() => '?').join(',');
    const userFilter = userId === undefined ? '' : ' AND user_id = ?';
    const params: number[] = userId === undefined ? [...chunk] : [...chunk, userId];
    try {
      const rows = await db
        .prepare(
          `SELECT user_id, group_id, role, permissions FROM user_group_relations
           WHERE group_id IN (${placeholders})${userFilter}`,
        )
        .bind(...params)
        .all<GroupRelation>();
      result.push(...rows.results);
    } catch {
      const rows = await db
        .prepare(
          `SELECT user_id, group_id, role FROM user_group_relations
           WHERE group_id IN (${placeholders})${userFilter}`,
        )
        .bind(...params)
        .all<{ user_id: number; group_id: number; role: 'admin' | 'member' }>();
      result.push(...rows.results.map((row) => ({ ...row, permissions: null })));
    }
  }
  return result;
}

/**
 * 合并一条祖链上的权限覆盖项。
 *
 * 关键规则：显式 false 具有否决权。
 * 任何一层被关闭的权限，都不能被更近的显式 true 或「管理员默认全开」重新打开——
 * 否则超级管理员在父组关系上收紧某项权限（如 link.review），该管理员只要在子组里
 * 存在一条空的成员关系（甚至自己把自己加进去），就能在子组内把权限重新拿到手。
 */
function mergeChainOverrides(chain: GroupRelation[]): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const relation of chain) {
    const parsed = parsePermissionJson(relation.permissions);
    for (const key of GROUP_PERMISSION_KEYS) {
      if (parsed[key] === false) merged[key] = false;
      else if (parsed[key] === true && merged[key] !== false) merged[key] = true;
    }
  }
  return merged;
}

/** 由「链上是否存在管理员关系」与合并后的覆盖项算出权限表 */
function resolvePermissionMap(chain: GroupRelation[]): Record<string, boolean> {
  const isAdmin = chain.some((relation) => relation.role === 'admin');
  const defaults = isAdmin ? ADMIN_DEFAULT_PERMISSIONS : MEMBER_DEFAULT_PERMISSIONS;
  return buildPermissionMap(GROUP_PERMISSION_KEYS, defaults, mergeChainOverrides(chain));
}

/**
 * 用户在指定项目组内的有效权限（含父组链继承）。
 * 单组 / 多组 / 批量成员三种查询都走同一套 resolvePermissionMap，
 * 保证前端展示、成员管理页与管理端校验看到的是同一份结果。
 */
export async function getGroupPermissions(
  db: D1Database,
  userId: number,
  groupId: number | null,
): Promise<Record<string, boolean>> {
  if (!groupId) return buildPermissionMap(GROUP_PERMISSION_KEYS, [], {});
  const byGroup = await getGroupPermissionsForGroups(db, userId, [groupId]);
  return byGroup[groupId] ?? buildPermissionMap(GROUP_PERMISSION_KEYS, [], {});
}

/**
 * 批量计算多个用户在指定项目组内的有效权限与生效身份（语义与 getGroupPermissions 完全一致）。
 * 组详情页需要为每个成员展示权限，逐成员调用会退化为「成员数 × 祖链层数」次串行查询，
 * 这里统一为「祖链并集 + 2 次查询」。
 */
export async function getGroupPermissionsForMembers(
  db: D1Database,
  userIds: number[],
  groupId: number | null,
): Promise<Record<number, { permissions: Record<string, boolean>; role: 'admin' | 'member' | null }>> {
  const result: Record<number, { permissions: Record<string, boolean>; role: 'admin' | 'member' | null }> = {};
  const uniqueIds = [...new Set(userIds)];
  if (!groupId || uniqueIds.length === 0) {
    for (const userId of uniqueIds) {
      result[userId] = { permissions: buildPermissionMap(GROUP_PERMISSION_KEYS, [], {}), role: null };
    }
    return result;
  }

  const parentOf = await loadParentMap(db);
  const chainIds = buildGroupChain(parentOf, groupId);
  const relations = await loadGroupRelations(db, chainIds);
  const byUser = new Map<number, GroupRelation[]>();
  for (const relation of relations) {
    const list = byUser.get(relation.user_id);
    if (list) list.push(relation);
    else byUser.set(relation.user_id, [relation]);
  }

  for (const userId of uniqueIds) {
    const userChain = byUser.get(userId) ?? [];
    if (userChain.length === 0) {
      result[userId] = { permissions: buildPermissionMap(GROUP_PERMISSION_KEYS, [], {}), role: null };
      continue;
    }
    result[userId] = {
      permissions: resolvePermissionMap(userChain),
      role: userChain.some((relation) => relation.role === 'admin') ? 'admin' : 'member',
    };
  }
  return result;
}

/**
 * 批量计算「一批组内每个成员在该组的生效身份」（沿父组链继承）。
 * 成员管理页按组渲染时用它替换「每组两次查询」的循环，固定为 2 次查询。
 * 返回键为 `${groupId}:${userId}`，没有关系记录的成员不出现在结果里。
 */
export async function getEffectiveGroupRoles(
  db: D1Database,
  groupIds: number[],
): Promise<Map<string, 'admin' | 'member'>> {
  const result = new Map<string, 'admin' | 'member'>();
  const uniqueIds = [...new Set(groupIds)];
  if (uniqueIds.length === 0) return result;

  const parentOf = await loadParentMap(db);
  const chainIds = new Set<number>();
  for (const groupId of uniqueIds) {
    for (const id of buildGroupChain(parentOf, groupId)) chainIds.add(id);
  }
  const relations = await loadGroupRelations(db, [...chainIds]);

  const roleByUser = new Map<number, Map<number, 'admin' | 'member'>>();
  for (const relation of relations) {
    let map = roleByUser.get(relation.user_id);
    if (!map) {
      map = new Map<number, 'admin' | 'member'>();
      roleByUser.set(relation.user_id, map);
    }
    map.set(relation.group_id, relation.role);
  }

  for (const groupId of uniqueIds) {
    for (const [userId, map] of roleByUser) {
      let found = false;
      let isAdmin = false;
      for (const id of buildGroupChain(parentOf, groupId)) {
        const role = map.get(id);
        if (!role) continue;
        found = true;
        if (role === 'admin') isAdmin = true;
      }
      if (!found) continue;
      result.set(`${groupId}:${userId}`, isAdmin ? 'admin' : 'member');
    }
  }
  return result;
}

/** 判断用户在组内是否具备某项权限（超管由调用方先行短路） */
export async function hasGroupPermission(
  db: D1Database,
  userId: number,
  groupId: number | null,
  key: string,
): Promise<boolean> {
  const perms = await getGroupPermissions(db, userId, groupId);
  return perms[key] === true;
}

/**
 * 批量计算一个用户在多个项目组内的有效权限（语义与 getGroupPermissions 完全一致）。
 * 只发起「全部组 + 该用户的关系（按祖链并集，分块）」查询，避免「组数 × 祖链层数」次串行查询。
 * 未加入的组返回全 false 的权限表。
 */
export async function getGroupPermissionsForGroups(
  db: D1Database,
  userId: number,
  groupIds: number[],
): Promise<Record<number, Record<string, boolean>>> {
  const result: Record<number, Record<string, boolean>> = {};
  const uniqueIds = [...new Set(groupIds)];
  if (uniqueIds.length === 0) return result;

  const parentOf = await loadParentMap(db);
  const chainIds = new Set<number>();
  for (const groupId of uniqueIds) {
    for (const id of buildGroupChain(parentOf, groupId)) chainIds.add(id);
  }
  const relations = await loadGroupRelations(db, [...chainIds], userId);
  const relationOf = new Map<number, GroupRelation>();
  for (const relation of relations) relationOf.set(relation.group_id, relation);

  for (const groupId of uniqueIds) {
    const chain: GroupRelation[] = [];
    for (const id of buildGroupChain(parentOf, groupId)) {
      const relation = relationOf.get(id);
      if (relation) chain.push(relation);
    }
    result[groupId] = chain.length === 0
      ? buildPermissionMap(GROUP_PERMISSION_KEYS, [], {})
      : resolvePermissionMap(chain);
  }
  return result;
}

/**
 * 批量筛出用户具备某项权限的项目组（基于 getGroupPermissionsForGroups，
 * 语义与 getGroupPermissions 一致，沿父组链继承）。
 */
export async function filterGroupsWithPermission(
  db: D1Database,
  userId: number,
  groupIds: number[],
  key: string,
): Promise<number[]> {
  if (groupIds.length === 0) return [];
  const permsByGroup = await getGroupPermissionsForGroups(db, userId, groupIds);
  return groupIds.filter((groupId) => permsByGroup[groupId]?.[key] === true);
}

/** 用户全局权限（超级管理员全开） */
export async function getGlobalPermissions(db: D1Database, userId: number): Promise<Record<string, boolean>> {
  let user: { role: string; permissions: string | null } | null = null;
  try {
    user = await db
      .prepare('SELECT role, permissions FROM users WHERE id = ?')
      .bind(userId)
      .first<{ role: string; permissions: string | null }>();
  } catch {
    // 迁移未执行（缺少 permissions 列）时降级为无全局权限
    const basic = await db
      .prepare('SELECT role FROM users WHERE id = ?')
      .bind(userId)
      .first<{ role: string }>();
    user = basic ? { role: basic.role, permissions: null } : null;
  }
  if (!user) return buildPermissionMap(GLOBAL_PERMISSION_KEYS, [], {});
  if (user.role === 'super_admin') {
    return buildPermissionMap(GLOBAL_PERMISSION_KEYS, GLOBAL_PERMISSION_KEYS, {});
  }
  return buildPermissionMap(GLOBAL_PERMISSION_KEYS, [], parsePermissionJson(user.permissions));
}

/** 判断用户是否具备某项全局权限 */
export async function hasGlobalPermission(db: D1Database, userId: number, key: string): Promise<boolean> {
  const perms = await getGlobalPermissions(db, userId);
  return perms[key] === true;
}
