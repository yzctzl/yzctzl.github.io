---
title: "CS336 作业（二）Systems"
date: 2026-02-07
featured: true
tags: ["CS336", "LLM", "Triton", "FlashAttention", "DDP"]
description: "Stanford CS336 Spring 2025 Assignment 2 作业解答与实现记录：围绕 Transformer 训练的性能与显存瓶颈，完成端到端计时、Nsight Systems 算子剖析、混合精度与显存轨迹分析、Triton FlashAttention-2（A100 跑进 20 ms 以内）、多卡 DDP 通信重叠与优化器状态分片。"
---

Stanford CS336（Spring 2025）Assignment 2 重点是单卡并行与多卡并行，覆盖四个部分：Benchmark / Profiling、Triton FlashAttention-2、分布式数据并行（DDP）以及优化器状态分片（Optimizer State Sharding）。

- 代码仓库：[yzctzl/cs336-assignment2-systems](https://github.com/yzctzl/cs336-assignment2-systems/tree/f1e52bc)（全部单元测试通过）
- 原始实验数据与问答：[writeup.md](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/writeup.md)
- 硬件说明：单卡 Profiling、混合精度与基础 Attention 基准在 40 GiB 显存 GPU 上运行（经过尝试 2.7B 及上下文配置会导致 OOM）；FlashAttention-2 Leaderboard 在 A100 上优化；多卡通信与 DDP 先后在 Gloo（CPU）、超算网 4×DCU（RCCL）与 4×昇腾 910B3 PCIe（HCCL）上做的实验。

## 1. 性能基准、Nsight 剖析与显存分析

### `benchmarking_script`：端到端前反向计时

作业要求在 5 种模型规格（`small`、`medium`、`large`、`xl`、`2.7B`，`vocab_size=10,000`，默认 `batch_size=4`）上用 `timeit.default_timer()` 配合 `torch.cuda.synchronize()` 统计 5 步 warmup 后 10 步的平均耗时与波动，并对比去掉 warmup 的差异。代码见 [`cs336_systems/benchmark/script.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/benchmark/script.py)。

在 40 GiB 显存下，`2.7B` 全部 OOM，`xl` 尺寸从 `seq_len=512` 开始 OOM，`large` 在 `1024` 处 OOM。下表为 `batch_size=4` 做 warmup 后的结果（`Step` 列为 `optimizer.step()` 耗时）：

| Model | Context | Forward (ms) | Backward (ms) | Step (ms) | Total (ms) | CV (%) |
|---|---:|---:|---:|---:|---:|---:|
| small | 128 | 21.008 | 32.322 | 8.268 | 61.598 | 5.861 |
| medium | 128 | 39.344 | 59.057 | 16.543 | 114.945 | 3.283 |
| large | 128 | 62.067 | 92.596 | 36.561 | 191.224 | 1.420 |
| xl | 128 | 99.746 | 120.695 | 90.808 | 311.249 | 0.723 |
| small | 512 | 22.067 | 40.793 | 7.183 | 70.043 | 6.094 |
| medium | 512 | 59.422 | 107.057 | 13.587 | 180.067 | 0.783 |
| large | 512 | 114.608 | 199.370 | 35.730 | 349.708 | 0.257 |
| small | 1024 | 47.671 | 106.880 | 5.111 | 159.662 | 0.952 |
| medium | 1024 | 138.719 | 290.854 | 9.994 | 439.567 | 0.095 |

将 `batch_size` 降到 `2` 后，`xl` 可以跑到 `512`（Total `424.263 ms`），`large` 可以跑到 `1024`（Total `476.815 ms`），完整表格见 [`writeup.md`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/writeup.md#L3-L108)。

- **(b) 测量稳定性**：方差整体不大，且模型规模或 `batch_size` 越大，变异系数（CV）越低、计时越稳定。
- **(c) 去掉 warmup 的影响**：平均值相近，但没有 warmup 的 CV 普遍会高一些（CUDA 上下文初始化、缓存分配与频率爬升混入了前几步）。

### `nsys_profile`：Nsight Systems 算子拆解

题目要求用 `nsys profile` 配合 NVTX range 分析前向、反向与优化器步的 CUDA kernel 耗时分布，脚本见 [`cs336_systems/benchmark/nsys_profile.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/benchmark/nsys_profile.py)。固定 `seq_len=512` 测得结果：

| Model | Forward (ms) | Backward (ms) | Step (ms) |
|---|---:|---:|---:|
| small | 30.130 | 48.853 | 17.390 |
| medium | 50.162 | 84.061 | 29.585 |
| large | 108.094 | 177.765 | 65.187 |

按题面 5 个子问回答：

- **(a) 与 Python 计时对比**：基本一致（`nsys` 注入与小模型 launch 开销带来轻微差异）。
- **(b) 耗时最多的 kernel**：单看前向是 GEMM 核 `ampere_bf16_s16816gemm_bf16_128x256_ldg8_f2f_stages_64x3_tn`（调用 109 次）；加上反向后，占比最高的不再是 GEMM，而变成逐元素操作类 kernel（`elementwise_kernel`）。
- **(c) 非 GEMM 的主要耗时核**：`at::native::vectorized_elementwise_kernel`、`at::native::elementwise_kernel` 等逐元素张量操作。
- **(d) 完整训练步 vs 纯前向的占比变化**：加入反向和 AdamW 更新后，矩阵乘占比降到 **16.5%**，而 `vectorized_elementwise_kernel` 类操作升到了 **35% 以上**（涵盖 SwiGLU、RMSNorm 缩放、残差相加、RoPE、激活与归一化梯度及 AdamW 参数更新）。
- **(e) Attention 内 Softmax 与矩阵乘的耗时 vs FLOPs**：Softmax 耗时约为矩阵乘的 **2 倍**。设序列长度为 $L$、头数为 $H$、宽度为 $d$，$QK^\top$ 约需 $2L^2 d$ FLOPs，Softmax 粗略计作 $3L^2 H$，二者计算量之比为：

$$
\frac{\text{FLOPs}(\text{matmul})}{\text{FLOPs}(\text{softmax})} = \frac{2d}{3H} = \frac{2\,d_{\text{head}}}{3}
$$

以 $d_{\text{head}} = 64$ 为例，矩阵乘的 FLOPs 是 Softmax 的 43 倍，却跑得更快——因为 Softmax 属于典型 **memory-bound** 操作，需要对每个头的 $L \times L$ 矩阵反复从 HBM 读写求最大值、求和与归一化。

### `mixed_precision_accumulation` & `benchmarking_mixed_precision`：混合精度

代码见 [`cs336_systems/benchmark/mixed_precision.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/benchmark/mixed_precision.py)。

- **`mixed_precision_accumulation`**：对 1000 次 `0.01` 累加的四组对照表明，累加器保持 FP32 而加数用 FP16 时精度损失可接受；若连累加器也存成 FP16，最终误差会放大约 **20 倍**。
- **`benchmarking_mixed_precision (a)`**：对题面 `ToyModel` 开启 FP16 `autocast` 后各张量 dtype：
  - 模型参数：`FP32`
  - 第一层线性输出（`ToyModel.fc1`）：`FP16`
  - LayerNorm 输出（`ToyModel.ln`）：`FP32`
  - 预测 logits：`FP16`
  - 损失 loss：`FP32`
  - 参数梯度：`FP32`
- **`(b)` LayerNorm 的精度敏感性**：即使用动态范围更大的 BF16，LayerNorm 仍需保留在 FP32 中计算，因为减均值、求方差以及加 $\varepsilon$ 做标准化对尾数精度非常敏感。
- **`(c)` BF16 训练收益**：开启 BF16 混合精度后前反向训练耗时节省约 **35%**，最终结果与 FP32 基本一致。

### `memory_profiling`：显存轨迹与峰值拆解

题目要求对 `2.7B` 做显存快照；受 40 GiB 显存限制，这里以 `large` 模型替代，代码见 [`cs336_systems/benchmark/memory_profiling.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/benchmark/memory_profiling.py)。

**(a) 前向与完整单步训练的显存时间线**

![Large 模型前向传播显存轨迹](./large_forward_pass.png)

![Large 模型单步训练显存轨迹](./large_one_step.png)

三个阶段在图上的界限清晰：前向阶段不断分配并保留激活值，显存逐渐爬升；反向阶段是逐层算出梯度后立即释放对应激活值，显存回落；AdamW 更新是原地操作，基本不会新增显存，因此训练完整一步的峰值和单纯前向阶段使用的显存接近。

**(b) & (c) & (d) 峰值显存与残差张量大小**

| Context | 混合精度（BF16）峰值 | 全精度（FP32）峰值 | 单层残差激活大小（FP32） |
|---:|---:|---:|---:|
| 128 | 15.2 GB | 15.8 GB | 2.5 MB |
| 256 | 18.9 GB | 19.8 GB | 5.0 MB |
| 512 | 27.9 GB | 32.2 GB | 10.0 MB |

序列较短（128）时 BF16 仅省 0.6 GB；到 512 时激活值迅速膨胀，BF16 直接省下 **4.3 GB**。

**(e) 单次最大分配来源**：在 `memory_viz` 调低 Detail 观察，最大单块分配为 **80 MB**，栈回溯指向 `scaled_dot_product_attention`。

## 2. PyTorch Attention、`torch.compile` 与 FlashAttention-2

### `pytorch_attention` & `torch_compile`：基准测试

题目要求固定 `batch_size=8`（去掉 head 维），在 $d_{\text{model}} \in \{16, 32, 64, 128\}$ 与 $\text{seq\_len} \in \{256, 1024, 4096, 8192, 16384\}$ 上分别对比原生 Attention 与 `torch.compile` 版本，以及整模型编译收益。脚本见 [`pytorch_attention.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/pytorch_attention.py)、[`torch_compile_a.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/torch_compile_a.py) 与 [`torch_compile_b.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/torch_compile_b.py)。

下表摘录 `d_model=64, 128` 的关键对比（完整 20 组数据见 [`writeup.md`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/writeup.md#L186-L250)）：

| `d_model` | `seq_len` | Eager Fwd / Bwd (ms) | Eager Mem (MB) | Compiled Fwd / Bwd (ms) | Compiled Mem (MB) |
|---:|---:|---|---:|---|---:|
| 64 | 1024 | 0.402 / 1.348 | 126.31 | 0.339 / 0.577 | 94.31 |
| 64 | 4096 | 5.036 / 15.311 | 1608.50 | 2.002 / 3.631 | 1096.50 |
| 64 | 8192 | 19.010 / 58.926 | 6272.75 | 7.023 / 14.914 | 4224.75 |
| 128 | 4096 | 5.172 / 15.661 | 1664.50 | 2.177 / 4.021 | 1152.50 |
| 128 | 8192 | 19.599 / 60.137 | 6384.75 | 7.780 / 16.373 | 4336.75 |

- **`pytorch_attention` 回答**：Eager 模式下所有 `d_model` 在 `seq_len=16384` 均 OOM；编译后 `d_model=16, 32` 可跑通 `16384`（约 16.5 GB），`64, 128` 仍 OOM。以 `d_model=128, seq_len=8192` 核算，Q/K/V 及对应梯度占 $2 \times (3 B L d)$，注意力分数与概率矩阵占 $2 \times B L^2$，按 FP32 合计约 **4.38 GiB**，随序列长度呈 $O(L^2)$ 增长，而梯度本身仅 $O(L)$。消除该瓶颈的常规手段：FlashAttention、梯度检查点（Activation Checkpointing）、ZeRO 与算子融合。
- **`torch_compile (b)` 整模型对比**：

| Model | Mode | Fwd (ms) | Bwd (ms) | Opt (ms) | Step (ms) | Mem (MB) |
|---|---|---:|---:|---:|---:|---:|
| small | Vanilla | 17.34 | 27.41 | 20.80 | 65.56 | 2259.56 |
| small | Compiled | 7.69 | 12.74 | 9.83 | 30.25 | 2092.75 |
| medium | Vanilla | 35.28 | 51.41 | 30.30 | 116.99 | 6831.00 |
| medium | Compiled | 15.72 | 24.38 | 30.93 | 71.03 | 6536.96 |
| large | Vanilla | 53.58 | 78.58 | 71.85 | 204.01 | 15218.19 |
| large | Compiled | 18.22 | 38.47 | 69.69 | 126.38 | 15063.04 |
| xl | Vanilla | 64.80 | 113.84 | 144.63 | 323.27 | 30869.83 |
| xl | Compiled | 28.38 | 70.86 | 143.57 | 242.81 | 30900.49 |

`xl` 的前向直接快了一倍多，但优化器步仍停在 143 ms（占整步约六成），且 `torch.compile` 仍无法改变标准 Attention 的 $O(L^2)$ 显存访问模式。

### `flash_forward` / `flash_backward`：FlashAttention-2 数学推导与实现

如果分块计算 Softmax 并立即与 $V$ 相乘，就可以彻底避免把 $L \times L$ 的注意力矩阵写回 HBM。核心在于**在线 Softmax**（前向）与**重算消除 $P$ 存储**（反向），完整笔记见 [`cs336_systems/flash_attention/flash_2.md`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash_2.md)。

**前向归并等价性（省略缩放与 mask）**：对 $Q$ 的第 $i$ 行，记 $S_i = Q_i K^\top$、整行最大值为 $m_i^{\text{global}}$：

$$
O_i = \frac{\sum_{j=1}^{N} e^{S_{i,j} - m_i^{\text{global}}} V_j}{\sum_{j=1}^{N} e^{S_{i,j} - m_i^{\text{global}}}}
$$

将 $K, V$ 分为 $T_c$ 块，维护截至第 $j$ 块的行最大值 $m_i^{(j)}$、未归一化分母 $l_i^{(j)}$ 与分子 $O_i^{(j)}$（初始 $m_i^{(0)}=-\infty$，$l_i^{(0)}=0$，$O_i^{(0)}=0$）：

$$
\begin{aligned}
S_i^{(j)} &= Q_i K_j^\top, \qquad m_i^{(j)} = \max\bigl(m_i^{(j-1)},\, \operatorname{rowmax}(S_i^{(j)})\bigr) \\
\tilde{P}_i^{(j)} &= \exp\bigl(S_i^{(j)} - m_i^{(j)}\bigr) \\
l_i^{(j)} &= e^{m_i^{(j-1)} - m_i^{(j)}} l_i^{(j-1)} + \operatorname{rowsum}\bigl(\tilde{P}_i^{(j)}\bigr) \\
O_i^{(j)} &= \operatorname{diag}\bigl(e^{m_i^{(j-1)} - m_i^{(j)}}\bigr) O_i^{(j-1)} + \tilde{P}_i^{(j)} V_j
\end{aligned}
$$

归纳可知，每处理新的一块只需把已累积和乘上修正因子 $e^{m_i^{(j-1)} - m_i^{(j)}}$ 就能统一到当前最大值基准：

$$
O_i^{(j)} = \left(\sum_{k=1}^{j-1} e^{S_i^{(k)} - m_i^{(j-1)}} V_k\right) e^{m_i^{(j-1)} - m_i^{(j)}} + e^{S_i^{(j)} - m_i^{(j)}} V_j = \sum_{k=1}^{j} e^{S_i^{(k)} - m_i^{(j)}} V_k
$$

遍历全部 $T_c$ 块后做一次 $\operatorname{diag}(l^{(T_c)})^{-1} O^{(T_c)}$ 即可得到精确输出，并只需额外保存每行标量 $L_i = m_i^{(T_c)} + \log l_i^{(T_c)}$ 供反向使用。

**反向重算推导**：由 $O = PV$ 得 $dV = P^\top dO$、$dP = dO V^\top$，以及 Softmax 梯度 $dS_{ij} = P_{ij}\bigl(dP_{ij} - \sum_k P_{ik} dP_{ik}\bigr)$。利用 $L_i$ 随时按块重算 $P_{ij} = \exp(Q_i K_j^\top - L_i)$，再把行内点积改写为只依赖 $O$ 与 $dO$ 的形式：

$$
\sum_k P_{ik} dP_{ik} = \sum_k P_{ik} (dO_i \cdot V_k^\top) = dO_i \cdot \left(\sum_k P_{ik} V_k\right)^\top = dO_i \cdot O_i^\top = \operatorname{rowsum}(dO_i \circ O_i) = D_i
$$

提前算出向量 $D$ 后，即可分块累加 $dV_j \mathrel{+}= P_{ij}^\top dO_i$、$dQ_i \mathrel{+}= dS_{ij} K_j$、$dK_j \mathrel{+}= dS_{ij}^\top Q_i$。实现文件：
- 纯 PyTorch 分块参考实现（`flash_forward (a)`）：[`flash_forward_pure.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash_forward_pure.py)
- Triton 前向 + causal mask + `torch.compile` 反向（`flash_forward (b)(c)` & `flash_backward`）：[`flash_forward_triton.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash_forward_triton.py)、[`flash2_triton.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash2_triton.py)

### `flash_benchmarking`：Triton 前向基准对比

按题面要求用 `triton.testing.do_bench` 在 `batch_size=1`、causal mask、$N \in [128, 65536]$、$D \in [16, 128]$、BF16/FP32 下做笛卡尔积扫描（[`flash_benchmarking.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash_benchmarking.py)）。下表节选 BF16 长序列前向对比（完整 80 组数据见 [`writeup.md`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/writeup.md#L271-L353)）：

| `D` | `N` | PT Fwd (ms) | Triton Fwd (ms) | 前向加速比 | PT Peak Mem (MB) |
|---:|---:|---:|---:|---:|---:|
| 64 | 4096 | 0.566 | 0.186 | 3.04× | 435.75 |
| 64 | 16384 | 7.797 | 1.190 | 6.55× | 2846.25 |
| 64 | 32768 | 30.937 | 4.676 | 6.62× | 10540.25 |
| 64 | 65536 | OOM | 17.843 | — | — |
| 128 | 16384 | 7.960 | 2.150 | 3.70× | 2860.25 |
| 128 | 32768 | 31.584 | 8.493 | 3.72× | 10568.25 |
| 128 | 65536 | OOM | 31.138 | — | — |

此时反向阶段走的还是纯 PyTorch 重算，因此反向传播阶段成为端到端速度瓶颈，这也是必须手写 Triton 反向传播才能进入 Leaderboard 的原因。

### FlashAttention-2 Leaderboard：A100 跑进 20 ms

Leaderboard 固定测试 `16 heads × 16384 seq_len × 64 d_head`（BF16 + causal mask）的前反向总耗时。代码 [`cs336_systems/flash_attention/flash_leaderboard.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/flash_attention/flash_leaderboard.py) 在 A100 上经历了四轮优化（`<100ms` `f33f962` → `<50ms` `3a68a0b` → `<30ms` `6695575` → `<20ms` `4b9b00a`）：

1. **两遍无原子反向**：单遍循环要是同时更新 $dQ$ 与 $dK, dV$ 必然会导致其中一方产生跨 block 的写竞争；索性拆分两个独立 kernel（一遍固定 $Q$ 块算 $dQ$，一遍固定 $K,V$ 块算 $dK, dV$），彻底消掉 `atomic_add`。
2. **分阶段因果掩码与提前退出**：完全在上三角的块直接跳过；完全在下三角的块省略逐元素索引比较，仅对跨对角线的块应用 mask。
3. **$\log_2$ 域计算与分块调优**：利用 $e^x = 2^{x/\ln 2}$ 令 `QK_SCALE_LOG2 = SM_SCALE * RCP_LN2`，全程用硬件指令 `tl.exp2`；分块尺寸调优至前向 `128×64`、反向 `128×32`。

## 3. 分布式数据并行（DDP）与 4D 并行核算

### `distributed_communication_single_node`：All-Reduce 带宽基准

代码见 [`cs336_systems/ddp/dist_com_single_node.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/ddp/dist_com_single_node.py)。分别在 GLOO（CPU）、超算网免费 4×DCU（RCCL）和 4×昇腾 910B3（HCCL，PCIe 15 GB/s）上扫描 1 MB 至 1 GB（HCCL 测至 50 GB）：

| Backend | 进程数 | 1 MB 带宽 | 100 MB 带宽 | 1000 MB 带宽 | 备注 |
|---|---:|---:|---:|---:|---|
| GLOO（CPU） | 2 / 4 / 6 | 1.47 / 0.72 / 0.60 GB/s | 1.46 / 1.53 / 1.64 GB/s | 1.76 / 1.22 / 1.34 GB/s | 纯主机内存同步 |
| RCCL（4×DCU） | 2 / 4 | 3.75 / 3.47 GB/s | 4.74 / 3.94 GB/s | 4.46 / 4.02 GB/s | 超算网免费卡，疑为跨节点互联，带宽显著偏低 |
| HCCL（4×910B3） | 2 / 4 | 2.82 / 2.62 GB/s | 13.66 / 13.62 GB/s | 13.89 / 14.07 GB/s | 逼近 15 GB/s PCIe 理论带宽，50 GB 下稳在 14.08 GB/s |

小包（1 MB）受集合通信启动延迟主导，有效带宽低；数据量升到 100 MB 以上后逐渐打满互联带宽。

### DDP 演进与基准对比

作业要求依次实现并评测四种 DDP 形态（源码全部位于 [`cs336_systems/ddp/`](https://github.com/yzctzl/cs336-assignment2-systems/tree/f1e52bc/cs336_systems/ddp)）：

1. **`naive_ddp` / `naive_ddp_benchmarking`**：反向结束后逐参数同步 All-Reduce。初期无多卡 GPU 时用 `GPU <- Gloo -> CPU` 测得每步总耗时 ~3.70 s，其中 All-Reduce 占 ~3.03 s（**81.8%**）；换到 4×910B3 HCCL 后通信时间降至 11–50 ms（占 1%–4.5%），单步均时 **1.22 s**。
2. **`minimal_ddp_flat_benchmarking`**：用 `_flatten_dense_tensors` 把全部梯度拼成单个大张量做一次 All-Reduce。在 4×910B3 上测得 **1.38 s**，反而慢于逐参数版本——flatten/unflatten 的拷贝开销加上必须等全部反向算完才能发包，抵消了减少调用次数的收益。
3. **`ddp_overlap_individual_parameters`**：通过 `register_post_accumulate_grad_hook` 在每个参数梯度就绪时立即发起 `async_op=True` 的 All-Reduce，把通信藏进反向计算中，单步降至 **0.99 s**。
4. **`ddp_overlap_bucketed` / `ddp_bucketed_benchmarking`**：按参数逆序划桶（[`ddp_overlap_bucketed.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/ddp/ddp_overlap_bucketed.py)），在 4×910B3 上扫描桶大小：

| DDP 策略 / 桶大小 | 每步平均耗时 (s) |
|---|---:|
| Flat DDP | 1.38 |
| Naive DDP | 1.22 |
| Individual Overlap | 0.99 |
| Bucketed Overlap — 1 MB | 1.02 |
| Bucketed Overlap — 10 MB | 1.00 |
| **Bucketed Overlap — 100 MB** | **0.94（最优）** |
| Bucketed Overlap — 1000 MB | 0.99 |

- **`ddp_bucketed_benchmarking (a)` 结论**：桶过小（1 MB）调用次数多、CPU 启动开销高；桶过大（1000 MB）则要等很久才能凑满第一桶，压缩了计算与通信的重叠窗口；100 MB 取得最佳折中。
- **`ddp_bucketed_benchmarking (b)` 最优桶大小公式**：设参数总字节数为 $S$、All-Reduce 有效带宽为 $w$、单次通信固定开销为 $o$、梯度产生速率为 $C$、桶大小为 $B = S/n_b$。首桶等待 $B/C$，尾桶通信 $B/w$，调用开销 $(S/B)\cdot o$：

$$
\text{Overhead}(B) \approx \frac{B}{C} + \frac{B}{w} + \frac{S \cdot o}{B}
$$

对 $B$ 求导置零得最优桶大小：

$$
B_{\text{opt}} = \sqrt{\frac{S \cdot o}{\frac{1}{C} + \frac{1}{w}}} \;\xrightarrow{C \gg w}\; \sqrt{S \cdot o \cdot w}
$$

### `communication_accounting`：XXL（220B）4D 并行核算

题面定义简化 XXL 模型（`d_model=16384, d_ff=53248, num_blocks=126`，仅计两层 FFN，FP32 存主权重/累积梯度/优化器状态，BF16 存激活与通信）：

- **(a) 单卡静态显存**：总参数约 **220B**，FP32 下每参数 16 字节，合计约 **3.52 TB**，折合约 **44 张** 80 GB H100（未计激活）。
- **(b) FSDP 分片下限**：静态状态分摊为 $3.52\text{ TB} / N_{\text{FSDP}}$，要装入单卡 95 GB 的 TPU v5p，即便只看静态下界也至少需要 $N_{\text{FSDP}} \ge 38$。
- **(c) 计算受限的临界 Batch Size**：代入 TPU v5p 参数（$W_{\text{ici}} = 1.8 \times 10^{11}$、$C = 4.6 \times 10^{14}$）及 3D 网格（$X=16$ FSDP、$Y=4$ TP），令前向计算时间不低于 FSDP weight-gather 与 TP activation-reduce 通信时间，单卡临界 batch size 约为 **2,799**，DP=16 时全局 batch size 约 **44,780**。
- **(d) 降低临界 Batch Size 的常见手段**：梯度累积（微批模拟大 batch）、激活重计算（换取更大物理批）、算子融合（降 HBM 访存）、通信预取重叠以及 FP8 量化通信（将通信量减半）。

## 4. 优化器状态分片

### `optimizer_state_sharding` & `optimizer_state_sharding_accounting`

作业最后要求实现简化版优化器状态分片包装器 [`optimizer_state_sharding.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/ddp/optimizer_state_sharding.py)：每张卡保留完整参数与梯度，但通过 `add_param_group` 仅把 $1/\text{world\_size}$ 的参数交给本卡内部优化器维护状态；`step()` 后由各卡将更新过的参数广播给其余 rank。

在单机 2 卡 XL 模型配置下（[`optimizer_state_sharding_benchmarking.py`](https://github.com/yzctzl/cs336-assignment2-systems/blob/f1e52bc/cs336_systems/ddp/optimizer_state_sharding_benchmarking.py)）测得结果：

| 配置 | Init 显存 | Pre-step 峰值 | Post-step 峰值 | 平均步时 |
|---|---:|---:|---:|---:|
| 无分片基线 | 7604.70 MB | 30355.96 MB | 30355.96 MB | 0.4997 s |
| 优化器状态分片 | 7604.70 MB | 22918.36 MB | 22918.36 MB | 0.6263 s |

- **(a) 显存拆解**：每卡稳定省下 **~7.44 GB**（优化器一/二阶矩减半，参数、梯度与激活不变）。因同步采用逐参数广播而非拼装大缓冲区，瞬时峰值贴近稳态分配。
- **(b) 训练速度**：`step()` 后多了参数广播阶段，单步均时从 `0.4997 s` 升至 `0.6263 s`。
- **(c) 与 ZeRO Stage 1 的区别**：本实现先做完整梯度 All-Reduce，更新后再逐参数 Broadcast；标准 ZeRO-1 通常直接与 DDP 协同，用 **Reduce-Scatter** 把梯度只聚合到负责该分片的 rank，更新后再用 **All-Gather** 同步权重，在大规模下通信总量更省、无需额外的完整参数广播。

---

相关链接：[CS336 作业（一）Basics](/posts/2026/cs336-basics/) · [CS336 作业（三）Scaling Laws](/posts/2026/cs336-scaling/) · [代码仓库](https://github.com/yzctzl/cs336-assignment2-systems/tree/f1e52bc)
