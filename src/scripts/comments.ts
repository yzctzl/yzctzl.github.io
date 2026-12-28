/**
 * GitHub Discussions 评论区加载器（基于 Giscus，归属 `src/components/Comments.astro`）。
 *
 * 主题策略：
 * - 线上 HTTPS 环境加载自定义极简柔和边框样式 `/giscus-light.css` 与 `/giscus-dark.css`；
 * - 本地 `http://127.0.0.1` 预览自动回退至 Giscus 内置 `light` / `transparent_dark`，
 *   避免浏览器拦截 HTTPS iframe 加载 HTTP 样式表（Mixed Content）导致评论框失样式；
 * - 监听全站 `theme-change` 事件通过 `postMessage` 实时同步日夜主题。
 */

export function initComments(): void {
  const container = document.getElementById('giscus-container');
  if (!container) return;

  const isHttps = window.location.protocol === 'https:';
  const getGiscusTheme = (): string => {
    const dark = document.documentElement.dataset.theme === 'dark';
    if (isHttps) {
      return new URL(dark ? '/giscus-dark.css' : '/giscus-light.css', window.location.origin).href;
    }
    return dark ? 'transparent_dark' : 'light';
  };

  const script = document.createElement('script');
  script.src = 'https://giscus.app/client.js';
  script.async = true;
  script.crossOrigin = 'anonymous';
  script.setAttribute('data-repo', container.dataset.repo || '');
  script.setAttribute('data-repo-id', container.dataset.repoId || '');
  script.setAttribute('data-category', container.dataset.category || 'Announcements');
  script.setAttribute('data-category-id', container.dataset.categoryId || '');
  script.setAttribute('data-mapping', container.dataset.mapping || 'pathname');
  script.setAttribute('data-strict', '0');
  script.setAttribute('data-reactions-enabled', '0');
  script.setAttribute('data-emit-metadata', '0');
  script.setAttribute('data-input-position', 'top');
  script.setAttribute('data-theme', getGiscusTheme());
  script.setAttribute('data-lang', container.dataset.lang || 'zh-CN');
  script.setAttribute('data-loading', 'lazy');
  container.appendChild(script);

  window.addEventListener('theme-change', () => {
    const iframe = document.querySelector<HTMLIFrameElement>('iframe.giscus-frame');
    iframe?.contentWindow?.postMessage(
      { giscus: { setConfig: { theme: getGiscusTheme() } } },
      'https://giscus.app'
    );
  });
}
