/**
 * Theme switcher & system color-scheme synchronization.
 * Initial pre-paint theme detection remains inline in BaseLayout <head> to prevent FOUC.
 */

const THEME_STORAGE_KEY = 'theme';

function emitThemeChange(theme: 'light' | 'dark'): void {
  window.dispatchEvent(new CustomEvent('theme-change', { detail: { theme } }));
}

export function initThemeToggle(): void {
  document.addEventListener('click', (e) => {
    const target = e.target as Element | null;
    if (!target?.closest('[data-theme-toggle]')) return;
    const next: 'light' | 'dark' =
      document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage failures in private browsing
    }
    emitThemeChange(next);
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    try {
      if (localStorage.getItem(THEME_STORAGE_KEY)) return;
    } catch {
      // Proceed with media-query update
    }
    const theme: 'light' | 'dark' = e.matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    emitThemeChange(theme);
  });
}
