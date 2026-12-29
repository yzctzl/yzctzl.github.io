---
title: "MPEG 容器与 TS 文件结构概述"
date: 2021-04-12
tags: ["AV", "HLS", "TS", "MPEG"]
aliases: ["/2021/MPEG2_TS/"]
---

- H.222.0 规范：<https://www.itu.int/rec/dologin_pub.asp?lang=e&id=T-REC-H.222.0-201703-T!Amd7!PDF-E&type=items>
- DVB 规范：<https://www.etsi.org/deliver/etsi_en/300400_300499/300468/01.03.01_60/en_300468v010301p.pdf>

仔细阅读文档 H.222.0 中的 2.4.3 和 2.4.4 两节，以及 DVB 中的第 5 章。

## 综述

每个 ts 文件都是由固定大小的 0xbc 长度的包构成的。也有其他尺寸，暂不讨论。

每个包的前四个字节被称为 header，保存着的主要信息有：payload, PID, adaptation_field, counter。

PID 表示包中的内容类型，主要有：SDT, PAT, PMT。

其中 PMT 包含着音频和视频的 PID，而 PAT 中包含着 PMT 的 PID，PAT_PID == 0x0000。

payload 如果为 1，表示有 PES 负载，长度为 pointer。

adaptation_field 主要用于填充包，填充的内容固定为 0xFF。

一般而言，音频和视频帧都很大，所以需要切割成很多份，往往在某一帧开头的时候会有 PES。

在 PES 之后就是真正的 AVC AAC 流了。

## 结构

### TS + PMT

![](./TS.png)

### PES

![](./PES.png)

## MPEG-2 TS 与 DVB 工具链

### TS / HLS 分析工具

- [hls.js Demo](https://hls-js.netlify.app)
- [TSDuck](https://github.com/tsduck/tsduck)
- EasyICE
- [Jongbel HLS Analyzer](https://www.jongbel.com/manual-analysis/hls-analyzer/)
- HLS 中文标准参考：<https://www.jianshu.com/p/e97f6555a070>

### CSA（通用加扰系统）

Common Scrambling Algorithm（标准 ISO 23001-9:2016），相关关键词：ECM、EMM、CA、PDK、SK。

常用解扰工具：

- [libdvbcsa](https://www.videolan.org/developers/libdvbcsa.html)
- [TSDecrypt](https://github.com/nilaoda/TSDecrypt)

### DVB 分析工具

- [VideoHelp DVB / HDTV 工具汇总](https://www.videohelp.com/software/sections/digitaltv-dvb-hdtv)
- [DVBAnalyzer](https://www.dvbcontrol.com/dvbanalyzer)
- [DVB Inspector](https://github.com/EricBerendsen/dvbinspector)

## MP4 封装与修复工具

### 常用解析与 Box Dump 工具

有时候需要将 MP4 的 box 信息 dump 出来用于分析，常用工具包括：

- **Bento4**（<https://www.bento4.com/>）：`mp4dump --verbosity 0 --format json $FILE`
- **GPAC**（<https://github.com/gpac/gpac/wiki/>）：`mp4box -info/-diso $FILE`
- **MP4Box.js**：<https://gpac.github.io/mp4box.js/>
- **GUI 工具**：MP4 Inspector、MP4Info、MP4 Explorer、MP4Parser、[AtomBox Studio](https://www.jongbel.com/manual-analysis/atombox-studio/)
- **Python 库**：[pymp4](https://github.com/beardypig/pymp4)、[mp4analyser](https://github.com/essential61/mp4analyser)

### MP4 损坏修复（moov box 缺失）

处理 MP4 文件时突然中断会导致 `moov` box 缺失或不完整，从而因缺少视频参数无法播放。通常需要准备一个与损坏视频编码参数一致的参考视频进行修复，常用工具与服务：

- **Untrunc**：[untrunc](https://github.com/ponchio/untrunc)、[untrunc-gui](https://github.com/anthwlock/untrunc) 与 [untrunc-w](https://github.com/SuslikV/untrunc-w)
- [recover_mp4_to_h264](https://www.videohelp.com/software/recover-mp4-to-h264)
- [Rising Research DVR](https://www.risingresearch.com/en/dvr/)
- [MP4 Video Repair Tool](https://codecpack.co/download/Mp4-Video-Repair-Tool.html)
- 付费工具与服务：[Grau Video Repair Tool](https://main.grauonline.de/video-repair-tool/)、[DiskTuna](https://www.disktuna.com)、[AeroQuartet Treasured](https://aeroquartet.com/treasured/index.en.html)、[Restore.Media](https://restore.media/)
