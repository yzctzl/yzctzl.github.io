#!/usr/bin/env bun
/**
 * Compile all `posts/**\/*.typ` documents into:
 * 1. Original PDF at `public/typst/<slug>/<slug>.pdf`
 * 2. Responsive HTML (default) OR crisp vector SVG pages (`// @mode: svg`) OR PDF preview (`// @mode: pdf`)
 * 3. Unified metadata manifest at `src/generated/typst/index.json`
 *
 * Gracefully degrades with a clear notice when `typst` CLI is unavailable locally.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const POSTS_DIR = path.join(ROOT, 'posts');
const GENERATED_DIR = path.join(ROOT, 'src/generated/typst');
const PUBLIC_TYPST_DIR = path.join(ROOT, 'public/typst');
const INDEX_PATH = path.join(GENERATED_DIR, 'index.json');

function findTypstBin() {
  const candidates = [
    process.env.TYPST_BIN,
    'typst',
    path.join(os.homedir(), '.local/bin/typst'),
  ].filter(Boolean);

  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf-8' });
    if (res.status === 0) {
      return { bin, version: (res.stdout || '').trim() };
    }
  }
  return null;
}

function walkTypFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTypFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.typ')) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseMetadata(src, relPath) {
  const meta = {
    title: '',
    date: '',
    updated: '',
    description: '',
    tags: [],
    categories: [],
    aliases: [],
    slug: '',
    draft: false,
    hidden: false,
    featured: false,
    mode: 'html',
  };

  for (const line of src.split('\n').slice(0, 40)) {
    const m = line.match(/^\s*\/\/\s*@([a-zA-Z_-]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'title') meta.title = val;
    else if (key === 'date') meta.date = val;
    else if (key === 'updated') meta.updated = val;
    else if (key === 'description' || key === 'summary') meta.description = val;
    else if (key === 'tags') meta.tags = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === 'categories') meta.categories = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === 'aliases') meta.aliases = val.split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === 'slug') meta.slug = val;
    else if (key === 'draft') meta.draft = val === 'true';
    else if (key === 'hidden') meta.hidden = val === 'true';
    else if (key === 'featured' || key === 'home') meta.featured = val === 'true';
    else if (key === 'mode' && ['html', 'svg', 'pdf'].includes(val.toLowerCase())) {
      meta.mode = val.toLowerCase();
    }
  }

  // Fallback title: first `= Heading`
  if (!meta.title) {
    const h = src.match(/^\s*=\s+(.+?)\s*$/m);
    if (h) meta.title = h[1].trim();
  }

  // Derive slug
  if (!meta.slug) {
    meta.slug = relPath
      .replace(/\/index\.typ$/i, '')
      .replace(/\.typ$/i, '')
      .replace(/^\/+|\/+$/g, '');
  }
  if (!meta.title) meta.title = meta.slug;

  // Derive date
  if (!meta.date) {
    const dm = relPath.match(/(\d{4}-\d{2}-\d{2})/);
    if (dm) meta.date = dm[1];
  }
  if (!meta.date) {
    try {
      const gitDate = execFileSync(
        'git',
        ['log', '-1', '--format=%cs', '--', path.join('posts', relPath)],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      if (gitDate) meta.date = gitDate;
    } catch {
      // ignore
    }
  }
  if (!meta.date) {
    const stat = fs.statSync(path.join(POSTS_DIR, relPath));
    meta.date = stat.mtime.toISOString().slice(0, 10);
  }

  return meta;
}

function slugifyHeading(text, seen) {
  const base =
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-') || 'section';
  let candidate = base;
  let n = 2;
  while (seen.has(candidate)) {
    candidate = `${base}-${n++}`;
  }
  seen.add(candidate);
  return candidate;
}

function stripTags(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function countWords(text) {
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_]+/g) || [])
    .length;
  const wordCount = cjk + latin;
  const readingTime = Math.max(1, Math.ceil(cjk / 380 + latin / 220));
  return { wordCount, readingTime };
}

function processTypstHtml(rawHtml, title) {
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1].trim() : rawHtml.trim();

  // Strip leading <h1> or <h2> when it duplicates the page title (Typst 0.15 emits <h2> for `=`)
  let shiftDepth = 0;
  const firstHeading = body.match(/^\s*<(h[12])[^>]*>([\s\S]*?)<\/\1>/i);
  if (firstHeading) {
    const hText = stripTags(firstHeading[2]).replace(/^\d+(?:\.\d+)*\s+/, '').trim();
    if (!title || hText === title) {
      body = body.slice(firstHeading[0].length).trim();
      if (firstHeading[1].toLowerCase() === 'h2') {
        shiftDepth = -1;
      }
    }
  }

  // Normalize heading levels and attach deterministic IDs to h2-h4 for TOC
  const seenIds = new Set();
  const headings = [];
  body = body.replace(/<(h[1-5])([^>]*)>([\s\S]*?)<\/\1>/gi, (_full, tag, attrs, inner) => {
    const rawDepth = parseInt(tag[1], 10) + shiftDepth;
    const depth = Math.max(2, Math.min(4, rawDepth));
    const text = stripTags(inner);
    const idMatch = attrs.match(/\bid="([^"]+)"/i);
    const slug = idMatch ? idMatch[1] : slugifyHeading(text, seenIds);
    seenIds.add(slug);
    headings.push({ depth, slug, text });
    const cleanAttrs = attrs.replace(/\s*\bid="[^"]*"/gi, '');
    return `<h${depth} id="${slug}"${cleanAttrs}>${inner}</h${depth}>`;
  });

  // Wrap bare <table> in .table-wrap for horizontal scroll
  body = body.replace(/<table\b([\s\S]*?)<\/table>/gi, '<div class="table-wrap"><table$1</table></div>');

  // Make Typst html.frame math SVGs adapt seamlessly to light/dark themes via currentColor
  body = body.replace(
    /(<(?:span|div)\s+class="typst-math-(?:inline|block)">)([\s\S]*?)(<\/(?:span|div)>)/gi,
    (_m, open, inner, close) =>
      `${open}${inner.replace(/\b(fill|stroke)="#000000"/gi, '$1="currentColor"')}${close}`
  );

  const plainText = stripTags(body);
  return { html: body, headings, plainText };
}

function runTypst(bin, args) {
  const res = spawnSync(bin, args, { encoding: 'utf-8' });
  return {
    ok: res.status === 0,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function main() {
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const typFiles = walkTypFiles(POSTS_DIR);

  if (typFiles.length === 0) {
    fs.writeFileSync(INDEX_PATH, '[]\n', 'utf-8');
    console.log('[typst] No .typ posts found under posts/.');
    return;
  }

  const typstInfo = findTypstBin();
  if (!typstInfo) {
    console.warn(
      `[typst] Warning: \`typst\` CLI not found on PATH. Skipping compilation of ${typFiles.length} .typ file(s).`
    );
    if (!fs.existsSync(INDEX_PATH)) {
      fs.writeFileSync(INDEX_PATH, '[]\n', 'utf-8');
    }
    return;
  }

  console.log(`[typst] Using ${typstInfo.version} — compiling ${typFiles.length} document(s)...`);

  // Clean previous public/typst output to avoid stale files
  fs.rmSync(PUBLIC_TYPST_DIR, { recursive: true, force: true });
  fs.mkdirSync(PUBLIC_TYPST_DIR, { recursive: true });

  const artifacts = [];

  for (const absFile of typFiles) {
    const relPath = path.relative(POSTS_DIR, absFile).replace(/\\/g, '/');
    const src = fs.readFileSync(absFile, 'utf-8');
    const meta = parseMetadata(src, relPath);
    if (meta.draft || meta.hidden) {
      console.log(`[typst] Skipping ${relPath} (${meta.hidden ? 'hidden' : 'draft'})`);
      continue;
    }
    const outAssetDir = path.join(PUBLIC_TYPST_DIR, meta.slug);
    fs.mkdirSync(outAssetDir, { recursive: true });

    // 1. Copy original .typ source & compile original PDF
    const typFilename = `${path.basename(meta.slug)}.typ`;
    const typAbsPath = path.join(outAssetDir, typFilename);
    fs.copyFileSync(absFile, typAbsPath);
    const sourceUrl = `/typst/${meta.slug}/${typFilename}`;

    const pdfFilename = `${path.basename(meta.slug)}.pdf`;
    const pdfAbsPath = path.join(outAssetDir, pdfFilename);
    const pdfRes = runTypst(typstInfo.bin, [
      'compile',
      '--root',
      POSTS_DIR,
      '--format',
      'pdf',
      absFile,
      pdfAbsPath,
    ]);

    if (!pdfRes.ok) {
      console.error(`[typst] Failed to compile PDF for ${relPath}:\n${pdfRes.stderr}`);
      continue;
    }

    const pdfUrl = `/typst/${meta.slug}/${pdfFilename}`;
    let html = '';
    let headings = [];
    let svgPages = [];
    let plainText = src;

    if (meta.mode === 'html') {
      const tmpHtml = path.join(os.tmpdir(), `typst-${meta.slug.replace(/\//g, '_')}.html`);
      const tmpTyp = path.join(path.dirname(absFile), `.__html_math_${path.basename(absFile)}`);
      // Typst 0.15 HTML 模式默认输出原生 MathML，在 Linux 下易回退为无衬线 Noto Sans Math 导致公式“退化”。
      // 此处自动注入 #show math.equation 包装为 html.frame 矢量 SVG（New Computer Modern Math），
      // 随后将 #000000 替换为 currentColor 以无缝适配日夜主题，字号与正文 16.32px 保持视觉等大。
      const mathPreamble = [
        '#show math.equation: it => context {',
        '  if target() == "html" {',
        '    if it.block {',
        '      html.elem("div", attrs: (class: "typst-math-block"), html.frame({ set text(size: 12pt); it }))',
        '    } else {',
        '      html.elem("span", attrs: (class: "typst-math-inline"), html.frame({ set text(size: 11.4pt); it }))',
        '    }',
        '  } else {',
        '    it',
        '  }',
        '}',
        '',
      ].join('\n');

      let htmlRes = { ok: false, stdout: '', stderr: '' };
      try {
        fs.writeFileSync(tmpTyp, mathPreamble + src, 'utf-8');
        // Try with `--features html` first (Typst 0.13-0.15), fallback without flag
        htmlRes = runTypst(typstInfo.bin, [
          'compile',
          '--root',
          POSTS_DIR,
          '--features',
          'html',
          '--format',
          'html',
          tmpTyp,
          tmpHtml,
        ]);
        if (!htmlRes.ok && /unexpected argument '--features'/i.test(htmlRes.stderr)) {
          htmlRes = runTypst(typstInfo.bin, [
            'compile',
            '--root',
            POSTS_DIR,
            '--format',
            'html',
            tmpTyp,
            tmpHtml,
          ]);
        }
      } finally {
        fs.rmSync(tmpTyp, { force: true });
      }

      if (htmlRes.ok && fs.existsSync(tmpHtml)) {
        const rawHtml = fs.readFileSync(tmpHtml, 'utf-8');
        fs.rmSync(tmpHtml, { force: true });
        const processed = processTypstHtml(rawHtml, meta.title);
        html = processed.html;
        headings = processed.headings;
        plainText = processed.plainText;
      } else {
        console.warn(
          `[typst] HTML export failed for ${relPath}, falling back to SVG pages:\n${htmlRes.stderr}`
        );
        meta.mode = 'svg';
      }
    }

    if (meta.mode === 'svg') {
      const svgTemplate = path.join(outAssetDir, 'page-{0p}.svg');
      const svgRes = runTypst(typstInfo.bin, [
        'compile',
        '--root',
        POSTS_DIR,
        '--format',
        'svg',
        absFile,
        svgTemplate,
      ]);
      if (svgRes.ok) {
        svgPages = fs
          .readdirSync(outAssetDir)
          .filter((f) => /^page-\d+\.svg$/i.test(f))
          .sort()
          .map((f) => `/typst/${meta.slug}/${f}`);
      } else {
        console.warn(`[typst] SVG export failed for ${relPath}, falling back to PDF embed.`);
        meta.mode = 'pdf';
      }
    }

    const { wordCount, readingTime } = countWords(plainText);
    const description =
      meta.description ||
      plainText.replace(/\s+/g, ' ').trim().slice(0, 140) + (plainText.length > 140 ? '…' : '');

    artifacts.push({
      slug: meta.slug,
      title: meta.title,
      date: meta.date,
      updated: meta.updated || undefined,
      description,
      tags: meta.tags,
      categories: meta.categories,
      aliases: meta.aliases,
      draft: meta.draft,
      hidden: meta.hidden,
      featured: meta.featured,
      mode: meta.mode,
      pdfUrl,
      sourceUrl,
      svgPages,
      html,
      headings,
      wordCount,
      readingTime,
      sourcePath: relPath,
    });

    console.log(`[typst] Compiled ${relPath} -> mode=${meta.mode}, pdf=${pdfUrl}`);
  }

  fs.writeFileSync(INDEX_PATH, JSON.stringify(artifacts, null, 2) + '\n', 'utf-8');
}

main();
