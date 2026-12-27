// 静态资源服务：统一缓存头与 SPA 回退逻辑
import type { Context } from 'hono';
import type { Env } from './types';

// 带内容指纹的资源（/assets/index-xxxx.js）可长期强缓存；HTML 每次回源校验；
// 其余入口静态文件（favicon.svg 等）名称固定，给一天的缓存避免每次访问重复下载。
const IMMUTABLE = 'public, max-age=31536000, immutable';
const HTML_CACHE = 'public, max-age=0, must-revalidate';
const ASSET_CACHE = 'public, max-age=86400';

// ==========================================================================
// HTML 安全头 / CSP：按页面类型分策略，全部集中在本文档导出
// ==========================================================================
//
// 全站只有三类 HTML 文档，每类的资源来源完全不同，因此不能共用一份 CSP：
//   1. SPA            —— frontend/index.html + dist/assets/*（本文件 SPA_CSP）
//   2. 跳转提示页      —— redirect.ts noticePage()，纯内联 <style>、零脚本（NOTICE_CSP）
//   3. 访问密码页      —— redirect.ts passwordPage()，内联样式 + 一段内联脚本（nonce）
// 路由层只允许引用这里的常量 / 工厂函数，禁止再手写 Content-Security-Policy，
// 否则各页口径必然漂移（历史上就是这么退化成「只有 frame-ancestors」的）。

/**
 * SPA（Vite 产物）的 CSP。
 *
 * 逐项来源（完整对照表见 README「CSP 与安全响应头」）：
 * - script-src 只放 'self' 与 Turnstile 的 api.js（前端动态插入）：
 *   构建产物是 /assets/*.js（同源），首屏主题脚本已挪到 /theme-init.js（同源），
 *   index.html 里不再有任何内联脚本 —— 所以这里**绝不放开 'unsafe-inline'/'unsafe-eval'**，
 *   放开就等于对 XSS 敞开。也不给 nonce：nonce 只能护住服务端逐次渲染的那个文档，
 *   而 SPA 的脚本是静态文件、HTML 也没有随机数占位，加了也没有意义。
 * - style-src 必须保留 'unsafe-inline'：react 组件的 style={{...}}（内联 style 属性）、
 *   recharts / inline svg 的样式、NotFound 里那段 <style> 关键帧动画都靠它。
 *   样式注入的危害面远小于脚本注入，这一项换不来等价的收益。
 * - connect-src 'self'：前端只请求同源 /api。
 *   ⚠️ 若部署方用 VITE_API_BASE 把接口指到另一个源（前后端分离），必须把该源加到
 *   connect-src 里，否则浏览器会把所有接口请求当作 CSP 违规拦掉。
 * - img-src 含 data:（二维码 QRCode.toDataURL 直接用 data URL 当 <img src>）与 blob:
 *   （导出/预览用 createObjectURL 时不再被拦）；font-src 含 data: 以兼容内嵌字体。
 * - frame-src 只放 challenges.cloudflare.com：Turnstile 在宿主页面里插<iframe>。
 * - frame-ancestors 'none' + X-Frame-Options: DENY 双保险（老浏览器不认前者）。
 */
export const SPA_CSP: string = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  'frame-src https://challenges.cloudflare.com',
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * 服务端提示页（noticePage：404/403/410/429/500 等）的 CSP —— 最严集合。
 * 页面只有内联 <style>、内联 svg 和一个指向 "/" 的 <a>，没有任何脚本、图片与外链，
 * 所以 default-src 直接 'none'：脚本、请求、字体、iframe、表单提交全部默认禁止，
 * 只单独放开内联样式。即使标题/描述里混进了用户可控内容（现已 escapeHtml），
 * 这里也没有任何可执行的落点。
 */
export const NOTICE_CSP: string = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  // 内联 svg 图标用 currentColor，不触发 img-src；data: 仅为兼容未来的内嵌图
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * 访问密码页的 CSP —— 每次请求生成 nonce。
 * 页面需要一段内联脚本（提交表单 → POST {code}/verify-password），因此：
 * - script-src 只给这一个随机 nonce（每次响应都不同，攻击者无法预置），
 *   不用 'unsafe-inline'，注入到页面里的 <script> 因为没有 nonce 仍会被拦；
 * - connect-src 'self'：脚本 fetch 的是同源 .../verify-password；
 * - style-src 仍要 'unsafe-inline'（整页样式在 <style> 里）；
 * - form-action 'self'：表单没有 action，脚本会 preventDefault；万一脚本被拦，
 *   退化成同源重提交（仍然看得见密码框），比 'none' 留下死路更稳；跨源提交一律禁止。
 * - base-uri 'none'：页面不解析任何相对 URL 的 <base>，禁止注入改写脚本的请求目标。
 */
