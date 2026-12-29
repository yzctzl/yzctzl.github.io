---
title: "FFmpeg / MPV / FFplay 常用命令速查"
date: 2022-11-15
tags: ["AV", "FFmpeg", "CLI"]
description: "日常音视频处理中常用的 FFmpeg 编解码、CUDA 硬件加速、关键帧缩略图、MPV 合并播放与 FFplay 快捷键命令速查。"
---

汇总日常音视频处理与播放中常用的 `FFmpeg`、`MPV` 与 `FFplay` 命令行参数与技巧。

## MPV

### 合并播放

```bash
mpv --no-border flashvideo01.flv --external-file=flashvideo02.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid01] [vid02] hstack [vo] ; [aid1] [aid2] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid01] [vid02] hstack [t1] ; [vid03] [t1] hstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [a1] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --external-file=flashvideo04.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid4] scale=720x1280 [vid04] ; [vid01] [vid02] hstack [t1] ; [vid03] [vid04] hstack [t2] ; [t1] [t2] vstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [aid4] amix [a2] ; [a1] [a2] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --external-file=flashvideo04.flv --external-file=flashvideo05.flv --external-file=flashvideo06.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid4] scale=720x1280 [vid04] ; [vid5] scale=720x1280 [vid05] ; [vid6] scale=720x1280 [vid06] ; [vid01] [vid02] vstack [t1] ; [vid03] [vid04] vstack [t2] ; [vid05] [vid06] vstack [t3] ; [t1] [t2] hstack [t4] ; [t4] [t3] hstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [aid4] amix [a2] ; [aid5] [aid6] amix [a3] ; [a1] [a2] amix [a4]; [a3] [a4] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --external-file=flashvideo04.flv --external-file=flashvideo05.flv --external-file=flashvideo06.flv --external-file=flashvideo07.flv --external-file=flashvideo08.flv --external-file=flashvideo09.flv --external-file=flashvideo10.flv --external-file=flashvideo.flv --external-file=flashvideo.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid4] scale=720x1280 [vid04] ; [vid5] scale=720x1280 [vid05] ; [vid6] scale=720x1280 [vid06] ; [vid7] scale=720x1280 [vid07] ; [vid8] scale=720x1280 [vid08] ; [vid01] [vid02] vstack [t1] ; [vid03] [vid04] vstack [t2] ; [vid05] [vid06] vstack [t3] ; [vid07] [vid08] vstack [t4] ; [t1] [t2] hstack [h1] ; [t3] [t4] hstack [h2] ; [h1] [h2] hstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [aid4] amix [a2] ; [aid5] [aid6] amix [a3] ; [aid7] [aid8] amix [a4] ; [a1] [a2] amix [m1] ; [a3] [a4] amix [m2] ; [m1] [m2] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --external-file=flashvideo04.flv --external-file=flashvideo05.flv --external-file=flashvideo06.flv --external-file=flashvideo07.flv --external-file=flashvideo08.flv --external-file=flashvideo09.flv --external-file=flashvideo10.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid4] scale=720x1280 [vid04] ; [vid5] scale=720x1280 [vid05] ; [vid6] scale=720x1280 [vid06] ; [vid7] scale=720x1280 [vid07] ; [vid8] scale=720x1280 [vid08] ; [vid9] scale=720x1280 [vid09] ; [vid10] scale=720x1280 [vid010] ; [vid01] [vid02] vstack [t1] ; [vid03] [vid04] vstack [t2] ; [vid05] [vid06] vstack [t3] ; [vid07] [vid08] vstack [t4] ; [vid09] [vid010] vstack [t5] ; [t1] [t2] hstack [h1] ; [t3] [t4] hstack [h2] ; [h1] [t5] hstack [h3] ; [h2] [h3] hstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [aid4] amix [a2] ; [aid5] [aid6] amix [a3] ; [aid7] [aid8] amix [a4] ; [aid9] [aid10] amix [a5] ; [a1] [a2] amix [m1] ; [a3] [a4] amix [m2] ; [m1] [a5] amix [m3]; [m3] [m2] amix [ao]'
mpv flashvideo01.flv --external-file=flashvideo02.flv --external-file=flashvideo03.flv --external-file=flashvideo04.flv --external-file=flashvideo05.flv --external-file=flashvideo06.flv --external-file=flashvideo07.flv --external-file=flashvideo08.flv --external-file=flashvideo09.flv --external-file=flashvideo10.flv --external-file=flashvideo11.flv --external-file=flashvideo12.flv --lavfi-complex='[vid1] scale=720x1280 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid3] scale=720x1280 [vid03] ; [vid4] scale=720x1280 [vid04] ; [vid5] scale=720x1280 [vid05] ; [vid6] scale=720x1280 [vid06] ; [vid7] scale=720x1280 [vid07] ; [vid8] scale=720x1280 [vid08] ; [vid9] scale=720x1280 [vid09] ; [vid10] scale=720x1280 [vid010] ; [vid11] scale=720x1280 [vid011] ; [vid12] scale=720x1280 [vid012] ; [vid01] [vid02] vstack [t1] ; [vid03] [vid04] vstack [t2] ; [vid05] [vid06] vstack [t3] ; [vid07] [vid08] vstack [t4] ; [vid09] [vid010] vstack [t5] ; [vid011] [vid012] vstack [t6] ; [t1] [t2] hstack [h1] ; [t3] [t4] hstack [h2] ; [t5] [t6] hstack [h3] ; [h1] [h2] hstack [h4] ; [h4] [h3] hstack [vo] ; [aid1] [aid2] amix [a1] ; [aid3] [aid4] amix [a2] ; [aid5] [aid6] amix [a3] ; [aid7] [aid8] amix [a4] ; [aid9] [aid10] amix [a5] ; [aid11] [aid12] amix [a6] ; [a1] [a2] amix [m1] ; [a3] [a4] amix [m2] ; [a5] [a6] amix [m3]; [m1] [m2] amix [m4] ; [m4] [m3] amix [ao]'
```

