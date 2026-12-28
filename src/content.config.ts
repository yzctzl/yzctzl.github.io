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
    featured: z.boolean().optional().default(false),
    home: z.boolean().optional().default(false),
    math: z.boolean().optional(),
  }),
});

export const collections = { posts };
