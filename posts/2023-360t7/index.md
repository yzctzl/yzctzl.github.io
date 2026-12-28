---
title: "360 T7 刷 OpenWRT 小记"
date: 2023-02-19
categories: ["HomeLab"]
tags: ["HomeLab", "Router", "OpenWRT"]
aliases: ["/2023/360t7/"]
---

## 背景

家里原来用的是运营商给的吉比特 GS3101，这款是光猫路由器二合一，虽然只有 2.4G，但因主用网线，一直没动力更换。

最近看到恩山很多人在玩 360T7，一百出头，用来替换使用频率不高的无线正好，于是咸鱼花了 146 入手一个。

这款路由器是 MT7981BA + MT7976C，内存 256MB、闪存 128MB，拆机细节：<https://www.acwifi.net/22217.html>

## 刷不死 UBOOT

这款只能拆机使用 TTL 刷入 UBOOT。

### 拆机
吹风机狂吹贴纸 1 分钟，用刀片起一小角，撕开后卸下两个螺丝，然后用撬棒从卡口缝隙往外翘开。

安装 [FT232R 驱动](https://www.ftdichip.cn/Drivers/D2XX.htm)，短接 3.3V 和 s1，杜邦线接 RX, TX, GND。

主板的接口从方形孔往左依次为：GND, TX, RX，然后依次接到对应的杜邦线：GND, RX, TX。

使用 MobaXterm 来连接串口，速率 115200bps，然后接通电源开机，同时不断按 f 进入 failsafe 模式。

### 准备工作

```bash
# 开启 uboot 菜单 3s 延迟
root@(none):/# fw_setenv bootmenu_delay 3
# 挂载 rootfs
root@(none):/# mount_root
# 先修改 root 密码为 password
root@(none):/# passwd root
# 开启网络
root@(none):/# ifconfig eth0 0.0.0.0
root@(none):/# brctl addbr br-lan
root@(none):/# ifconfig br-lan 192.168.2.1 netmask 255.255.255.0 up
root@(none):/# brctl addif br-lan eth0
```

电脑网线连接 360T7 LAN 口，网卡设置 ip 为 `192.168.2.2`，接下来将使用 hfs 传输 UBOOT 固件。

### 刷入 UBOOT

从 [hanwckf](https://github.com/hanwckf/bl-mt798x/releases/) 大佬的项目中下载新版 UBOOT，然后拖入 hfs。

```bash
# 记得校验
wget -P /tmp http://192.168.2.2/mt7981_360t7-fip-fixed-parts.bin
md5sum /tmp/mt7981_360t7-fip-fixed-parts.bin
# mtd 刷入固件
mtd erase fip
mtd write /tmp/mt7981_360t7-fip-fixed-parts.bin fip
mtd verify /tmp/mt7981_360t7-fip-fixed-parts.bin fip
```

这样就刷完固定分区 UBOOT 了。

## 刷入固件

固件选用的是 [237176253](https://www.right.com.cn/forum/thread-8263340-1-1.html) 大佬的。

用牙签按住路由器的 RESET 按钮后通电开机，然后断开 WiFi 以防冲突，网卡设置地址为统一网段下 `192.168.1.2`，用浏览器进入 `192.168.1.1`。

在 UBOOT 恢复界面上传并刷入固件，第一次刷入会在 MobaXterm 中看到提醒 ubi 错误，刷新 `192.168.1.1` 后重新上传刷入即可。

这样就刷好了固件，连接光猫，重启路由器，会出现一个无密码的 WiFi，连上后打开 `192.168.6.1`，使用 `password@root` 进入后台首先重置密码。

## 收尾

装机师傅当初给了光猫超级密码，然后查看 PPPOE 账号密码，`2_INTERNET_R_VID_200` 中路由直接改桥接，其他不变即可。

OpenWRT 中 WAN 口使用 PPPOE 拨号，新建 WAN 口为 DHCP 客户端访问光猫，修改 ipv6 为 nat，开启 OpenClash + [去广告](https://raw.githubusercontent.com/o0HalfLife0o/list/master/ad.txt)，内存还剩 60M，大功告成！