### 写入标题

```bash
mpv --no-border flashvideo01.flv --external-file=flashvideo02.flv --lavfi-complex='[vid1] scale=720x1280,drawtext=fontfile='C\:\\Windows\\Fonts\\Mayh.ttf':timecode='00\:00\:00\:00':rate=24/1.001:fontsize=72:fontcolor=white:boxcolor=0x000000AA:box=1:x=main_w/2-text_w/2:y=main_h-text_h-20:boxborderw=10 [vid01] ; [vid2] scale=720x1280 [vid02] ; [vid01] [vid02] hstack [vo] ; [aid1] [aid2] amix [ao]'
```

参考：<https://github.com/mpv-player/mpv/issues/4759>

## FFmpeg 常用命令

### 更换容器、旋转与音画同步

```bash
ffmpeg -i $INPUTVIDEO -itsoffset 00:00:00:300 -metadata:s:v rotate="-90" -codec copy $OUTPUTVIDEO
```

### 生成缩略图

```bash
# 方式一：先统计关键帧数量，再计算 16/keyframecount 分步拼接
ffprobe -skip_frame nokey -i $INPUTVIDEO -v error -select_streams v:0 -count_frames -show_entries stream=nb_read_frames -print_format csv
ffmpeg -discard nokey -copyts -i $INPUTVIDEO -vf "select=eq(pict_type\,I)*not(mod(n\,4x4/keyframecount))" -vsync vfr -qscale:v 2 -f image2 -an ./%08d.png
ffmpeg -skip_frame nokey -i %08d.png -vf 'tile=4x4' -f image2 -vframes 1 keyframes.png
```

```bash
# 方式二：快速一步生成缩略图
# 1. 直接计算关键帧数（结果输出到标准错误，需要自行解析）
ffmpeg -discard nokey -i $INPUTVIDEO -map 0:v:0 -c copy -f null -
# 2. 一步生成 4x4 缩略图
ffmpeg -skip_frame nokey -copyts -i $INPUTVIDEO -vf 'select=eq(pict_type\,I)*not(mod(n\,4x4/keyframecount)),tile=4x4' -an -vsync vfr -qscale:v 2 -f image2 -vframes 1 keyframe.png
```

