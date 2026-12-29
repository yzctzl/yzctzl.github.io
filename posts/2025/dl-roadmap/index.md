---
title: "深度学习笔记"
date: 2025-11-12
updated: 2026-03-08
tags: ["DL", "LLM", "Notes"]
description: "记一下这半年看过的书、视频及做过的几次作业。"
---

2025 年 9 月份又开始看深度学习，到 2026 年 3 月份总算把 CS336 的最后一次作业也做了，尚有几个实验没跑完。

UDL 和 CS224N 的资料放在 [yzctzl/mydlroadmap](https://github.com/yzctzl/mydlroadmap/tree/aae3cac)，CS336 每次作业单独建了一个仓库，时间长了自己也不好找，索性在这里列一下。

## Understanding Deep Learning

Simon J. D. Prince 的 `Understanding Deep Learning`，我看的是 2025-05-29 版。

前 12 章从监督学习、浅层网络一直看到 Transformer。其中损失函数和最大似然放在一起看，接下来是 SGD、Momentum、Adam，反向传播及初始化，泛化误差、double descent、正则化，最后几章是 CNN、ResNet 和 Transformer。

这本书有个好处，譬如某一节有个地方没看明白，可以直接找到对应的 [Notebook](https://github.com/yzctzl/mydlroadmap/tree/aae3cac/udlbook)，一个文件一般只讲一个问题。后面的图神经网络、GAN、Normalizing Flows、Latent Variable、Diffusion 和强化学习也跟着 Notebook 翻了一遍。

## CS224N

9 月到 11 月看的是 Stanford CS224N，Spring 2024。[mydlroadmap/cs224n](https://github.com/yzctzl/mydlroadmap/tree/aae3cac/cs224n)。

最初几节课讲词向量，学 Word2Vec 时还看了下面两篇论文。

- GloVe
- Linear Algebraic Structure of Word Senses, with Applications to Polysemy

第一次作业也是在 Notebook 里看词向量。然后是矩阵求导、依存句法分析、RNN、Seq2Seq 和 Attention，对应第二、三次作业。到第四次作业才用到 minGPT。后面几周讲预训练、微调、Prompting、RLHF 及如何评价模型，还用到了 Hugging Face。

## CS336

2025 年 12 月开始看 Stanford CS336，Spring 2025，Language Modeling From Scratch。

第一次作业训练出来的模型，给个 `Once upon a time` 就能接着编个小故事了。后面几次作业还要用到第一次写的代码。以下分别是笔记和代码。

1. [CS336 作业（一）Basics](/posts/2026/cs336-basics/)（[仓库](https://github.com/yzctzl/cs336-assignment1-basics)）
2. [CS336 作业（二）Systems](/posts/2026/cs336-systems/)（[仓库](https://github.com/yzctzl/cs336-assignment2-systems)）
3. [CS336 作业（三）Scaling Laws](/posts/2026/cs336-scaling/)（[仓库](https://github.com/yzctzl/cs336-assignment3-scaling)）
4. [CS336 作业（四）Data](/posts/2026/cs336-data/)（[仓库](https://github.com/yzctzl/cs336-assignment4-data)）
5. [CS336 作业（五）Alignment](/posts/2026/cs336-alignment/)（[仓库](https://github.com/yzctzl/cs336-assignment5-alignment)）
