// Worker 主入口

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './types';
import { jsonResponse } from './utils';
import { serveStatic } from './assets';

// 路由模块
import auth from './routes/auth';
import users from './routes/users';
import profile from './routes/profile';
import groups from './routes/groups';
import members from './routes/members';
import domains from './routes/domains';
import links from './routes/links';
import stats from './routes/stats';
import config from './routes/config';
import audit from './routes/audit';
import redirect from './routes/redirect';
import { purgeExpired } from './routes/library';

const app = new Hono<{ Bindings: Env }>();

// ========== 路径规范化 ==========
// 去掉路径末尾多余的斜杠（/abc/ → /abc，/abc/// → /abc），
// 否则同一短链只是因为多了一个斜杠就会匹配不上路由而返回 404。
// 规范化后原地重新分发：地址栏不变、不额外增加一跳重定向，且对 API/SPA 路由同样生效。
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  if (url.pathname === '/' || !url.pathname.endsWith('/')) return next();

  url.pathname = url.pathname.replace(/\/+$/, '') || '/';

  // 只复制需要的字段：cf 只在入站请求上提供，不显式带上会让访问日志丢掉国家 / 地区
  const raw = c.req.raw;
  const init: RequestInit & { cf?: unknown } = {
    method: raw.method,
    headers: raw.headers,
    cf: (raw as RequestInit & { cf?: unknown }).cf,
  };
  if (raw.method !== 'GET' && raw.method !== 'HEAD') init.body = raw.body;

  return app.fetch(new Request(url.toString(), init), c.env, c.executionCtx);
});

// 在路由处理完成后统一覆盖，包括身份验证失败、异常响应和预检请求。
// 静态资源、SPA 和短链跳转保留各自的缓存策略。
app.use('/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

// ========== CORS 中间件 ==========
// 默认同源部署，不放开跨域；如需跨域调用，配置 CORS_ALLOWED_ORIGINS（逗号分隔的来源，精确匹配）
app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const allowedOrigins = (c.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (origin && allowedOrigins.includes(origin)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  if (c.req.method === 'OPTIONS') {
    return c.body(null, 204);
  }
  await next();
});

// D1 既可用 Wrangler 迁移也可用控制台手动建表，直接校验必需字段。
// LIMIT 0 仅解析结构。按绑定短暂记住成功时间，不跨请求复用异步任务或缓存失败。
const checkedUntil = new WeakMap<D1Database, number>();
app.use('/api/*', async (c, next) => {
  if (c.req.path === '/api/config/public') return next();
  const db = c.env.DB;
  if (c.req.path === '/api/health' || (checkedUntil.get(db) ?? 0) <= Date.now()) {
    try {
      await db.prepare(
        'SELECT u.token_version, u.is_root, u.permissions, g.permissions, v.user_id, v.attempts, ' +
        'r.bucket_key, r.count, r.window_start, r.updated_at ' +
        'FROM users u, user_group_relations g, verification_codes v, rate_limits r LIMIT 0'
      ).all();
      checkedUntil.set(db, Date.now() + 60_000);
    } catch (error) {
      checkedUntil.delete(db);
      const missing = /no such (table|column)/i.test(String(error));
      console.error('[security] D1 schema check failed', missing ? 'missing required migration' : 'database unavailable');
      return c.json({
        code: missing ? 'SECURITY_SCHEMA_REQUIRED' : 'DATABASE_UNAVAILABLE',
        error: missing ? '数据库安全迁移未完成，请联系管理员' : '数据库暂时不可用，请稍后重试',
      }, 503);
    }
  }
  await next();
});

// ========== 全局错误处理 ==========
// 把未捕获异常统一转成 JSON，并输出堆栈便于排查（避免前端只看到 Internal Server Error）
app.onError((err, c) => {
  // Hono 自身抛出的 HTTPException 保留其状态码与响应
  if (err instanceof HTTPException) return err.getResponse();

  // 请求体不是合法 JSON 时属于客户端错误，不应返回 500
  // （不依赖 Content-Type：浏览器 / 脚本没带该头时同样会抛出 SyntaxError）
  if (err instanceof SyntaxError) {
    return c.json({ error: '请求体格式不正确，请提交合法的 JSON' }, 400);
  }

  console.error('[worker error]', c.req.method, c.req.path, err);
  if (c.req.path.startsWith('/api/')) {
    return c.json({ error: '服务器内部错误，请稍后重试' }, 500);
  }
  return c.text('服务器内部错误', 500);
});

// ========== 健康检查 ==========
app.get('/api/health', () =>
  jsonResponse({ status: 'ok', service: 'short-link-system', timestamp: Date.now() })
);

// ========== API 路由 ==========
app.route('/api/auth', auth);
app.route('/api/users', users);
app.route('/api/profile', profile);
app.route('/api/groups', groups);
app.route('/api/members', members);
app.route('/api/domains', domains);
app.route('/api/links', links);
app.route('/api/stats', stats);
app.route('/api/config', config);
app.route('/api/audit', audit);

// ========== 短链跳转 ==========
// 需要在静态资源之前处理
app.route('/', redirect);

// ========== 静态资源（前端 SPA） ==========
app.all('*', async (c) => {
  // 未匹配到的 API 路径返回 JSON，而不是静态资源 404
  if (c.req.path.startsWith('/api/')) {
    return c.json({ error: '接口不存在' }, 404);
  }

  // 静态资源 + SPA 回退（带长缓存头，减少重复下载）
  return serveStatic(c);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env) {
    await purgeExpired(env.DB);
  },
};
