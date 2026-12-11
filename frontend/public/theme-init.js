/**
 * 首屏主题引导脚本（同步阻塞加载，必须在 React 挂载前执行，避免亮暗切换闪屏）。
 *
 * 为什么放在 public/ 而不是 index.html 的内联 <script>：
 * SPA 的 CSP 是 `script-src 'self' https://challenges.cloudflare.com`，不含
 * `'unsafe-inline'`，任何内联脚本都会被浏览器直接拦掉（页面会先白一屏再变暗）。
 * 挪成同源静态文件后，既保住了「首屏不闪」，也不再需要为一段固定脚本放开内联脚本白名单。
 *
 * 存储键与 frontend/src/lib/theme.ts 中的 STORAGE_KEY / 取值必须保持一致：
 *   sl_theme_pref = 'light' | 'dark'（缺失或 'system' 时跟随系统 prefers-color-scheme）
 */
(function () {
  try {
    var saved = localStorage.getItem('sl_theme_pref');
    var dark =
      saved === 'dark' ||
      (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    // 通过 CSSOM 写内联样式（不是 HTML 的 style 属性），CSP style-src 不限制这种写法
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  } catch (e) {
    /* 隐私模式下 localStorage / matchMedia 不可用：保持默认浅色 */
  }
})();