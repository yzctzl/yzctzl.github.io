---
title: "FFmpeg 源码编译安装 Part 1：通用部分"
date: 2017-06-05
tags: ["AV", "FFmpeg", "Linux"]
description: "梳理 Unix/Linux 下源码包编译安装的通用结构（configure/make/make install）、prefix 目录布局、PATH/LD_LIBRARY_PATH/CFLAGS/LDFLAGS/PKG_CONFIG_PATH 环境变量及依赖排查。"
---

> 本文同时发表在 [博客园 — ffmpeg源码编译安装（Compile ffmpeg with source） Part 1 ： 通用部分](https://www.cnblogs.com/yaoz/p/6944601.html)。

本页内容梳理了 Unix/Linux 下源码包编译安装的通用结构，同样适用于 FFmpeg 之外的大多数开源软件。

## 为何使用源码包编译

- 编译源码可以自由扩展编解码器与功能；
- 针对当前 CPU/平台进行最优化编译；
- 便于自定义修改源码。

## 概述

大部分源码包编译安装包含三个核心步骤：

- **配置**（`./configure`）：检测编译所需的工具和依赖库，配置安装路径及启用组件；
- **编译**（`make`）：生成所需的库文件和二进制程序；
- **安装**（`(sudo) make install`）：将库文件和二进制程序拷贝到指定目录（默认通常为 `/usr/local/`，往往需要管理员权限；若不修改路径，在编译目录下也可以直接运行）。

## 安装路径

配置时可用 `./configure --prefix=PREFIX` 指定安装前缀（默认通常为 `/usr/local/`），常见子目录结构如下：

- **`PREFIX/bin`**：可执行程序，如 `ffmpeg`、`ffplay`、`ffprobe`；
- **`PREFIX/include`**：头文件，编译与链接到此库的应用程序时使用，如 `libavutil/avstring.h`、`libavcodec/avcodec.h`、`libavformat/avformat.h`；
- **`PREFIX/lib`**：编译生成的库文件，如 `libavutil`、`libavcodec`、`libavformat`；
- **`PREFIX/share`**：与平台无关的资源文件、文档或示例。

直接装入 `/usr/local/` 时，多个软件会混杂在同一目录中不便于卸载；若安装到独立目录（例如 `/opt/PROJECT/`），只需从系统路径中移除该目录即可干净清理。

## 环境变量

指定自定义 `prefix` 或依赖非标准位置的动态库/头文件时，通常需要更新以下环境变量（可用 `env` 查看当前环境）：

- **`PATH`**：冒号分隔的可执行程序搜索路径，可通过 `export PATH=/opt/PROJECT/bin:$PATH` 追加；
- **`LD_LIBRARY_PATH`**：动态库搜索路径，也可通过 `ldconfig` 维护 `/etc/ld.so.conf` 替代；
- **`CFLAGS`**：C 编译器参数（如头文件搜索路径 `-IPREFIX/include` 或优化标志），部分构建系统也提供 `--extra-cflags`；
- **`LDFLAGS`**：链接器参数（如库路径 `-LPREFIX/lib`），部分构建系统也提供 `--extra-ldflags`；
- **`PKG_CONFIG_PATH`**：冒号分隔的 `pkg-config` 元数据（`.pc`）搜索路径，构建系统借此自动获取依赖库的 `CFLAGS` 与 `LDFLAGS`。

可将上述导出语句写入 `~/.profile` 或 `/etc/profile` 使其持久生效。

## `LD_LIBRARY_PATH` 与 `ldconfig`

链接依赖其他动态库的程序时，加载器会在系统默认路径和自定义路径列表中查找依赖库。除了设置 `LD_LIBRARY_PATH`（部分系统出于安全原因会在 shell 配置阶段重置该变量），更推荐使用 `ldconfig` 并编辑 `/etc/ld.so.conf` 管理共享库路径。

## 依赖库与发行版差异

多数发行版会将库拆分为运行库与开发包（包含编译期所需的头文件）：

- **Debian / Ubuntu 系**：开发包以 `-dev` 结尾（例如启用 `--enable-libmp3lame` 需安装 `libmp3lame-dev`）；
- **RedHat / CentOS 系**：开发包以 `-devel` 结尾；
- **Arch Linux**：运行库与头文件打包在同一软件包中。

当源码所需的库版本高于发行版仓库提供的版本时，需要先从源码编译安装新版依赖。

## 安装后故障排除

先确认二进制文件、头文件和库文件均已落位到目标路径，再使用 `which -a <命令名>` 检查生效路径，避免同一软件多版本并存造成冲突。

## 参考与下一部分

- 参考：[FFmpeg Wiki — GenericCompilationGuide](https://trac.ffmpeg.org/wiki/GenericCompilationGuide)
- 下一部分：[FFmpeg 源码编译安装 Part 2：扩展安装](/posts/2017/ffmpeg-compile-part2/)
