import { defineConfig, passthroughImageService } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { monoEditorialLight, monoEditorialDark } from './src/lib/shiki-themes.mjs';
import {
  remarkMermaid,
  remarkStripBareH1,
  remarkCurrencyGuard,
  rehypeTableWrap,
  rehypeExternalLinks,
  shikiCodeBlockTransformer,
} from './src/lib/markdown-plugins.mjs';
import { standaloneDevIntegration } from './src/lib/standalone-integration.mjs';

export default defineConfig({
  site: 'https://yzctzl.github.io',
  output: 'static',
  trailingSlash: 'ignore',
  image: {
    service: passthroughImageService(),
  },
  integrations: [
    sitemap({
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
      defaultColor: false,
      wrap: false,
      transformers: [shikiCodeBlockTransformer()],
    },
    remarkPlugins: [
      remarkMermaid,
      remarkStripBareH1,
      [remarkMath, { singleDollarTextMath: true }],
      remarkCurrencyGuard,
    ],
    rehypePlugins: [
      [
        rehypeKatex,
        {
          strict: false,
          trust: true,
          throwOnError: false,
        },
      ],
      rehypeTableWrap,
      rehypeExternalLinks,
    ],
  },
  vite: {
    optimizeDeps: {
      exclude: ['pagefind'],
    },
  },
});
