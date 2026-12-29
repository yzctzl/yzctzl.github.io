---
title: "Android 11 安装 ViPER4Android FX v2.7.2.1 备忘（资料留档）"
date: 2021-04-18
hidden: true
tags: ["Android", "Audio"]
description: "Android 11（Enforcing SELinux）下借助 Magisk 模块安装 ViPER4Android FX v2.7.2.1 的 XDA 步骤备忘（仅仓库留档）。"
---

> 本文摘录自 XDA 论坛原帖：[App Fix: ViPER4Android for Android 11 Devices](https://forum.xda-developers.com/t/app-fix-100-working-viper4android-for-android-11-devices.4213647/)，已设置 `hidden: true` 仅保留在仓库中。

If the above two methods don't work and you have enforcing SELinux, try this.

1. Disable MusicFX
1. Install magisk 22.1
1. Install Ainur Narsil magisk module
1. Reboot
1. Go to magisk and remove Ainur Narsil magisk module
1. Download Viper4Android 2.7.2.1 from <https://www.apkmirror.com/apk/team-dewitt/viper4android-fx/>
1. Open it. It will ask you to install drivers. Click Ok and the phone will reboot. Don't panic.
1. Open Viper4Android. Turn on Legacy mode. You will see the Viper4Android app icon on your status bar.
1. Go to magisk. Install Audio Modification Library magisk module.
1. Reboot
1. Go to magisk again and install Audio Compatibility Patch magisk and select the options mentioned below :
  - Patch Audio Policy : Vol- (no)
  - ~~Patch method : Vol+ (new logic)~~
  - Remove notification helper : Vol- (no)
  - Patch USB policy for USB dacs? : Vol- (no)
  - Use lib workaround: Vol- (no)
1. Reboot
1. Open your music player and play a song to check if Viper4Android works now
1. If you have never used V4A before, just turn on Master Limiter and Speaker Optimization

If that fails too, try:

1. Unistall Viper4Android app
1. Remove Audio Compatibility patch
1. Reboot
1. Install Viper4Android app and open it
1. Enable Legacy mode from top right
1. Play a song from your Music Player and turn on Master Limiter in the Viper4Android app
1. Now turn on speaker optimization

If Viper4Android doesn't process in the Youtube app or Spotify, install the Audio Compatibility patch like I mentioned above and reboot

---

https://forum.xda-developers.com/t/app-fix-100-working-viper4android-for-android-11-devices.4213647/
