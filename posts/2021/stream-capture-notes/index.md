---
title: "流媒体接口抓包笔记：CNTV 与 AfreecaTV"
date: 2021-06-21
tags: ["AV", "HLS", "Network"]
description: "记录 CNTV 点播页面提取 guid 获取多码率分片/m3u8 地址，以及 AfreecaTV 直播间状态、BNO 与 auth_playlist.m3u8 的抓包分析过程。"
---

记录两次较轻量的公开流媒体站点抓包分析过程，分别针对 CNTV（央视网）点播接口与 AfreecaTV 直播流接口。

## 一、CNTV 点播接口分析

这个比较简单，返回的内容里直接就有未加密的地址，下面简单看下：

### 请求

```bash
curl "https://tv.cctv.com/2021/06/16/VIDE94eULiPLzcOWUmOm83Jx210616.shtml" -o E94eULiPLzcOWUmOm83Jx210616.html
```

在返回的页面中查找 `guid`：

### 提取 guid

```html
<!--下面是播放器 start player-->
<script type="text/javascript">
var videokeyWord = "天网 网络赌博 武装贩毒 违法犯罪 毒品";//暂未实现
var video_CHANNEL ="PAGEIWqhWruDamQMfQoYWIlq160115";//主分类id
var guid_Ad_VideoCode = "3f5ba89940694769ad8cacfa0c2d99d0";
</script>
<script type="text/javascript" src="//www.cctv.com/js/cntv_Advertise.js"></script>
<script type="text/javascript" src="//www.cctv.com/playcfg/video_content.js"></script>
<script type="text/javascript" src="//js.player.cntv.cn/creator/swfobject.js"></script>
<script type="text/javascript" src="//js.player.cntv.cn/creator/vodplayer.js"></script>
<script type="text/javascript">
	var channelId = domainame_;//频道id
	var adcalldomain = domainame_;
	var width = "670";
	var height = "500";
	var sorts = "1";
	var guid = "3f5ba89940694769ad8cacfa0c2d99d0";
</script>
```

### 视频接口请求

```bash
curl "https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid=3f5ba89940694769ad8cacfa0c2d99d0&client=flash&im=0&tsp=1624281339&vn=2049&vc=9D3A39A4D9167382B12C04734407DC04&uid=undefined&wlan=" -o 3f5ba89940694769ad8cacfa0c2d99d0.json
```

注意该请求中的`pid`也就是上面得到的`guid`，除该参数外其余的请求参数都可忽略。

返回的内容如下：

