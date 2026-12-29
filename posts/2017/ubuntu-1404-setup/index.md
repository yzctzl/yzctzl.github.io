---
title: "Ubuntu 14.04 LTS 初装成"
date: 2017-05-24
tags: ["Linux", "Ubuntu"]
description: "记录 Ubuntu 14.04 LTS 装机后的常用初始化配置：校园网客户端、搜狗输入法（fcitx）、百度云客户端、lrzip 解压、开机文本模式、Wi-Fi 热点共享与 Wireshark 配置。"
---

> 本文同时发表在 [博客园 — Ubuntu 14.04 LTS 初装成](https://www.cnblogs.com/yaoz/p/6899324.html)。

## 1. 系统安装与联网

1. Windows 7 下使用 `win32diskimager` 制作启动盘并安装 Ubuntu。
2. 系统安装完成后，配置校园网客户端（详见 [Ubuntu 14.04 LTS 下使用校园网客户端 DrclientLinux](/posts/2017/ubuntu-drclient/)）。

## 2. 安装搜狗输入法

Linux 下输入法运行在输入法框架（如 `ibus`、`fcitx`）之上：

1. 安装 `fcitx` 框架并在 `System Settings -> Language Support -> Keyboard input method system` 中选择 `fcitx`：

   ```bash
   sudo aptitude install fcitx
   ```

2. 前往 [搜狗输入法 Linux 版](http://pinyin.sogou.com/linux) 下载 `.deb` 安装包并安装：

   ```bash
   sudo dpkg -i sogoupinyin_xxx_amd64.deb
   ```

3. 打开配置工具添加搜狗拼音（取消勾选“仅显示当前语言”）：

   ```bash
   fcitx-config-gtk3
   ```

## 3. 百度云客户端与 `.lrz` 解压

下载 [bcloud-packages](https://github.com/LiuLang/bcloud-packages) 最新 `.deb` 包：

```bash
unzip bcloud-xxx.zip
sudo dpkg -i bcloud_3.7.1-3_all.deb
```

解压 `.lrz` 压缩包：

```bash
sudo apt-get install lrzip
lrzuntar Ubuntu_14.04_LTS_sage-6.7-x86_64-Linux.tar.lrz
```

## 4. 开机服务与文本模式

安装开机服务配置工具 `sysv-rc-conf`：

```bash
sudo apt-get install sysv-rc-conf
sudo sysv-rc-conf
```

开机直接进入文本模式：

- 修改 `/etc/default/grub`，在内核命令行参数中添加 `text`，随后执行 `sudo update-grub`（或直接修改 `/boot/grub.d/grub.cfg` 在 `splash` 后加 `text`）；
- 启动参数 `quiet` 表示隐藏详细启动日志，`splash` 表示显示进度条，按需增删即可。

## 5. 使用电脑共享 Wi-Fi 热点

```bash
# 下载旧版本 hostapd（新版存在 bug）
wget http://old-releases.ubuntu.com/ubuntu/pool/universe/w/wpa/hostapd_1.0-3ubuntu2.1_amd64.deb
sudo dpkg -i hostapd_1.0-3ubuntu2.1_amd64.deb

# 安装 dnsmasq 与 ap-hotspot
sudo apt-get install dnsmasq
wget https://launchpadlibrarian.net/168519798/ap-hotspot_0.3.1-1%7Ewebupd8%7E0_all.deb
sudo dpkg -i ap-hotspot_0.3.1-1~webupd8~0_all.deb

# 配置并启动热点
sudo ap-hotspot configure
sudo ap-hotspot start
```

## 6. Wireshark 与 Flash 插件

安装 Wireshark：

```bash
sudo apt-get install wireshark
```

若遇到报错 `Lua: Error during loading: [string "/usr/share/wireshark/init.lua"]...`，编辑 `/usr/share/wireshark/init.lua` 将倒数第二行的 `dofile(DATA_DIR.."console.lua")` 注释掉：

```bash
sudo gedit /usr/share/wireshark/init.lua
```

安装 Adobe Flash Player 插件（下载 [源码包](https://get.adobe.com/flashplayer/?loc=cn) 解压获取 `libflashplayer.so`）：

```bash
sudo cp libflashplayer.so /usr/lib/mozilla/plugins
```
