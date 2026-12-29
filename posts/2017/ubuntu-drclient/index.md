---
title: "Ubuntu 14.04 LTS 下使用校园网客户端 DrclientLinux"
date: 2017-05-24
tags: ["Linux", "Ubuntu"]
description: "记录在 64 位 Ubuntu 14.04 LTS 下为 32 位校园网客户端 DrclientLinux 开启 i386 架构支持并通过 ldd 定位补齐动态库依赖的步骤。"
---

> 本文同时发表在 [博客园 — Ubuntu 14.04 LTS 下使用校园网客户端DrclientLinux](https://www.cnblogs.com/yaoz/p/6899261.html)。

1. 下载客户端并解压。

2. 开启 32 位架构支持并安装基础开发包：

   ```bash
   sudo -i
   dpkg --add-architecture i386   # 添加 32 位架构支持
   apt-get update
   apt-get install build-essential gnome-core-devel   # 安装两个开发包（可选）
   ```

3. 运行权限配置脚本：

   ```bash
   cd DrClient
   ./privillege.sh
   ```

4. 通过 `ldd` 检查依赖动态库：

   ```text
   $ ldd DrClientLinux
       linux-gate.so.1 =>  (0xf7746000)
       libSM.so.6 => /usr/lib/i386-linux-gnu/libSM.so.6 (0xf771f000)
       libICE.so.6 => /usr/lib/i386-linux-gnu/libICE.so.6 (0xf7705000)
       libXi.so.6 => /usr/lib/i386-linux-gnu/libXi.so.6 (0xf76f4000)
       libXrender.so.1 => /usr/lib/i386-linux-gnu/libXrender.so.1 (0xf76e9000)
       libXrandr.so.2 => /usr/lib/i386-linux-gnu/libXrandr.so.2 (0xf76de000)
       libXcursor.so.1 => /usr/lib/i386-linux-gnu/libXcursor.so.1 (0xf76d3000)
       libXinerama.so.1 => /usr/lib/i386-linux-gnu/libXinerama.so.1 (0xf76cf000)
       libfreetype.so.6 => /usr/lib/i386-linux-gnu/libfreetype.so.6 (0xf762e000)
       libfontconfig.so.1 => /usr/lib/i386-linux-gnu/libfontconfig.so.1 (0xf75f3000)
       libXext.so.6 => /usr/lib/i386-linux-gnu/libXext.so.6 (0xf75e0000)
       libX11.so.6 => /usr/lib/i386-linux-gnu/libX11.so.6 (0xf74ac000)
       libz.so.1 => /lib/i386-linux-gnu/libz.so.1 (0xf7492000)
       librt.so.1 => /lib/i386-linux-gnu/librt.so.1 (0xf7488000)
       libdl.so.2 => /lib/i386-linux-gnu/libdl.so.2 (0xf7483000)
       libpthread.so.0 => /lib/i386-linux-gnu/libpthread.so.0 (0xf7467000)
       libstdc++.so.6 => not found
       libm.so.6 => /lib/i386-linux-gnu/libm.so.6 (0xf7421000)
       libgcc_s.so.1 => /lib/i386-linux-gnu/libgcc_s.so.1 (0xf7403000)
       libc.so.6 => /lib/i386-linux-gnu/libc.so.6 (0xf7255000)
       libuuid.so.1 => /lib/i386-linux-gnu/libuuid.so.1 (0xf724f000)
       libXfixes.so.3 => /usr/lib/i386-linux-gnu/libXfixes.so.3 (0xf7249000)
       libpng12.so.0 => /lib/i386-linux-gnu/libpng12.so.0 (0xf7221000)
       libexpat.so.1 => /lib/i386-linux-gnu/libexpat.so.1 (0xf71f7000)
       libxcb.so.1 => /usr/lib/i386-linux-gnu/libxcb.so.1 (0xf71d5000)
       /lib/ld-linux.so.2 (0xf7749000)
       libXau.so.6 => /usr/lib/i386-linux-gnu/libXau.so.6 (0xf71d1000)
       libXdmcp.so.6 => /usr/lib/i386-linux-gnu/libXdmcp.so.6 (0xf71ca000)
   ```

5. 按依赖名去掉中间的 `.so.` 拼上末尾版本号，安装缺失的 `i386` 依赖包（安装前几个后通常会连带满足其余依赖，未找到的包直接忽略即可）：

   ```bash
   apt-get install libSM6:i386 libICE6:i386 libXi6:i386 libXrender1:i386 \
     libXrandr2:i386 libXcursor1:i386 libXinerama1:i386 libfreetype6:i386 \
     libfontconfig1:i386 libXext6:i386 libX116:i386 libz1:i386 librt1:i386 \
     libdl2:i386 libpthread0:i386 libstdc++6:i386 libm6:i386 libgcc_s1:i386 \
     libc6:i386 libuuid1:i386 libXfixes3:i386 libpng12:i386 libexpat1:i386 \
     libxcb1:i386 libXau6:i386 libXdmcp6:i386
   ```

6. 运行 `DrClientLinux` 即可。