```json
{
    "ack": "yes",
    "status": "001",
    "tag": "天网 网络赌博 武装贩毒 违法犯罪 毒品",
    "title": "《天网》 20210616 破译毒网（上）",
    "play_channel": "CCTV-12高清",
    "produce": "",
    "editer_name": "wanglu",
    "produce_id": "wxsb01",
    "column": "天网高清",
    "f_pgmtime": "2021-06-16 22:10:44",
    "cdn_info": {
        "cdn_vip": "cntv.vod.cdn.myqcloud.com",
        "cdn_code": "VOD-MP4-CDN-QQ",
        "cdn_name": "3rd腾讯云"
    },
    "video": {
        "totalLength": "1585.84",
        "chapters": [
            {
                "duration": "300.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-1.mp4"
            },
            {
                "duration": "300.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-2.mp4"
            },
            {
                "duration": "300.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-3.mp4"
            },
            {
                "duration": "300.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-4.mp4"
            },
            {
                "duration": "300.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-5.mp4"
            },
            {
                "duration": "85.84",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264418000nero_aac32-6.mp4"
            }
        ],
        "chapters2": [
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-1.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-2.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-3.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-4.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-5.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-6.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-7.mp4"
            },
            {
                "duration": "180.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-8.mp4"
            },
            {
                "duration": "145.84",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h264818000nero_aac32-9.mp4"
            }
        ],
        "chapters3": [
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-1.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-2.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-3.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-4.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-5.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-6.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-7.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-8.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-9.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-10.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-11.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-12.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-13.mp4"
            },
            {
                "duration": "25.84",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2641200000nero_aac16-14.mp4"
            }
        ],
        "chapters4": [
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-1.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-2.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-3.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-4.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-5.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-6.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-7.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-8.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-9.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-10.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-11.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-12.mp4"
            },
            {
                "duration": "120.00",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-13.mp4"
            },
            {
                "duration": "25.84",
                "image": "https://p3.img.cctvpic.com/fmspic/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0-33312553-1.jpg",
                "url": "https://cntv.vod.cdn.myqcloud.com/flash/mp4video63/TMS/2021/06/16/3f5ba89940694769ad8cacfa0c2d99d0_h2642000000nero_aac16-14.mp4"
            }
        ],
        "validChapterNum": 4,
        "url": ""
    },
    "hls_cdn_info": {
        "cdn_vip": "newcntv.qcloudcdn.com",
        "cdn_code": "VOD-HLS-CDN-QQNEW",
        "cdn_name": "3rd腾讯云-新"
    },
    "hls_url": "https://newcntv.qcloudcdn.com/asp/hls/main/0303000a/3/default/3f5ba89940694769ad8cacfa0c2d99d0/main.m3u8?maxbr=2048",
    "asp_error_code": "0",
    "manifest": {
        "audio_mp3": "https://newcntv.qcloudcdn.com/asp/audio/3/f/5/b/3f5ba89940694769ad8cacfa0c2d99d0/mp3/main.m3u8",
        "hls_audio_url": "https://newcntv.qcloudcdn.com/asp/hlsaudio/hls/main/0303000a/3/default/3f5ba89940694769ad8cacfa0c2d99d0/main.m3u8",
        "hls_enc_url": "https://dhls.cntv.qcloudcdn.com/asp/enc/hls/main/0303000a/3/default/3f5ba89940694769ad8cacfa0c2d99d0/main.m3u8?maxbr=2048&contentid=18120319242338",
        "hls_h5e_url": "https://dh5.cntv.qcloudcdn.com/asp/h5e/hls/main/0303000a/3/default/3f5ba89940694769ad8cacfa0c2d99d0/main.m3u8?maxbr=2048&contentid=15120519184043",
        "hls_enc2_url": "https://dhls2.cntv.kcdnvip.com/asp/enc2/hls/main/0303000a/3/default/3f5ba89940694769ad8cacfa0c2d99d0/main.m3u8?maxbr=2048&contentid=16121029231855"
    },
    "client_sid": "JGhEsnX+Pj1g+Z2VVOEZhuC1YUzez7EMw3I2HsstcuE=",
    "public": "1",
    "is_invalid_copyright": "0",
    "is_protected": "0",
    "is_fn_hot": "true",
    "is_p2p_use": false,
    "default_stream": "chapters3",
    "lc": {
        "isp_code": "2",
        "city_code": "JN",
        "provice_code": "SD",
        "country_code": "CN",
        "ip": "x.x.x.x"
    },
    "is_ipad_support": "true",
    "version": "0.2",
    "embed": "",
    "is_fn_multi_stream": false
}
```

这其中有几个比较重要的：`chapters4`：这是 2000kbps 码率的 720p 视频切片；`hls_url`：返回未加密的 m3u8 链接。


## 二、AfreecaTV 直播流抓包分析

偶然看到别人在看 afreecatv，抓个包玩玩吧。

```bash
curl 'https://live-global-cdn-v02.afreecatv.com/live-stm-19/auth_playlist.m3u8?aid=<REDACTED_AID_TOKEN>' \
  -H 'authority: live-global-cdn-v02.afreecatv.com' \
  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36' \
  -H 'accept: */*' \
  -H 'origin: https://play.afreecatv.com' \
  -H 'sec-fetch-site: same-site' \
  -H 'sec-fetch-mode: cors' \
  -H 'sec-fetch-dest: empty' \
  -H 'referer: https://play.afreecatv.com/pnjkkkkk/232775397' \
  -H 'accept-language: zh-CN,zh;q=0.9' \
  -H 'cookie: <REDACTED_COOKIE>' \
  --compressed
```

经过测试，这个链接可以直接播放。
下面看一下这几部分是怎么产生的。

