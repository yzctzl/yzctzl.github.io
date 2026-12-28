/**
 * 文章页交互增强模块（由 `src/components/PostEnhancer.astro` 统一挂载）：
 * 1. 顶栏与下拉目录之间的 2px 实时阅读进度条；
 * 2. 代码块与 Mermaid 块一键复制源码 + 整行顶栏点击折叠/展开；
 * 3. KaTeX 公式一键复制原始 LaTeX（读取 KaTeX 内置的 `<annotation encoding="application/x-tex">`：块级悬停按钮，行内点击复制并轻提示）；
 * 4. Typst 矢量页模式下的夜间纸张反色开关。
 */

import { copyText, flashButtonLabel, showToast } from './clipboard';

function initReadingProgress(): void {
  const bar = document.getElementById('reading-progress-bar');
  if (!bar) return;

  let ticking = false;
  const update = () => {
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    const pct = max > 0 ? Math.min(100, Math.max(0, (window.scrollY / max) * 100)) : 0;
    bar.style.width = `${pct.toFixed(2)}%`;
    ticking = false;
  };

  window.addEventListener(
    'scroll',
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    },
    { passive: true }
  );
  update();
}

function toggleFoldedBlock(block: HTMLElement): void {
  const folded = block.classList.toggle('is-folded');
  const headerBtn = block.querySelector<HTMLButtonElement>('.code-fold-btn');
  if (headerBtn) {
    headerBtn.textContent = folded ? '展开' : '折叠';
    headerBtn.setAttribute('aria-expanded', folded ? 'false' : 'true');
  }
}

function initCodeAndMermaidBlocks(): void {
  document.addEventListener('click', async (e) => {
    const target = e.target as Element | null;
    if (!target) return;

    // Code block copy
    const copyCodeBtn = target.closest<HTMLElement>('[data-copy-code]');
    if (copyCodeBtn) {
      const codeEl = copyCodeBtn.closest('.code-block')?.querySelector('pre code');
      if (!codeEl) return;
      const ok = await copyText(codeEl.textContent || '');
      flashButtonLabel(copyCodeBtn, ok);
      return;
    }

    // Code block fold/expand (entire header bar or collapsed bar clickable)
    const foldCodeTrigger = target.closest('.code-header, [data-fold-code]');
    if (foldCodeTrigger) {
      const block = foldCodeTrigger.closest<HTMLElement>('.code-block');
      if (block) toggleFoldedBlock(block);
      return;
    }

    // Mermaid source copy
    const copyMermaidBtn = target.closest<HTMLElement>('[data-copy-mermaid]');
    if (copyMermaidBtn) {
      e.stopPropagation();
      const srcEl = copyMermaidBtn.closest('.mermaid-block')?.querySelector('pre.mermaid');
      const text = (srcEl?.textContent || '').trim();
      if (!text) return;
      const ok = await copyText(text);
      flashButtonLabel(copyMermaidBtn, ok);
      return;
    }

    // Mermaid fold/expand (entire header bar or collapsed bar clickable)
    const foldMermaidTrigger = target.closest('.mermaid-header, [data-fold-mermaid]');
    if (foldMermaidTrigger) {
      e.stopPropagation();
      const block = foldMermaidTrigger.closest<HTMLElement>('.mermaid-block');
      if (block) toggleFoldedBlock(block);
    }
  });
}

function initMathLatexCopy(): void {
  // Display formulas: wrap with a subtle hover "复制 LaTeX" button
  const displayMaths = Array.from(document.querySelectorAll<HTMLElement>('.prose .katex-display'));
  for (const displayEl of displayMaths) {
    if (displayEl.closest('.math-block')) continue;
    const tex = displayEl
      .querySelector('annotation[encoding="application/x-tex"]')
      ?.textContent?.trim();
    if (!tex) continue;

    const wrapper = document.createElement('div');
    wrapper.className = 'math-block';
    displayEl.parentNode?.insertBefore(wrapper, displayEl);
    wrapper.appendChild(displayEl);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'math-copy-btn';
    btn.textContent = '复制 LaTeX';
    btn.setAttribute('aria-label', '复制 LaTeX 公式');
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await copyText(tex);
      flashButtonLabel(btn, ok, '已复制', '失败');
    });
    wrapper.appendChild(btn);
  }

  // Inline formulas: click (or Enter/Space) to copy LaTeX without hijacking drag selection
  const inlineMaths = Array.from(document.querySelectorAll<HTMLElement>('.prose .katex')).filter(
    (el) => !el.closest('.katex-display')
  );
  for (const inlineEl of inlineMaths) {
    const tex = inlineEl
      .querySelector('annotation[encoding="application/x-tex"]')
      ?.textContent?.trim();
    if (!tex) continue;

    inlineEl.classList.add('katex-copyable');
    inlineEl.setAttribute('title', '点击复制 LaTeX');
    inlineEl.setAttribute('tabindex', '0');
    inlineEl.setAttribute('role', 'button');
    inlineEl.setAttribute('aria-label', `点击复制 LaTeX：${tex}`);

    const triggerCopy = async () => {
      if (window.getSelection()?.toString()) return;
      if (await copyText(tex)) showToast('已复制 LaTeX');
    };

    inlineEl.addEventListener('click', triggerCopy);
    inlineEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void triggerCopy();
      }
    });
  }
}

function initTypstInvertToggle(): void {
  document.addEventListener('click', (e) => {
    const btn = (e.target as Element | null)?.closest<HTMLElement>('[data-typst-invert-toggle]');
    if (!btn) return;
    const wrap = document.querySelector('.typst-svg-pages');
    if (!wrap) return;
    const current = wrap.getAttribute('data-adapt-dark') === 'true';
    wrap.setAttribute('data-adapt-dark', current ? 'false' : 'true');
    btn.textContent = current ? '夜间反色：关' : '夜间反色：开';
  });
}

export function initPostEnhancer(): void {
  initReadingProgress();
  initCodeAndMermaidBlocks();
  initMathLatexCopy();
  initTypstInvertToggle();
}
