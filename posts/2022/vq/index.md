---
title: "某码流分析工具的授权校验分析"
date: 2022-09-08
tags: ["AV", "Reverse", "x64dbg", "Frida"]
aliases: ["/2022/VQ/"]
---

## 概况

音视频的码流分析工具在音视频编码学习与研究中非常实用。部分商业码流分析软件采用了 `LimeLM` / `TurboActivate` 作为本地授权保护方案。本文仅从逆向分析与安全研究视角，记录对其两款客户端（下称产品 P 与产品 A）授权校验流程的分析笔记。

由于 `LimeLM` 依赖标准导出的客户端校验 API，可以直接从其 API 调用链入手追踪校验逻辑。

## 产品 P

经过 x64dbg 和 IDA Pro 联动调试，定位到关键分支位于两处条件跳转：

### main

这里不能直接去掉调用，因为这会导致 License 缺失，无法正常使用；而是应该去掉 checkoutLicenseState() 相关的判定逻辑。

![应该去除的逻辑](./2.1.03.png)

这里是直接在 checkoutLicenseState() 调用之后判定其返回值，跳转到应用程序窗口创建逻辑：

![直接修改跳转](./2.1.01.png)

![显示程序窗口](./2.1.02.png)

### checkoutLicenseState

完成上述修改之后还不能正确识别 License，还需要修改 checkoutLicenseState() 中的 License 判定逻辑，通过分析，最后一段是企业版的逻辑：

![企业版](./2.2.03.png)

所以类似以上，修改一个跳转：

![函数头部就开始跳转](./2.2.01.png)

![跳到函数尾部的逻辑](./2.2.02.png)

## 产品 A

产品 A 的调用方式更加隐蔽，且引入了混淆，静态直接追踪调用点比较困难。

由于软件提供试用机制，动态分析的思路是 Hook `TurboActivate.dll` 的导出函数，观察其参数与返回值流转。

### 试用

使用 frida 完成这项工作更方便一些：

```javascript
const TA_UseTrial = Module.getExportByName('TurboActivate.dll', 'TA_UseTrial');
Interceptor.attach(TA_UseTrial, {
    onEnter: function (args) {
        console.log("TA_UseTrial ARG: ", args[0], args[1], args[2])
    },
    onLeave: function (retval) {
        retval.replace(0x00000000)
        console.log("TA_UseTrial RET: ", retval)
    }
});

const TA_TrialDaysRemaining = Module.getExportByName('TurboActivate.dll', 'TA_TrialDaysRemaining');
var TA_TrialDaysRemaining_arg2;
Interceptor.attach(TA_TrialDaysRemaining, {
    onEnter: function (args) {
        TA_TrialDaysRemaining_arg2 = args[2]
        console.log("TA_TrialDaysRemaining ARG: ", args[0], args[1], args[2].readInt())
    },
    onLeave: function (retval) {
        retval.replace(0x00000000)
        TA_TrialDaysRemaining_arg2.writeInt(0x00010086)
        console.log("TA_TrialDaysRemaining RET: ", retval, "; args[2]: ", TA_TrialDaysRemaining_arg2.readInt())
    }
});

const TA_IsActivated = Module.getExportByName('TurboActivate.dll', 'TA_IsActivated');
Interceptor.attach(TA_IsActivated, {
    onEnter: function (args) {
        console.log("TA_IsActivated ARG: ", args[0], args[1], args[2].readInt())
    },
    onLeave: function (retval) {
        retval.replace(0x00000000)
        console.log("TA_IsActivated RET: ", retval)
    }
});
```

若要配合本地环境自动拉起调试脚本，可以使用批处理配合 VBS 静默执行：

```bat
(F:\App\miniconda3\Scripts\activate.bat F:\App\miniconda3\) && conda activate re && frida ./Analyzer.exe -l hook.js
```

```vb
set ws=WScript.CreateObject("WScript.Shell")
ws.Run "start.bat",0
```
