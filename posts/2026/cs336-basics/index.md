---
title: "CS336 作业（一）Basics"
date: 2026-01-08
featured: true
tags: ["CS336", "LLM", "Transformer", "PyTorch"]
description: "Stanford CS336 Spring 2025 Assignment 1 作业解答与实现记录：从零实现 byte-level BPE 分词器、Pre-Norm Transformer（RMSNorm / SwiGLU / RoPE）、AdamW 与训练循环，完成 GPT-2 XL 参数量、FLOPs、显存与训练时长核算，并在笔记本 RTX 2060 Max-Q 上跑完 TinyStories 训练与消融实验。"
---

Stanford CS336（Spring 2025）Assignment 1 要求在不调用 `torch.nn` / `torch.nn.functional` / `torch.optim` 现成算子的前提下，从零实现包括： BPE 分词器、Transformer LM、Cross-Entropy、AdamW、训练循环与文本解码等等在内的一套完整的 LLM 流程，并计算资源，绘制实验记录等。

- 代码仓库：[yzctzl/cs336-assignment1-basics](https://github.com/yzctzl/cs336-assignment1-basics/tree/a9407dc)（全部单元测试通过）
- 原始问答记录：[writeup.md](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/writeup.md)
- 实验环境与范围：本地笔记本 GPU 为 RTX 2060 Max-Q，按题面 Low-Resource 建议完成了 TinyStories 训练（2500 步，约 30 分钟）与全部结构消融；需要 H100 的 OpenWebText 主实验与 Leaderboard 未跑。

## 1. BPE 分词器

### `unicode1` / `unicode2`：Unicode 与 UTF-8 编码

**`unicode1`**：考察空字符 `chr(0)` 的表示与打印行为。

- **(a)** `chr(0)` 返回 Unicode 空字符（Null character），表示为 `'\x00'`。
- **(b)** `repr(chr(0))` 会显式展示转义序列 `"'\\x00'"`，而直接 `print(chr(0))` 什么也看不到。
- **(c)** 嵌入字符串（如 `"this is a test" + chr(0) + "string"`）时它仍计入长度，但属于不可打印字符，终端输出时视觉上会被“吃掉”。

**`unicode2`**：考察为什么选 UTF-8 做字节级 BPE，以及 UTF-8 的变长编码特性。

- **(a)** 相比 UTF-8，UTF-16 和 UTF-32 的压缩率更低，且对英文等 ASCII 字符会填充大量 `0x00` 字节，导致分词器不得不把大量词表与合并预算浪费在这些填充字节上。
- **(b)** 逐字节调用 `bytes([b]).decode("utf-8")` 的写法错误，因为 UTF-8 是变长编码，多字节字符拆成单字节后无法独立解码。例如 `'牛'.encode("utf-8")` 为 `b'\xe7\x89\x9b'`，逐字节解码会直接触发 `UnicodeDecodeError`。
- **(c)** 例如 `b'\xF0\xF1'`。UTF-8 规定双字节序列的首字节高 3 位必须为 `110`（`0xC0–0xDF`），`0xF0` 是四字节引导字节，后续字节也不满足续字节 `10xxxxxx` 规则，无法解码为任何 Unicode 字符。

### `train_bpe` / `tokenizer`：分词器实现

作业要求实现 byte-level BPE 训练（初始 256 字节词表 + 特殊 token 切分 + GPT-2 正则预分词 + 频次相等时按字典序较大 pair 打破平局）以及支持流式编码的 `Tokenizer` 类：

- [`cs336_basics/pretokenization.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/pretokenization.py)：按 `<|endoftext|>` 边界切分文件块并用多进程执行正则预分词，避免跨文档合并。
- [`cs336_basics/bpe.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/bpe.py)：在预分词频次表上统计相邻字节对并迭代合并，增量更新受影响的 pair 计数，避免每轮全表重扫。
- [`cs336_basics/tokenizer.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/tokenizer.py)：实现 `from_files`、`encode`、`encode_iterable`（惰性流式读取大文件）与 `decode`（非法字节用 `errors="replace"` 替换为 U+FFFD）。

### `train_bpe_tinystories` / `train_bpe_expts_owt`：训练耗时与性能剖析

题目要求分别在 TinyStories（`vocab_size=10,000`）和 OpenWebText（`vocab_size=32,000`）上训练并序列化词表，记录耗时、峰值内存、最长 token，并对训练过程做 profile。

| 数据集 | 词表大小 | CPU 核心 | 耗时 | 峰值内存 | 最长 Token |
|---|---:|---:|---:|---:|---|
| `TinyStoriesV2-GPT4-train.txt` | 10,000 | 16 核 | ~100 s | ~120 MB | `b' accomplishment'` |
| `owt_train.txt` | 32,000 | 1 核 | ~1,200 s | ~9.6 GB | 32 次重复的 `ÃƒÃ‚...`（64 字节双重编码乱码序列） |

- **TinyStories 最长 token**：`b' accomplishment'` 是完整常见英文词，符合故事语料分布。
- **OpenWebText 最长 token**：64 字节的 `b'\xc3\x83\xc3\x82...'`（解码为反复出现的 `ÃƒÃ‚...`），说明网页语料中混杂了大量重复编码损坏文本，高频重复片段会被 BPE 不断合并成极长 token。
- **两套词表对比**：TinyStories 与 OpenWebText 约有一半的 merge 规则重合（基础高频英文子词共享），其余部分随领域差异分化。
- **Profile 结果**：最初用 `cProfile` 分析发现约 95% 的时间耗在预分词阶段的 `multiprocessing.Pool` 中；改用低开销采样工具 `py-spy` 观测更方便：

```bash
py-spy record --pid $(pgrep -f "python.*bpe_profile.py") --output cs336_basics/experiments/bpe_profile.svg
```

### `tokenizer_experiments`：压缩率、吞吐与 `uint16`

测试脚本见 [`cs336_basics/experiments/tokenizer_experiments.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/experiments/tokenizer_experiments.py)。

- **(a) 各自压缩率（bytes/token）**：TinyStories 词表在 TinyStories 采样文档上为 `4.08`，OpenWebText 词表在 OpenWebText 采样文档上为 `4.40`。
- **(b) 跨领域编码**：用 10K 的 TinyStories 词表去编码 OpenWebText 采样文档，压缩率降到 `4.05`（词表小且缺少网页常见词汇，更多词被拆成更碎的子词）。
- **(c) 编码吞吐估算**：实测编码吞吐约 `6.6 MB/s`，按此推算编码 825 GB 的 The Pile 约需 `35` 小时。
- **(d) 为何用 `uint16` 序列化**：10K 与 32K 词表均远小于 `uint16` 上限（65,535），相比 `int32`/`int64` 可直接省去一半到四分之三的磁盘与内存占用。

## 2. Transformer 架构与资源核算

### 模型组件实现

作业第 3 节要求从零搭建 Pre-Norm Transformer LM（`linear`、`embedding`、`rmsnorm`、`positionwise_feedforward`、`rope`、`softmax`、`scaled_dot_product_attention`、`multihead_self_attention`、`transformer_block`、`transformer_lm`），全部实现在 [`cs336_basics/model.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/model.py)：

- **基础模块**：无偏置 `Linear`（截断正态初始化 $\sigma^2 = 2/(d_{\text{in}}+d_{\text{out}})$）、`Embedding`、内部升精度到 FP32 计算的 `RMSNorm`、减最大值防溢出的数值稳定 `softmax` 与 `SwiGLU`（$d_{\text{ff}} \approx \frac{8}{3} d_{\text{model}}$ 且对齐 64 的倍数）。
- **实现优化（`c555128`、`a9407dc`）**：利用线性性在注意力里合并 QKV 投影、在 SwiGLU 里合并 $W_1, W_3$ 投影；RoPE 用复数乘法实现并预缓存三角函数表；缓存因果掩码避免每步重复构造；后续在 `a9407dc` 修复了 bf16 下 `scaled_dot_product_attention` 的精度问题。

### `transformer_accounting`：GPT-2 参数量与 FLOPs 核算

题面给定 GPT-2 XL 配置：`vocab_size=50,257`、`context_length=1,024`、`num_layers=48`、`d_model=1,600`、`num_heads=25`、`d_ff=6,400`（注意作业架构使用 SwiGLU 且输入输出 Embedding 不共享权重，因此参数量高于原版 1.558B）。

**(a) 可训练参数量与 FP32 加载显存**

设词表大小为 $V$，`d_model` 为 $d$，层数为 $L$：
- `token_embedding` 与 `lm_head` 各占 $Vd$；
- 每层含 2 个 RMSNorm（$2d$）、MHSA 四个投影矩阵（$4d^2$）、SwiGLU 三个矩阵（$3 d d_{\text{ff}}$）；
- 输出前还有 1 个最终 RMSNorm（$d$）。

当 $d_{\text{ff}} = 4d$ 时：

$$
\text{Params} = 16 L d^2 + (2L + 1 + 2V) d
$$

代入 GPT-2 XL 参数得 **2,127,057,600** 个参数，以 FP32（4 字节/参数）仅加载权重约需 **8.5 GB**。

**(b) 单次前向矩阵乘 FLOPs 拆解（$T = 1024$）**

按 $A_{m\times n} B_{n\times p}$ 消耗 $2mnp$ FLOPs，忽略 $O(d)$ 量级的 Embedding / RMSNorm / RoPE / Softmax，单次前向涉及的矩阵乘为：
- 每层 MHSA：`qkv_proj` $(T, d)\times(d, 3d)$、$QK^\top$ $(T, d)\times(d, T)$、$\text{Score}\cdot V$ $(T, T)\times(T, d)$、`output_proj` $(T, d)\times(d, d)$；
- 每层 SwiGLU FFN：`gate`（$W_1, W_3$）$(T, d)\times(d, 2d_{\text{ff}})$、`w2_proj` $(T, d_{\text{ff}})\times(d_{\text{ff}}, d)$；
- 最终 `lm_head`：$(T, d)\times(d, V)$。

合计 **4,513,336,524,800 FLOPs**（约 4.51 TFLOPs）。

**(c) 主要耗时占比**

在 $T=1024$ 下，FFN 约占 **~3.00 TFLOPs**，MHSA 约占 **~1.33 TFLOPs**，FFN 是计算量最大的部分（约占总矩阵乘的 2/3）。

**(d) GPT-2 Small / Medium / Large / XL 横向对比**

| 模型规模 | 配置（$L / d / H$） | FFN FLOPs | MHSA FLOPs | FFN / MHSA |
|---|---|---:|---:|---:|
| GPT-2 Small | 12 / 768 / 12 | 173,946,175,488 | 82,141,249,536 | 2.12× |
| GPT-2 Medium | 24 / 1024 / 16 | 618,475,290,624 | 257,698,037,760 | 2.40× |
| GPT-2 Large | 36 / 1280 / 20 | 1,449,551,462,400 | 555,661,393,920 | 2.61× |
| GPT-2 XL | 48 / 1600 / 25 | ~3.00 × 10¹² | ~1.33 × 10¹² | 2.26× |

随着模型宽度 $d$ 增大（固定 $T=1024$），与 $d^2$ 成正比的 FFN 占比整体上升，而含 $T^2 d$ 的注意力计算占比相对下降。

**(e) 上下文长度增至 16,384**

将 GPT-2 XL 的 $T$ 从 1,024 扩大 16 倍到 16,384：
- 总前向 FLOPs 升至约 **$1.495 \times 10^{14}$**；
- FFN 按 token 数线性增长 16 倍（约 $4.83 \times 10^{13}$ FLOPs）；
- MHSA 中的 $QK^\top$ 与 $\text{Score}\cdot V$ 按 $T^2$ 增长 256 倍，整体升至 **$9.857 \times 10^{13}$ FLOPs**，反超 FFN 成为计算量头号大户（约为 FFN 的两倍）。

## 3. 损失函数、优化器与训练循环

### 核心训练与解码组件实现

作业第 4–6 节要求的训练与推理基础设施全部手写完成并通过测试：

- [`cs336_basics/optimizer.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/optimizer.py)：数值稳定 `cross_entropy`（减最大值并消去 $\log/\exp$）、`SGD`、`AdamW`（用 `torch._foreach_*` 做批量张量更新）、带 warmup 的余弦学习率调度与全局 $\ell_2$ 梯度裁剪；另在 `2528b47` 补了一个初版 `Muon` 优化器。
- [`cs336_basics/data.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/data.py)：基于 `np.memmap` 惰性采样的 batch 数据加载与 checkpoint 保存/恢复。
- [`cs336_basics/train.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/train.py) 与 [`config.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/config.py)：完整训练循环与日志记录，并在 `cbe8fdd` 补入了 `fp16 + GradScaler` 混合精度支持。
- [`cs336_basics/generate.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/generate.py)：支持温度缩放（temperature scaling）、Top-p（nucleus sampling）以及遇 `<|endoftext|>` 提前停止的自回归解码。

### `learning_rate_tuning`：Toy SGD 学习率对比

在题面给出的 10×10 权重二次损失 Toy SGD 上分别测试学习率 `1e1`、`1e2`、`1e3`（跑 10 步）：`1e2` 比 `1e1` 衰减得明显更快，而 `1e3` 直接发散。

### `adamwAccounting`：AdamW 显存、单步 FLOPs 与训练时间核算

题面假设全部张量以 FP32 存储且 $d_{\text{ff}} = 4d$：

**(a) 峰值显存解析表达式**

静态状态包含参数（1×）、梯度（1×）和 AdamW 一/二阶矩（2×），共 $4 \times \text{Params}$。前向需要保留给反向的激活张量按题面清单逐项累加（每层 2 个 RMSNorm、QKV 投影、$Q^\top K$、Softmax、加权和、输出投影、FFN 门控与 $W_2$，再加最终 RMSNorm、logits 与 cross-entropy）：

$$
\text{Activations} = B T \bigl(L(16d + 2HT) + d + 2V\bigr)
$$

总元素数（乘以 4 字节即 FP32 显存）为：

$$
\text{Total Elements} = 4\bigl(16 L d^2 + (2L + 1 + 2V)d\bigr) + B T \bigl(L(16d + 2HT) + d + 2V\bigr)
$$

其中 $2HT$ 展开后含 $T^2$，正是后续 Assignment 2 要用 FlashAttention 消掉的二次项。

**(b) 代入 GPT-2 XL 与 80 GB 显存上限**

代入 GPT-2 XL 参数得 $8{,}508{,}230{,}400 + 3{,}879{,}438{,}336 \times B$ 个 FP32 元素，即：

$$
\text{Memory} \approx 34.03\,\text{GB} + 15.52\,\text{GB} \times B
$$

在 80 GB 显存下 $(80 - 34.03) / 15.52 \approx 2.96$，不做激活重计算时最大 `batch_size` 只能取 **2**。

**(c) 单步 AdamW 的 FLOPs**

按每个参数拆解：weight decay 占 2 FLOPs，一阶矩 $m$ 更新占 3 FLOPs，二阶矩 $v$ 更新占 4 FLOPs，参数更新 $\theta \leftarrow \theta - \alpha_t m / (\sqrt{v} + \epsilon)$ 占 5 FLOPs（标量 $\alpha_t$ 忽略不计），合计 **14 × Params FLOPs**。

**(d) 单卡 A100 训练 400K 步耗时估算**

A100 FP32 峰值算力 19.5 TFLOPs/s，按 50% MFU 计有效算力为 $9.75 \times 10^{12}$ FLOPs/s；总 token 数为 $400{,}000 \times 1024 \times 1024 \approx 4.193 \times 10^{11}$，每 token 按前向 $2N$ + 反向 $4N$ = $6N$ 估算：

$$
t = \frac{6 \times 2.125 \times 10^9 \times 4.193 \times 10^{11}}{9.75 \times 10^{12}} \approx 5.48 \times 10^8\text{ s} \approx 17.4\text{ 年（约 6,350 天）}
$$

若按原版 GPT-2 XL 的 1.558B 参数代入，也需约 **12.75 年**（约 4,654 天）。

## 4. TinyStories 训练、生成与消融实验

模型按作业第 7.2 节基准规模配置（约 17M 非 Embedding 参数）：

```python
vocab_size = 10000
d_model = 512
num_layers = 4
num_heads = 16
d_ff = 1344
context_length = 256
```

### `learning_rate` & `batch_size_experiment`：学习率与批大小调参

- **学习率扫描**：采用从大到小二分试探 `5e-2 -> 1e-2 -> 5e-3 -> 1e-3 -> 5e-4`；验证了题面提到的“edge of stability”经验——模型从发散转为稳定收敛的最优峰值学习率落在 `1e-2` 到 `1e-3` 之间。
- **最终训练结果**：在笔记本 RTX 2060 Max-Q 上设置有效 batch size 为 `32 * 2`（梯度累积 2 步），训练 2,500 步（约 30 分钟），200 步 warmup 后余弦衰减 `4e-3 -> 5e-5`，最终 TinyStories 验证集 loss 降至 **1.61**（优于题面针对低资源环境的 2.00 目标）。
- **批大小对比**：依次测试 `batch_size = 1, 2, 4, 8, 16, 32, 64 (32*2), 128 (32*4)`，在这一实验区间内 batch size 越大，最终验证集 loss 越低。

### `generate`：文本生成样例

用训练好的 checkpoint 调用 [`cs336_basics/generate.py`](https://github.com/yzctzl/cs336-assignment1-basics/blob/a9407dc/cs336_basics/generate.py)，以 `Once upon a time` 为 prompt 采样了多条故事，下面对比一条流畅输出与一条出现重复退化的输出：

```text
User: Once upon a time
Assistant: , there was a little girl named Lily. She loved to play with her toys and eat yummy food. One day, she found a big, red apple in her yard. She was very happy and wanted to eat it all by herself.
Lily took the apple to her mom and said, "Mom, can I have a bite of the apple?" Her mom smiled and said, "Yes, you can have one." Lily was very happy and took the apple home.
Lily ate the apple and felt very happy. She knew that her mom would always be there to help her. And every time she ate her apple, she would say, "Thank you, Mom!" And they lived happily ever after.
<|endoftext|>
```

另一条生成到 `put the pillow on her pillow` 后陷入局部复读循环：

```text
User: Once upon a time
Assistant: , there was a little girl named Sue. Sue loved to play with her toys. One day, she found a big box in her room. She was very excited to see what was inside.
Sue opened the box and found a big, soft pillow. She wanted to wrap the pillow around her pillow. She put the pillow on her pillow and went to her room. Sue was very happy to see her pillow.
Sue put the pillow on her pillow and went to play with her toys. She had a lot of fun with her pillow. When she was done, she put the pillow on her pillow. She was very proud of her pillow. Sue knew that her pillow was special and special.
<|endoftext|>
```

17M 参数的小模型在短叙事语法和主线连贯度上已经可读，但受模型容量、训练 token 预算及采样温度/top-p 参数影响，局部语义容易出现重复绕圈。

### 架构消融实验

- **`layer_norm_ablation`（移除全部 RMSNorm）**：沿用原最优学习率时模型很快发散；把学习率降到原来的 1/10 后能够稳定收敛，但最终验证集 loss 明显差于保留 RMSNorm 的基线。
- **`pre_norm_ablation`（Pre-Norm 改 Post-Norm）**：多组学习率下 Pre-Norm 都能顺畅收敛，而 Post-Norm 很容易卡死在 loss `5–6` 附近，且层数越多现象越明显。
- **`no_pos_emb`（移除 RoPE，即 NoPE）**：去掉显式位置编码后，每一步的 loss 都高于 RoPE 基线，上下文越长差距越明显。
- **`swiglu_ablation`（SwiGLU vs 等参数量 SiLU）**：保持 FFN 参数量近似一致对比，SwiGLU 的验证集 loss 稳定优于无门控 SiLU，约低 1%–5%。

---

相关链接：[深度学习笔记](/posts/2025/dl-roadmap/) · [CS336 作业（二）Systems](/posts/2026/cs336-systems/) · [代码仓库](https://github.com/yzctzl/cs336-assignment1-basics/tree/a9407dc)
