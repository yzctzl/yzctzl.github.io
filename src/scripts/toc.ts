/**
 * 顶部浮动下拉目录与实时面包屑导航控制器（归属 `src/components/Toc.astro`）。
 *
 * 交互约定：
 * - 吸顶主条实时显示完整归属层级面包屑（如 `01 章节 > 01.02 小节`）；
 * - 点击主条展开的下拉菜单仅展示前两级目录，保持清爽易扫读；
 * - 滚动监听采用 rAF 节流与 passive 事件，支持点击外部与 Esc 关闭。
 */

interface Crumb {
  num: string;
  text: string;
  slug: string;
}

interface TrackedTocItem {
  slug: string;
  dropdownSlug: string;
  trail: Crumb[];
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const SEP_SVG =
  '<span class="toc-sep" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg></span>';

export function initToc(): void {
  const tocBar = document.getElementById('toc-bar');
  const tocTrigger = document.getElementById('toc-trigger');
  const tocDropdown = document.getElementById('toc-dropdown');
  const tocBreadcrumb = document.getElementById('toc-breadcrumb');
  const tocDataEl = document.getElementById('toc-trail-data');
  const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-toc-slug]'));

  if (!tocBar || !tocTrigger || !tocDropdown || !tocBreadcrumb || !tocDataEl || !tocLinks.length) {
    return;
  }

  let trackedItems: TrackedTocItem[] = [];
  try {
    trackedItems = JSON.parse(tocDataEl.textContent || '[]') as TrackedTocItem[];
  } catch {
    return;
  }

  const bySlug = new Map(trackedItems.map((item) => [item.slug, item]));
  let lastRenderedSlug = '';

  const renderBreadcrumb = (item: TrackedTocItem | undefined) => {
    if (!item || item.slug === lastRenderedSlug) return;
    lastRenderedSlug = item.slug;

    tocBreadcrumb.innerHTML = item.trail
      .map((crumb, idx) => {
        const isLeaf = idx === item.trail.length - 1;
        const part = `<span class="toc-crumb${isLeaf ? ' is-leaf' : ''}"><span class="toc-num">${escapeHtml(crumb.num)}</span><span class="toc-crumb-title">${escapeHtml(crumb.text)}</span></span>`;
        return idx > 0 ? SEP_SVG + part : part;
      })
      .join('');

    tocLinks.forEach((a) => {
      a.classList.toggle('active', a.getAttribute('data-toc-slug') === item.dropdownSlug);
    });
  };

  const setOpen = (open: boolean) => {
    tocBar.classList.toggle('is-open', open);
    tocTrigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    tocDropdown.hidden = !open;
  };

  tocTrigger.addEventListener('click', () => {
    setOpen(!tocBar.classList.contains('is-open'));
  });

  tocLinks.forEach((link) => {
    link.addEventListener('click', () => {
      const slug = link.getAttribute('data-toc-slug') || '';
      renderBreadcrumb(bySlug.get(slug));
      setOpen(false);
    });
  });

  document.addEventListener('click', (e) => {
    if (!tocBar.classList.contains('is-open')) return;
    if (e.target instanceof Node && !tocBar.contains(e.target)) {
      setOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tocBar.classList.contains('is-open')) {
      setOpen(false);
      tocTrigger.focus();
    }
  });

  const headingPairs = trackedItems
    .map((item) => {
      const el = document.getElementById(item.slug);
      return el ? { el, item } : null;
    })
    .filter((pair): pair is { el: HTMLElement; item: TrackedTocItem } => pair !== null);

  const syncActive = () => {
    const offset = 140;
    let active = headingPairs[0];
    for (const pair of headingPairs) {
      if (pair.el.getBoundingClientRect().top <= offset) {
        active = pair;
      } else {
        break;
      }
    }
    if (active) renderBreadcrumb(active.item);
  };

  let spyTicking = false;
  window.addEventListener(
    'scroll',
    () => {
      if (spyTicking) return;
      spyTicking = true;
      requestAnimationFrame(() => {
        syncActive();
        spyTicking = false;
      });
    },
    { passive: true }
  );

  syncActive();
}
