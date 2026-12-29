---
title: "you-get 安装和用法"
date: 2017-05-24
tags: ["Tools", "CLI", "AV"]
description: "Windows 下 you-get 命令行视频下载工具的安装方法、FFmpeg 环境配置以及常用选项中文速查。"
---

> 本文同时发表在 [博客园 — you-get 安装和用法](https://www.cnblogs.com/yaoz/p/6898557.html)。

以 Windows 为例，记录 `you-get` 的安装与常用命令行选项。

## 安装

两种方式任选其一：

1. 前往 [you-get Releases](https://github.com/soimort/you-get/releases/latest) 下载 `*-full.7z`，解压后在 `cmd` 中切换至该目录直接执行 `you-get`。
2. 安装 Python 后通过 `pip` 安装：

   ```bash
   pip install you-get                                                  # 安装
   pip install --upgrade you-get                                        # 更新
   pip install --upgrade git+https://github.com/soimort/you-get@develop # 使用 develop 版本
   ```

从 [ffmpeg.org](https://www.ffmpeg.org/) 下载 `ffmpeg` 并将其 `bin` 目录添加到系统 `PATH`，即可在任意目录下直接使用 `you-get`。

## 常用选项

```text
Usage: you-get [OPTION]... [URL]...

Startup options:
    -V | --version                      版本信息
    -h | --help                         帮助

Dry-run options: (no actual downloading)
    -i | --info                         列出所有可获取的视频信息
    -u | --url                          打印 URLs 提取出的真实链接地址
         --json                         打印 URLs 的 JSON 格式

Download options:
    -n | --no-merge                     不合并分片
         --no-caption                   不下载其他文件（字幕、歌词、弹幕等）
    -f | --force                        覆盖存在的文件
    -F | --format <STREAM_ID>           选择下载指定清晰度的视频
    -O | --output-filename <FILE>       设置输出文件名
    -o | --output-dir <PATH>            输出文件夹（支持相对路径，如 ~/video/）
    -p | --player <PLAYER [OPTIONS]>    将提取出的真实地址直接传给播放器
    -c | --cookies <COOKIES_FILE>       导入 cookies.txt 或 cookies.sqlite
    -x | --http-proxy <HOST:PORT>       使用 HTTP 代理下载
    -y | --extractor-proxy <HOST:PORT>  仅对解析真实地址阶段使用 HTTP 代理
         --no-proxy                     不使用代理
    -s | --socks-proxy <HOST:PORT>      使用 SOCKS5 协议代理
    -t | --timeout <SECONDS>            设置超时时间
    -d | --debug                        显示 traceback 与调试信息
    -I | --input-file                   从文件批量读取链接
```

## 补充说明

- 默认情况下会自动下载最高清晰度视频；
- 直接传入关键词（如 `you-get "i love china"`）可从 Google 搜索并下载视频（`youtube-dl` 也有类似功能）；
- `-c` 与 `-p` 参数非常实用；
- Issue 反馈：<https://github.com/soimort/you-get/issues>。
