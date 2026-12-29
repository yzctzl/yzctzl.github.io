---
title: "CS336 作业（三）Scaling Laws"
date: 2026-02-07
featured: true
tags: ["CS336", "LLM", "ScalingLaws"]
description: "Stanford CS336 Spring 2025 Assignment 3 作业解答与实验记录：复现 Chinchilla IsoFLOPs 幂律拟合，并因无法访问校内训练 API 自建本地 hyperturing 服务，在预算约束下完成两阶段 sp6 扫描、二次下包络拟合、6 折留一交叉验证与 1e19 FLOPs 最优模型规模外推。"
---

Stanford CS336（Spring 2025）Assignment 3 围绕固定算力预算下的最优参数量与数据量权衡（$C \approx 6ND$）展开，只包含两道题：`chinchilla_isoflops`（5 分，基于给定合成数据复现 IsoFLOPs 幂律拟合）和 `scaling_laws`（50 分，在 $2\times 10^{18}$ FLOPs 硬预算内设计实验、拟合 Scaling Law 并外推 $C = 10^{19}$ 下的最优模型配置）。

- 代码仓库：[yzctzl/cs336-assignment3-scaling](https://github.com/yzctzl/cs336-assignment3-scaling/tree/a2fce04)
- 关键背景：第 2 题原计划通过 Stanford 内网的 `hyperturing.stanford.edu:8000` API 查询训练结果；因为校外无权访问，我在本地用 [`hyperturing/`](https://github.com/yzctzl/cs336-assignment3-scaling/tree/a2fce04/hyperturing) 自己搭了一套接口兼容的真实训练与调度服务来完整跑通这套实验方法。

## 1. `chinchilla_isoflops`：IsoFLOPs 幂律复现

题目提供 `data/isoflops_curves.json`（包含 9 档算力预算下的训练记录），要求按每档预算取最低 loss 点作为 $N_{\text{opt}}(C_i)$，再由 $D_{\text{opt}}(C_i) = C_i / (6 N_{\text{opt}})$ 算出对应数据量，拟合幂律并外推到 $10^{23}$ 与 $10^{24}$ FLOPs。脚本见 [`cs336_scaling/chinchilla_isoflops.py`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/cs336_scaling/chinchilla_isoflops.py)。

对 $N = k C^\alpha$ 与 $D = m C^\beta$ 取对数回归，得拟合结果：

$$
N_{\text{opt}}(C) \approx 1.163 \cdot C^{0.4687}, \qquad D_{\text{opt}}(C) \approx 0.1433 \cdot C^{0.5313}
$$

![Chinchilla IsoFLOPs 最优参数量幂律拟合](./n_opt_scaling.png)

![Chinchilla IsoFLOPs 最优数据量幂律拟合](./d_opt_scaling.png)

**子问 (1) & (2) 外推结果**：

| 目标预算 $C$ (FLOPs) | 预测最优参数量 $N_{\text{opt}}$ | 预测最优数据量 $D_{\text{opt}}$ (tokens) |
|---:|---:|---:|
| $10^{23}$ | $7.01 \times 10^{10}$（~70B） | $2.38 \times 10^{11}$（~238B） |
| $10^{24}$ | $2.06 \times 10^{11}$（~206B） | $8.09 \times 10^{11}$（~809B） |

## 2. `scaling_laws`：本地训练服务与前期探索

官方 API 约束了 `d_model ∈ [64, 1024]`、`num_layers ∈ [2, 24]`、`num_heads ∈ [2, 16]`、`batch_size ∈ {128, 256}`、`lr ∈ [1e-4, 1e-3]` 与离散档位 `train_flops`，总查询预算上限 $2\times 10^{18}$ FLOPs。本地复现服务端在 [`hyperturing/server.py`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/hyperturing/server.py)（查询缓存、预算记账与并发调度）、[`trainer.py`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/hyperturing/trainer.py)（实际训练）和 [`database.py`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/hyperturing/database.py)（结果持久化）。

在最终定型 `sp6` 方案前，踩过几轮很典型的坑（对应 commit `15fee5f` 到 `06d7671`）：

1. **低预算区右边界失灵**：最早扫 `1e14–6e14` 时，在常规宽度范围内几乎总是“参数越多 loss 越低”，最低点全贴在最右边界，根本拉不出 U 形谷底。以 `1e14`（`vocab_size=2256`）为例，把 $N$ 一路拉宽到 `18.4k–3.1M`（对应 $D/N$ 从约 49,000 压到 1.72），右半边上升沿才显现出来。
2. **Embedding 占比与碟形平底**：换用 `vocab_size=10,000` 后，小模型（如 `d_model=128`）光词嵌入就有 128 万参数，与非 Embedding 参数 $N_{\text{non-emb}}$ 相当。按题面口径单独追踪 $N_{\text{non-emb}} = 12 n_{\text{layer}} d_{\text{model}}^2$ 时，小预算下的 IsoFLOPs 曲线底部非常平坦（呈浅碟状），相邻点的轻微训练噪声就能让经验最低点大幅漂移。
3. **深层不稳定与异常点过滤**：直接沿用小词表下的高学习率跑深层网络会频繁震荡甚至发散；参考 Chinchilla 做法收紧层数与固定学习率后稳定了许多，并对异常发散点加了硬阈值与 IQR 过滤。
4. **单段 `e16` 扫描失败**：第一版直接按单段网格跑 `1e16–6e16` 仍难以稳定定位谷底，相关失败实验留档在 `artifacts/chinchilla_sweep/e16_failed`。

## 3. `sp6` 两阶段扫描与预算分配

对应题面要求回答的“如何在 $2\times 10^{18}$ 预算内规划查询实验”：最终采用 **Stage A（宽范围低偏置粗扫）+ Stage B（统一精修与侧向验证）** 两阶段策略，完整复盘见 [`artifacts/chinchilla_sweep/sp6/stageB/analysis/summary.md`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/artifacts/chinchilla_sweep/sp6/stageB/analysis/summary.md)。

### Stage A：宽范围定位

横跨 `1e15、3e15、6e15、1e16、3e16、6e16` 共 6 档预算跑 78 组实验，经 IQR 过滤掉 4 个异常点，保留 74 个有效点，先摸清各档预算浅 U 形谷底的大致范围：

![StageA 宽范围 IsoFLOPs 二次包络拟合](./stageA_isoflops_quadratic.png)

### Stage B：从超窄锚点重构为统一精修

最初的旧版 Stage B 只围绕 Stage A 的 top-1 最小点取 `0.9 / 1.0 / 1.1` 倍参数量（每档仅 6 点），实际只覆盖 Stage A 宽度的 `1.5%–2.2%`；一旦 Stage A 锚点受噪声偏了一点，精修点就全落在谷底同一侧，随后单独打补丁建的 `stageB_plus` 又导致目录与分析口径分裂。

最终清空旧产物，把 `stageB` 与 `stageB_plus` 合并为统一精修表：每个高预算档位都同时包含中心精修块和左右侧向验证点（兼顾 $N_{\text{opt}}$ 随 $C$ 单调增长的区间），共 48 次运行，估算总算力约 **$1.280 \times 10^{18}$ FLOPs**（控制在 $2\times 10^{18}$ 预算上限内）：

| 预算 $C$ | 运行数 | $N_{\text{non-emb}}$ 扫描区间 |
|---:|---:|---|
| `6e15` | 10 | `[1,663,488, 2,230,272]` |
| `1e16` | 14 | `[3,840,000, 5,598,720]` |
| `3e16` | 12 | `[4,062,720, 7,526,400]` |
| `6e16` | 12 | `[4,800,000, 11,089,920]` |

## 4. 拟合方法对比、交叉验证与 $10^{19}$ 预测

合并 Stage A 与 Stage B 共 126 个点，重新做 IQR 过滤剔除 3 个异常点，对比两种提取每档最优参数量 $N_{\text{opt}}(C)$ 的方法（画图与分析脚本见 [`cs336_scaling/plot/sp6_method2_analysis.py`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/cs336_scaling/plot/sp6_method2_analysis.py)）：

1. **Empirical（直接取实测最低点）**：易受平底处单点随机波动影响。
2. **Quadratic Envelope（下包络二次抛物线顶点）**：对每档预算的 $(\log N, \text{Loss})$ 下包络拟合抛物线取极小值，平滑单点噪声。

![StageB 经验谷底 IsoFLOPs 曲线](./stageB_isoflops_empirical.png)

![StageB 二次包络 IsoFLOPs 曲线](./stageB_isoflops_quadratic.png)

### 拟合优度：6 折留一交叉验证

每次留出一档预算，用剩余 5 档拟合幂律再预测被留出档位的 $N_{\text{opt}}$，结果记录在 [`prediction.json`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/artifacts/chinchilla_sweep/sp6/stageB/analysis/prediction.json) 与 [`validation.json`](https://github.com/yzctzl/cs336-assignment3-scaling/blob/a2fce04/artifacts/chinchilla_sweep/sp6/stageB/analysis/validation.json)：

| 方法 | 幂律拟合 $N_{\text{opt}} = k \cdot C^{a}$ | $C = 10^{19}$ 预测 $N_{\text{opt}}$ | $C = 10^{19}$ 预测 $D_{\text{opt}}$ | 6 折留一平均相对误差 | 最大相对误差 |
|---|---|---:|---:|---:|---:|
| Empirical | $285.62 \cdot C^{0.2546}$ | 19.65M | 84.80B | 21.50% | 48.63% |
| **Quadratic Envelope（选用）** | **$6601.68 \cdot C^{0.1874}$** | **24.00M** | **69.43B** | **7.37%** | **10.75%** |

直接取经验谷底在 `6e15` 与 `1e16` 上相对误差高达 48.6% 和 40.1%；改用二次下包络后平均相对误差降到 **7.37%**（中位数 7.44%，最大 10.75%）。

![StageB 最优参数量幂律外推](./stageB_scaling_N.png)

![StageB 最优数据量幂律外推](./stageB_scaling_D.png)

### $C = 10^{19}$ 最优规模与候选结构配置

按选用的 Quadratic Envelope 外推，$C = 10^{19}$ FLOPs 下最优非 Embedding 参数量约为 **24.00M**，对应训练数据量约 **69.43B tokens**。按题面公式 $N_{\text{non-emb}} = 12 n_{\text{layer}} d_{\text{model}}^2$ 反推候选结构：

| 层数 `num_layers` | 隐藏维 `d_model` | 实际 $N_{\text{non-emb}}$ | 与预测值绝对误差 |
|---:|---:|---:|---:|
| 10 | 448 | 24,084,480 | 80,593 |
| **12** | **408** | **23,970,816** | **33,071** |
| 14 | 376 | 23,751,168 | 252,719 |
| 16 | 352 | 23,789,568 | 214,319 |

其中 `num_layers=12, d_model=408` 与目标参数量最贴近（由于在本地复现环境下未真正跑完一次 $10^{19}$ 算力的终点验证，最终实测 loss 留作空缺）。

---

相关链接：[CS336 作业（二）Systems](/posts/2026/cs336-systems/) · [CS336 作业（四）Data](/posts/2026/cs336-data/) · [代码仓库](https://github.com/yzctzl/cs336-assignment3-scaling/tree/a2fce04)
