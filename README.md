# yzctzl.github.io

个人综合技术与随笔博客，基于 Astro 5 + Bun 自研纯黑白极简样式，采用 GitHub Actions 云端自动构建，日常写作无需本地编译。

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
- **首页精选控制**：所有文章默认均收录在「归档」与「标签」页；在文章 Frontmatter 中添加 `featured: true`（或 `home: true`）即可展示在首页精选列表中；
- 支持**无 Frontmatter 的裸 `.md` 文件**（自动提取首个 `#` 一级标题、文件名日期或 Git 提交时间）；
- 支持 KaTeX 数学公式（`$...$` / `$$...$$`）、GFM 学术三线表、Mermaid 图表（按需懒加载 + 随日夜切换自动重绘）以及代码文件名栏、行高亮（```` ```c title="foo.c" {3,5-7} ````）、复制与折叠。

### 2. 发布 Typst 文章（HTML + PDF 双输出）
在 `posts/<年份>/` 下放入 `.typ` 文件：

```typst
// @title: 文章标题
// @date: 2026-12-27
// @tags: Typst, 系统
// @featured: true
// @mode: html   // 可选：html（默认）| svg | pdf
```

CI 会自动编译生成响应式的网页正文 + 原版 PDF（文章顶部提供「下载原版 PDF」按钮）。

### 3. 发布独立单页
把单页 HTML 或完整目录放入 `standalone/`：

- `standalone/demo-page-01.html` → 自动映射为 `https://yzctzl.github.io/demo-page-01/`
- `standalone/my-app/index.html`（含同目录 JS/CSS/资源）→ 自动映射为 `https://yzctzl.github.io/my-app/`

默认**仅支持直链直达，不曝光在导航和搜索中**；如需展示在 `/labs/` 索引页，在 `src/site.config.ts` 的 `labs` 数组中显式登记即可。

## 本地预览（可选）

```bash
bun install
bun run dev      # 开发预览
bun run check    # TypeScript 与 Astro 静态检查
bun run build    # 完整生产构建（含 Typst、Pagefind 中文搜索与 standalone 同步）
bun run preview  # 预览生产产物（可实测 Cmd/Ctrl + K 全文检索）
```
