export type UserRole = 'super_admin' | 'user'
export type UserStatus = 'active' | 'disabled'
export type ReviewStatus = 'approved' | 'pending' | 'rejected'
export type ReviewBy = 'auto' | 'parent' | 'super_admin'

/** 权限键 → 是否开启 */
export type PermissionMap = Record<string, boolean>

export interface AuthUser {
  id: number
  email: string
  name: string
  role: UserRole
  status: UserStatus
  created_at?: number
  require_review?: number
  review_by?: ReviewBy
  last_login_at?: number | null
  last_login_ip?: string | null
  /** 该用户作为管理员的项目组 id 列表（项目组管理员） */
  managed_group_ids?: number[]
  /** 是否最高权限账户（站点初始化时创建的超级管理员） */
  is_root?: boolean
  /** 全局权限 + 各项目组内的有效权限 */
  permissions?: {
    global: PermissionMap
    groups: Record<string, PermissionMap>
  }
}

export interface ProjectGroup {
  id: number
  name: string
  description: string | null
  parent_id: number | null
  created_by: number
  created_at: number
  updated_at: number
  created_by_email?: string
  member_count?: number
  link_count?: number
  my_role?: 'admin' | 'member'
  children?: ProjectGroup[]
}

export interface GroupMember {
  id: number
  email: string
  name: string
  role: UserRole
  status: UserStatus
  group_role: 'admin' | 'member'
  joined_at: number
  last_login_ip?: string | null
  last_login_at?: number | null
  /** 组内短链数量 */
  link_count?: number
  /** 与默认值不同的权限覆盖项 */
  permissions_override?: PermissionMap
  /** 该成员在当前组的有效权限 */
  permissions?: PermissionMap
  /** 在当前组的生效身份：父组管理员即使在子组是普通成员，也按管理员基线 */
  permission_role?: 'admin' | 'member'
  permissions_updated_at?: number | null
}

export interface Domain {
  id: number
  domain: string
  type: 'short_link' | 'admin' | 'both'
  is_default_short_link: number
  status: 'active' | 'disabled' | 'pending_verification'
  added_by: number
  created_at: number
  updated_at: number
  added_by_email?: string
}

export interface LinkTag {
  id: number
  name: string
  color: 'blue' | 'green' | 'amber' | 'rose' | 'violet' | 'gray'
}

export type LinkAction = 'enable' | 'disable' | 'trash' | 'restore' | 'purge' | 'expiry' |
  'pin' | 'favorite' | 'recent' | 'tag'

export interface ShortLink {
  deleted_at?: number | null
  pinned?: number
  favorite?: number
  last_used?: number | null
  tag_ids?: number[]
  id: number
  short_code: string
  target_url: string
  name: string
  custom_alias: string | null
  status: 'active' | 'disabled' | 'expired'
  redirect_type: number
  created_by: number
  group_id: number | null
  domain_id: number | null
  expires_at: number | null
  click_count: number
  created_at: number
  updated_at: number
  domain_name?: string | null
  creator_name?: string
  creator_email?: string
  group_name?: string | null
  review_status: ReviewStatus
  review_note?: string | null
  reviewed_by?: number | null
  reviewed_at?: number | null
  review_group_id?: number | null
  /** 是否设置了访问密码（后端不再返回密码哈希本身） */
  has_password?: number
  /** 列表接口返回：当前用户是否有权修改/删除（旧接口只给粗粒度标记） */
  can_manage?: boolean
  /** 列表接口返回：是否可以编辑（缺失时前端回退到 can_manage） */
  can_edit?: boolean
  /** 列表接口返回：是否可以删除（缺失时前端回退到 can_manage） */
  can_delete?: boolean
}

// 待审核短链（审核列表使用）
export interface ReviewLink extends ShortLink {
  creator_name?: string
  creator_email?: string
  review_group_name?: string | null
}

// 项目组内短链（项目组详情中使用，字段与短链管理一致，便于直接复用详情/编辑）
export type GroupLink = ShortLink

export interface GroupDetail {
  group: ProjectGroup
  members: GroupMember[]
  domains: Domain[]
  links: GroupLink[]
  /** 组内短链总数（不受 links 明细条数限制） */
  links_total?: number
  /** 当前返回的短链页码（1 起，服务端分页） */
  links_page?: number
  /** 当前分页大小（服务端实际生效的每页条数） */
  links_page_size?: number
  /** links 明细是否仍被截断（分页后正常为 false；权限受限只返回部分时为 true） */
  links_truncated?: boolean
  subGroups: { id: number; name: string; description: string | null }[]
  can_manage: boolean
  /** 当前用户在该组的有效权限 */
  permissions?: PermissionMap
  /** 是否可查看成员 IP / 权限明细（后端按权限裁剪） */
  can_view_member_detail?: boolean
  /** 当前用户是否为该组的直接管理员（同级管理员判断用） */
  is_direct_admin?: boolean
}

