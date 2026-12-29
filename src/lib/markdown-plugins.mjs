/**
 * Markdown / Shiki 构建期插件集（由 `astro.config.mjs` 注册）。
 *
 * 注意：修改本文件任何插件逻辑后，构建前需清理 `node_modules/.astro/data-store.json`，
 * 否则 Astro 5 Content Layer 会复用缓存的旧渲染 HTML。
 */
import { visit } from 'unist-util-visit';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Remark 插件：在 Shiki 运行之前拦截 ```mermaid 代码块并包装为统一容器。
 * - 顶栏提供与代码块风格一致的「复制」（复制原始 Mermaid 源码）与「折叠」（整行可点击折叠）按钮；
 * - 原始源码保留在隐藏的 `<pre class="mermaid">` 中，供日夜主题切换重绘与一键复制复用；
 * - 点击渲染后的 `.mermaid-svg-wrap` 图表区域默认触发全屏 Lightbox 放大（已隐藏悬停「点击放大」角标）。
 */
export function remarkMermaid() {
  return (tree) => {
    visit(tree, 'code', (node, index, parent) => {
      if (!parent || typeof index !== 'number') return;
      if ((node.lang || '').toLowerCase() !== 'mermaid') return;
      const src = node.value || '';
      parent.children[index] = {
        type: 'html',
        value: `<div class="mermaid-block" data-mermaid-block><div class="mermaid-header"><span class="code-lang">mermaid</span><div class="code-header-right"><button type="button" class="code-copy-btn" aria-label="复制 Mermaid 源码" data-copy-mermaid>复制</button><button type="button" class="code-fold-btn" aria-label="折叠图表" aria-expanded="true" data-fold-mermaid>折叠</button></div></div><div class="mermaid-body"><pre class="mermaid">${escapeHtml(src)}</pre></div><button type="button" class="code-collapsed-bar" data-fold-mermaid>已折叠 · Mermaid 图表（点击展开）</button></div>`,
      };
    });
  };
}

/**
 * Remark plugin: for bare Markdown files with no frontmatter title,
 * strip the very first leading H1 heading because our layout already
 * promotes it to the page <h1 class="post-title">.
 */
export function remarkStripBareH1() {
  return (tree, file) => {
    const fm = file?.data?.astro?.frontmatter;
    if (fm && fm.title) return;
    if (!tree.children || tree.children.length === 0) return;
    const first = tree.children[0];
    if (first && first.type === 'heading' && first.depth === 1) {
      tree.children.shift();
    }
  };
}

/**
 * Remark plugin: restore accidental currency spans parsed as inlineMath
 * (e.g. "$24 或预算 $120") back to literal text following Pandoc's rules:
 * - inline math cannot start or end with whitespace
 * - closing `$` immediately followed by a digit (e.g. `$120`) indicates currency
 * - raw CJK prose outside `\text{...}` / `\mathrm{...}` indicates prose between two `$`
 */
export function remarkCurrencyGuard() {
  return (tree) => {
    visit(tree, 'inlineMath', (node, index, parent) => {
      if (!parent || typeof index !== 'number') return;
      const val = node.value || '';
      const next = parent.children[index + 1];
      const nextStartsWithDigit =
        next && next.type === 'text' && /^\d/.test(next.value || '');
      const hasOuterWhitespace = /^\s|\s$/.test(val);
      const strippedLatexText = val.replace(/\\(?:text|mathrm|mathbf|operatorname)\s*\{[^}]*\}/g, '');
      const hasBareCjk = /[\u4e00-\u9fff]/.test(strippedLatexText);

      if (hasOuterWhitespace || hasBareCjk || (nextStartsWithDigit && /^\d/.test(val))) {
        parent.children[index] = {
          type: 'text',
          value: `$${val}$`,
        };
      }
    });
  };
}

/**
 * Remark 插件：将单行 `$$...$$` 自动提升为真正的居中块级公式（`math` / `math-display`）。
 *
 * 背景：`remark-math@6` 仅把跨多行的 `$$\n...\n$$` 解析为块级 `math`，
 * 而单行 `$$...$$`（无论前后是否有空行）会被当作 `inlineMath` 渲染成左对齐的行内样式。
 * 本插件检测所有以 `$$` 包裹的 `inlineMath` 节点，将其从段落中拆出并升级为标准块级公式，
 * 让后续 `rehype-katex` 统一输出居中的 `.katex-display` 与完整行间分式，并挂载「复制 LaTeX」按钮。
 */
export function remarkPromoteDisplayMath() {
  return (tree, file) => {
    const raw = typeof file?.value === 'string' ? file.value : String(file?.value || '');

    const isDoubleDollarMath = (node) => {
      if (!node || node.type !== 'inlineMath') return false;
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === 'number' && typeof end === 'number' && raw) {
        return raw.slice(start, end).startsWith('$$') && raw.slice(start, end).endsWith('$$');
      }
      return false;
    };

    const makeDisplayMathNode = (value) => ({
      type: 'math',
      value,
      data: {
        hName: 'pre',
        hChildren: [
          {
            type: 'element',
            tagName: 'code',
            properties: { className: ['language-math', 'math-display'] },
            children: [{ type: 'text', value }],
          },
        ],
      },
    });

    visit(tree, 'paragraph', (node, index, parent) => {
      if (!parent || typeof index !== 'number' || !Array.isArray(node.children)) return;
      if (!node.children.some(isDoubleDollarMath)) return;

      const replacement = [];
      let buffer = [];

      const flushBuffer = () => {
        // Trim leading/trailing pure-whitespace text nodes created around split `$$...$$`
        while (buffer.length && buffer[0].type === 'text' && !buffer[0].value.trim()) {
          buffer.shift();
        }
        while (
          buffer.length &&
          buffer[buffer.length - 1].type === 'text' &&
          !buffer[buffer.length - 1].value.trim()
        ) {
          buffer.pop();
        }
        if (buffer.length > 0) {
          if (buffer[0].type === 'text') buffer[0].value = buffer[0].value.replace(/^\s+/, '');
          const last = buffer[buffer.length - 1];
          if (last.type === 'text') last.value = last.value.replace(/\s+$/, '');
          replacement.push({ type: 'paragraph', children: buffer });
        }
        buffer = [];
      };

      for (const child of node.children) {
        if (isDoubleDollarMath(child)) {
          flushBuffer();
          replacement.push(makeDisplayMathNode((child.value || '').trim()));
        } else {
          buffer.push(child);
        }
      }
      flushBuffer();

      parent.children.splice(index, 1, ...replacement);
      return index + replacement.length;
    });
  };
}

/**
 * Rehype plugin: wrap every <table> in <div class="table-wrap"> for
 * smooth horizontal scrolling on narrow viewports.
 */
export function rehypeTableWrap() {
  return (tree) => {
    visit(tree, 'element', (node, index, parent) => {
      if (!parent || typeof index !== 'number') return;
      if (node.tagName !== 'table') return;
      if (parent.type === 'element' && parent.properties?.className?.includes?.('table-wrap')) {
        return;
      }
      parent.children[index] = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['table-wrap'] },
        children: [node],
      };
    });
  };
}

/**
 * Rehype plugin: open external links in new tab safely.
 */
export function rehypeExternalLinks() {
  return (tree) => {
    visit(tree, 'element', (node) => {
      if (node.tagName !== 'a') return;
      const href = node.properties?.href;
      if (typeof href === 'string' && /^https?:\/\//i.test(href)) {
        node.properties.target = '_blank';
        node.properties.rel = 'noopener noreferrer';
      }
    });
  };
}

/**
 * Rehype 插件：为外链 `<img>` 自动附加 `referrerpolicy="no-referrer"`。
 * 避免博客园等第三方图床因 Referer 防盗链返回 403，同时不影响整页 Referer（如 Giscus 评论）。
 */
export function rehypeExternalImages() {
  return (tree) => {
    visit(tree, 'element', (node) => {
      if (node.tagName !== 'img') return;
      const src = node.properties?.src;
      if (typeof src === 'string' && /^https?:\/\//i.test(src)) {
        node.properties.referrerPolicy = 'no-referrer';
      }
    });
  };
}

/**
 * Parse highlight line specs like `{1,3-5}` or `hl=1,3-5`
 */
function parseHighlightLines(metaRaw) {
  const set = new Set();
  if (!metaRaw) return set;
  const match = metaRaw.match(/\{([\d,\s-]+)\}/) || metaRaw.match(/hl=([\d,-]+)/);
  if (!match) return set;
  for (const part of match[1].split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes('-')) {
      const [start, end] = trimmed.split('-').map((n) => parseInt(n.trim(), 10));
      if (!Number.isNaN(start) && !Number.isNaN(end)) {
        for (let i = start; i <= end; i++) set.add(i);
      }
    } else {
      const num = parseInt(trimmed, 10);
      if (!Number.isNaN(num)) set.add(num);
    }
  }
  return set;
}

/**
 * Parse optional title="..." or filename="..." from fenced code block meta.
 */
function parseFilename(metaRaw) {
  if (!metaRaw) return '';
  const match =
    metaRaw.match(/(?:title|filename|file)="([^"]+)"/i) ||
    metaRaw.match(/(?:title|filename|file)='([^']+)'/i) ||
    metaRaw.match(/(?:title|filename|file)=([^\s{]+)/i);
  return match ? match[1] : '';
}

/**
 * Shiki transformer: adds code block header (language, optional filename, copy button)
 * and supports line highlighting `{1,3-5}`.
 */
export function shikiCodeBlockTransformer() {
  return {
    name: 'editorial-code-block',
    line(node, lineNumber) {
      const metaRaw = this.options.meta?.__raw || '';
      const hl = parseHighlightLines(metaRaw);
      if (hl.has(lineNumber)) {
        this.addClassToHast(node, 'line-highlighted');
      }
    },
    root(hast) {
      const pre = hast.children.find((c) => c.type === 'element' && c.tagName === 'pre');
      if (!pre) return;

      const lang = this.options.lang && this.options.lang !== 'plaintext' ? this.options.lang : 'text';
      const metaRaw = this.options.meta?.__raw || '';
      const filename = parseFilename(metaRaw);

      // Count lines inside <code> for collapsed hint
      const codeEl = pre.children?.find((c) => c.type === 'element' && c.tagName === 'code');
      const lineCount = codeEl
        ? codeEl.children.filter(
            (c) => c.type === 'element' && c.properties?.className?.includes?.('line')
          ).length
        : 0;

      const headerLeft = filename
        ? {
            type: 'element',
            tagName: 'span',
            properties: { className: ['code-filename'] },
            children: [{ type: 'text', value: filename }],
          }
        : {
            type: 'element',
            tagName: 'span',
            properties: { className: ['code-lang'] },
            children: [{ type: 'text', value: lang }],
          };

      const headerRightChildren = [];
      if (filename && lang !== 'text') {
        headerRightChildren.push({
          type: 'element',
          tagName: 'span',
          properties: { className: ['code-lang', 'code-lang-muted'] },
          children: [{ type: 'text', value: lang }],
        });
      }
      headerRightChildren.push({
        type: 'element',
        tagName: 'button',
        properties: {
          type: 'button',
          className: ['code-copy-btn'],
          'aria-label': '复制代码',
          'data-copy-code': '',
        },
        children: [{ type: 'text', value: '复制' }],
      });
      headerRightChildren.push({
        type: 'element',
        tagName: 'button',
        properties: {
          type: 'button',
          className: ['code-fold-btn'],
          'aria-label': '折叠代码',
          'aria-expanded': 'true',
          'data-fold-code': '',
        },
        children: [{ type: 'text', value: '折叠' }],
      });

      const header = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['code-header'] },
        children: [
          headerLeft,
          {
            type: 'element',
            tagName: 'div',
            properties: { className: ['code-header-right'] },
            children: headerRightChildren,
          },
        ],
      };

      const collapsedBar = {
        type: 'element',
        tagName: 'button',
        properties: {
          type: 'button',
          className: ['code-collapsed-bar'],
          'data-fold-code': '',
        },
        children: [
          {
            type: 'text',
            value: lineCount > 0 ? `已折叠 · 共 ${lineCount} 行代码（点击展开）` : '已折叠代码（点击展开）',
          },
        ],
      };

      const wrapper = {
        type: 'element',
        tagName: 'div',
        properties: {
          className: ['code-block'],
          'data-lang': lang,
        },
        children: [header, pre, collapsedBar],
      };

      hast.children = [wrapper];
    },
  };
}
