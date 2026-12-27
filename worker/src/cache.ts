// 仅静态资源允许强缓存，已发布短链的目标、状态和访问条件都可能变化。
export function uncachedRedirect(target: string, status: number): Response {
  const response = Response.redirect(target, status || 302);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(null, { status: response.status, headers });
}
