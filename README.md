# yzctzl.github.io

个人技术笔记与随笔博客，基于 **Astro 5 + Bun + Pagefind + KaTeX + Mermaid + Typst** 自研纯黑白极简排版主题，采用 GitHub Actions 云端自动构建与部署，日常写作无需本地编译。

## 项目结构

```text
├── posts/<年份>/<slug>/     # 文章源码（.md / .typ）与同目录无损配图
├── standalone/              # 完全独立的原生 HTML 单页（直链可达，默认不曝光）
├── public/                  # 静态资源（robots.txt、favicon、Giscus 极简主题等）
├── scripts/
│   ├── build-typst.mjs      # 编译 posts/**/*.typ -> 网页正文/矢量公式 + 原版 PDF + .typ 源码
│   └── sync-standalone.mjs  # 在 Pagefind 索引之后将 standalone/ 原样同步至 dist/
├── src/
│   ├── site.config.ts       # 站点全局配置（作者、联系方式、导航、协议、Giscus、Labs）
│   ├── content.config.ts    # Astro Content Collection Schema（兼容旧 Hexo 字段与裸文档）
│   ├── layouts/             # BaseLayout（字体加载、零闪烁主题初始化、SEO/防抓取 Meta）
│   ├── components/          # 页面 UI 组件（Header、Footer、Toc、LicenseNotice、Lightbox 等）
│   ├── scripts/             # 解耦的前端交互 TS 模块（剪贴板、TOC、看图、搜索、返回顶部等）
│   ├── styles/              # 按职责分层的 7 个样式模块，由 global.css 按层序统一引入
│   ├── lib/                 # 构建期工具（文章聚合 posts.ts、Markdown/Shiki 插件、黑白代码主题）
│   └── pages/               # 路由页面（首页、归档、标签、文章详情、旧链重定向、RSS、404）
└── .github/workflows/
    └── deploy.yml           # 推送 main 分支自动构建并发布至 GitHub Pages
```

## 日常写作与发布

### 1. 发布 Markdown 文章
在 `posts/<年份>/` 下新建目录或单文件并推送至 `main` 即可自动上线：

```text
posts/
└── 2026/
    └── my-article/
        ├── index.md
        └── diagram.png       # 在正文中使用 ![说明](./diagram.png)
```

- 支持标准 Frontmatter（`title`、`date`、`updated`、`tags`、`description`、`aliases`、`featured`、`draft`）；
- **首页文章列表控制**：所有文章默认均收录在「归档」与「标签」页；在 Frontmatter 中添加 `featured: true`（或 `home: true`）即可展示在首页；
- 支持**无 Frontmatter 的裸 `.md` 文件**（自动提取首个 `#` 一级标题、文件名日期或 Git 提交时间）；
- 支持静态 KaTeX 数学公式（点击/悬停一键复制 LaTeX）、学术三线表、中英 2:1 对齐代码块（32 行滚动上限、文件名栏、行高亮、复制与整行折叠）、按需加载 Mermaid 图表（复制源码、折叠、全屏缩放并支持文字框选复制）以及全屏手抓看图。

### 2. 发布 Typst 文章（HTML + 原版 PDF + 源码）
在 `posts/<年份>/` 下放入 `.typ` 文件：

```typst
// @title: 文章标题
// @date: 2026-12-27
// @tags: Typst, 系统
// @description: 文章摘要
// @featured: true
// @mode: html   // 可选：html（默认）| svg | pdf
```

CI 会自动编译生成响应式的黑白 HTML 正文（内置矢量数学公式），并在文末版权声明上方提供「下载源码 (.typ)」与「下载原版 PDF」按钮。

### 3. 发布独立单页
把单页 HTML 或完整目录放入 `standalone/`：

- `standalone/demo-page-01.html` → 自动映射为 `https://yzctzl.github.io/demo-page-01/`
- `standalone/my-app/index.html`（含同目录 JS/CSS/资源）→ 自动映射为 `https://yzctzl.github.io/my-app/`

默认**仅支持直链访问，不曝光在导航和全站搜索中**；如需展示在 `/labs/` 索引页，在 [src/site.config.ts](src/site.config.ts) 的 `labs` 数组中显式登记即可。

## 本地命令（可选）

```bash
bun install      # 安装依赖
bun run dev      # 开发预览
bun run check    # Typst 编译 + TypeScript 与 Astro 静态类型检查
bun run build    # 完整生产构建（Typst + Astro + Pagefind 中文索引 + standalone 同步）
bun run preview  # 预览 dist/ 生产产物（可完整体验 Cmd/Ctrl + K 搜索）
```

## 许可协议

全站内容默认采用 **CC BY-ND 4.0（署名—禁止演绎 4.0 国际许可协议）**，欢迎个人、搜索引擎及非 Anthropic AI 遵循主协议署名传播，同时将 Anthropic PBC 及其一切关联方与爬虫明确排除在授权之外（详见 [public/robots.txt](public/robots.txt) 与 [src/components/LicenseNotice.astro](src/components/LicenseNotice.astro)）。