export interface AccessRecord {
  timestamp: number
  ip: string | null
  country: string | null
  region?: string | null
  city: string | null
  referer: string | null
  user_agent: string | null
}

/** 地区分布 */
export interface GeoCountry {
  country: string
  count: number
}

export interface GeoRegion {
  country: string
  region: string
  count: number
}

export interface StatsGeo {
  countries: GeoCountry[]
  regions: GeoRegion[]
  total: number
}

/** 统计可见范围（项目组管理员只能看到自己管理的组） */
export interface StatsScopeInfo {
  all: boolean
  groups: { id: number; name: string; parent_id: number | null }[]
}

export interface TopLinkItem {
  id: number
  short_code: string
  name: string
  target_url: string
  domain_name: string | null
  group_name: string | null
  clicks: number
}

export interface LinkStats {
  link: ShortLink
  trend: { date: string; clicks: number }[]
  referers: { referer: string; count: number }[]
  countries: GeoCountry[]
  regions: GeoRegion[]
  browsers: { name: string; count: number }[]
  os: { name: string; count: number }[]
  devices: { name: string; count: number }[]
  recent?: AccessRecord[]
}

export interface OverviewStats {
  scope?: 'all' | 'groups'
  total_links: number
  active_links: number
  disabled_links: number
  expired_links: number
  total_users: number
  total_groups: number
  today_clicks: number
  total_clicks: number
}

export interface AuditLog {
  id: number
  user_id: number | null
  user_email?: string | null
  user_name?: string | null
  action: string
  target_type: string | null
  target_id: number | null
  detail: string | null
  ip: string | null
  /** IP 归属地（Cloudflare 边缘解析，旧数据可能为空） */
  location?: string | null
  timestamp: number
}

export interface UserItem {
  id: number
  email: string
  name: string
  role: UserRole
  status: UserStatus
  /** 最高权限账户（站点初始化的超级管理员），后端返回 0/1 */
  is_root?: number | boolean
  require_review?: number
  review_by?: ReviewBy
  last_login_at?: number | null
  last_login_ip?: string | null
  created_at: number
  /** 1=已设置密码，0=尚未设置（首次登录时自行设置） */
  password_set?: number
  /** 所属项目组（列表接口返回，便于按组分类展示） */
  groups?: { id: number; name: string; path: string; role: 'admin' | 'member' }[]
  /** 创建的短链数 / 加入的项目组数 */
  link_count?: number
  group_count?: number
  /** 全局权限覆盖项 */
  global_permissions?: PermissionMap
}

/** 用户所在项目组 */
export interface UserGroupItem {
  id: number
  name: string
  parent_id: number | null
  path: string
  group_role: 'admin' | 'member'
  joined_at: number
  group_permissions?: PermissionMap
}

/** 用户详情 / 用户短链分页接口返回的短链概览（后端只 SELECT 这些字段） */
export interface UserLinkBrief {
  id: number
  short_code: string
  target_url: string
  name: string
  status: 'active' | 'disabled' | 'expired'
  click_count: number
  created_at: number
  custom_alias: string | null
  redirect_type: number
  expires_at: number | null
  domain_id: number | null
  group_id: number | null
  review_status: ReviewStatus
  domain_name?: string | null
  group_name?: string | null
}

/** 用户详情（超级管理员 / 本人） */
export interface UserDetail {
  user: UserItem & {
    updated_at?: number
    permissions?: string | null
    global_permissions?: PermissionMap
    managed_group_ids?: number[]
    /** 最后登录 IP 的归属地 */
    last_login_location?: string | null
  }
  groups: UserGroupItem[]
  link_summary: { total: number; active: number; clicks: number }
  /** 该用户最近创建的短链（最多 10 条） */
  links?: UserLinkBrief[]
  logs: AuditLog[]
  ips: { ip: string; count: number; last_seen: number; location?: string | null }[]
  is_self: boolean
}

/** 组成员概览（项目组管理员视角） */
export interface MemberOverview {
  user: UserItem & {
    last_login_ip?: string | null
    last_login_at?: number | null
    last_login_location?: string | null
  }
  groups: UserGroupItem[]
  link_summary: { total: number; active: number; clicks: number }
  links: (ShortLink & { group_name?: string | null })[]
}

export interface InitStatus {
  initialized: boolean
  site_name: string
  turnstile_site_key: string
}
