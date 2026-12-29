---
title: "youtube-dl 安装和用法"
date: 2017-05-17
tags: ["Tools", "CLI", "AV"]
description: "Windows 下 youtube-dl 与 FFmpeg 的安装配置、完整命令行参数中文速查以及搭配 mpv 播放器的使用技巧。"
---

> 本文同时发表在 [博客园 — youtube-dl 安装和用法](https://www.cnblogs.com/yaoz/p/6870187.html)。
>
> **2021 补充**：鉴于 `youtube-dl` 长期未更新，后续已转向维护更活跃的 [yt-dlp](https://github.com/yt-dlp/yt-dlp)，命令参数基本兼容。

以 Windows 为例，记录 `youtube-dl` 的安装配置及常用参数速查。

## 安装

1. 下载安装 [Python](https://www.python.org/downloads/windows/) 并勾选添加到 `PATH`。
2. 下载 [FFmpeg](http://ffmpeg.zeranoe.com/builds/) 解压，在 *控制面板 → 高级系统设置 → 环境变量 → PATH* 中添加解压后的 `bin` 文件夹路径。
3. 打开 `cmd` 执行安装或升级（也可直接从 [GitHub Releases](https://github.com/ytdl-org/youtube-dl/releases/) 下载独立二进制）：

   ```bash
   pip install youtube-dl            # 安装
   pip install --upgrade youtube-dl  # 升级
   ```

## 常用选项

```text
Usage: youtube-dl [OPTIONS] URL [URL...]

通用选项:
    -h, --help                       打印帮助文档
    --version                        打印版本信息
    -U, --update                     更新到最新版（需要权限）
    -i, --ignore-errors              遇到下载错误时跳过
    --abort-on-error                 遇到下载错误时终止
    --dump-user-agent                显示当前使用的浏览器 User-Agent
    --list-extractors                列出所有的提取器（支持的网站）
    --extractor-descriptions         同上，附带描述
    --force-generic-extractor        强制使用通用提取器下载
    --default-search PREFIX          使用前缀补全不完整 URL，如 "ytsearch2 yt-dl"
    --ignore-config                  忽略全局与用户配置文件
    --config-location PATH           使用指定路径的配置文件
    --flat-playlist                  列出播放列表条目但不下载
    --mark-watched                   标记看过此视频（仅 YouTube）
    --no-mark-watched                不标记看过此视频（仅 YouTube）
    --no-color                       输出不带颜色

网络与地理限制选项:
    --proxy URL                      使用 HTTP/HTTPS/SOCKS 代理，如 socks5://127.0.0.1:1080/
    --socket-timeout SECONDS         放弃连接前等待时间
    --source-address IP              绑定的客户端 IP 地址
    -4, --force-ipv4                 强制使用 IPv4
    -6, --force-ipv6                 强制使用 IPv6
    --geo-verification-proxy URL     测试地理限制地址时使用的代理
    --geo-bypass                     伪装 X-Forwarded-For 绕过地理限制
    --no-geo-bypass                  禁用绕过地理限制
    --geo-bypass-country CODE        指定 ISO 3166-2 国家代码绕过地理限制
    --geo-bypass-ip-block IP_BLOCK   指定 CIDR IP 段绕过地理限制

视频选择:
    --playlist-start NUMBER          指定播放列表起始序号（默认 1）
    --playlist-end NUMBER            指定播放列表结束序号（默认 last）
    --playlist-items ITEM_SPEC       指定条目序号，如 "1,2,5,8" 或 "1-3,7,10-13"
    --match-title REGEX              仅下载标题匹配的视频
    --reject-title REGEX             跳过标题匹配的视频
    --max-downloads NUMBER           下载指定数量后停止
    --min-filesize SIZE              跳过小于 SIZE 的视频（如 50k / 44.6m）
    --max-filesize SIZE              跳过大于 SIZE 的视频
    --date DATE                      仅下载指定日期上传的视频
    --datebefore DATE                仅下载该日期及之前上传的视频
    --dateafter DATE                 仅下载该日期及之后上传的视频
    --min-views COUNT                跳过播放量小于指定值的视频
    --max-views COUNT                跳过播放量大于指定值的视频
    --match-filter FILTER            通用元数据过滤器（如 "like_count > 100 & dislike_count <? 50"）
    --no-playlist                    链接同时指向视频与列表时仅下载单视频
    --yes-playlist                   链接同时指向视频与列表时下载整个列表
    --age-limit YEARS                按年龄分级过滤
    --download-archive FILE          记录已下载 ID，避免重复下载
    --include-ads                    同时下载广告（实验）

下载与文件系统选项:
    -r, --limit-rate RATE            限速（如 50K / 4.2M）
    -R, --retries RETRIES            重试次数（默认 10，可设为 infinite）
    --fragment-retries RETRIES       分片最大重试次数（DASH/HLS/ISM）
    --skip-unavailable-fragments     跳过不可用分片
    --abort-on-unavailable-fragment  遇到不可用分片时中止
    --keep-fragments                 下载后保留临时分片
    --buffer-size SIZE               缓冲区大小（默认 1024）
    --no-resize-buffer               禁用自动调整缓冲区大小
    --playlist-reverse               倒序下载播放列表
    --playlist-random                随机顺序下载播放列表
    --hls-prefer-native              优先使用内置 HLS 下载器
    --hls-prefer-ffmpeg              优先使用 FFmpeg 下载 HLS
    --hls-use-mpegts                 使用 MPEG-TS 容器保存 HLS 视频
    --external-downloader COMMAND    使用外部下载器（aria2c/curl/ffmpeg/wget 等）
    --external-downloader-args ARGS  传给外部下载器的参数
    -a, --batch-file FILE            从文件批量读取 URL
    --id                             仅用视频 ID 作为文件名
    -o, --output TEMPLATE            输出文件名模板
    --autonumber-start NUMBER        %(autonumber)s 起始编号（默认 1）
    --restrict-filenames             文件名限制为 ASCII，避免空格与特殊字符
    -w, --no-overwrites              不覆盖已存在文件
    -c, --continue                   断点续传
    --no-continue                    禁止断点续传（重新下载）
    --no-part                        不使用 .part 临时文件
    --no-mtime                       不按 Last-Modified 修改文件时间
    --write-description              写入视频描述到 .description
    --write-info-json                写入元数据到 .info.json
    --write-annotations              写入注释到 .annotations.xml
    --load-info-json FILE            从 .info.json 加载信息
    --cookies FILE                   从文件读取 Cookie（跨平台注意 CRLF/LF 换行符）
    --cache-dir DIR                  缓存目录
    --no-cache-dir                   禁用缓存
    --rm-cache-dir                   清空缓存

缩略图与调试选项:
    --write-thumbnail                保存缩略图
    --write-all-thumbnails           保存所有缩略图
    --list-thumbnails                列出可用缩略图格式
    -q, --quiet                      静默模式
    --no-warnings                    忽略警告
    -s, --simulate                   仅模拟不下载
    --skip-download                  跳过视频下载
    -g, --get-url                    仅输出视频直链
    -e, --get-title                  仅输出标题
    --get-id                         仅输出 ID
    --get-thumbnail                  仅输出缩略图 URL
    --get-description                仅输出描述
    --get-duration                   仅输出时长
    --get-filename                   仅输出文件名
    --get-format                     仅输出格式
    -j, --dump-json                  模拟并输出单条 JSON 元数据
    -J, --dump-single-json           模拟并输出完整列表 JSON
    --print-json                     下载同时输出 JSON
    --newline                        进度条换行输出
    --no-progress                    隐藏进度条
    --console-title                  在控制台标题栏显示进度
    -v, --verbose                    打印详细调试信息
    --dump-pages                     以 Base64 打印下载页面用于调试
    --write-pages                    将中间页面写入当前目录用于调试
    --print-traffic                  打印 HTTP 流量
    -C, --call-home                  联系 youtube-dl 服务器进行调试
    --no-call-home                   不联系 youtube-dl 服务器进行调试

兼容性与绕过选项（Workarounds）:
    --encoding ENCODING              强制指定编码（实验）
    --no-check-certificate           禁用 HTTPS 证书验证
    --prefer-insecure                使用非加密连接获取视频信息（仅 YouTube）
    --user-agent UA                  指定自定义 User-Agent
    --referer URL                    指定自定义 Referer
    --add-header FIELD:VALUE         添加自定义 HTTP 请求头（可多次使用）
    --bidi-workaround                修复缺少双向文本支持的终端显示
    --sleep-interval SECONDS         每次下载前休眠秒数（配合 --max-sleep-interval 可设为随机下限）
    --max-sleep-interval SECONDS     随机休眠上限秒数

格式、字幕、验证与后处理:
    -f, --format FORMAT              选择视频格式代码
    --all-formats                    下载所有可用格式
    --prefer-free-formats            优先开源格式
    -F, --list-formats               列出可用格式
    --youtube-skip-dash-manifest     跳过 YouTube DASH 清单
    --merge-output-format FORMAT     合并输出容器（mkv/mp4/ogg/webm/flv）
    --write-sub                      下载字幕
    --write-auto-sub                 下载自动生成字幕（仅 YouTube）
    --all-subs                       下载所有可用字幕
    --list-subs                      列出可用字幕
    --sub-format FORMAT              字幕格式偏好（如 srt / ass/srt/best）
    --sub-lang LANGS                 指定字幕语言（逗号分隔）
    -u, --username USERNAME          登录账号
    -p, --password PASSWORD          账号密码
    -2, --twofactor TWOFACTOR        双因素验证码
    -n, --netrc                      使用 .netrc 凭据
    --video-password PASSWORD        视频访问密码
    --ap-mso MSO                     Adobe Pass 运营商（MSO）标识（--ap-list-mso 查看列表）
    --ap-username USERNAME           Adobe Pass 账号
    --ap-password PASSWORD           Adobe Pass 密码
    -x, --extract-audio              提取纯音频
    --audio-format FORMAT            音频格式（best/aac/flac/mp3/m4a/opus/vorbis/wav）
    --audio-quality QUALITY          音频质量（0 最好到 9 最差，默认 5）
    --recode-video FORMAT            转码为指定容器（mp4/flv/ogg/webm/mkv/avi）
    --postprocessor-args ARGS        传给后处理器的额外参数
    -k, --keep-video                 后处理后保留原始视频文件
    --no-post-overwrites             不覆盖后处理文件
    --embed-subs                     将字幕嵌入视频（mp4/webm/mkv）
    --embed-thumbnail                将缩略图嵌入音频封面
    --add-metadata                   写入元数据
    --metadata-from-title FORMAT     从标题解析并写入元数据（如 "%(artist)s - %(title)s"）
    --xattrs                         将元数据写入文件扩展属性（xattrs）
    --fixup POLICY                   自动修复已知文件问题（never/warn/detect_or_warn）
    --prefer-ffmpeg                  后处理优先使用 FFmpeg（相对 avconv）
    --ffmpeg-location PATH           指定 FFmpeg/avconv 二进制所在目录或路径
    --exec CMD                       下载完成后执行命令（如 --exec 'adb push {} /sdcard/Music/ && rm {}'）
    --convert-subs FORMAT            转换字幕格式（srt/ass/vtt）
```

## 参考文档与搭配技巧

- Output Template：<https://github.com/rg3/youtube-dl#output-template>
- Format Selection：<https://github.com/rg3/youtube-dl#format-selection>
- Video Selection：<https://github.com/rg3/youtube-dl#video-selection-1>
- 搭配 [mpv player](https://sourceforge.net/projects/mpv-player-windows/files/) 与 `youtube-dl.exe`，在命令行设置 `set http_proxy=http://127.0.0.1:1080` 后即可直接用 mpv 播放 YouTube 视频。
