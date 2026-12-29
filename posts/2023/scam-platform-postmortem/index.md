---
title: "空"
date: 2023-04-14
hidden: true
tags: ["Web", "SEC"]
description: "一次协助朋友应对网络敲诈事件的复盘与技术排查随记（已全面脱敏并隐藏）。"
---

11 号惊闻朋友 A 遭遇网络敲诈勒索，损失数万元，心里非常难受，感觉此事自己负有很大的责任。

去年夏天给朋友介绍了某即时通讯软件并推荐了几个群组，今年过年又聊起上面的一些见闻，可能无意中给了对方一种错误的引导，误以为上面很新奇，产生了不必要的好奇心。实际上这类匿名平台上的黑灰产极多，骗子更是遍地都是。

让朋友接触到这样的环境完全是个错误。卡耐基曾告诫：不要和猪打架，因为这只会弄自己一身泥，而猪却乐在其中。这件事对我是一次沉痛的教训。

下面仅作一次事后技术排查过程的简要复盘：

## 11 号

下午 17 点得知朋友在 8 号晚间遭遇勒索并于 9 号报案。翻看聊天记录后发现，对方的话术其实非常拙劣，但利用受害者恐慌心理反复施压。朋友联系我是想确认个人隐私数据是否仍留存在对方服务器上。

在隔离的模拟器环境中安装该诈骗团伙诱导下载的 APK 并进行流量分析后，定位到两类服务端地址：

1. **静态对象存储桶（OSS Bucket）**：托管于第三方云对象存储，用来存放大量上传图片素材。经检查，朋友早先被窃取的图片已不在桶内，仅保留着最近几天的上传记录。
2. **数据接收与管理后台**：主机开放了多个服务端口，直接访问接口返回「认证失败，无法访问系统资源」。结合响应特征与接口路径（如 `/captchaImage`），确认后台系基于开源框架 `RuoYi-Vue` 魔改搭建。

## 12 号

进一步逆向分析该 APK 后发现，其本质就是一个结构极为简单的信息窃取木马，仅包含一个核心类，在运行后收集设备通讯录、相册等敏感数据并回传。

由于该存储桶配置失当（AK/SK 硬编码在客户端内），通过云厂商官方文档即可看到桶内累积了海量黑产素材。考虑到数据体量过大且涉及大量无关受害者隐私，未做任何拉取操作。

当晚在本地搭建了一套同款 `RuoYi-Vue` 测试环境，利用本地 `/captchaImage` 接口生成了 5 万张带标注的算术验证码样本，用于训练基于 `ddddocr` 的自定义 ONNX 识别模型，验证算术验证码的离线识别准确率。

## 13 号

继续分析该管理系统的架构与数据留存策略：结合资产信息确认管理端口与弱口令风险后，在验证权限时发现该类黑产团伙采用多级代理模式（普通代理账号与超级管理员权限分离，且后台对高频登录设有速率限制）。

更重要的是确认了关键事实：该系统后端的隐私数据留存周期非常有限，通常仅保留 **3–4 天** 即自动清理，因此朋友的数据早已在系统侧被自动删除。

## 本地验证码模型评估参考

当时用于本地评估 `ddddocr` 自定义模型与 `RuoYi-Vue` 算术验证码接口识别准确率的测试脚本框架如下（已移除任何外部目标地址与账号信息，仅保留本地验证逻辑）：

```python
from base64 import b64decode
from uuid import uuid4
import ddddocr
import requests

ocr = ddddocr.DdddOcr(
    det=False,
    ocr=False,
    import_onnx_path="models/ry_captcha.onnx",
    charsets_path="models/charsets.json",
)


def evaluate_dataset(labels_path: str, images_dir: str, out_path: str) -> None:
    """对本地标注集批量评估自定义 ONNX 模型识别准确率。"""
    with open(labels_path, "r", encoding="utf-8") as fl, open(
        out_path, "w", encoding="utf-8"
    ) as out:
        for raw_line in fl:
            line = raw_line.rstrip()
            if not line:
                continue
            file_name, expected = line.split("\t")
            with open(f"{images_dir}/{file_name}", "rb") as img_f:
                pred = ocr.classification(img_f.read())
            out.write(f"{line}\t{pred}\n")
            if pred != expected:
                print(f"[MISMATCH] {line}\t{pred}")


def benchmark_local_ruoyi(base_url: str = "http://127.0.0.1:8080", n: int = 1000) -> None:
    """请求本地搭建的 RuoYi-Vue /captchaImage 接口测试识别效果。"""
    for _ in range(n):
        r_json = requests.get(f"{base_url}/captchaImage", timeout=5).json()
        image = b64decode(r_json["img"])
        pred = ocr.classification(image).removesuffix("=?")
        print(f"uuid={r_json['uuid']} expr={pred}")
```
