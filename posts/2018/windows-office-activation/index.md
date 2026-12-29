---
title: "Windows 和 Office 激活汇总"
date: 2018-09-14
tags: ["Windows", "Tools"]
description: "汇总 Windows 7/10 与 Office 常见的激活思路与工具整理，包括密钥检测、电话与在线确认 ID、数字激活（HWID）、OEM/SLIC 与 180 天 KMS 激活方案。"
---

> 本文同时发表在 [博客园 — Windows和Office激活汇总](https://www.cnblogs.com/yaoz/p/9646052.html)。

Windows 和 Office 是常用的软件。多数情况下，即使不激活也会保留一部分功能，这里整理汇总常见的激活方案与工具。

## 1. Windows 7 / 10

### 1.1 永久激活

1. **通过 Key**

   几个常用的 Key 分享站：
   - [N软网](https://www.nruan.com/win-key.html)
   - [november_ra1n 的分享](http://textuploader.com/523gb/rev)
   - [软慧网](https://www.ruanhuicn.com/key/)

2. **检查 Key 状态**

   一般状态下，很难找到可以直接联网激活的 Key，电话激活是更常用的方式。电话激活之前，需要先查看 Key 的状态。常用检测软件由 [Ratiborus](http://forum.ru-board.com/profile.cgi?action=show&member=Ratiborus) 在 [ru-board](http://forum.ru-board.com/topic.cgi?forum=2&topic=5693) 论坛持续更新：
   - [MSAct++](https://www.solidfiles.com/folder/bd7165a0d4/)
   - [PIDkey](https://www.solidfiles.com/folder/bd7165a0d4/)

3. **电话激活**

   当 Key 状态处于“已无在线激活次数，但尚未被 ban”时，可以使用电话激活：通过电话将安装 ID 提供给微软，获取确认 ID 完成激活。挂代理登入 Skype，拨打对应语言的免费电话即可。常用工具与参考：
   - [Skype](https://repack.me/software/repacks/internet/26-skype.html)
   - [slmgr 官方文档](https://docs.microsoft.com/zh-cn/deployoffice/vlactivation/tools-to-manage-volume-activation-of-office)

4. **在线电话激活方式**

   微软在部分国家提供了通过手机或网页获取确认 ID 的方式，可绕过语音沟通障碍。常用站点与工具：
   - [软慧网](https://www.ruanhuicn.com/key/)
   - [WebAct](https://www.solidfiles.com/folder/bd7165a0d4/)
   - [MPActivator](https://alikamouche.wordpress.com/)

5. **升级激活（Windows 10）**

   从下载好的 ISO 镜像中获取 `GatherOsState.exe`，在已激活的待升级系统中运行获取 `GenuineTicket.xml`，再放入新装系统的 `%ProgramData%\Microsoft\Windows\ClipSVC\GenuineTicket` 目录中。安装过程中若需提供 Key，可使用 [Retail/OEM Key](https://pastebin.com/raw/rYakstDc) 或微软文档中的示例密钥。

6. **数字激活（Windows 10）**

   数字激活方案由 MDL 论坛的 s1ave77 提出，分为手动与自动两种方式：
   - 手动方式结合 [`slshim`](http://board.deioncube.in/showthread.php?tid=2636) 与 [`GatherOsState.exe`](https://www.tenforums.com/tutorials/23354-clean-install-windows-10-directly-without-having-upgrade-first.html)，流程较复杂；
   - 自动方式工具为 `hwidgen.mk3`，衍生分支较多，下载时需注意来源可信。

   数字激活绑定硬件，不更换主要硬件时重装系统登录账号即可自动激活。

### 1.2 更改系统文件激活

1. **slshim**

   替换系统文件 `sls.dll`，文件可能随更新变动并带来潜在不稳定性。详见 [`slshim`](http://board.deioncube.in/showthread.php?tid=2636) 及源码仓库 [vyvojar/slshim](https://github.com/vyvojar/slshim)。

2. **OEM 激活**

   如果电脑从恢复盘安装，可直接使用机身附带的 OEM Key。传统 BIOS 引导的 Windows 7 常用小马 `oem7` / `oem7f7`；UEFI 引导的 Windows 7 可使用基于 [WindSLIC](https://github.com/AR1972/WindSLIC) 的工具。其原理是在启动阶段模拟主板 BIOS 中的 SLIC 2.1 表并导入对应的 `xrm-ms` 数字证书与密钥。

### 1.3 180 天激活（KMS）

1. **离线方式**

   KMS 是微软为批量许可（VL）用户提供的激活机制，常用本地工具包括：
   - [KMS Tools Portable](https://www.solidfiles.com/folder/bd7165a0d4/)
   - HEU KMS

2. **在线方式**

   直接使用系统自带的 `slmgr` 即可：

   ```bat
   slmgr /ipk <密钥>
   slmgr /skms <在线服务器>
   slmgr /ato
   ```

   密钥可使用对应版本的 [官方示例 GVLK](https://docs.microsoft.com/en-us/previous-versions/windows/it-pro/windows-server-2012-R2-and-2012/jj612867(v=ws.11))，更多公共 KMS 服务器列表见 [CHEFKOCH 分享](https://gist.github.com/CHEF-KOCH/29cac70239eed583ad1c96dcb6de364b) 与 [MDL 分享](https://textuploader.com/10ks/rev)。

## 2. Office

### 2.1 镜像与封装站点

- [MSDN 纯净版](http://msdn.itellyou.cn/)
- [repack.me 封装](https://repack.me)
- [TeamOS 封装](https://www.teamos-hkrg.com/index.php?torrents/)

### 2.2 Key 及电话激活

流程与 Windows 一致，同样支持 KMS 服务器。常用 Key 整理：

- [november_ra1n's 2010](http://textuploader.com/523ux/rev)
- [november_ra1n's 2013](http://textuploader.com/523hg/rev)
- [november_ra1n's 2016](http://textuploader.com/5234f/rev)
- [N软网](https://www.nruan.com/win-key.html)
- [软慧网](https://www.ruanhuicn.com/key/)

### 2.3 180 天激活

与 Windows 类似，仅适用于 VL 版，且使用的激活脚本为 `ospp.vbs` 而非 `slmgr.vbs`。除微软 Office 外，[WPS 政府专版](https://www.52pojie.cn/thread-788118-1-1.html) 与 [LibreOffice](https://www.libreoffice.org/) 也可作为日常替代方案。

## 附：安装 ID 导出脚本

```bat
@echo off
setlocal enabledelayedexpansion
for /f "skip=1 tokens=3,* delims=: " %%i in ('cscript %windir%\system32\slmgr.vbs /dti') do set ID=%%i
for /f "delims=" %%a in ("%ID%") do (
    set c0=%%a
    set c1=!c0:~0,7!
    set c2=!c0:~7,7!
    set c3=!c0:~14,7!
    set c4=!c0:~21,7!
    set c5=!c0:~28,7!
    set c6=!c0:~35,7!
    set c7=!c0:~42,7!
    set c8=!c0:~49,7!
    set c9=!c0:~56,7!
    echo 安装 ID：
    echo !c1!-!c2!-!c3!-!c4!-!c5!-!c6!-!c7!-!c8!-!c9!
    @echo !c1!-!c2!-!c3!-!c4!-!c5!-!c6!-!c7!-!c8!-!c9!>"%~dp0InsID.txt"
)
echo.
echo 请查看当前目录下「InsID.txt」
pause
```
