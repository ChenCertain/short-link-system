-- 性能索引补齐（纯追加：不改表结构、不改列、不删索引）
--
-- 背景：审计遗留的索引缺口集中在三类高频访问路径上——
--   1) 统计明细 / 跳转去重按 (短链, 时间[, IP]) 过滤，过去只有单列索引，每次查询都要多一次范围扇出；
--   2) 列表 / 审核队列 / 用户详情按 (组, 时间) / (审核组, 审核状态) 过滤排序；
--   3) 权限链解析按 (user_id, group_id) 双向高频查关系表。
--
-- 全部使用 CREATE INDEX IF NOT EXISTS：本文件可重复执行，已存在的同名索引直接跳过。
-- 已由既有迁移提供等价索引的条目在下面就地注明并跳过（避免重复建索引白占空间）。
-- 不需重建表、旧数据无需迁移：SQLite 建索引只读原表并生成索引结构，已有行自动纳入索引。

-- ========== access_logs ==========

-- 1) /api/stats/link/:id 的 recent 访问明细与「同一短链按天/按时间窗」统计：
--    查询形如 WHERE short_link_id = ? AND timestamp >= ? ORDER BY timestamp DESC。
--    复合索引 (short_link_id, timestamp) 让范围扫描直接有序返回，省掉临时排序。
CREATE INDEX IF NOT EXISTS idx_access_logs_link_ts ON access_logs(short_link_id, timestamp);

-- 2) 跳转侧 60s 点击去重：WHERE short_link_id = ? AND ip_hash = ? AND timestamp >= ?。
--    原先只有 (short_link_id) 单列索引，每次跳转都要把该短链的全部访问行捞出来再逐行比对 ip_hash，
--    短链越热成本越高。补上 (short_link_id, ip_hash, timestamp) 后可直接定位到「该 IP 对该短链」的窗口。
CREATE INDEX IF NOT EXISTS idx_access_logs_link_ip_ts ON access_logs(short_link_id, ip_hash, timestamp);

-- ========== short_links ==========

-- 3) short_links(created_by)：已由 0001_init.sql 的 idx_short_links_created_by 覆盖，跳过不重复创建。

-- 4) 组内短链列表：WHERE group_id = ? ORDER BY created_at DESC（组详情分页、短链管理按组筛选）。
--    既有索引只有 group_id 单列，排序仍需临时 B-Tree；复合索引可顺序直取。
CREATE INDEX IF NOT EXISTS idx_short_links_group_created ON short_links(group_id, created_at);

-- 5) 审核队列 / 审核归属统计：WHERE review_group_id = ? AND review_status = ?
--    （待审核列表、组内待审核计数）。既有 idx_short_links_review_group 与
--    idx_short_links_review_status 都是单列，组合条件只能命中其一。
CREATE INDEX IF NOT EXISTS idx_short_links_review_queue ON short_links(review_group_id, review_status);

-- ========== user_group_relations（权限链解析高频点） ==========

-- 6) user_group_relations(user_id)：已由 0001_init.sql 的 idx_user_group_relations_user_id 覆盖，
--    且 0007_granular_permissions.sql 的 idx_user_group_relations_user_group(user_id, group_id)
--    已能覆盖「按用户 + 组集合」的权限链查询，跳过不重复创建。

-- 7) user_group_relations(group_id)：已由 0001_init.sql 的 idx_user_group_relations_group_id 覆盖
--    （表上的 UNIQUE(user_id, group_id) 隐式索引以 user_id 为前缀，不能替代组侧查询），跳过不重复创建。

-- ========== group_domain_relations ==========

-- 8) group_domain_relations(group_id)：已由 0001_init.sql 的 idx_group_domain_relations_group_id 覆盖，
--    且 UNIQUE(group_id, domain_id) 的隐式索引同样以 group_id 为前缀，跳过不重复创建。

-- 9) 反向查询「某个域名被授权给了哪些组」（域名解绑校验、域名管理页的组列表）：
--    WHERE domain_id = ?。group_id 侧已有索引，domain_id 侧完全没有，必须补。
CREATE INDEX IF NOT EXISTS idx_group_domain_relations_domain_id ON group_domain_relations(domain_id);

-- ========== audit_logs ==========

-- 10) 用户详情 / 操作记录页：WHERE user_id = ? ORDER BY timestamp DESC。
--     注意：审计表的时间列名是 timestamp（本表没有 created_at 列），索引按真实列名建立；
--     既有 idx_audit_logs_user_id 是单列，排序仍要临时 B-Tree。
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_ts ON audit_logs(user_id, timestamp);

-- 11) audit_logs(created_at) 对应的真实列是 timestamp，纯时间倒序翻页
--     （全站操作审计列表 ORDER BY timestamp DESC）已由 0003_permissions_ip.sql 的
--     idx_audit_logs_timestamp 覆盖，跳过不重复创建。

-- ========== verification_codes ==========

-- 12) 验证码校验：WHERE email = ? AND purpose = ? AND used = 0 AND expires_at > ?
--     ORDER BY created_at DESC LIMIT 1。既有 idx_verification_codes_email 只有 email 单列
--     （0004 重建表后重挂），同一邮箱的多种用途要逐行判断 purpose；补 (email, purpose) 复合索引。
CREATE INDEX IF NOT EXISTS idx_verification_codes_email_purpose ON verification_codes(email, purpose);

-- 不需重建表、旧数据无需迁移。
