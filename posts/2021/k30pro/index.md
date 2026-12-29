---
title: "入手 k30pro 小记"
date: 2021-09-01
tags: ["Android", "root"]
aliases: ["/2021/k30pro/"]
---

## 测试

### 工程模式

- CIT：`*#*#64663#*#*`
- WIFI：`*#*#4636#*#*`

### APP

- Magisk
- LSPosed
- KurobaEx
- Tachiyomi

### 电池

电池信息查看，主要有容量和循环次数：`cat /sys/class/power_supply/bms/uevent`

## ROM

刷机前必须要四清，否则会导致无法开机。

### BL

工具地址：<https://miui.com/unlock/>，需要手机开发者和解锁工具中都登录账号，然后等待一周。

### REC

[LR.TEAM TWRP](https://forum.xda-developers.com/t/evolution-x-5-9-1-for-poco-f2-pro-redmi-k30-pro.4174429/page-22#post-84061873) 是一个不错的版本。

### 刷机

#### 线刷

线刷是把所有分区全都刷入，卡刷是仅刷入 system 等重要分区。

##### 原装包

有 10 和 11 的众多版本，但非常臃肿，可以在官网下载，也可以从外网下载（也是官网）：

下载地址：<https://xiaomifirmwareupdater.com/>

#### MIUI.eu

非常纯净，也是官方维护的：

论坛地址：<https://xiaomi.eu/community/>

##### 卸载自带软件

EU 版本会有几个自带的软件，可以选择卸载掉，也可以留着问题不大。

使用卸载系统应用的 APP 会导致无法开机，推荐：<https://github.com/Szaki/XiaomiADBFastbootTools>

##### Magisk

使用卡刷，卡刷包下载地址：<https://xiaomi.eu/community/threads/magisk-in-mi-note-10.58047/#post-568116>

以前直接修改 `.apk` 为 `.zip` 可以刷入，现在貌似不知可否。

- 修复 SafetyNet：<https://github.com/kdrag0n/safetynet-fix>
- 安装 ViPER4Android：<https://forum.xda-developers.com/t/app-fix-100-working-viper4android-for-android-11-devices.4213647/>

#### 第三方

尝试了 dotOS / PixelExt / crDroid，网上对这三个的评价都是精简，但耗电控制得不好。这里卡刷的时候忘记了四清，或许是导致无法开机的原因。

论坛地址：<https://forum.xda-developers.com/f/xiaomi-poco-f2-pro-redmi-k30-pro-roms-kernels.10683/>

## 美化

### 开机

开机 logo 的刷入包和 poco x3 pro 是通用的：

- <https://forum.xda-developers.com/t/twrp-fastboot-splash-screen-collection-for-poco-f2-pro-redmi-k30-pro.4172641/>
- <https://forum.xda-developers.com/t/mod-bootanimation-collection-for-poco-f2-pro-k30-pro.4226517/>

## 错误

### Riru

在更新完 `riru-v26.1.3.r513.8e95115fd4` 后突然出现无法开机，并且在 Recovery 中无法挂载 `/system`（因为 read-only）：

- <https://android.stackexchange.com/questions/186630/android-o-failed-to-mount-system-dev-block-dm-0-is-read-only>
- 问题参考：<https://github.com/ElderDrivers/EdXposed/issues/878>

按照链接中的各种方式处理之后依旧无法解决，最终线刷解决。一秒回到解放前 TAT

### 谷歌开机验证

无网络连接的情况下可以跳过，所以拔卡解决。

### 4pda

以前总是登录不上，搜一下俄文字母的数字表示：

![俄语数字验证码对照](./4pda-captcha.png)

| 0-9 | 10-19 | 10-90 | 100-900 | 1000-9000 |
| --- | --- | --- | --- | --- |
| 0: ноль | 10: десять | — | — | — |
| 1: один | 11: одинадцать | 10: десять | 100: сто | 1000: тысяча |
| 2: два | 12: двенадцать | 20: двадцать | 200: двести | 2000: две тысячи |
| 3: три | 13: тринадцать | 30: тридцать | 300: триста | 3000: три тысячи |
| 4: четыре | 14: четырнадцать | 40: сорок | 400: четыреста | 4000: четыре тысячи |
| 5: пять | 15: пятнадцать | 50: пятьдесят | 500: пятьсот | 5000: пять тысяч |
| 6: шесть | 16: шестнадцать | 60: шестьдесят | 600: шестьсот | 6000: шесть тысяч |
| 7: семь | 17: семнадцать | 70: семьдесят | 700: семьсот | 7000: семь тысяч |
| 8: восемь | 18: восемнадцать | 80: восемьдесят | 800: восемьсот | 8000: восемь тысяч |
| 9: девять | 19: девятнадцать | 90: девяносто | 900: девятсот | 9000: девять тысяч |

k30pro 位置：<https://4pda.to/forum/index.php?showtopic=975867>

## /system_root read-only file system

由于修改了某些文件触发了保护机制，导致 `/system_root` 挂载不上。这个问题出现两次了，第一次线刷完整救砖包解决了。

今晚又出现了！是导入 Gboard 字典之后出现卡死，重启不进系统，直接进 fastboot，手机有很多文件，实在不想全都扔掉！搜索到 XDA 上有大佬出了解决方案，可过程非常曲折，各种找不到 unzip 然后 255，最后刷入新的 recovery 解决，真是天坑 recovery！

1. 下载 <https://forum.xda-developers.com/t/recovery-3-5-1-unofficial-twrp-poco-f2-pro-redmi-k30-pro-lmi.4241707/>
2. `fastboot flash recovery "name_of_recovery.img"`
3. `fastboot boot "name_of_recovery.img"`
4. 重启之后下载 <https://forum.xda-developers.com/t/script-android-10-universal-mount-system-r-w-read-write.4247311/>
5. `adb push flashable.zip /data/local/tmp/`
6. 修改 `config.ini` 中 `size=1024` 表示空闲空间，可以大一点，注意保留原配置文件格式
7. TWRP 直接刷入，忽略报错，重启
8. 重新安装 Magisk

## 系统中挂载不了 /system 读写

不打开 Magisk 就不能打开开发者模式，因为总是闪退；最终失败了，因为执行了 `fastboot oem lock` 解锁之后 Data 全没了，重装了 Pixel Exp（不到一天就卸载了）。

又折腾了一次，还是相同的问题，挂载不上 `/system`，但最后可以了，解决过程如下：

1. 刷入 12.0.8 线刷包
2. 刷入 twrp rec
3. 卡刷入 12.0.8 eu
4. bl 中刷入 boot_patch
5. 三清（art/cache/data）
6. 安装面具，检测环境然后重启
7. 面具刷入 adb-root
8. 重启入 rec，关闭 verify/avb：
   - `adb root && adb disable-verify && adb reboot recovery`
9. 如果上面的某一步完成后进不去系统，可以刷 `systemrw`
10. 重新挂载（`/sbin/.magisk/mirror/` 中的目录才是可以修改的）：
    - `mount -o rw,remount /`
    - `mount -o rw,remount -t ext4 /sbin/.magisk/block/system_root /sbin/.magisk/mirror/system_root`