export function passwordPageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    'img-src data:',
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * 生成一次性 CSP nonce（128 位随机，十六进制表示）。
 * 十六进制只含 [0-9a-f]，可安全内联进 HTML 属性与 CSP 头，不需要转义。
 */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let nonce = '';
  for (const byte of bytes) nonce += byte.toString(16).padStart(2, '0');
  return nonce;
}

/**
 * 把一份 CSP 组装成完整的 HTML 安全头（防内容嗅探 / 引用信息外泄 / 点击劫持）。
 * 所有返回 HTML 的地方都必须经由这里取头，避免服务端各处自拼导致口径漂移。
 */
export function htmlSecurityHeaders(csp: string): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    // 老浏览器没有 frame-ancestors，X-Frame-Options 与 CSP 两者都下发
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': csp,
  };
}

/** SPA / 静态入口 HTML 的安全头（redirect.ts 的 spaPage 也复用这一份） */
export const HTML_SECURITY_HEADERS: Record<string, string> = htmlSecurityHeaders(SPA_CSP);

/** 服务端提示页的安全头 */
export const NOTICE_SECURITY_HEADERS: Record<string, string> = htmlSecurityHeaders(NOTICE_CSP);

/** 无扩展名的路径（含根路径）都由 SPA 渲染，按 HTML 处理 */
function isHtmlLike(pathname: string): boolean {
  return pathname === '/' || pathname.endsWith('.html') || !/\.[a-z0-9]+$/i.test(pathname);
}

function withCacheHeaders(pathname: string, response: Response): Response {
  if (response.status !== 200 && response.status !== 304) return response;
  const headers = new Headers(response.headers);
  if (pathname.startsWith('/assets/')) {
    headers.set('Cache-Control', IMMUTABLE);
  } else if (isHtmlLike(pathname)) {
    headers.set('Cache-Control', HTML_CACHE);
    for (const [key, value] of Object.entries(HTML_SECURITY_HEADERS)) headers.set(key, value);
  } else {
    // 入口处的其他静态文件（favicon.svg / robots.txt 等）：ASSETS 默认是
    // max-age=0，这里统一改为一天，减少重复回源
    headers.set('Cache-Control', ASSET_CACHE);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** 读取前端入口 HTML（复用当前请求的域名，仅替换路径） */
export async function fetchIndexHtml(env: Env, requestUrl?: string, requestHeaders?: Headers): Promise<Response> {
  const url = new URL(requestUrl || 'https://assets.local/');
  url.pathname = '/';
  url.search = '';
  const headers = new Headers({ Accept: 'text/html' });
  const etag = requestHeaders?.get('If-None-Match');
  if (etag) headers.set('If-None-Match', etag);
  const html = await env.ASSETS.fetch(new Request(url.toString(), { headers }));
  return withCacheHeaders('/index.html', html);
}

/** 服务静态资源，未命中且是页面导航时回退到 index.html */
export async function serveStatic(c: Context<{ Bindings: Env }>): Promise<Response> {
  // 静态资源绑定只处理读取类请求；把带请求体的方法转发过去会在运行时读取已发送的请求流
  // （Uncaught TypeError: Can't read from request stream after response has been sent）
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return new Response('方法不被允许', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const { pathname } = new URL(c.req.url);
  // 前端路由直接取入口，避免深链接先请求一次不存在的文件。
  if (/^\/(?:login|init|dashboard(?:\/.*)?)$/.test(pathname) && isHtmlLike(pathname)) {
    return fetchIndexHtml(c.env, c.req.url, c.req.raw.headers);
  }
  const response = await c.env.ASSETS.fetch(c.req.raw);

  const accept = c.req.header('Accept') || '';
  if (response.status === 404 && isHtmlLike(pathname) && accept.includes('text/html')) {
    const html = await fetchIndexHtml(c.env, c.req.url, c.req.raw.headers);
    if (html.status === 200 || html.status === 304) return html;
  }

  return withCacheHeaders(pathname, response);
}
