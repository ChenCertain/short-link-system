import { Hono, type Context } from 'hono';
import type { Env, JWTPayload } from '../types';
import { authMiddleware, logAudit } from '../middleware';
import { getGroupPermissionsForGroups } from '../permissions';
import { jsonResponse } from '../utils';

type Bindings = { Bindings: Env; Variables: { user: JWTPayload } };
export const library = new Hono<Bindings>();
export const RETENTION = 30 * 86400;

export async function purgeExpired(db: D1Database) {
  // 每批限制删除行数，访问明细与个人偏好由外键级联清理。
  for (let batch = 0; batch < 10; batch++) {
    const result = await db.prepare(
      'DELETE FROM short_links WHERE id IN (SELECT id FROM short_links WHERE deleted_at <= unixepoch() - ? ORDER BY deleted_at LIMIT 100)'
    ).bind(RETENTION).run();
    if (result.meta.changes < 100) break;
  }
}

const colors = ['blue', 'green', 'amber', 'rose', 'violet', 'gray'];
async function saveTag(c: Context<Bindings>, id?: number) {
  const user = c.get('user').user_id;
  const body = await c.req.json<{ name?: string; color?: string }>();
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 24 || /[\x00-\x1f]/.test(name) || !colors.includes(body.color ?? '')) {
    return jsonResponse({ error: '标签名需要 1 至 24 个字符，请选择有效颜色' }, 400);
  }
  try {
    const tag = id === undefined
      ? await c.env.DB.prepare('INSERT INTO link_tags (user_id, name, color) VALUES (?, ?, ?) RETURNING id, name, color')
          .bind(user, name, body.color).first()
      : await c.env.DB.prepare('UPDATE link_tags SET name = ?, color = ? WHERE id = ? AND user_id = ? RETURNING id, name, color')
          .bind(name, body.color, id, user).first();
    return tag ? jsonResponse({ tag }) : jsonResponse({ error: '标签不存在' }, 404);
  } catch (error) {
    if (/unique constraint/i.test(String(error))) return jsonResponse({ error: '已存在同名标签' }, 409);
    throw error;
  }
}

library.post('/tags', authMiddleware, c => saveTag(c));
library.put('/tags/:tag', authMiddleware, c => saveTag(c, Number(c.req.param('tag')) || -1));
library.delete('/tags/:tag', authMiddleware, async c => {
  const result = await c.env.DB.prepare('DELETE FROM link_tags WHERE id = ? AND user_id = ?')
    .bind(c.req.param('tag'), c.get('user').user_id).run();
  return result.meta.changes ? jsonResponse({ success: true }) : jsonResponse({ error: '标签不存在' }, 404);
});

interface Item {
  id: number;
  created_by: number;
  group_id: number | null;
  deleted_at: number | null;
}
type Action = 'enable' | 'disable' | 'expiry' | 'trash' | 'restore' | 'purge' |
  'favorite' | 'pin' | 'recent' | 'tag';
interface Change {
  ids: number[];
  action: Action;
  value?: boolean;
  expires_at?: number | null;
  tagId?: number;
}

