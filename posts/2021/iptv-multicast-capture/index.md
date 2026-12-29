---
title: "运营商 IPTV 组播与单播抓包分析"
date: 2021-04-29
tags: ["AV", "Network", "IPTV", "Wireshark"]
description: "通过自建简易网络拓扑配合 Wireshark 抓取运营商 IPTV 机顶盒流量，分析单播、组播、RTSP 频道列表及 PLTV/SNM/ZTE 回看时移参数规律。"
---

记录一次家庭宽带环境下对运营商 IPTV 机顶盒进行抓包、区分单播/组播协议以及分析时移回看参数的过程。

由于运营商 IPTV 通常运行在独立大内网中，内网访问单播源速度较快，而组播则需经由光猫的专用 IPTV 口（第二个网口）观看；在未配置 VLAN/单线复用设备的情况下，IPTV 口仅承载组播流量，无法同时访问外网。

## 相关参考项目

- [MyIPTV](https://github.com/SPX372928/MyIPTV)：整理了多地运营商直播源格式。
- [ziliudi](https://github.com/ziliudi/ziliudi)：部分流媒体工具与脚本参考。
- 恩山无线论坛 [IPTV 版块](https://www.right.com.cn/forum/forum-182-1.html)：讨论与抓包思路更新较快。

## 抓包拓扑与分析

在没有专用抓包盒子的情况下，通过带端口镜像/桥接能力的无线设备串联在光猫 IPTV 口与机顶盒之间，即可使用电脑上的 Wireshark 抓取机顶盒全部交互流量，网络拓扑如下：

![IPTV 抓包网络拓扑](./tp.png)

### 单播频道表抓包

抓包后可以直接看到机顶盒拉取的 UCDN / SNM 格式单播频道列表：

![UCDN 单播抓包示例](./ucdn.png)

通过抓包响应共解析出 249 个频道。直接将部分内网地址放到外部通用播放器中可能无法初始化，需要进一步结合请求头与鉴权方式分析。

### RTSP 与组播流

继续排查数据包，还捕获到了机顶盒请求的 RTSP 与组播频道地址：

![RTSP 频道抓包示例](./rtspchannel.png)

实测规律如下：

- 单播 RTSP 段支持长时回看（实测可回看 5 天内任意时间段），支持 `?playseek=starttime-endtime` 参数。
- 组播对应回看接口仅支持较短时间窗口（约 3 小时），不支持完整 `playseek` 参数。

### 频道列表与回看参数规律

在对比不同运营商线路的接口时，发现同类托管平台往往采用几乎一致的路径结构（仅靠域名前缀区分线路，例如 `msnm-*` 与 `tsnm-*`，且未启用 HTTPS 与强鉴权）：

```text
# 频道列表与节目单接口示例（已脱敏）
http://msnm-live.example.cn:86/staticData/js/data/channellist/2/2001/2001006/channelList.js
http://msnm-live.example.cn:86/01802_2_hw/GetScheduleList.xml
```

抓包整理出的常见回看与时移参数格式：

- **PLTV 格式回放**：在地址末尾追加 `?playseek=开始时间-结束时间`，例如 `?playseek=20200722222222-20200722223222` 表示回放 2020-07-22 22:22:22 至 22:32:22。
- **SNM 格式回放**：在地址末尾追加 `?startTime=<UnixTimeStamp>&endTime=<UnixTimeStamp>`。
- **中兴（ZTE）设备直播与时移**：`tstv` 字段用于时移，追加 `?ispcode=3` 参数即可正常拉取直播流。

### M3U 播放列表格式示例

抓包提取的频道源可整理为标准 M3U 播放列表供本地播放器使用（示例地址已脱敏）：

```text title="playlist.m3u"
#EXTM3U
#EXTINF:0, 示例频道 1080P（单播 HLS）
http://ucdn.example.net:8089/live/CHANNEL00000001/index.m3u8
#EXTINF:0, 示例频道 1080P（RTSP 回看）
rtsp://rtsp.example.net:554/PLTV/88888888/224/3221225472/index.smil
#EXTINF:0, 示例频道（组播 RTP）
rtp://239.0.0.1:8000
```

## 常用工具

- **扫描与抓包**：Wireshark、[IDM](https://www.internetdownloadmanager.com)、[nmap](https://nmap.org)、IPTV Checker
- **播放器**：PotPlayer、VLC、[黑鸟播放器](https://guihet.com/blackbird-player.html)
