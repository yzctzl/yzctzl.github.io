/**
 * 右下角悬浮「返回顶部」按钮控制器（归属 `src/components/BackToTop.astro`）。
 * - 仅当页面可滚动高度 > 480px 且已向下滚动超过 320px 时平滑淡入显示；
 * - 外圈 SVG 圆环通过 `stroke-dashoffset` 实时反映当前阅读进度；
 * - 点击平滑回到顶部（遵循系统 `prefers-reduced-motion` 无障碍设置）。
 */

const RADIUS = 18.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const SHOW_THRESHOLD = 320;
const MIN_SCROLLABLE_HEIGHT = 480;

export function initBackToTop(): void {
  const btn = document.getElementById('back-to-top') as HTMLButtonElement | null;
  const ring = document.getElementById('back-to-top-progress') as SVGCircleElement | null;
  if (!btn || !ring) return;

  ring.style.strokeDasharray = `${CIRCUMFERENCE.toFixed(2)}`;
  ring.style.strokeDashoffset = `${CIRCUMFERENCE.toFixed(2)}`;

  let ticking = false;

  const sync = () => {
    const doc = document.documentElement;
    const scrollY = window.scrollY || doc.scrollTop || 0;
    const maxScroll = Math.max(0, doc.scrollHeight - doc.clientHeight);
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollY / maxScroll)) : 0;

    const visible = scrollY > SHOW_THRESHOLD && maxScroll > MIN_SCROLLABLE_HEIGHT;
    btn.classList.toggle('is-visible', visible);
    btn.tabIndex = visible ? 0 : -1;
    btn.setAttribute('aria-hidden', visible ? 'false' : 'true');

    ring.style.strokeDashoffset = `${(CIRCUMFERENCE * (1 - ratio)).toFixed(2)}`;
    ticking = false;
  };

  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(sync);
  };

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });

  btn.addEventListener('click', () => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({
      top: 0,
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  });

  sync();
}
