---
title: "Polyv PlaySafe 加密视频流逆向复现"
date: 2021-08-12
tags: ["AV", "Reverse", "HLS", "JavaScript"]
description: "跟进学习保利威（Polyv）PlaySafe 视频加密方案：通过 Chrome DevTools Local Overrides 调试 polyvplayer.min.js，追踪 token、seed_const 与 AES-CBC 密钥派生流程并完成 Python 还原。"
---

许久没有更新内容了，前几天看到了[未末](https://blog.weimo.info)大佬的博客，简直发现了宝藏，现学习一篇。

文章地址：[原文](https://blog.weimo.info/archives/599/)、[备份](https://archive.ph/wS8R5)

示例路径（已脱敏）：`https://www.example.com/play/p202009263741726f14ad`

## 引言

保利威的加密很常见，很早以前就看到过，当时完全没有头绪也对此兴趣不大就没有研究。

文章中未末大佬给出了三种方式，后两种需要更多的 js 编程知识，可我对 js 一窍不通，故用单步调试。

等以后学习了 js 在来考虑后两种。

## 准备工作

想要单步调试，js 的地址必须固定，所以把时间戳去掉，否则断点在刷新后就失效了。

![2021-08-01_150103.png](./2021-08-01_150103.png)

![2021-08-01_150140.png](./2021-08-01_150140.png)

所以做如下修改：

```javascript title="player.js"
        i.src = "https://player.polyv.net/script/player.js",
```

然后启用 `Overrides`，注意，当更换主题时，需要重新启用一次：

![2021-08-01_150618.png](./2021-08-01_150618.png)

## m3u8

共有两个 m3u8 请求，第一个内包含了各种分辨率的 m3u8，第二次请求的是对应分辨率的 m3u8。

![2021-08-01_151249.png](./2021-08-01_151249.png)

![2021-08-01_151320.png](./2021-08-01_151320.png)

仔细观察第二次请求的返回内容，发现 key 加密了，IV 是明文，不确定 IV 是否会被修改。

先在 key 的请求时，也就是 `e.loadInternal` 添加断点，前面两次 m3u8 请求也都调用了该函数，F8 跳过，直接看 Key。

![2021-08-01_152601.png](./2021-08-01_152601.png)

这里是一个 [XMLHttpRequest](https://developer.mozilla.org/zh-CN/docs/Web/API/XMLHttpRequest) 类的应用，`send()` 之后立即返回，此时 `t.status` 是 `200`。

然后在经过一系列 `}` 结束之后，回到了 `e.readystatechange`，在上图代码中，该函数和 `onreadystatechange` 绑定，表示在 `readystate` 改变的时候调用该函数（何时改变暂未深究）。

![2021-08-01_223052.png](./2021-08-01_223052.png)

然后经过多次调用这个函数，当 `readystate == 3` 时，调用了 `e.loadprogress` 此时加载了更多数据，取得了加密 key。

当 `readystate == 4` 时，调用了一个回调函数 `this.callbacks.onSuccess(c, n, r, e)`，此函数中带有加密 key。

---

下面 F11 进入内部查看：

![2021-08-01_230722.png](./2021-08-01_230722.png)

这里是很多个函数调用，下面依次查看：

1. `t.data` 就是 32 位的加密后的 key，也就是请求返回的 `response`。

2. F11 进入 `D()` 中查看：

   ![2021-08-01_223340.png](./2021-08-01_223340.png)

   这里出现了一个奇怪的变量 `t["hls"].config.minSeekHole`，这个变量是如何产生的在后面讨论，现在取得其值 `75`。

   下面是 `o()` 这个函数，进入查看发现是个 MD5 算法，如下：

   ![2021-08-01_223512.png](./2021-08-01_223512.png)

   所以返回的就是 `150` 的 MD5 值。

3. 接下来 `r.a()` 返回的是前 `16` 位，`At.util.b()` 返回的是这 16 位对应的十进制数组，如下：

   ![2021-08-01_223622.png](./2021-08-01_223622.png)

4. 下面一行比较复杂，首先 `I` 是一个固定数组 `2 * [1, 2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 7, 5, 3, 2, 1]`：

   ![2021-08-01_224213.png](./2021-08-01_224213.png)

   该函数中用 `e`（也就是第三步中的数组）作为 key 初始化了一个 AES-CBC 类，并把 `_lastCipherblock` 设置成 `I` 的 1/2。

   看样子要用来解密了。接下来进入 `d(o)`，`o` 是加密 key 对应的数组：

   ![2021-08-01_224337.png](./2021-08-01_224337.png)

   原来这个 AES-CBC 用来解密 key 了，可解密后的 key 依旧是 32 位，最后就是切片前 16 位。

5. 把解密出的真实 key 存起来：`this["decryptkey"] = s["decryptdata"]["key"] = H(n)`。

---

再接下来 F10 就会发现已经开始请求 .ts 文件了。使用以上解密出的 key 可以成功播放 m3u8 文件。

## 请求

在这一节中将详细分析所有请求需要的参数。

### m3u8

两次 m3u8 请求都是一样的参数：

![2021-08-02_000631.png](./2021-08-02_000631.png)

也就是一个时间戳加上 `X` 再加一个随机数。如：`?pid=1627830322265X186121&device=desktop`。

### TOKEN

前面的许多参数（比如 m3u8 的请求参数）是可有可无的，但是 key 的请求需要 token 是不可缺少的，于是搜索关键词 `playsafe` 和 `token=`。

![2021-08-02_100440.png](./2021-08-02_100440.png)

想知道这个 token 如何产生的，依次查看调用堆栈，发现在调用 `player.js` 之前就产生了，参数名大都是 `playsafe`。

再经过多次断点堆栈中的位置，发现在调用 `polyvplayer.min.js` 之前就产生了这个 token：

![2021-08-02_102349.png](./2021-08-02_102349.png)

最后把位置定在了页面的 AJAX：

![2021-08-02_101904.png](./2021-08-02_101904.png)

也就是这个 POST 请求获取到了 token，其实在 Network 页面的 `privilege` 请求的 response 中也能看到响应包含 token。

这个 POST 需要的所有参数，都可在页面中取得。

### contentID.json

得到了 token 就能获取 key，可要解密 key 还需要 `minSeekHole`，这个参数是在哪里产生的呢？

在使用这个值的地方下断点，然后查看调用堆栈，发现了这是整个解密 key 的调用，于是尝试搜索关键词 `minSeekHole`：

![2021-08-02_104114.png](./2021-08-02_104114.png)

这个 `u.seed_const / 2` 就是最终 `minSeekHole` 的值，下面在该位置下断点后，根据调用堆栈查找 `seed_const` 来源，一直 F11/F10 看到：

![2021-08-02_112423.png](./2021-08-02_112423.png)

这里也是个回调，当请求成功，自动调用 `decryptVideoJson`，其实这里查看网络请求的调用堆栈更方便一些。

这段解密的代码就在上面，是对 `contentID` 计算 `md5`，前十六位作为 key 后面作为 iv 使用 AES-CBC 解密 json。

## 实现

```python
import hashlib
import json
import random
import re
import time
from base64 import b64decode

import requests
from Crypto.Cipher import AES
from lxml import html

courseurl = "https://www.example.com/play/p20210600991161d5684f"
r = requests.get(courseurl)
vid = re.search(r'/p.*', courseurl)
tree = html.fromstring(r.content)
_token = tree.xpath('//meta[@name="_token"]')[0].attrib["content"]
cs = tree.xpath('//a[@data-prod-id="P'+vid.group(0)+'"]')
for v in cs:
    vpinfo = [v.attrib["data-prod-id"], v.attrib["data-content-id"], v.attrib["data-content-type"],
              v.attrib["data-videoid"], v.attrib["data-teacher-id"]]
    p = requests.post("https://www.example.com/play/privilege",
                      {"prodID": vpinfo[0], "prodContentID": vpinfo[1], "videoId": vpinfo[3], "prodContentType": vpinfo[2],
                       "_token": _token}, headers={"Accept": "application/json, text/javascript, */*; q=0.01",
                                                   "Referer": "https://www.example.com/play/" + vpinfo[0],
                                                   "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                                                   "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                                                 "AppleWebKit/537.36 (KHTML, like Gecko) "
                                                                 "Chrome/92.0.4515.107 Safari/537.36",
                                                   "X-Requested-With": "XMLHttpRequest",
                                                   "sec-ch-ua": '"Chromium";v="92", " Not A;Brand";v="99", "Google '
                                                                'Chrome";v="92"'})
    token = p.json()["msg"]["token"]
    j = requests.get("https://player.polyv.net/secure/" + vpinfo[1] + ".json?token=" + token,
                     headers={"origin": "https://www.example.com", "referer": "https://www.example.com/"})

    hash1 = hashlib.md5(vpinfo[1].encode("utf8")).hexdigest()
    key1 = hash1[:16].encode("utf8")
    iv1 = hash1[16:].encode("utf8")

    json64 = AES.new(key1, AES.MODE_CBC, iv=iv1).decrypt(bytes.fromhex(j.json()["body"]))

    jj = json.loads(b64decode(json64).decode())

    m3u8tail = str(round(time.time() * 1000)) + "X" + str(round(1e6 * random.random() + 1e6))
    m3u8url = jj["hls"][-1] + "?pid=" + m3u8tail + "&device=desktop"
    m3u8 = requests.get(m3u8url)
    uri = re.search(r'URI=".*",', m3u8.text)
    basekeyurl = uri.group(0)[5:-2]
    keyurl = basekeyurl[:basekeyurl.index("/", 10)] + "/playsafe" + basekeyurl[
                                                                    basekeyurl.index("/", 10):] + "?token=" + token
    playsafe = requests.get(keyurl)
    key2 = hashlib.md5(str(jj["seed_const"]).encode()).hexdigest()[:16].encode()
    iv2 = bytes.fromhex(bytes([1, 2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 7, 5, 3, 2, 1]).hex())
    key = AES.new(key2, AES.MODE_CBC, iv=iv2).decrypt(playsafe.content)
    m = re.sub(r'URI=".*",', "URI=" + vpinfo[1] + ".key,", m3u8.text)
    mfile = open(vpinfo[1] + ".m3u8", "w")
    mfile.write(m)
    mfile.close()
    keyfile = open(vpinfo[1] + ".key", "wb")
    keyfile.write(key)
    keyfile.close()

```

这样在脚本目录下产生了两个文件一个 .m3u8 另一个是 .key

```bash
for %i in (*.m3u8) do ffmpeg -allowed_extensions ALL -protocol_whitelist file,http,https,tcp,tls,crypto -i %i -c copy %i.mp4
```
