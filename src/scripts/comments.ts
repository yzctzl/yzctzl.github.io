/**
 * Giscus GitHub Discussions loader with automatic HTTPS custom-theme & live light/dark sync.
 * Falls back to built-in `light` / `transparent_dark` on local HTTP preview because browsers
 * block HTTPS iframes from loading HTTP stylesheets (Mixed Content).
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
