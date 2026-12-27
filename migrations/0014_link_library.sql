-- 保留原行、域名内唯一约束、审核状态和访问记录。到期清理时再由外键级联删除。
ALTER TABLE short_links ADD COLUMN deleted_at INTEGER;
CREATE VIEW live_links AS SELECT * FROM short_links WHERE deleted_at IS NULL;
CREATE INDEX idx_links_deleted ON short_links(deleted_at, id) WHERE deleted_at IS NOT NULL;
CREATE INDEX idx_links_live_created ON short_links(created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_links_live_owner ON short_links(created_by, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE link_preferences (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  link_id INTEGER NOT NULL REFERENCES short_links(id) ON DELETE CASCADE,
  favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
  last_used INTEGER,
  PRIMARY KEY(user_id, link_id)
);
CREATE INDEX idx_link_prefs_link ON link_preferences(link_id);
CREATE INDEX idx_link_prefs_recent ON link_preferences(user_id, last_used DESC);
CREATE INDEX idx_link_prefs_pinned ON link_preferences(user_id, link_id) WHERE pinned = 1;

CREATE TABLE link_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL,
  UNIQUE(user_id, name)
);
CREATE TABLE link_tag_items (
  tag_id INTEGER NOT NULL REFERENCES link_tags(id) ON DELETE CASCADE,
  link_id INTEGER NOT NULL REFERENCES short_links(id) ON DELETE CASCADE,
  PRIMARY KEY(tag_id, link_id)
);
CREATE INDEX idx_tag_items_link ON link_tag_items(link_id, tag_id);
