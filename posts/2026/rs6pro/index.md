---
title: "亚亿讯 RS6Pro 刷机记录"
date: 2026-02-24
updated: 2026-03-18
tags: ["HomeLab", "Router", "OpenWRT", "RK3528"]
description: "记录亚亿讯 RS6Pro（海思路由 + RK3528A PCDN 双 CPU 双系统）的拆机、J3 串口 TTL 引脚识别、U-Boot 劫持 bootargs 免密进入 root shell、备份原厂 128GB eMMC 固件并刷入 flippy OpenWrt 的完整过程。"
---

> 本文同时发表在 [恩山无线论坛 — 亚亿讯 rs6pro 刷机记录](https://www.right.com.cn/forum/thread-8464791-1-1.html)。

从闲鱼上搞了两台亚亿讯的 RS6Pro，双 CPU 双系统架构：

- **路由侧配置**：`Hi5671Y + Hi5622 + 8531SD`
- **PCDN 侧配置**：`RK3528A + 2GB + 128GB`

简单记录下给 RK3528A 侧刷入 OpenWrt 的完整过程。

## 拆机与 TTL 接线

1. 背纸下有一颗螺丝，拧下后拆开后盖：

   ![亚亿讯 RS6Pro 背面铭牌与后盖](./back-label.webp)

2. 在 `RK3528A` 芯片旁边可以看到标记为 **`J3`** 的四个 TTL 焊盘，走线直接连到 `RK3528A`：

   ![RK3528A 主板与 J3 TTL 引脚定义](./pcb-ttl.webp)

3. 经过测试，**`J3`** 的四个引脚依次为 **`VCC` / `RX` / `TX` / `GND`**，其中 `VCC` 靠近 `1R0`。
4. 拿出 TTL 线，按照 **`GND-GND`、`TX-RX`、`RX-TX`、`VCC` 悬空** 的顺序接入。

## 进入 U-Boot 并劫持启动流程

1. 在电脑上安装并打开串口工具，给路由器接通电源后会观察到启动跑码。
2. 接通电源后快速按下 `Ctrl + C`，看到 **`=>`** 提示符时即表示成功进入 U-Boot。
3. 劫持启动流程，免密码直接进入 root shell：

```bash
# 修改启动流程，免密码直接进入 shell
setenv bootargs "storagemedia=emmc androidboot.storagemedia=emmc androidboot.mode=normal console=ttyFIQ0 rw init=/bin/bash"
# 然后输入 boot 继续启动
boot
```

4. 当跑码结束之后，按回车即可进入 root `bash` shell。

## 备份原厂固件与刷入 OpenWrt

1. 准备一个 8GB 以上的 U 盘，格式化为 `FAT32` 或者 `EXT4` 分区。
2. 将 [@flippy](https://www.right.com.cn/forum/home.php?mod=space&uid=285101) 大佬的 [`.img` 格式固件](https://t.me/openwrt_flippy/6657) 放入 U 盘，然后插入路由器。
3. 控制台会将 U 盘的设备打印出来，找到正确的分区（例如 `sda1`）。
4. 挂载必要文件系统与 U 盘分区，按需备份原厂固件：

```bash
# 裸机状态下首先挂载必要内容
mount -t proc proc /proc
mount -t sysfs sysfs /sys
# 查看现在的分区：128GB 的 eMMC 一般为 /dev/mmcblk2
lsblk
# 挂载 U 盘分区
mount -t ext4 /dev/sda1 /mnt/udisk
df -hT /mnt/udisk
# 可选：备份出厂固件，约耗时 1 小时
dd if=/dev/mmcblk2 bs=4M | gzip > /mnt/udisk/rs6pro_emmc_full_backup.img.gz
```

5. 刷入固件并同步落盘：

```bash
dd if=/mnt/udisk/你的镜像.img of=/dev/mmcblk2 bs=4M status=progress
# 进度条走完后执行同步落盘
sync
```

6. 到此刷机完成，拔掉 U 盘，重启路由器，TTL 那边就可以进入新系统了。
7. flippy 大佬的固件默认用户名和密码是 **`root`** 和 **`password`**，直接 SSH 登录即可。

## 备注与相关资源

- **海思路由侧超管**：用户名 `admin`，密码 `Jzkj@8888`。
- **MaskROM / Loader 刷机**：可短接 eMMC 右侧的 `J4` / `J5` 上下两组分别两个孔。
- **双系统互联带宽**：`RK3528A` 与路由侧使用 `pie0`（非 `pcie0`）互联，带宽为 `1GbE`。
- **相关文件**：百度网盘 <https://pan.baidu.com/s/1_y2yT4q5Afi-WhR3mFfgcQ?pwd=qyq6>（提取码：`qyq6`）。
