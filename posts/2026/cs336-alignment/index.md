---
title: "CS336 作业（五）Alignment"
date: 2026-03-08
tags: ["CS336", "LLM", "RL", "GRPO", "Alignment"]
description: "Stanford CS336 Spring 2025 Assignment 5 作业解答与实现记录：基于 Qwen 2.5 Math 1.5B Base 与 MATH 数据集，完成 Zero-Shot 基线评测、SFT 数据规模与过滤对比、Expert Iteration 以及 GRPO 全部核心组件实现与训练循环验证。"
---

Stanford CS336（Spring 2025）Assignment 5 切换至现成底座模型 `Qwen 2.5 Math 1.5B Base` 与竞赛数学数据集 MATH，按“Zero-Shot 基线 → SFT → Expert Iteration → GRPO”的顺序从零搭建推理后训练链路（不允许使用 HuggingFace `Trainer` 等高层训练封装）。

- 代码仓库：[yzctzl/cs336-assignment5-alignment](https://github.com/yzctzl/cs336-assignment5-alignment/tree/69cb2b6)
- 原始实验记录：[writeup.md](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/writeup.md)
- 当前完成度：已完成 `math_baseline`、`sft_experiment`、全部 SFT / EI / GRPO 实现并通过 `test_sft.py` 与 `test_grpo.py` 单元测试；GRPO 训练循环已跑通，并观察到了验证集 reward 上升（`69cb2b6`），但 GRPO 多组超参消融与 Leaderboard 仍在补跑中。

## 1. `math_baseline`：Zero-Shot MATH 基线

题目要求用 vLLM 加载 `Qwen 2.5 Math 1.5B Base`，使用 `r1_zero` 提示词（要求模型以 `<think> ... </think> <answer> ... </answer>` 格式作答，并在 `</answer>` 截断）在 5,000 道 MATH 验证题上采样，调用 [`drgrpo_grader.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/drgrpo_grader.py) 中的 `r1_zero_reward_fn` 统计格式奖励与答案奖励。评测脚本见 [`cs336_alignment/math_baseline.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/math_baseline.py)。

- **(a)(c) 评测指标**：
  - `format_reward == 1`：**846 / 5,000（16.92%）**
  - `answer_reward == 1`（总 reward 为 1）：**136 / 5,000（2.72%）**
  - `format_reward == 1` 且 `answer_reward == 0`：**710 / 5,000（14.20%）**
  - `format_reward == 0` 且 `answer_reward == 0`：**4,154 / 5,000（83.08%）**
- **(b) 错因分析**：
  - **`format_reward == 0` 样例**：相当一部分源自未经对话格式微调的 Base 模型输出习惯问题（例如给回答里的每一行都套上一对 `<think></think>`），另有一部分属于答案解析器提取失败。
  - **`format_reward == 1, answer_reward == 0` 样例**：绝大部分确实是模型推理算错了最终结果。

## 2. SFT：推理轨迹监督微调

### 核心辅助原语实现

作业第 4.2 节要求手写 6 个基础函数（后续 EI 和 GRPO 均会复用），全部实现在 [`cs336_alignment/utils.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/utils.py) 与 [`cs336_alignment/sft.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/sft.py)：

- `tokenize_prompt_and_output`：分别对 prompt 与 output 分词后拼接，构造对齐 `labels` 的 `response_mask`（仅在回答 token 上计算损失，屏蔽题目与 padding）。
- `compute_entropy`：基于 `logsumexp` 数值稳定地计算词表维度的逐 token 预测熵。
- `get_response_log_probs`：取目标 token 的条件对数概率 $\log p_\theta(x_t \mid x_{<t})$，按需同时返回逐 token 熵。
- `masked_normalize` & `sft_microbatch_train_step`：按 mask 求和并按常数归一化，结合梯度累积执行 microbatch 前反向。
- `log_generations`：在训练循环中通过 `load_policy_into_vllm_instance` 将 HuggingFace 策略权重同步到同机 vLLM 实例，定期抽样记录输出文本、奖励、熵与长度。

### `sft_experiment`：数据规模与正确样本过滤

题目要求分别用 `{256, 512, 1024, full}` 条 DeepSeek R1 推理轨迹做 SFT，再测试先用判分器过滤掉错误轨迹后的训练效果（启动脚本见 [`run_sft.sh`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/run_sft.sh)）。下表记录各组在验证集上达到的最高准确率：

| SFT 训练集配置 | 最高验证准确率 | 对应 Epoch |
|---|---:|---:|
| 256 条 | 33.20% | Epoch 4 |
| 512 条 | 35.60% | Epoch 2 |
| 1,024 条 | 37.00% | Epoch 4 |
| 全部样本（`total_batch = 128`） | 41.00% | Epoch 4 |
| **过滤后 1,024 条（`filter_sft_data`）** | **41.41%** | **Epoch 4** |

对比可见，原始 SFT 数据集中本身混有错误解答；过滤掉错误样本后再取 1,024 条，准确率较同规模未过滤数据提升 **+4.41%**，甚至略高于未过滤的全量训练结果（41.00%）。

## 3. Expert Iteration：自采样过滤迭代

Expert Iteration 的核心是把 SFT 的“只学正确轨迹”闭环化：每轮从当前策略对每道题采样 $G$ 条解答，用 `r1_zero_reward_fn` 过滤掉答错的轨迹，仅在答对的轨迹上做 SFT 更新。

实现代码见 [`cs336_alignment/expert_iter.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/expert_iter.py) 与启动脚本 [`run_ei.sh`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/run_ei.sh)：`generate_and_filter()` 负责同步策略权重到 vLLM、按 `sampling_params`（含 `min_tokens` 防空串）生成多条候选并筛选正样本，随后复用 `sft_microbatch_train_step()` 更新策略。

## 4. GRPO：Group-Relative Policy Optimization

### 核心原语与训练循环实现

GRPO 不额外训练 Critic 价值网络，而是对同一道题采样一组 $G$ 个回答，以组内奖励均值作为 baseline 计算优势值（可选是否除以组内标准差 `group_std`）：

$$
A^{(i)} = \frac{r^{(i)} - \operatorname{mean}(r^{(1)}, \dots, r^{(G)})}{\operatorname{std}(r^{(1)}, \dots, r^{(G)}) + \epsilon}
$$

例如一道题采样 4 次得到 reward `[0, 0, 1, 0]`，减均值 0.25 后得到 `[-0.25, -0.25, +0.75, -0.25]`；若整组全对或全错，则优势全为 0。

作业第 7.2 节要求的全部 GRPO 组件均已实现在 [`cs336_alignment/grpo.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/grpo.py) 并通过 `tests/test_grpo.py`（`1c35531`）：

- `compute_group_normalized_rewards`：逐组计算原始奖励与组归一化优势，支持 `normalize_by_std` 开关（对照原生 GRPO 与 Dr. GRPO）。
- `compute_naive_policy_gradient_loss` & `compute_grpo_clip_loss` & `compute_policy_gradient_loss`：统一分发 `no_baseline`、`reinforce_with_baseline` 与带 PPO 裁剪的 `grpo_clip` 三种策略梯度损失，并记录 clip fraction。
- `masked_mean` & `grpo_microbatch_train_step`：仅对回答 token 求均值并配合梯度累积反向传播。
- `grpo_train_loop`：调用 `generate_and_flatten_rollouts` 驱动 vLLM 批量采样；在进入多轮 off-policy mini-batch 更新前，先以 `torch.inference_mode()` 配合 `get_batched_log_probs` 一次性算好并缓存 `old_log_probs` 供 `grpo_clip` 复用，周期性同步权重到 vLLM 做验证评测。

### 当前进度与待补实验

截至 `69cb2b6`，完整 GRPO 训练循环已跑通并确认验证集 reward 稳步上升；作业第 8–9 节规划的消融对比脚本框架也已搭好（[`grpo_experiments.py`](https://github.com/yzctzl/cs336-assignment5-alignment/blob/69cb2b6/cs336_alignment/grpo_experiments.py)），以下实验仍在排期补跑：

- `grpo_learning_rate` 与 `grpo_baselines`（`no_baseline` vs `reinforce_with_baseline`）
- `grpo_length_normalization`（`masked_mean` vs 常数归一化 `masked_normalize`）与 `grpo_group_standard_deviation`（是否除以 `group_std`）
- `grpo_off_policy_sweep`、`grpo_off_policy_clip_ablation`（`GRPO-No-Clip`）与 `grpo_prompt_ablation`（`r1_zero` vs `question_only`）
- 2×H100 4 小时 MATH Leaderboard 提交

---

相关链接：[CS336 作业（四）Data](/posts/2026/cs336-data/) · [深度学习笔记](/posts/2025/dl-roadmap/) · [代码仓库](https://github.com/yzctzl/cs336-assignment5-alignment/tree/69cb2b6)
