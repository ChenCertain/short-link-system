// 短链跳转路由（公开访问，无需登录）

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../types';
import { escapeHtml, getRequestIP, hashIP, normalizeHost, RESERVED_CODES, isSafeHttpUrl } from '../utils';
import {
  fetchIndexHtml,
  serveStatic,
  HTML_SECURITY_HEADERS,
  NOTICE_SECURITY_HEADERS,
  htmlSecurityHeaders,
  passwordPageCsp,
  generateCspNonce,
} from '../assets';
import {
  LINK_CACHE_EDGE_TTL,
  LINK_CACHE_TTL,
  linkCacheKey,
  getLinkTombstone,
  type LinkTombstone,
  type LinkTombstoneReason,
} from '../cache';
import { clearRateLimit, getRateLimit, incrementRateLimit } from '../ratelimit';

const redirect = new Hono<{ Bindings: Env }>();

// 访问密码校验的失败限流：访问密码由用户自设、往往是弱口令，不加限流可被在线爆破；
// 而且每次校验都要跑一遍 PBKDF2（10 万次迭代），也会成为免鉴权的计算放大入口。
const PASSWORD_FAIL_LIMIT = 10;
const PASSWORD_FAIL_WINDOW = 900;

// 点击去重窗口（秒）：同一 IP 对同一短链在该窗口内只计一次，
// 避免用 curl 循环把 click_count / 访问明细刷成任意值（同时也是免登录的 D1 写放大）。
const CLICK_DEDUPE_WINDOW = 60;

/**
 * 规范化"访问域名"，用于短链解析与缓存 key。
 * 在 normalizeHost（去协议 / 去路径 / 去端口 / 转小写）之外再剥掉结尾的点：
 * `s.a.com.` 与 `s.a.com` 在 DNS 上是同一个主机，但等值查询会把尾点版本当成
 * "未登记域名"，从而回落到「无域名桶」（domain_id IS NULL）——那等于绕过了
 * 域名与短码的隔离，可以拿别人的域名投放自己的短链。
 */
function canonicalRequestHost(host: string): string {
  return normalizeHost(host).replace(/\.+$/, '');
}

/** 访问密码失败的计数桶（与登录失败分开，避免互相影响） */
function passwordFailKey(request: Request): string {
  return `pwdfail:${getRequestIP(request)}`;
}

// 保留路径：交给前端 SPA 处理，不作为短码解析（与自定义别名保留字保持一致）
const RESERVED_PATHS = RESERVED_CODES;

