/**
 * Astro 5 静态站点构建配置。
 *
 * 关键架构约定：
 * 1. 图片无损直出：启用 `passthroughImageService()` 跳过 WebP 压缩与缩放，确保技术截图 1:1 像素清晰。
 * 2. Markdown 管线顺序：
 *    - remark：先拦截 ```mermaid（避开 Shiki）→ 剥离裸文档首个 H1 → 解析数学公式 → 货币符号防误触（如 $24 / $120）
 *    - shiki：绑定自研纯黑白极低饱和度双主题，注入文件名顶栏 + 复制/折叠按钮 + 行高亮
 *    - rehype：构建期静态 KaTeX 渲染 → 表格外包横向滚动容器 → 外链自动补全安全属性
 * 3. 独立单页：`standaloneDevIntegration()` 仅用于开发期直出 `standalone/`；生产构建由 `scripts/sync-standalone.mjs` 在 Pagefind 索引后同步，避免私密单页进入搜索。
 */
import { defineConfig, passthroughImageService } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { monoEditorialLight, monoEditorialDark } from './src/lib/shiki-themes.mjs';
import {
  remarkMermaid,
  remarkStripBareH1,
  remarkCurrencyGuard,
  remarkPromoteDisplayMath,
  rehypeTableWrap,
  rehypeExternalLinks,
  rehypeExternalImages,
  shikiCodeBlockTransformer,
} from './src/lib/markdown-plugins.mjs';
import { standaloneDevIntegration } from './src/lib/standalone-integration.mjs';

export default defineConfig({
  // 需与 src/site.config.ts 中的 SITE.site 保持一致
  site: 'https://yzctzl.github.io',
  output: 'static',
  trailingSlash: 'ignore',

  // 禁用构建期有损压缩，保留原始 PNG/JPG 像素精度（配合 global CSS content-box 1:1 渲染）
  image: {
    service: passthroughImageService(),
  },

  integrations: [
    sitemap({
      // 排除 Pagefind 静态检索索引文件
      filter: (page) => !page.includes('/pagefind/'),
    }),
    standaloneDevIntegration(),
  ],

  markdown: {
    syntaxHighlight: 'shiki',
    shikiConfig: {
      themes: {
        light: monoEditorialLight,
        dark: monoEditorialDark,
      },
      // 输出 CSS 变量而非内联色值，实现零 JS 闪烁的日夜代码高亮切换
      defaultColor: false,
      wrap: false,
      transformers: [shikiCodeBlockTransformer()],
    },
    remarkPlugins: [
      remarkMermaid,
      remarkStripBareH1,
      [remarkMath, { singleDollarTextMath: true }],
      remarkCurrencyGuard,
      remarkPromoteDisplayMath,
    ],
    rehypePlugins: [
      [
        rehypeKatex,
        {
          // 关闭严格模式以允许公式内使用中文 \text{...} 零告警
          strict: false,
          trust: true,
          throwOnError: false,
        },
      ],
      rehypeTableWrap,
      rehypeExternalLinks,
      rehypeExternalImages,
    ],
  },

  vite: {
    optimizeDeps: {
      // Pagefind 仅在构建后生成于 dist/pagefind/，开发期无需 Vite 预打包
      exclude: ['pagefind'],
    },
  },
});
