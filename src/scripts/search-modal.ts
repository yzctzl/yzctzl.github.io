/**
 * Pagefind 全站中文检索弹窗控制器（快捷键 `Cmd/Ctrl + K`，归属 `src/components/SearchModal.astro`）。
 *
 * 关键细节：
 * - 首次打开搜索框时才按需懒加载 `/pagefind/pagefind.js`，未搜索页面零检索脚本文本开销；
 * - 通过拦截弹窗层 `wheel` / `touchmove` 事件阻止背景滚动，绝不修改 `body` 的 `overflow`，
 *   从根源杜绝打开搜索时右侧系统滚动条消失/变宽引起的整页横向抖动。
 */

interface PagefindResultData {
  url: string;
  excerpt?: string;
  meta?: { title?: string };
}

interface PagefindModule {
  init: () => Promise<void>;
  search: (query: string) => Promise<{ results: Array<{ data: () => Promise<PagefindResultData> }> }>;
}

export function initSearchModal(): void {
  const modal = document.getElementById('search-modal');
  const input = document.getElementById('search-input') as HTMLInputElement | null;
  const resultsEl = document.getElementById('search-results');
  const closeBtn = document.getElementById('search-close-btn');
  if (!modal || !input || !resultsEl) return;

  let pagefind: PagefindModule | null = null;
  let loadFailed = false;
  let selectedIdx = -1;
  let debounceTimer: number | undefined;

  async function ensurePagefind(): Promise<PagefindModule | null> {
    if (pagefind) return pagefind;
    if (loadFailed) return null;
    try {
      const pfPath = '/pagefind/pagefind.js';
      pagefind = (await import(/* @vite-ignore */ pfPath)) as PagefindModule;
      await pagefind.init();
      return pagefind;
    } catch {
      loadFailed = true;
      return null;
    }
  }

  function openModal(): void {
    modal!.classList.add('open');
    input!.focus();
    input!.select();
    void ensurePagefind();
  }

  function closeModal(): void {
    modal!.classList.remove('open');
  }

  modal.addEventListener(
    'wheel',
    (e) => {
      if (!(e.target instanceof Node) || !resultsEl.contains(e.target)) {
        e.preventDefault();
        return;
      }
      const atTop = resultsEl.scrollTop <= 0 && e.deltaY < 0;
      const atBottom =
        resultsEl.scrollTop + resultsEl.clientHeight >= resultsEl.scrollHeight - 1 && e.deltaY > 0;
      if (atTop || atBottom) e.preventDefault();
    },
    { passive: false }
  );

  modal.addEventListener(
    'touchmove',
    (e) => {
      if (!(e.target instanceof Node) || !resultsEl.contains(e.target)) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  function updateSelection(): void {
    const items = resultsEl!.querySelectorAll<HTMLElement>('.search-result-item');
    items.forEach((el, idx) => {
      el.classList.toggle('selected', idx === selectedIdx);
      if (idx === selectedIdx) el.scrollIntoView({ block: 'nearest' });
    });
  }

  async function runSearch(query: string): Promise<void> {
    const q = query.trim();
    selectedIdx = -1;
    if (!q) {
      resultsEl!.innerHTML =
        '<div class="search-status">输入关键词开始检索（支持中文与英文分词）</div>';
      return;
    }

    const pf = await ensurePagefind();
    if (!pf) {
      resultsEl!.innerHTML =
        '<div class="search-status">搜索索引尚未构建（开发模式请先运行 <code>bun run build</code> 后用 <code>bun run preview</code> 体验全文检索）</div>';
      return;
    }

    const search = await pf.search(q);
    if (!search.results.length) {
      resultsEl!.innerHTML = '<div class="search-status">未找到匹配的文章</div>';
      return;
    }

    const top = await Promise.all(search.results.slice(0, 12).map((r) => r.data()));
    resultsEl!.innerHTML = top
      .map((item, idx) => {
        const title = item.meta?.title || item.url;
        const excerpt = item.excerpt || '';
        return `<a class="search-result-item${idx === 0 ? ' selected' : ''}" href="${item.url}">
          <div class="search-result-title">${title}</div>
          <div class="search-result-excerpt">${excerpt}</div>
        </a>`;
      })
      .join('');
    selectedIdx = 0;
  }

  document.addEventListener('click', (e) => {
    const target = e.target as Element | null;
    if (target?.closest('[data-open-search]')) {
      openModal();
    } else if (e.target === modal) {
      closeModal();
    }
  });

  closeBtn?.addEventListener('click', closeModal);

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (modal.classList.contains('open')) closeModal();
      else openModal();
      return;
    }
    if (!modal.classList.contains('open')) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
    } else if (e.key === 'ArrowDown') {
      const items = resultsEl.querySelectorAll('.search-result-item');
      if (!items.length) return;
      e.preventDefault();
      selectedIdx = (selectedIdx + 1) % items.length;
      updateSelection();
    } else if (e.key === 'ArrowUp') {
      const items = resultsEl.querySelectorAll('.search-result-item');
      if (!items.length) return;
      e.preventDefault();
      selectedIdx = (selectedIdx - 1 + items.length) % items.length;
      updateSelection();
    } else if (e.key === 'Enter') {
      const items = resultsEl.querySelectorAll<HTMLAnchorElement>('.search-result-item');
      if (selectedIdx >= 0 && items[selectedIdx]) {
        e.preventDefault();
        const href = items[selectedIdx].getAttribute('href');
        if (href) window.location.href = href;
      }
    }
  });

  input.addEventListener('input', () => {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      void runSearch(input.value);
    }, 120);
  });
}
