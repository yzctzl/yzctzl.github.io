/**
 * Astro Content Collection 定义（对应 `posts/` 目录下的 Markdown / MDX 文章）。
 *
 * 兼容约定：
 * - 允许无 Frontmatter 的裸 Markdown 文档（所有字段均为 optional，构建期由 `src/lib/posts.ts` 自动补全标题与日期）；
 * - `tags` / `categories` / `aliases` 同时兼容单字符串与数组（承接旧 Hexo 迁移文档）；
 * - `featured`（或别名 `home`）控制是否展示在首页「文章列表」，未标记的文章仍收录在归档与标签页中；
 * - `hidden: true` 用于在网站上彻底隐藏文章（不生成页面、不进首页/归档/标签/RSS/站点地图/搜索），仅保留在仓库源文件中。
 */
import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const stringOrArray = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((val) => {
    if (!val) return [];
    const arr = Array.isArray(val) ? val : [val];
    return arr.map((s) => s.trim()).filter(Boolean);
  });

const posts = defineCollection({
  loader: glob({
    pattern: '**/*.{md,mdx}',
    base: './posts',
  }),
  schema: z.object({
    title: z.string().optional(),
    date: z.coerce.date().optional(),
    updated: z.coerce.date().optional(),
    description: z.string().optional(),
    summary: z.string().optional(),
    excerpt: z.string().optional(),
    tags: stringOrArray,
    categories: stringOrArray,
    aliases: stringOrArray,
    slug: z.string().optional(),
    draft: z.boolean().optional().default(false),
    hidden: z.boolean().optional().default(false),
    featured: z.boolean().optional().default(false),
    home: z.boolean().optional().default(false),
    math: z.boolean().optional(),
  }),
});

export const collections = { posts };
