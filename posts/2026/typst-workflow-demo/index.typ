// @title: Typst 双输出工作流：一份源码，同步生成网页正文与原版 PDF
// @date: 2026-12-27
// @tags: Typst, 排版, PDF, 工程实践
// @description: 完整演示将 .typ 源文件直接放入 posts/ 目录后的双输出构建流水线：云端 CI 在构建期同步产出适合打印存档的原版排版 PDF 与纯黑白响应式 HTML 网页正文，内置矢量级数学公式渲染、自动目录提取与原版 PDF 下载入口，并支持按需切换 svg 矢量页或 pdf 内嵌模式以适配复杂版面。
// @featured: true
// @mode: html

#set document(title: "Typst 双输出工作流：一份源码，同步生成网页正文与原版 PDF", author: "yzctzl")
#set page(paper: "a4", margin: (x: 2.2cm, y: 2.4cm))
#set text(font: ("Source Serif 4", "Noto Serif CJK SC"), size: 10.5pt, lang: "zh")
#set heading(numbering: "1.1")
#show raw: set text(font: ("Maple Mono CN", "Maple Mono", "Noto Sans Mono CJK SC", "DejaVu Sans Mono"), size: 9.2pt)

= Typst 双输出工作流：一份源码，同步生成网页正文与原版 PDF

在技术长文、协议规范与带有严密公式推导的笔记中，Markdown 往往在跨页打印与版面控制上捉襟见肘，而传统的 LaTeX 工具链又过于沉重。借助单文件原生二进制的 *Typst*，我们可以在博客中直接维护 `.typ` 源文件。

== 双输出构建机制

把 `.typ` 文件放入 `posts/<slug>/index.typ` 后，`scripts/build-typst.mjs` 在云端 CI 构建期自动执行两项任务：

+ 编译一份标准排版、适合存档与打印的 *原版 PDF*，并在文末提供「下载源码 (.typ)」与「下载原版 PDF」按钮；
+ 默认同时编译为与本站纯黑白极简风格完全一致的 *响应式 HTML 正文*，并自动提取二级与三级标题挂载到顶部浮动下拉目录。

对于依赖复杂多栏排版、精密矢量图示或严格分页的文档，只需在文件顶部将注释切换为 `// @mode: svg` 或 `// @mode: pdf`，即可无损保留 Typst 原始矢量页面版面，且矢量模式内置夜间反色阅读开关。

== 数学公式与推导

以通信与音视频编解码中常见的率失真优化（Rate-Distortion Optimization, RDO）为例，编码器在给定码率约束下最小化拉格朗日代价函数：

$ J(m) = D(m) + lambda dot R(m) $

其中 $D(m)$ 表示候选编码模式 $m$ 的失真度量（如 SSE 或 SATD），$R(m)$ 为对应比特消耗，拉格朗日乘子 $lambda$ 与量化步长 $Q$ 满足经验关系：

$ lambda = c dot Q^2, quad c approx 0.85 $

== 头部元数据约定

Typst 文件无需额外配置文件，直接在文件开头用注释声明即可：

```typst
// @title: 文章标题（省略则自动提取首个 = 标题）
// @date: 2026-12-27
// @tags: Typst, 音视频, 算法
// @description: 简短摘要（省略则自动截取正文）
// @mode: html   // 可选值：html（默认）| svg | pdf
```

== 模式对比

#table(
  columns: (auto, 1fr, 1fr),
  inset: 8pt,
  table.header([*输出模式*], [*适用场景*], [*阅读体验*]),
  [`html`（默认）], [技术文章、算法推导、读书笔记], [原生跟随博客黑白日夜主题、支持目录与全文搜索],
  [`svg`], [简历、多栏论文、精密版式文档], [100% 还原 Typst 矢量版面，支持夜间反色切换],
  [`pdf`], [超长规范手册、需浏览器原生缩放打印], [直接内嵌 PDF 预览并提供下载链接],
)

== 小结

当本机未安装 `typst` CLI 时，本地构建脚本会自动打印友好提示并跳过 `.typ` 编译；推送至 GitHub 后，GitHub Actions 会自动安装官方 `typst` 与 `Noto CJK` 字体完成云端零痛点发布。