async function changeLinks(c: Context<Bindings>, body: Change) {
  if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 100 ||
    !body.ids.every(id => Number.isSafeInteger(id) && id > 0)) {
    return jsonResponse({ error: '请选择 1 至 100 条短链' }, 400);
  }
  const ids = [...new Set(body.ids)];
  const { action, value, expires_at: expiry, tagId } = body;
  const { user_id: userId, role } = c.get('user');
  const db = c.env.DB;
  const admin = role === 'super_admin';
  const now = Math.floor(Date.now() / 1000);
  const personal = ['favorite', 'pin', 'recent', 'tag'].includes(action);
  const recycled = action === 'restore' || action === 'purge';
  const deleting = recycled || action === 'trash';
  if (!personal && !deleting && !['enable', 'disable', 'expiry'].includes(action)) {
    return jsonResponse({ error: '不支持的操作' }, 400);
  }
  if (action === 'expiry' && expiry !== null && (!Number.isSafeInteger(expiry) || !expiry || expiry <= now || expiry > 253402300799)) {
    return jsonResponse({ error: '请指定未来的有效期或选择长期有效' }, 400);
  }
  if (personal && action !== 'recent' && typeof value !== 'boolean') {
    return jsonResponse({ error: '操作参数不完整' }, 400);
  }
  if (action === 'tag' && (!Number.isSafeInteger(tagId) || !await db.prepare(
    'SELECT 1 FROM link_tags WHERE user_id = ? AND id = ?'
  ).bind(userId, tagId).first())) return jsonResponse({ error: '标签不存在' }, 404);

  const state = recycled ? 'deleted_at > unixepoch() - ' + RETENTION : 'deleted_at IS NULL';
  const { results: rows } = await db.prepare(
    `SELECT id, created_by, group_id, deleted_at FROM short_links WHERE id IN (SELECT value FROM json_each(?)) AND ${state}`
  ).bind(JSON.stringify(ids)).all<Item>();
  const denied = () => jsonResponse({ error: '部分短链不可用或权限不足，请刷新后重试' }, 403);
  if (rows.length !== ids.length) return jsonResponse({ error: '短链不存在或状态已变化，请刷新后重试' }, 404);

  if (!admin) {
    const permissions = await getGroupPermissionsForGroups(db, userId, rows.flatMap(row => row.group_id ? [row.group_id] : []));
    for (const row of rows) {
      const own = row.created_by === userId;
      if (!row.group_id) {
        if (!own) return denied();
        continue;
      }
      const p = permissions[row.group_id] || {};
      if (!own && !p['link.view.group']) return denied();
      if (personal) continue;
      const can = (op: string) => p[`link.${op}.any`] || (own && p[`link.${op}.own`]);
      if (deleting && !can('delete')) return denied();
      if ((!deleting || action === 'restore') && !can('update')) return denied();
    }
  }

  // 用一条 SQL 应用同一批变更。写入前复核用户、项目组和删除状态，防止并发转组后越权。
  const snapshot = JSON.stringify(rows.map(r => [r.id, r.created_by, r.group_id, r.deleted_at]));
  const scope = `WITH matched AS MATERIALIZED (
      SELECT sl.id FROM json_each(?) j JOIN short_links sl ON sl.id = json_extract(j.value, '$[0]')
      WHERE sl.created_by = json_extract(j.value, '$[1]') AND sl.group_id IS json_extract(j.value, '$[2]')
        AND sl.deleted_at IS json_extract(j.value, '$[3]') AND sl.${state}
    ), selected AS (SELECT id FROM matched WHERE (SELECT count(*) FROM matched) = ?) `;
  const bind = [snapshot, ids.length];
  const targets = 'WHERE id IN (SELECT id FROM selected)';
  let stmt: D1PreparedStatement;
  if (action === 'tag') {
    stmt = value
      ? db.prepare(scope + 'INSERT OR IGNORE INTO link_tag_items(tag_id,link_id) SELECT ?,id FROM selected').bind(...bind, tagId)
      : db.prepare(scope + 'DELETE FROM link_tag_items WHERE tag_id = ? AND link_id IN (SELECT id FROM selected)').bind(...bind, tagId);
  } else if (action === 'favorite' || action === 'pin' || action === 'recent') {
    const key = action === 'recent' ? 'last_used' : action === 'pin' ? 'pinned' : 'favorite';
    stmt = db.prepare(scope + `INSERT INTO link_preferences(user_id, link_id, ${key})
      SELECT ?, id, ? FROM selected WHERE true
      ON CONFLICT(user_id,link_id) DO UPDATE SET ${key} = excluded.${key}`)
      .bind(...bind, userId, action === 'recent' ? Date.now() : Number(value));
  } else if (action === 'purge') {
    stmt = db.prepare(scope + 'DELETE FROM short_links ' + targets).bind(...bind);
  } else {
    const updates = {
      trash: 'deleted_at = unixepoch()',
      restore: 'deleted_at = NULL',
      enable: "status = 'active', expires_at = CASE WHEN expires_at < unixepoch() THEN NULL ELSE expires_at END",
      disable: "status = 'disabled'",
      expiry: "expires_at = ?, status = CASE WHEN status = 'expired' THEN 'active' ELSE status END",
    };
    stmt = db.prepare(scope + `UPDATE short_links SET ${updates[action]}, updated_at = unixepoch() ${targets}`)
      .bind(...bind, ...(action === 'expiry' ? [expiry] : []));
  }
  const result = await stmt.run();
  if (action !== 'tag' && !result.meta.changes) {
    return jsonResponse({ error: '短链状态已经改变，请刷新后重试' }, 409);
  }
  if (!personal) {
    const event = action === 'trash' ? 'delete_link' : action + '_link';
    await logAudit(db, userId, event, c.req.raw, 'link', ids.length === 1 ? ids[0] : undefined,
      JSON.stringify({ count: ids.length, ids, expires_at: expiry }));
  }
  return jsonResponse({ success: true, count: ids.length });
}

library.post('/batch', authMiddleware, async c => changeLinks(c, await c.req.json<Change>()));
library.delete('/:id', authMiddleware, c => changeLinks(c, { action: 'trash', ids: [Number(c.req.param('id'))] }));