首先看 URL 地址前半部分是如何生成的。

```bash
curl 'https://livestream-manager.afreecatv.com/broad_stream_assign.html?return_type=gcp_cdn&use_cors=true&cors_origin_url=play.afreecatv.com&broad_key=232775397-common-original-hls&time=1949.3776424894982' \
  -H 'authority: livestream-manager.afreecatv.com' \
  -H 'user-agent: Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36' \
  -H 'content-type: application/x-www-form-urlencoded' \
  -H 'accept: */*' \
  -H 'origin: https://play.afreecatv.com' \
  -H 'sec-fetch-site: same-site' \
  -H 'sec-fetch-mode: cors' \
  -H 'sec-fetch-dest: empty' \
  -H 'referer: https://play.afreecatv.com/pnjkkkkk/232775397' \
  -H 'accept-language: zh-CN,zh;q=0.9' \
  -H 'cookie: <REDACTED_COOKIE>' \
  --compressed
```

这里面有两个重要的参数，其他的都不重要：`return_type=gcp_cdn` 和 `broad_key=232775397-common-original-hls`

返回了一个 JSON，里面包含前半部分，如下

```javascript
{
	"result":"1",
	"view_url":"https://live-global-cdn-v02.afreecatv.com/live-stm-19/auth_playlist.m3u8",
	"stream_status":"complete"
}
```

再来看 `aid` 是如何产生的

```bash
curl 'https://live.afreecatv.com/afreeca/player_live_api.php?bjid=pnjkkkkk' \
  -H 'Connection: keep-alive' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -H 'Accept: */*' \
  -H 'Origin: https://play.afreecatv.com' \
  -H 'Sec-Fetch-Site: same-site' \
  -H 'Sec-Fetch-Mode: cors' \
  -H 'Sec-Fetch-Dest: empty' \
  -H 'Referer: https://play.afreecatv.com/pnjkkkkk/232775397' \
  -H 'Accept-Language: zh-CN,zh;q=0.9' \
  -H 'Cookie: <REDACTED_COOKIE>' \
  --data-raw 'bid=pnjkkkkk&bno=232775397&type=aid&pwd=&player_type=html5&stream_type=common&quality=original&mode=landing&from_api=0' \
  --compressed
```

返回的内容就是一个包含 aid 的 json

```json
{
   "CHANNEL":{
      "RESULT":1,
      "AID":"<REDACTED_AID_TOKEN>"
   }
}
```

这样一个完整的请求就拼出来了。下面来看一下如何获取直播列表

```bash
curl 'https://live.afreecatv.com/api/get_broadlist_main_info.php?type=json' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:78.0) Gecko/20100101 Firefox/78.0' \
  -H 'Accept: */*' \
  -H 'Accept-Language: en-US,en;q=0.5' \
  -H 'Referer: https://www.afreecatv.com/?hash=livesection' \
  -H 'DNT: 1' \
  -H 'Connection: keep-alive' \
  -H 'Cookie: <REDACTED_COOKIE>' -H 'Sec-GPC: 1' \
  --compressed 
```

返回了一个巨大的播放列表，type 也可以设置为 script 这样返回一个 js

```javascript
{
    "*":{...},
    "LIVE_DATA": [
        {
            "user_id": "pubg",
            "user_nick": "PUBG공식",
            "broad_no": "232777875",
            "broad_bps": "8000",
            "broad_start": "2021-04-29 18:20:09",
            "broad_title": "[배그] PWS 페이즈1 위클리 서바이벌 3주 2일차",
            "total_view_cnt": "1412",
            "pc_view_cnt": "734",
            "mobile_view_cnt": "678",
            "user_ip": "x.x.x.x",
            "broad_thumb": "//liveimg.afreecatv.com/m/232777875?730"
        },{...}
    ],
    "*":{...}
}
```

最后再来看一下如何通过主播的`id`获取当前是否直播以及主播的`BNO`

