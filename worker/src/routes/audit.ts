// 操作审计路由（超级管理员，或被授予全局权限 audit.view 的账号）
import { Hono } from 'hono';
import type { Env, JWTPayload } from '../types';
import { jsonResponse, parseIntClamped } from '../utils';
import { authMiddleware, requireGlobalPermission } from '../middleware';

const audit = new Hono<{ Bindings: Env; Variables: { user: JWTPayload } }>();

audit.use('*', authMiddleware);

// 审计日志列表（支持按操作类型、操作人筛选）
audit.get('/', requireGlobalPermission('audit.view'), async (c) => {
  const page = parseIntClamped(c.req.query('page'), 1, 1, 1_000_000);
  const pageSize = parseIntClamped(c.req.query('pageSize'), 30, 1, 100);
  const action = c.req.query('action') || '';
  const userId = c.req.query('userId') || '';
  const keyword = (c.req.query('keyword') || '').trim();
  const offset = (page - 1) * pageSize;

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (action) {
    conditions.push('al.action = ?');
    params.push(action);
  }
  if (userId) {
    const parsed = parseInt(userId);
    if (Number.isFinite(parsed)) {
      conditions.push('al.user_id = ?');
      params.push(parsed);
    }
  }
  if (keyword) {
    conditions.push('(u.email LIKE ? OR u.name LIKE ? OR al.ip LIKE ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like);
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

  const listSql = `SELECT al.id, al.user_id, al.action, al.target_type, al.target_id, al.detail,
      al.ip, al.location, al.timestamp, u.email as user_email, u.name as user_name
     FROM audit_logs al
     LEFT JOIN users u ON al.user_id = u.id
     ${where}
     ORDER BY al.timestamp DESC, al.id DESC
     LIMIT ? OFFSET ?`;
  let list: { results: unknown[] };
  try {
    list = await c.env.DB.prepare(listSql).bind(...params, pageSize, offset).all();
  } catch (err) {
    // 仅当迁移 0008 未执行（缺 location 列）时降级为不含归属地的查询；
    // 其它错误必须向上抛出，否则会被伪装成「归属地为空」并再次失败，排障信息全丢。
    if (!/no such column/i.test(String(err))) throw err;
    list = await c.env.DB.prepare(listSql.replace(', al.location', ', NULL AS location'))
      .bind(...params, pageSize, offset)
      .all();
  }

  const countResult = await c.env.DB.prepare(
    `SELECT COUNT(*) as total FROM audit_logs al LEFT JOIN users u ON al.user_id = u.id${where}`
  ).bind(...params).first<{ total: number }>();

  return jsonResponse({
    logs: list.results,
    total: countResult?.total || 0,
    page,
    pageSize,
  });
});

export default audit;