// 统一的提示页面。
// CSP 用 NOTICE_SECURITY_HEADERS（default-src 'none' 的最严集合）：本页只有内联 <style>、
// 内联 svg 和指向 "/" 的链接，没有脚本、没有外链资源，所以不能沿用 SPA 那份策略
// （SPA 那份要放行 Turnstile 脚本、data: 图片与 /api 连接，对本页是多余的攻击面）。
function noticePage(title: string, description: string, status: number): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root{color-scheme:light dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
    background:radial-gradient(circle at 20% 0%,#e8f0ff 0%,#f8fafc 45%,#f1f5f9 100%);color:#0f172a}
  .card{width:100%;max-width:420px;background:#fff;border:1px solid #e6ebf3;border-radius:20px;
    padding:36px 28px;text-align:center;box-shadow:0 24px 60px -30px rgba(15,23,42,.35);
    animation:rise .45s ease-out both}
  .badge{width:56px;height:56px;margin:0 auto 18px;display:flex;align-items:center;justify-content:center;
    border-radius:18px;background:#eff6ff;color:#2563eb}
  h1{margin:0 0 10px;font-size:20px;font-weight:600;letter-spacing:-.01em}
  p{margin:0 0 24px;font-size:14px;line-height:1.7;color:#64748b}
  a.btn{display:inline-flex;align-items:center;justify-content:center;height:42px;padding:0 22px;
    border-radius:12px;background:#2563eb;color:#fff;font-size:14px;font-weight:500;text-decoration:none;
    box-shadow:0 10px 24px -12px rgba(37,99,235,.9);transition:background .2s}
  a.btn:hover{background:#1d4ed8}
  .code{margin-top:22px;font-size:12px;color:#94a3b8;letter-spacing:.18em}
  @keyframes rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
  @media (prefers-color-scheme: dark){
    body{background:radial-gradient(circle at 20% 0%,#111c33 0%,#0b1220 45%,#070b14 100%);color:#e2e8f0}
    .card{background:#101827;border-color:#1e293b;box-shadow:0 24px 60px -30px rgba(0,0,0,.9)}
    .badge{background:rgba(37,99,235,.15);color:#60a5fa}
    p{color:#94a3b8}
    .code{color:#475569}
  }
</style></head>
<body>
  <div class="card">
    <div class="badge">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
        stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 0 1 0 10h-2"/><path d="M8 12h8"/>
      </svg>
    </div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
    <a class="btn" href="/">返回首页</a>
    <div class="code">HTTP ${status}</div>
  </div>
</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...NOTICE_SECURITY_HEADERS,
    },
  });
}

interface ShortLinkRow {
  id: number;
  short_code: string;
  target_url: string;
  status: string;
  redirect_type: number;
  password: string | null;
  expires_at: number | null;
  review_status: string;
  review_note: string | null;
  domain_id: number | null;
  domain_name: string | null;
}

/**
 * 按短码 + 访问域名查询短链（只取跳转所需字段）。
 * 严格等值匹配：域名已登记时为该域名下的记录，域名未登记时为无域名归属（domain_id 为 NULL）的记录。
 * 两种情况互不串通，绝不会返回其他域名下的短链。
 * 注意：host 必须是 canonicalRequestHost() 处理过的值（结尾点已剥离），否则
 * `s.a.com.` 会被当成"未登记域名"从而命中无域名桶。
 */
async function queryLinkForHost(
  db: D1Database,
  code: string,
  host: string
): Promise<ShortLinkRow | null> {
  const row = await db
    .prepare(
      `SELECT sl.id, sl.short_code, sl.target_url, sl.status, sl.redirect_type, sl.password,
              sl.expires_at, sl.review_status, sl.review_note, sl.domain_id, d.domain as domain_name
       FROM short_links sl
       LEFT JOIN domains d ON sl.domain_id = d.id
       WHERE sl.short_code = ?
         AND COALESCE(sl.domain_id, 0) = COALESCE((SELECT id FROM domains WHERE domain = ? LIMIT 1), 0)
         -- 域名被停用或改为「仅管理」后，该域名下的短链不再可访问
         AND (sl.domain_id IS NULL OR (d.status = 'active' AND d.type IN ('short_link', 'both')))
       LIMIT 1`
    )
    .bind(code, host)
    .first<ShortLinkRow>();
  return row;
}

type WaitUntilCtx = { waitUntil(promise: Promise<unknown>): void };

/** 读取某短码在指定访问域名下的解析结果：优先走 KV 缓存，未命中再查 D1 并异步回填 */
async function loadLink(
  env: Env,
  code: string,
  host: string,
  ctx?: WaitUntilCtx
): Promise<ShortLinkRow | null> {
  const key = linkCacheKey(code, host);
  try {
    const cached = (await env.KV.get(key, { type: 'json', cacheTtl: LINK_CACHE_EDGE_TTL })) as
      | ShortLinkRow
      | null;
    if (cached) return cached;
  } catch {
    // 缓存异常时回退数据库
  }

  const row = await queryLinkForHost(env.DB, code, host);
  // 不缓存空结果，避免新建短链后短时间内仍然 404
  if (row) {
    const write = env.KV.put(key, JSON.stringify(row), { expirationTtl: LINK_CACHE_TTL }).catch(
      () => undefined
    );
    if (ctx) ctx.waitUntil(write);
    else await write;
  }
  return row;
}

/**
 * 按短码解析短链：别名在不同域名下严格隔离。
 * 缓存与查询都以「访问域名」为维度：
 * - 访问域名已登记：只查该域名下的短链，查不到即 404；
 * - 访问域名未登记：只查无域名归属（domain_id 为 NULL）的短链。
 * 两种情况互不串通，因此 s.b.com/1 不可能命中 s.a.com/1 的记录。
 * 域名先经 canonicalRequestHost 规范化，带结尾点的写法（s.a.com.）与正式写法等价，
 * 不会退化成"未登记域名"而落到无域名桶。
 */
async function resolveLinkByCode(
  env: Env,
  code: string,
  host: string,
  ctx?: WaitUntilCtx
): Promise<ShortLinkRow | null> {
  const target = canonicalRequestHost(host);
  if (!target) return null;
  return loadLink(env, code, target, ctx);
}

/**
 * 密码访问页面（替代原来的 JSON 响应），短链编码由页面脚本从 location 中读取。
 *
 * CSP：本页有一段**必须**执行的内联脚本（提交表单 → POST .../verify-password），
 * 因此不能沿用 SPA 的 `script-src 'self'`（内联脚本没有 src，会被直接拦掉），
 * 也不放开 'unsafe-inline'（那等于把 XSS 缓解还回去）。这里每次请求生成一次性 nonce，
 * 只给这一段脚本放行：攻击者注入的 <script> 因为没有 nonce 仍然执行不了。
 * 头本身仍由 assets.ts 的 htmlSecurityHeaders(passwordPageCsp(nonce)) 统一组装。
 */
function passwordPage(status = 401): Response {
  const nonce = generateCspNonce();
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>请输入访问密码</title>
<style>
  :root{color-scheme:light dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
    background:radial-gradient(circle at 20% 0%,#e8f0ff 0%,#f8fafc 45%,#f1f5f9 100%);color:#0f172a}
  .card{width:100%;max-width:420px;background:#fff;border:1px solid #e6ebf3;border-radius:20px;
    padding:34px 28px;box-shadow:0 24px 60px -30px rgba(15,23,42,.35);animation:rise .4s ease-out both}
  .badge{width:56px;height:56px;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;
    border-radius:18px;background:#eff6ff;color:#2563eb}
  h1{margin:0 0 8px;font-size:19px;font-weight:600;text-align:center;letter-spacing:-.01em}
  p.sub{margin:0 0 22px;font-size:13px;line-height:1.6;color:#64748b;text-align:center}
  label{display:block;font-size:13px;font-weight:500;margin-bottom:8px;color:#334155}
  input{width:100%;height:44px;padding:0 14px;border-radius:12px;border:1px solid #dbe3ee;background:#f8fafc;
    font-size:15px;color:#0f172a;outline:none;transition:border-color .2s,box-shadow .2s}
  input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.15);background:#fff}
  button{width:100%;height:44px;margin-top:16px;border:0;border-radius:12px;background:#2563eb;color:#fff;
    font-size:14px;font-weight:500;cursor:pointer;transition:background .2s}
  button:hover:not(:disabled){background:#1d4ed8}
  button:disabled{opacity:.65;cursor:not-allowed}
  .err{margin-top:12px;font-size:13px;color:#dc2626;min-height:18px;text-align:center}
  .code{margin-top:20px;font-size:12px;color:#94a3b8;letter-spacing:.18em;text-align:center}
  @keyframes rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
  @media (prefers-color-scheme: dark){
    body{background:radial-gradient(circle at 20% 0%,#111c33 0%,#0b1220 45%,#070b14 100%);color:#e2e8f0}
    .card{background:#101827;border-color:#1e293b;box-shadow:0 24px 60px -30px rgba(0,0,0,.9)}
    .badge{background:rgba(37,99,235,.15);color:#60a5fa}
    h1{color:#e2e8f0}
    p.sub{color:#94a3b8}
    label{color:#cbd5e1}
    input{background:#0b1220;border-color:#233047;color:#e2e8f0}
    input:focus{background:#0b1220;border-color:#3b82f6}
    .code{color:#475569}
  }
</style></head>
<body>
  <div class="card">
    <div class="badge">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
        stroke-linecap="round" stroke-linejoin="round">
        <rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>
      </svg>
    </div>
    <h1>该短链需要密码访问</h1>
    <p class="sub">请输入访问密码后继续</p>
    <form id="f" autocomplete="off">
      <label for="pwd">访问密码</label>
      <input id="pwd" type="password" name="password" placeholder="请输入密码" autofocus required>
      <button id="btn" type="submit">进入短链</button>
      <div class="err" id="err"></div>
    </form>
    <div class="code">HTTP ${status}</div>
  </div>
  <script nonce="${nonce}">
    (function () {
      var form = document.getElementById('f');
      var input = document.getElementById('pwd');
      var btn = document.getElementById('btn');
      var err = document.getElementById('err');
      var endpoint = location.pathname.replace(/\\/+$/, '') + '/verify-password';

      function fail(msg) {
        err.textContent = msg;
        btn.disabled = false;
      }

      form.addEventListener('submit', function (e) {
        e.preventDefault();
        err.textContent = '';
        var pwd = input.value;
        if (!pwd) { fail('请输入密码'); return; }
        btn.disabled = true;
        fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd })
        })
          .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
          .then(function (r) {
            if (r.ok && r.data && r.data.redirect_url) {
              location.replace(r.data.redirect_url);
              return;
            }
            fail((r.data && r.data.error) || '密码错误，请重试');
          })
          .catch(function () { fail('网络异常，请稍后重试'); });
      });
    })();
  </script>
</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // 注意：nonce 只对本次响应有效，绝不能被缓存复用 —— 因此本页始终 no-store，
      // 且 CSP 头必须由同一个 nonce 变量生成（不要改成常量或静态字符串）
      ...htmlSecurityHeaders(passwordPageCsp(nonce)),
    },
  });
}

/**
 * 返回前端 SPA 页面（由 React Router 渲染 NotFound），同时保留指定的状态码。
 *
 * 这里**必须**用 SPA 那份策略（HTML_SECURITY_HEADERS）：文档就是 dist/index.html，
 * 里面的脚本是 /assets/*.js 外链、样式是 /assets/*.css 外链，没有内联脚本；
 * 换成提示页那份 default-src 'none' 或密码页的 nonce 集合会立刻把整个应用打成白屏。
 * 「index.html 没有内联脚本」正是第 1 步把主题脚本挪到 /theme-init.js 换来的前提。
 */
async function spaPage(c: Context<{ Bindings: Env }>, status: number): Promise<Response> {
  const asset = await fetchIndexHtml(c.env, c.req.url);

  if (asset.status !== 200) {
    return noticePage('短链不存在', '该短链可能已被删除或从未创建', status);
  }

  return new Response(asset.body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...HTML_SECURITY_HEADERS,
    },
  });
}

type LinkAvailabilityState = {
  id: number;
  review_status: string;
  review_note?: string | null;
  status: string;
  expires_at?: number | null;
};

type LinkBlockReason = { title: string; message: string; status: number };

/**
 * 墓碑原因 → 提示页。文案与 getLinkBlockReason() 一一对应，
 * 因此「刚下线」和「缓存过期后」用户看到的是同一个页面，不会出现两套口径。
 */
const TOMBSTONE_NOTICE: Record<LinkTombstoneReason, LinkBlockReason> = {
  pending: { title: '短链审核中', message: '该短链正在等待管理员审核，审核通过后即可访问', status: 403 },
  rejected: { title: '短链未通过审核', message: '该短链未通过管理员审核', status: 403 },
  disabled: { title: '短链已停用', message: '该短链已被管理员停用，暂时无法访问', status: 403 },
  deleted: { title: '短链不存在', message: '该短链可能已被删除或从未创建', status: 404 },
  domain_disabled: { title: '短链已停用', message: '该短链所在域名已停用，暂时无法访问', status: 403 },
};

/** 命中下线墓碑时的响应（已删除走 SPA 404，其余走与状态门禁同一套提示页） */
async function tombstoneResponse(
  c: Context<{ Bindings: Env }>,
  tombstone: LinkTombstone,
): Promise<Response> {
  if (tombstone.reason === 'deleted') return spaPage(c, 404);
  const notice = TOMBSTONE_NOTICE[tombstone.reason];
  const message = tombstone.reason === 'rejected' && tombstone.note
    ? `原因：${tombstone.note}`
    : notice.message;
  return noticePage(notice.title, message, notice.status);
}

// 统一校验短链是否可访问（审核状态 / 停用 / 过期）
// 跳转页与密码校验接口共用同一套规则，避免通过密码接口绕过状态检查
async function getLinkBlockReason(env: Env, link: LinkAvailabilityState): Promise<LinkBlockReason | null> {
  if (link.review_status === 'pending') {
    return { title: '短链审核中', message: '该短链正在等待管理员审核，审核通过后即可访问', status: 403 };
  }
  if (link.review_status === 'rejected') {
    return {
      title: '短链未通过审核',
      message: link.review_note ? `原因：${link.review_note}` : '该短链未通过管理员审核',
      status: 403,
    };
  }
  if (link.status === 'disabled') {
    return { title: '短链已停用', message: '该短链已被管理员停用，暂时无法访问', status: 403 };
  }
  if (link.expires_at && link.expires_at < Math.floor(Date.now() / 1000)) {
    await env.DB.prepare("UPDATE short_links SET status = 'expired' WHERE id = ?").bind(link.id).run();
    return { title: '短链已过期', message: '该短链已超过有效期，无法继续访问', status: 410 };
  }
  if (link.status === 'expired') {
    return { title: '短链已过期', message: '该短链已超过有效期，无法继续访问', status: 410 };
  }
  return null;
}

// 记录访问日志（异步执行，失败不影响跳转）
// 去重：同一 (short_link_id, ip_hash) 在 CLICK_DEDUPE_WINDOW 秒内只记录一次，
// 既防止刷量把统计刷爆，也避免免登录请求造成 D1 写放大。
// 调用方必须用 waitUntil 包裹，不要在跳转前 await（否则热门短链 P99 会被 D1 拖慢）。
async function logAccess(c: Context<{ Bindings: Env }>, linkId: number): Promise<void> {
  try {
    const cf = c.req.raw.cf as { country?: string; region?: string; city?: string } | undefined;
    const ip = getRequestIP(c.req.raw);
    const ip_hash = await hashIP(ip, 'access-salt');
    const now = Math.floor(Date.now() / 1000);

    // 命中 idx_access_logs_short_link_id，单短链范围扫描，代价可控
    const seen = await c.env.DB.prepare(
      'SELECT 1 AS hit FROM access_logs WHERE short_link_id = ? AND ip_hash = ? AND timestamp >= ? LIMIT 1'
    )
      .bind(linkId, ip_hash, now - CLICK_DEDUPE_WINDOW)
      .first<{ hit: number }>();
    if (seen) return;

    const ua = c.req.header('User-Agent') || null;
    const referer = c.req.header('Referer') || null;

    await c.env.DB.batch([
      c.env.DB.prepare(
        'INSERT INTO access_logs (short_link_id, ip, ip_hash, country, region, city, user_agent, referer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(linkId, ip, ip_hash, cf?.country || null, cf?.region || null, cf?.city || null, ua, referer),
      c.env.DB.prepare('UPDATE short_links SET click_count = click_count + 1 WHERE id = ?').bind(linkId),
    ]);
  } catch {
    // 日志记录失败不影响跳转
  }
}

// 短链跳转: GET /{short_code}
redirect.get('/:code', async (c) => {
  const code = c.req.param('code');

  // 保留路径、静态文件（含扩展名）交给前端资源处理
  if (RESERVED_PATHS.has(code) || code.includes('.')) {
    return serveStatic(c);
  }

  // 查询短链（按访问域名解析，别名在不同域名下互不干扰）
  const link = await resolveLinkByCode(c.env, code, new URL(c.req.url).host, c.executionCtx);

  if (!link) {
    // 交由前端 404 页面渲染，保持 404 状态码
    return spaPage(c, 404);
  }

  // 下线墓碑优先于缓存值：驳回 / 停用 / 删除 / 域名停用后，KV 里的旧行（以及边缘
  // cacheTtl 缓存住的响应）最多还会存活 60s，这里先读墓碑，命中就直接给提示页，
  // 不再采信缓存里的旧状态，也绝不 302。
  // 墓碑按 (短码 + 域名 id) 读，与写入侧同一套 key（见 cache.ts linkTombstoneKey）。
  const tombstone = await getLinkTombstone(c.env, code, link.domain_id);
  if (tombstone) {
    return tombstoneResponse(c, tombstone);
  }

  // 审核状态 / 停用 / 过期检查（与密码校验接口共用同一套规则）
  const blockReason = await getLinkBlockReason(c.env, link);
  if (blockReason) {
    return noticePage(blockReason.title, blockReason.message, blockReason.status);
  }

  // 如果有密码保护，检查密码
  if (link.password) {
    const wantsJson = (c.req.header('Accept') || '').includes('application/json');
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      if (wantsJson) {
        return new Response(JSON.stringify({ require_password: true }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // 浏览器访问：直接渲染密码输入页面
      return passwordPage(401);
    }
    const { verifyPassword } = await import('../utils');

    // 限流：同一 IP 在窗口内失败次数过多则拒绝，避免在线爆破访问密码
    const failKey = passwordFailKey(c.req.raw);
    const rlStatus = await getRateLimit(c.env.DB, failKey, PASSWORD_FAIL_LIMIT, PASSWORD_FAIL_WINDOW);
    if (rlStatus.blocked) {
      if (wantsJson) {
        return new Response(
          JSON.stringify({ error: `密码尝试次数过多，请 ${rlStatus.retryAfter} 秒后再试`, code: 'RATE_LIMITED' }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return noticePage('尝试次数过多', `密码错误次数过多，请 ${rlStatus.retryAfter} 秒后再试`, 429);
    }

    let password = '';
    try {
      password = decodeURIComponent(atob(authHeader.substring(7)));
    } catch {
      password = '';
    }
    const valid = password ? await verifyPassword(password, link.password) : false;
    if (!valid) {
      await incrementRateLimit(c.env.DB, failKey, PASSWORD_FAIL_WINDOW);
      if (wantsJson) {
        return new Response(JSON.stringify({ error: '密码错误' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return passwordPage(403);
    }
    await clearRateLimit(c.env.DB, failKey);
  }

  // 防御性校验：历史数据或直接改库可能留下非 http(s) 地址，跳转前再拦一次。
  // （放在记访问日志之前：目标地址非法时用户并没有真正跳转，不该计入点击）
  if (!isSafeHttpUrl(link.target_url)) {
    return noticePage('短链配置异常', '该短链的目标地址无效，请联系管理员处理', 500);
  }

  // 记录访问日志（异步不阻塞跳转：交给 waitUntil，不在关键路径上 await）
  c.executionCtx.waitUntil(logAccess(c, link.id));

  // 执行跳转（302）
  return Response.redirect(link.target_url, link.redirect_type || 302);
});

// 密码验证页面跳转
redirect.post('/:code/verify-password', async (c) => {
  const code = c.req.param('code');
  // 请求体为 null / 非 JSON 时不能让 c.req.json() 的 TypeError 变成 500
  const body = await c.req
    .json<{ password?: unknown } | null>()
    .catch(() => null);
  if (!body || typeof body.password !== 'string' || !body.password || body.password.length > 128) {
    return new Response(JSON.stringify({ error: '请输入访问密码' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const link = await resolveLinkByCode(c.env, code, new URL(c.req.url).host, c.executionCtx);

  if (!link || !link.password) {
    return new Response(JSON.stringify({ error: '短链不存在或无需密码' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // 下线墓碑：与正常跳转同一优先级，密码正确也不放行
  // （否则「已停用但缓存里还是可访问」的短链能通过密码接口把目标地址取回来）
  const tombstone = await getLinkTombstone(c.env, code, link.domain_id);
  if (tombstone) {
    const notice = TOMBSTONE_NOTICE[tombstone.reason];
    const message = tombstone.reason === 'rejected' && tombstone.note
      ? `原因：${tombstone.note}`
      : notice.message;
    return new Response(JSON.stringify({ error: message, code: 'LINK_UNAVAILABLE' }), {
      status: notice.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // 审核 / 停用 / 过期检查：与正常跳转一致，密码正确也不放行
  const blockReason = await getLinkBlockReason(c.env, link);
  if (blockReason) {
    return new Response(JSON.stringify({ error: blockReason.message, code: 'LINK_UNAVAILABLE' }), {
      status: blockReason.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { verifyPassword } = await import('../utils');

  // 限流：与「带 Authorization 直接访问」共用同一个 IP 失败计数
  const failKey = passwordFailKey(c.req.raw);
  const rlStatus = await getRateLimit(c.env.DB, failKey, PASSWORD_FAIL_LIMIT, PASSWORD_FAIL_WINDOW);
  if (rlStatus.blocked) {
    return new Response(
      JSON.stringify({ error: `密码尝试次数过多，请 ${rlStatus.retryAfter} 秒后再试`, code: 'RATE_LIMITED' }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const valid = await verifyPassword(body.password, link.password);
  if (!valid) {
    await incrementRateLimit(c.env.DB, failKey, PASSWORD_FAIL_WINDOW);
    return new Response(JSON.stringify({ error: '密码错误' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  await clearRateLimit(c.env.DB, failKey);

  // 防御性校验：目标地址必须是 http(s)
  if (!isSafeHttpUrl(link.target_url)) {
    return new Response(JSON.stringify({ error: '该短链的目标地址无效，请联系管理员处理' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // 密码校验通过后视为一次有效访问，与直接跳转保持一致的统计口径（同样异步、同样去重）
  c.executionCtx.waitUntil(logAccess(c, link.id));

  return new Response(JSON.stringify({ redirect_url: link.target_url, redirect_type: link.redirect_type }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
});

export default redirect;