```bash
curl 'https://play.afreecatv.com/tosil24' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:78.0) Gecko/20100101 Firefox/78.0' \
  -H 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8' \
  -H 'Accept-Language: en-US,en;q=0.5' \
  -H 'DNT: 1' \
  -H 'Connection: keep-alive' \
  -H 'Cookie: <REDACTED_COOKIE>' \
  -H 'Upgrade-Insecure-Requests: 1' \
  -H 'Sec-GPC: 1' \
  --compressed 
```

返回的html中包含一个js脚本，拿出来看看

```javascript
var bEmbed = ('landing' == 'embed' || 'landing' == 'direct') ? true : false;
var isSimpleMode = Boolean();
var szLang = 'en_US';
var szLocalCode = 'HK';
var livePlayer = null;
var liveView = null;
var szBjId   = 'tosil24';
var szBjNick   = '떵꾸';
var nBroadNo = 232795894;
var szBroadTitle   = "마구마구2021 10카 성공시 만개미션.. ㄱr즈Or"; //방제 끝에 역슬래시 있으면 escape 되어 에러남
var szBroadThumPath = '//liveimg-cf.afreecatv.com/m/232795894?759';
var isDev = Boolean();
var szMode = 'landing';
var defaultConfig = 'https://static-cf.afreecatv.com/asset/service/config/config.js';
var ver = '20190516';
var szInflow = '';

var categories = JSON.parse('{"00130000":"Social","00330000":"Mukbang","00040000":"Games", ...}');

try{
	DOMAIN = "afreecatv.com";
}catch(e){}

// 국내가 아닐 때 CF로 변경
if(szLocalCode != 'KR') {
	defaultConfig 		= 'https://static-cf.afreecatv.com/asset/service/config/config_global.js';
	RES_AFREECATV 		= ((document.location.protocol == "https:") ? "https" : "http")+"://res-cf.afreecatv.com";
	STATIC_AFREECA 		= ((document.location.protocol == "https:") ? "https" : "http")+"://static-cf.afreecatv.com";
	LIVEIMG_AFREECATV	= ((document.location.protocol == "https:") ? "https" : "http")+'://liveimg-cf.afreeca.tv';
	STIMG_AFREECATV 	= ((document.location.protocol == "https:") ? "https" : "http")+"://stimg-cf.afreecatv.com";
}

$(document).ready(function() {        
	livePlayer = new LivePlayer({
		isDev : isDev,
		mode : szMode,
		inflow : szInflow,
		language : szLang,
		mutePlay : ('landing' == 'picaplay') ? true : false, //picaPlay 페이지 급하게 수정해야해서 넣어줘야 함
	});
	liveView = new LiveView(livePlayer.externalInterface, {
		isDev : isDev,
		mode : szMode,
		language : szLang,
		isSimpleMode : isSimpleMode
	});

	liveView.isLoaded().then(function() {
		if(document.location.search.indexOf('fromApi=') === -1) {
			livePlayer.loadBroad(szBjId, nBroadNo);
		}
	});
});

// if("LiveView" in window && typeof LiveView !== "undefinded") {
// 	liveView = new LiveView.default(LivePlayer.externalInterface);
// } else {
// 	loadViewScript();
// }
function loadPlayerScript() {
	// var head = document.getElementsByTagName("head")[0];
	// var script = document.createElement("script");
	// //script.src = "https://static-cf.afreecatv.com/asset/app/html5/dist/en_US/LivePlayer.min.js";
	// script.onload = function() {
	//     livePlayer = new LivePlayer.default(szBjId, nBroadNo, szLang, isDev);
	// }
	// head.appendChild(script);
}
function loadViewScript() {
	var head = document.getElementsByTagName("head")[0];
	var script = document.createElement("script");
	script.src = "https://static-cf.afreecatv.com/asset/app/liveplayer/view/dist/en_US/LiveView.min.js";
	script.onload = function() {
		liveView = new LiveView(LivePlayer.externalInterface);
	}
	head.appendChild(script);
}

function setClickLog(szCodetype, szSendData, szSysType)
{
	try {
		oAnalysisUtil.setClickLog(szCodetype, szSendData, ((typeof(szSysType) == 'undefined' || szSysType == null) ? 'html5' : szSysType));
	} catch (e) {
	}
}
```
