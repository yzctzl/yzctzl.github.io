---
title: "CS336 作业（四）Data"
date: 2026-02-21
tags: ["CS336", "LLM", "Data", "FastText"]
description: "Stanford CS336 Spring 2025 Assignment 4 作业解答与实现记录：实现 Common Crawl 文本提取、语种识别、PII 脱敏、有害内容与 Gopher 过滤、fastText 质量分类器、行级/MinHash 去重，并在 48 核 ARM 上清洗 5000 个 WET 文件，用两张昇腾 910B3 跑完 20 万步预训练与 Paloma 验证。"
---

Stanford CS336（Spring 2025）Assignment 4 围绕预训练语料工程展开：从原始 Common Crawl 网页出发，逐一实现清洗原语与去重算法，最终搭出多进程数据流水线，并用清洗后的数据训练 GPT-2 Small 规模模型，目标是最小化 Paloma `c4_100_domains` 验证集困惑度。

- 代码仓库：[yzctzl/cs336-assignment4-data](https://github.com/yzctzl/cs336-assignment4-data/tree/82297d3)（全部原语单元测试通过）
- 原始问答与日志：[writeup.md](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/writeup.md)
- 硬件环境：数据清洗与去重跑在一台 48 核 aarch64 / 200 GB 内存服务器上；20 万步语言模型预训练跑在 2×昇腾 910B3（64 GB，PCIe，HCCL）上。

## 1. Common Crawl 数据探索与清洗原语

相关模块全部位于 [`cs336_data/filter_cc/`](https://github.com/yzctzl/cs336-assignment4-data/tree/82297d3/cs336_data/filter_cc)。

### `look_at_cc`：原始 WARC / WET 抽样检查

题目要求检查样本 WARC/WET 文件的首条网页并继续向后翻阅统计语种与质量：

- **(a)** 首条网页 URL 为 `http://0371rykj.com/ipfhsb/34.html`（目前已无法访问），原始 HTML 显示是一个工业设备产品介绍页。
- **(b)** 对应 WET 文本里混杂了大量 `title / h1 / p / li` 结构残片，整页只有一句完整连续的句子，其余多为孤立短语，且标题带有垃圾/不良内容特征；若说有用信息，顶多能学到“恒温恒湿试验箱”术语与企业产品页结构。
- **(c)** 适用场景：DOM 结构理解或 B2B SEO 垃圾页检测；不适用场景：对话模型或通用自然语言理解训练。
- **(d)** 继续翻看后续记录，语种涵盖中、英、荷、希腊文等，站点类型混杂电商、成人站、博客、图书馆与政治页；实际翻到 **70 余条以后** 才遇到第一篇像样的高质量正文网页。

### `extract_text`：HTML 正文提取

- **(a) 实现**：[`extract_text.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/extract_text.py) 优先按 UTF-8 解码，失败时调用 `resiliparse.parse.encoding.detect_encoding()` 识别编码，再用 `resiliparse.extract.html2text.extract_plain_text` 提取纯文本。
- **(b) 与 WET 对比**：自己提取的文本排版偏散，仍残留不少 `th / ul` 等表格与列表零碎条目，相比之下 Common Crawl 官方生成的 WET 更干净，因此后续大批量流水线直接基于 WET 处理。

### `language_identification`：语种识别

- **(a) 实现**：[`identify_language.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/identify_language.py) 封装 fastText `lid.176.bin`，返回主语种标签与置信度。
- **(b) 风险与缓解**：误分类或中英等混合语言页面若处理不当，会污染下游模型输出分布；高要求场景应结合全标签概率分布并设置合适置信度阈值，避免只看 top-1 硬截断。
- **(c) 抽样误差与阈值**：抽检中 WARC 第 49 条明显是英文污染页，分类器却判为 `fr` 且置信度仅 `0.2117`；综合抽样观察，将过滤置信度阈值设为 **`0.6`** 较为合适。

### `mask_pii`：个人敏感信息脱敏

[`mask_pii.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/mask_pii.py) 实现了题面要求的 (1) 邮箱（`|||EMAIL_ADDRESS|||`）、(2) 电话号码（`|||PHONE_NUMBER|||`）、(3) IPv4 地址（`|||IP_ADDRESS|||`）正则替换与计数。

- **(4) 局限与下游风险**：正则对真实姓名、住址、IPv6 或非标准写法（例如邮箱把 `@` 写成 `#`、各国异构电话号）几乎无能为力，同时又会把普通长数字误伤；要缓解这类问题需引入基于模型的实体识别过滤器。
- **(5) 实测误伤样例（False Positive）**：一段视频 URL 中的连续数字被误判为电话号码并替换，留下截断残骸：

```text
原始：http://www.56.com/n_v162_/c50_/22_/19_/lily_zl_/126612472712hd_/648000_/0_/49549788.swf
脱敏：http://www.56.com/n_v162_/c50_/22_/19_/lily_zl_/|||PHONE_NUMBER|||12hd_/648000_/0_/49549788.swf
```

### `harmful_content`：NSFW 与毒性过滤

[`harmful_content.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/harmful_content.py) 接入 Dolma 基于 Jigsaw 训练的两个 fastText 分类器（(1) NSFW、(2) Toxic Speech）。

- **(3) 风险与缓解**：一刀切硬删 NSFW/Toxic 文档容易引发数据分布偏移和正常语境的语义损失，更稳妥的做法是保留分级软标签并结合上下文复核。
- **(4) 抽样观察**：分类器在英文以外几乎失效——例如 WARC 首条明显带成人标题的中文页，被以 `1.0` 的满置信度判成了 `non-nsfw`。

### `gopher_quality_filters`：Gopher 启发式质量过滤

- **(a) 实现**：[`gopher_quality_filters.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/gopher_quality_filters.py) 实现题面指定的四条 Gopher 规则（词数 50–100,000、平均词长 3–10、省略号结尾行占比 ≤ 30%、含字母词占比 ≥ 80%）。
- **(b) 误杀样例**：抽检中 `USNCCM 13` 学术会议页面整体内容可读，但因大量缩写与编号导致平均词长只有 `2.73 < 3.0`，被该规则误杀。

### `quality_classifier`：fastText 质量分类器

基础版本见 [`quality_classifier_train.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/quality_classifier_train.py) 与 [`classify_quality.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/filter_cc/classify_quality.py)（通过 `test_classify_quality`）。面向 Leaderboard 场景，则在 [`3.2_fast_paloma_vs_cc.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/leaderboard/classifier/3.2_fast_paloma_vs_cc.py) 中按如下策略重构训练：

- 以经 Gopher 过滤与行去重后的 CC WET 作为负样本，以 `c4_100` 分布作为正样本（注意：这种采样策略会把部分质量不错的 CC 网页如课程大纲也划进负样本）；
- 加强文本归一化并对正样本重复采样 3–5 倍（`94b482c`），固定 `wordNgrams=3`，指定 `autotuneValidationFile` 按 F1 自动调参 720 秒；
- 训练后执行 `model.quantize(cutoff=2_000_000, retrain=True)` 导出 `.ftz` 量化模型（`9e44ce5`），显著降低多进程并发加载时的内存占用与启动耗时。

## 2. 去重（Deduplication）

实现位于 [`cs336_data/deduplication/`](https://github.com/yzctzl/cs336-assignment4-data/tree/82297d3/cs336_data/deduplication)：

- **`exact_deduplication`**（[`exact_deduplication.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/deduplication/exact_deduplication.py)）：两遍扫描语料——第一遍用行哈希统计频次以控制内存，第二遍仅保留全局只出现一次的行，快速清除同站重复页眉、导航与页脚。
- **`minhash_deduplication`**（[`minhash_deduplication.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/deduplication/minhash_deduplication.py)）：先做 NFD 归一化、去重音/标点与空白规整，再构造 word n-gram 的 MinHash 签名并用 LSH 分桶召回候选对，对候选对算精确 Jaccard 相似度并连通分量聚类，每簇随机保留 1 篇。

## 3. Leaderboard 数据流水线与模型训练

### `filter_data` & `inspect_filtered_data`：四阶段清洗与人工复核

生产流水线拆为四个按序执行的脚本（[`cs336_data/leaderboard/`](https://github.com/yzctzl/cs336-assignment4-data/tree/82297d3/cs336_data/leaderboard)）：

1. [`1_filter_cc.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/leaderboard/1_filter_cc.py)：语种识别、NSFW/Toxic 过滤与 Gopher 规则过滤。
2. [`2_dedup.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/leaderboard/2_dedup.py)：精确行去重 + MinHash 文档模糊去重。
3. [`3_classifier.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/leaderboard/3_classifier.py)：加载量化后的 `.ftz` fastText 分类器打分过滤。
4. [`4_tokenize.py`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/cs336_data/leaderboard/4_tokenize.py)：用 GPT-2 tokenizer 编码并追加 `<|endoftext|>`，序列化为 `uint16` 的 `tokens.npy`。

- **`filter_data (b)` 实测耗时**：在 48 核 aarch64 / 200 GB 内存机器上，跑完 5,000 个 WET 文件共耗时约 **12 小时**，其中精确行去重独占约 **2/3（~8 小时）**。按此线性外推，处理全量 Common Crawl（100,000 个 WET 文件）约需 **10 天**。
- **`inspect_filtered_data (a)(b)` 抽样核验**（完整摘录见 [`writeup.md`](https://github.com/yzctzl/cs336-assignment4-data/blob/82297d3/writeup.md#L40-L235)）：
  - **保留样本**：包含 `PHYS 340A` 物理课程大纲、DeepAI 论文摘要、波哥大市长选举深度新闻等可读长文，同时也混入少量博客宣传页。
  - **过滤/修改样本**：Redmine 项目管理导航菜单与 phpBB 论坛 FAQ 模板页被去重整篇剔除；电器导购页和食品百科页中的重复模板行被精确行去重裁剪掉，其余大量低质/非目标语种页被语种识别与 Gopher 规则拦截。

### `tokenize_data` & `train_model`：20 万步预训练与验证曲线

使用作业内置的 GPT-2 Small 规模 `BasicsTransformerLM`（`vocab_size=50257, d_model=768, num_layers=12, d_ff=2048`，RoPE + SwiGLU + RMSNorm，非 Embedding 参数 **84.95M**），在两张昇腾 910B3（64 GB，PCIe，HCCL，BF16，`batch_size=64`，每步 65,536 tokens）上启动训练：

```bash
uv run torch_npu_run --standalone --nproc_per_node=2 \
  scripts/train.py --config-name=experiment/your_data +training.save_checkpoints=True
```

训练从 2 月 19 日 18:18 持续至 21 日 04:03（约 34 小时）跑满 **200,000 步**（约 13.1B tokens）。日志中单轮进度条显示 `3.96 it/s`，但按起止墙钟时间反算平均约 `1.65 it/s`（验证与保存开销等拉低了整体均值，具体细节未进一步深究）。每隔 2,000 步在 Paloma `c4_100_domains` 上验证一次：

| 训练进度 | 评估点 | Paloma 验证集 Loss |
|---:|---:|---:|
| 2,000 steps | #1 | 4.4598 |
| 20,000 steps | #10 | 3.7186 |
| 40,000 steps | #20 | 3.6399 |
| 100,000 steps | #50 | 3.5059 |
| 198,000 steps | #99 | **3.3158**（最终训练 loss `3.2348`） |

![Paloma c4_100_domains 验证集 Loss 曲线](./validation_loss_curve.png)

---

相关链接：[CS336 作业（三）Scaling Laws](/posts/2026/cs336-scaling/) · [CS336 作业（五）Alignment](/posts/2026/cs336-alignment/) · [代码仓库](https://github.com/yzctzl/cs336-assignment4-data/tree/82297d3)