### 生成动图

```bash
gifski.exe -r 3 -Q 80 -W 544 *.png -o u.gif
```

### 移除黑边

```bash
ffmpeg -i $input -vf cropdetect=limit=48
```

### 输出进度

```bash
ffmpeg -progress pro.log
```

### 水印

参考：<https://www.cnblogs.com/daner1257/p/14442777.html>

### 拼接

```bash
# filelist.txt 格式：
# file 'input1.mkv'
# file 'input2.mkv'
# file 'input3.mkv'

ffmpeg -f concat -i filelist.txt -c copy output.mkv
```

### 加密 m3u8

```bash
ffmpeg -allowed_extensions ALL -protocol_whitelist file,http,https,tcp,tls,crypto -i input.m3u8 -c copy output.mp4
```

更多参考：[FFmpeg Trac Wiki](http://trac.ffmpeg.org/wiki)

## FFmpeg 编解码与硬件加速

### HEVC 二压

```bash
ffmpeg -y -i input -c:v libx265 -b:v 1300k -x265-params pass=1 -an -f null /dev/null && \
ffmpeg -i input -c:v libx265 -b:v 1300k -x265-params pass=2 -c:a aac -b:a 128k output.mp4
```

### NVIDIA CUDA 硬件加速

```bash
ffmpeg -h encoder=h264_nvenc
ffmpeg -h encoder=hevc_nvenc
ffmpeg -y -vsync 0 -hwaccel cuda -hwaccel_output_format cuda -i input.mp4 -c:a copy -c:v hevc_nvenc -b:v 1.3M output.mp4
```

### 音频：PCM 与 AAC-HE

PCM 细节参考：[FFmpeg Audio Types](https://trac.ffmpeg.org/wiki/audio%20types)

```bash
ffmpeg -i 1.m4a -f s16le -c pcm_s16le 1.raw
ffmpeg -i 1.m4a -map_metadata -1 -c copy 01.m4a        # 移除所有 TAG
ffmpeg -f u16le -ar 44100 -ac 1 -i input.raw output.wav # raw 转 wav
```

```bash
ffmpeg -i input.wav -c:a libfdk_aac -profile:a aac_he -b:a 64k output.m4a
ffmpeg -i input.wav -c:a libfdk_aac -profile:a aac_he_v2 -b:a 32k output.m4a
```

### 扩展编译补丁参考

- FLV+HEVC 补丁：<https://github.com/VCDP/CDN/tree/master/FFmpeg_patches>
- Windows 自动化构建（集成众多编码器）：<https://github.com/AnimMouse/ffmpeg-autobuild>

## FFplay 常用控制与参数

### 播放时快捷键

| 选项 | 说明 |
| --- | --- |
| `q`, `ESC` | 退出 |
| `f`, 左键双击 | 全屏 |
| `p`, `SPC` | 暂停 |
| `m` | 静音 |
| `9`, `0` | 降低/提高音量 |
| `/`, `*` | 降低/提高音量 |
| `a`, `v`, `t`, `c` | 循环切换音频、视频、字幕、节目 |
| `w` | 循环切换过滤器或显示模式 |
| `s` | 暂停在下一帧（逐帧播放） |
| `left` / `right` | 向后/向前移动 10s |
| `down` / `up` | 向后/向前移动 1s |
| `page down` / `page up` | 播放下/上一章节（chapter） |
| 右键单击 | 将窗口宽度视为 100%，从鼠标横坐标位置开始播放 |

### 播放原始裸流（YUV / RGB / PCM）

播放 YUV 数据：

```bash
ffplay -pixel_format yuv420p -video_size 320x240 -framerate 5 yuv420p_320x240.yuv
```

播放 RGB 数据：

```bash
ffplay -pixel_format rgb24 -video_size 320x240 -i rgb24_320x240.rgb
ffplay -pixel_format rgb24 -video_size 320x240 -framerate 5 -i rgb24_320x240.rgb
```

播放 PCM 数据：

```bash
ffplay -ar 48000 -ac 2 -f f32le 48000_2_f32le.pcm
# -ar: 音频采样率 (Hz)
# -ac: 声道数
```
