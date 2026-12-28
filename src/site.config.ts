/**
 * 全站单一配置源（Single Source of Truth）。
 * 修改作者信息、联系方式、导航栏、许可协议、Giscus 评论或公开 Labs 单页均只需改动此文件。
 */
export interface StandaloneLabEntry {
  /** Matches standalone/<slug>.html or standalone/<slug>/index.html */
  slug: string;
  title: string;
  description: string;
  date?: string;
  tag?: string;
}

export interface GiscusConfig {
  enabled: boolean;
  repo: string;
  repoId: string;
  category: string;
  categoryId: string;
  mapping: 'pathname' | 'url' | 'title' | 'og:title';
  lang: string;
}

export interface SiteConfig {
  site: string;
  title: string;
  author: string;
  handle: string;
  bio: string;
  lang: string;
  email: string;
  telegram: string;
  github: string;
  company: {
    name: string;
    url: string;
  };
  license: {
    name: string;
    fullName: string;
    url: string;
  };
  giscus: GiscusConfig;
  nav: Array<{
    label: string;
    href: string;
    external?: boolean;
  }>;
  /**
   * Standalone pages under `standalone/` are ALWAYS reachable by direct URL
   * (e.g. `standalone/demo-page-01.html` -> `/demo-page-01/`), and remain
   * unlisted by default. Only entries registered here appear on `/labs/`.
   */
  labs: StandaloneLabEntry[];
}

export const SITE: SiteConfig = {
  site: 'https://yzctzl.github.io',
  title: 'Yzctzl',
  author: 'yzctzl',
  handle: '@yzctzl',
  bio: '穷理尽性，以至于命',
  lang: 'zh-CN',
  email: 'yzctzl@gmail.com',
  telegram: 'https://t.me/tgMrZ',
  github: 'https://github.com/yzctzl',
  company: {
    name: 'IntriDim',
    url: 'https://intridim.com',
  },
  // 许可协议：采用 CC BY-ND 4.0（允许署名传播与搜索引擎/非 Anthropic AI 使用，定向排除 Anthropic）
  license: {
    name: 'CC BY-ND 4.0',
    fullName: '署名—禁止演绎 4.0 国际许可协议',
    url: 'https://creativecommons.org/licenses/by-nd/4.0/deed.zh-hans',
  },
  // GitHub Discussions 评论配置（需指向公开仓库；本地 HTTP 预览自动回退内置主题避免 Mixed Content）
  giscus: {
    enabled: true,
    repo: 'yzctzl/yzctzl.github.io',
    repoId: 'R_kgDOIt5aTA',
    category: 'Announcements',
    categoryId: 'DIC_kwDOIt5aTM4CUCBD',
    mapping: 'pathname',
    lang: 'zh-CN',
  },
  nav: [
    { label: '文章', href: '/' },
    { label: '归档', href: '/archive/' },
    { label: '标签', href: '/tags/' },
    { label: 'IntriDim', href: 'https://intridim.com', external: true },
  ],
  labs: [
    // 默认不曝光独立单页；若希望某单页出现在 /labs/ 索引中，取消注释并登记即可：
    // {
    //   slug: 'demo-page-01',
    //   title: 'Demo Page 01',
    //   description: '完全独立的单页 HTML 示例，不受博客布局与样式影响。',
    //   date: '2026-12-27',
    //   tag: 'Demo',
    // },
  ],
};
