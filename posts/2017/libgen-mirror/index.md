---
title: "为创世纪图书馆 (Library Genesis) 作镜像"
date: 2017-08-15
tags: ["Linux", "Tools"]
description: "梳理 Library Genesis（LibGen）的背景、资源来源、下载协议以及搭建独立镜像所需的源仓库、数据库 Dump 与 Web 服务源码路径。"
---

> 本文同时发表在 [博客园 — 为创世纪图书馆(Library Genesis)作镜像](https://www.cnblogs.com/yaoz/p/7365242.html)。

## 简介

> Library Genesis 的 Wikipedia 简介：Library Genesis or LibGen is a search engine for articles and books on various topics, which allows free access to content that is otherwise [paywalled](https://en.wikipedia.org/wiki/Paywall) or not digitized elsewhere. Among others it carries PDFs of content from [Elsevier](https://en.wikipedia.org/wiki/Elsevier)'s [ScienceDirect](https://en.wikipedia.org/wiki/ScienceDirect) web-portal. As of July 2016, the database contains more than 52 million articles from about 50,000 publications.

核心特点：可以穿透学术付费墙、收录书籍与论文规模庞大，但常面临域名封锁与 ISP 屏蔽。

- **常用入口**：[libgen.pw](http://libgen.pw) / [libgen.io](http://libgen.io) / [gen.lib.rus.ec](http://gen.lib.rus.ec) / `93.174.95.27`
- **社区论坛**：[genofond.org](https://genofond.org)
- **资料来源**：
  1. 用户上传；
  2. 通过已付费账号从商业数据库下载的数据；
  3. **Sci-Hub 协同同步**：用户请求论文时先检索库内记录，若无则通过付费账号抓取，先同步回 Library Genesis 再返回给用户；
  4. 黑客与学术共享社区。
- **支持下载方式**：直接下载、BitTorrent、DC++、eD2k、Usenet。

## 镜像组件

完整镜像由三部分构成：**资源源（Repositories）**、**数据库（Dumps）** 与 **Web 服务器源码**。

### 1. 资源源

- **libgen**：`http://<域名或IP>/libgen/repository_torrent/`
- **scimag**：`http://<域名或IP>/scimag/repository_torrent/`
- **comics**：`ftp://<域名或IP>/comics0/`
- **fiction**：`http://<域名或IP>/foreignfiction/repository_torrent/`
- **libgen (Usenet)**：`http://<域名或IP>/libgen/repository_nzb/`
- **pictures**：`http://<域名或IP>/pictures/`

### 2. 数据库

- **Dumps**：`http://<域名或IP>/dbdumps/`

### 3. Web 服务器源码

- `http://<域名或IP>/libgen/code/`
- `http://<域名或IP>/scimag/code/`
- `http://<域名或IP>/foreignfiction/code/`
- `http://<域名或IP>/comics/code/`

具体部署细节参见论坛讨论：<https://genofond.org/viewtopic.php?f=17&t=791>
