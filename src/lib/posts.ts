/**
 * 文章数据聚合与规范化层（Markdown + Typst 双源统一为 `UnifiedPost`）。
 *
 * 设计要点：
 * - 统一合并 Astro Content Collection（`.md`）与 `scripts/build-typst.mjs` 产出的 `src/generated/typst/index.json`；
 * - 日期格式化统一使用 UTC（`getUTCFullYear` / `getUTCMonth` / `getUTCDate`），避免本地与 GitHub Actions 时区差异导致日期偏移一天；
 * - 首页仅筛选 `featured === true` 的文章，归档与标签页自动包含全量可见（非 `draft` 且非 `hidden`）文章；
 * - 标记 `hidden: true` 的文章保留在仓库 `posts/` 中，但不会生成站点页面，也不会出现在列表、标签、归档、RSS、Sitemap 或搜索索引中。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getCollection, render, type CollectionEntry } from 'astro:content';

export interface PostHeading {
  depth: number;
  slug: string;
  text: string;
}

export interface TypstArtifact {
  slug: string;
  title: string;
  date: string;
  updated?: string;
  description: string;
  tags: string[];
  categories: string[];
  aliases: string[];
  draft?: boolean;
  hidden?: boolean;
  featured?: boolean;
  mode: 'html' | 'svg' | 'pdf';
  pdfUrl?: string;
  sourceUrl?: string;
  svgPages?: string[];
  html?: string;
  headings: PostHeading[];
  wordCount: number;
  readingTime: number;
  sourcePath: string;
}

export interface UnifiedPost {
  kind: 'markdown' | 'typst';
  slug: string;
  title: string;
  date: Date;
  updated?: Date;
  description: string;
  tags: string[];
  categories: string[];
  aliases: string[];
  featured: boolean;
  wordCount: number;
  readingTime: number;
  entry?: CollectionEntry<'posts'>;
  typst?: TypstArtifact;
}

const POSTS_DIR = path.resolve(process.cwd(), 'posts');
const TYPST_INDEX_PATH = path.resolve(process.cwd(), 'src/generated/typst/index.json');

function getGitDate(relFilePath: string): Date | null {
  try {
    const out = execFileSync(
      'git',
      ['log', '-1', '--format=%cI', '--', relFilePath],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (out) {
      const d = new Date(out);
      if (!Number.isNaN(d.getTime())) return d;
    }
  } catch {
    // Ignore when not yet committed or shallow clone
  }
  return null;
}

function parseDateFromSlug(id: string): Date | null {
  const m = id.match(/(?:^|\/)(\d{4}-\d{2}-\d{2})(?:[-_/]|$)/);
  if (m) {
    const d = new Date(`${m[1]}T00:00:00+08:00`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

function extractLeadingH1(body: string): string | null {
  const m = body.match(/^\s*#\s+(.+?)\s*$/m);
  return m ? m[1].replace(/[#*_`]/g, '').trim() : null;
}

function deriveSlug(entryId: string, explicitSlug?: string): string {
  if (explicitSlug) {
    return explicitSlug.replace(/^\/+|\/+$/g, '');
  }
  let cleaned = entryId
    .replace(/\/index\.(md|mdx)$/i, '')
    .replace(/\.(md|mdx)$/i, '')
    .replace(/\/index$/i, '');
  cleaned = cleaned.replace(/^\/+|\/+$/g, '');
  return cleaned;
}

export function countWordsAndMinutes(text: string): { wordCount: number; readingTime: number } {
  const clean = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~|-]/g, ' ');
  const cjk = (clean.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (clean.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_]+/g) || [])
    .length;
  const wordCount = cjk + latin;
  const readingTime = Math.max(1, Math.ceil(cjk / 380 + latin / 220));
  return { wordCount, readingTime };
}

function buildExcerpt(raw: string, maxLen = 140): string {
  const stripped = raw
    .replace(/^#\s+.+$/m, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\$\$[\s\S]*?\$\$/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= maxLen) return stripped;
  return `${stripped.slice(0, maxLen).trim()}…`;
}

function loadTypstPosts(): UnifiedPost[] {
  if (!fs.existsSync(TYPST_INDEX_PATH)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(TYPST_INDEX_PATH, 'utf-8')) as TypstArtifact[];
    return raw
      .filter((item) => !item.draft && !item.hidden)
      .map((item) => ({
        kind: 'typst' as const,
        slug: item.slug,
        title: item.title,
        date: new Date(item.date),
        updated: item.updated ? new Date(item.updated) : undefined,
        description: item.description,
        tags: item.tags || [],
        categories: item.categories || [],
        aliases: item.aliases || [],
        featured: Boolean(item.featured),
        wordCount: item.wordCount || 0,
        readingTime: item.readingTime || 1,
        typst: item,
      }));
  } catch {
    return [];
  }
}

export async function getAllPosts(): Promise<UnifiedPost[]> {
  const mdEntries = await getCollection('posts');
  const mdPosts: UnifiedPost[] = [];

  for (const entry of mdEntries) {
    if (entry.data.draft || entry.data.hidden) continue;

    const rawBody = entry.body || '';
    const slug = deriveSlug(entry.id, entry.data.slug);
    const title = entry.data.title || extractLeadingH1(rawBody) || slug;

    let date = entry.data.date;
    if (!date || Number.isNaN(date.getTime())) {
      date = parseDateFromSlug(entry.id) ?? undefined;
    }
    if (!date) {
      const candidatePath = entry.filePath
        ? path.relative(process.cwd(), entry.filePath)
        : path.join('posts', entry.id);
      date = getGitDate(candidatePath) ?? undefined;
    }
    if (!date) {
      const absPath = entry.filePath ? path.resolve(entry.filePath) : path.join(POSTS_DIR, entry.id);
      date = fs.existsSync(absPath) ? fs.statSync(absPath).mtime : new Date();
    }

    const description =
      entry.data.description ||
      entry.data.summary ||
      entry.data.excerpt ||
      buildExcerpt(rawBody);

    const { wordCount, readingTime } = countWordsAndMinutes(rawBody);

    // Deduplicate tags & merge categories only as separate field
    const tags = Array.from(new Set(entry.data.tags || []));
    const categories = Array.from(new Set(entry.data.categories || []));
    const aliases = Array.from(new Set(entry.data.aliases || []));

    mdPosts.push({
      kind: 'markdown',
      slug,
      title,
      date,
      updated: entry.data.updated,
      description,
      tags,
      categories,
      aliases,
      featured: Boolean(entry.data.featured || entry.data.home),
      wordCount,
      readingTime,
      entry,
    });
  }

  const typstPosts = loadTypstPosts();
  const all = [...mdPosts, ...typstPosts];
  all.sort((a, b) => b.date.getTime() - a.date.getTime());
  return all;
}

export async function renderMarkdownPost(entry: CollectionEntry<'posts'>) {
  return render(entry);
}

/**
 * 统一按 UTC 提取 YYYY-MM-DD，防止 YAML 无时区日期（如 `2023-04-08`）在负时区机器上退回前一天。
 */
export function formatDateISO(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatMonthDay(d: Date): string {
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${m}-${day}`;
}

export function getTagMap(posts: UnifiedPost[]): Map<string, UnifiedPost[]> {
  const map = new Map<string, UnifiedPost[]>();
  for (const post of posts) {
    for (const tag of post.tags) {
      const list = map.get(tag) || [];
      list.push(post);
      map.set(tag, list);
    }
  }
  return map;
}
