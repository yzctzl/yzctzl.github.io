---
title: "新博客排版、公式、代码与图表能力验收指南"
date: 2026-12-27
tags: ["Blog", "Markdown", "KaTeX", "Mermaid", "Typst"]
description: "全面展示全新自研黑白极简博客引擎的完整写作工作流与排版规范：涵盖构建期静态 KaTeX 数学公式渲染与货币符号防误触、中英 2:1 严格等宽代码与行高亮折叠、学术论文三线表格、按需加载并自适应日夜主题的 Mermaid 矢量图表，以及零样式干扰的独立单页发布与云端自动部署方案。"
featured: true
---

本文既是新博客引擎的写作参考手册，也是全部核心排版能力的完整验收样例。日常写作时只需在 `posts/` 下新增 `.md` 或 `.typ` 文件（图片直接放在同目录），提交推送到 `main` 分支后，GitHub Actions 会自动完成构建、索引与部署，全程无需本地编译。

## 一、数学公式与货币符号兼容

构建期由 **KaTeX** 完成静态渲染，页面无需加载额外数学排版脚本；中文 `\text{...}` 零告警，且常见货币写法（如单台服务器月费 $24 或预算 $120 左右）不会误触发数学模式。

行内公式示例：视频关键帧呈现时间戳满足 $\mathrm{PTS} = \mathrm{DTS} + \mathrm{CTS}$，其中偏移量 $\mathrm{CTS} \ge 0$。

块级公式与中文标注示例：

$$
\mathcal{L}(\theta) = -\frac{1}{N} \sum_{i=1}^{N} \log P_\theta(y_i \mid x_i) + \lambda \|\theta\|_2^2, \quad \text{其中 } \lambda \in (0, 1)
$$

$$
\mathbf{H}_{\text{quant}}(u, v) = \operatorname{round}\!\left(\frac{\mathbf{F}(u, v)}{Q(u, v)}\right), \qquad \text{峰值信噪比 } \mathrm{PSNR} = 10 \log_{10}\!\left(\frac{\mathrm{MAX}_I^2}{\mathrm{MSE}}\right)
$$

## 二、中英 2:1 等宽对齐与克制语法高亮

代码字体优先使用 `Maple Mono NF CN` / `Maple Mono CN` / `Sarasa Mono SC`，回退 `JetBrains Mono`，并搭配自研极低饱和度黑白语义主题，兼顾长代码与逆向堆栈的长时间阅读舒适度。支持文件名标题栏（`title="..."`）、指定行高亮（`{4,10-12}`）以及一键复制：

```c title="src/flv_tag_header.c" {4,10-12}
#include <stdint.h>
#include <stddef.h>

typedef struct {
    uint8_t  tag_type;       // 0x08=音频, 0x09=视频, 0x12=脚本数据
    uint32_t data_size;      // 24-bit 载荷长度（字节）
    uint32_t timestamp;      // 32-bit 扩展解码时间戳 (DTS, ms)
    uint32_t stream_id;      // 恒为 0
} FlvTagHeader;

int parse_tag_header(const uint8_t *buf, size_t len, FlvTagHeader *out) {
    if (len < 11) return -1; // 头部长度不足，直接返回错误码
    out->tag_type  = buf[0] & 0x1F;
    out->data_size = ((uint32_t)buf[1] << 16) | ((uint32_t)buf[2] << 8) | buf[3];
    out->timestamp = ((uint32_t)buf[7] << 24) | ((uint32_t)buf[4] << 16)
                   | ((uint32_t)buf[5] << 8)  | buf[6];
    out->stream_id = 0;
    return 0;
}
```

### 中英混排 ASCII 框图对齐测试

下面这段 ASCII 框图混合了中文字符与半角符号，在 2:1 严格等宽字体下每一列竖线均应像素级对齐：

```text title="pipeline-ascii.txt"
┌────────────────────┐        ┌────────────────────┐        ┌────────────────────┐
│   posts/ 源目录/   │ ─────▶ │   GitHub Actions   │ ─────▶ │    GitHub Pages    │
│  .md / .typ / 配图 │        │  Typst + Astro CI  │        │  yzctzl.github.io  │
└────────────────────┘        └────────────────────┘        └────────────────────┘
          │                             │                             │
          ▼                             ▼                             ▼
    零本地编译写作              Pagefind 中文索引             standalone/ 独立页
```

## 三、论文式三线表格

GFM 表格采用学术论文经典三线表样式，数值列自动启用等宽数字（`tabular-nums`），窄屏设备自动横向平滑滚动：

| 模块 | 输入来源 | 编译产物 | 路由映射 | 说明 |
| --- | --- | --- | --- | --- |
| Markdown 引擎 | `posts/**/*.md` | 静态 HTML + 优化图片 | `/posts/<slug>/` | 兼容无 Frontmatter 裸文档与旧 Hexo 字段 |
| Typst 双输出 | `posts/**/*.typ` | 响应式 HTML / SVG + 原版 PDF | `/posts/<slug>/` | 顶部提供原版 PDF 下载按钮 |
| 全文检索 | 构建后静态页面 | `dist/pagefind/` | `Cmd/Ctrl + K` | 纯静态中文 CJK 分词检索 |
| 独立单页 | `standalone/*.html` | 原样直出（零样式注入） | `/<name>/` | 默认不曝光在导航，直链即达 |
| 旧链兼容 | `aliases: [...]` | 静态重定向页 | `/2022/ReFLV/` 等 | 2020–2023 历史外链无缝承接 |

## 四、Mermaid 图表（按需懒加载与日夜重绘）

仅在包含 Mermaid 代码块的文章中才会动态加载 Mermaid 渲染器；普通纯文本文章零额外脚本体积。点击右上角切换日间 / 夜间模式，下图会自动以纯黑白配色重新绘制：

```mermaid
flowchart LR
    A[git push main] --> B[build-typst.mjs]
    B --> C[astro build]
    C --> D[pagefind 中文索引]
    D --> E[sync-standalone.mjs]
    E --> F[GitHub Pages 上线]
```

时序图示例：

```mermaid
sequenceDiagram
    participant Author as 作者
    participant Repo as GitHub Repo (main)
    participant CI as GitHub Actions
    participant Pages as yzctzl.github.io
    Author->>Repo: 提交 posts/2026-xxx/index.md + 图片
    Repo->>CI: 触发 deploy.yml 流水线
    CI->>CI: 编译 Typst → 构建 Astro → 生成 Pagefind 索引
    CI->>Pages: 部署静态产物（含 standalone/）
```

## 五、独立单页演示

本仓库同时内置了一个完全独立的 HTML 单页演示：[查看 demo-page-01 ↗](/demo-page-01/)（源文件位于 `standalone/demo-page-01.html`，构建后自动映射为干净路径 `/demo-page-01/`，不受博客任何 CSS 或导航框架干扰）。
