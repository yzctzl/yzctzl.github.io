---
title: "Ubuntu 14.04 LTS 下使用源码编译安装 SageMath 6.7 x64（小结）"
date: 2017-05-24
tags: ["Linux", "Ubuntu", "Math"]
description: "记录在 Ubuntu 14.04 LTS 上从源码编译安装 SageMath 6.7 的完整流程，包含依赖准备、SAGE_FAT_BINARY 绕过 R 编译报错、测试与耗时统计。"
---

> 本文同时发表在 [博客园 — Ubuntu 14.04 LTS 下使用源码编译安装 Sagemath 6.7 x64　(小结)](https://www.cnblogs.com/yaoz/p/6899303.html)。

## 环境与依赖

1. 下载 [源码包](http://mirrors.ustc.edu.cn/sagemath/src/sage-6.7.tar.gz)。
2. 系统最低要求：6GB 硬盘、2GB RAM。
3. 命令行工具要求：
   - **C/C++ compiler**：GCC 3.4.3 及以上或 Clang（Sage 在需要时会自行编译 GCC）；
   - **make**：GNU make 3.80+（推荐 3.82+）；
   - **m4**：GNU m4 1.4.2+；
   - **perl**：5.8.0+；
   - **ar / ranlib**：包含在 GNU `binutils` 中；
   - **tar**：GNU tar 1.17+ 或 BSD tar。

安装基础编译工具及 Debian/Ubuntu 所需的 `dpkg-dev`：

```bash
sudo apt-get install binutils gcc make m4 perl tar dpkg-dev
```

安装可选依赖（`dvipng`、`ImageMagick`、`LaTeX`、`FFmpeg`）：

```bash
sudo apt-get install dvipng imagemagick texlive

# 安装 FFmpeg
sudo add-apt-repository ppa:samrog131/ppa
sudo apt-get update
sudo apt-get install ffmpeg-real
sudo ln -sf /opt/ffmpeg/bin/ffmpeg /usr/bin/ffmpeg
```

## 编译与排错

```bash
cd ~/sage-6.7
export SAGE_FAT_BINARY='yes'
MAKE='make -j4' make   # 不可以使用 root
```

> **提示**：系统默认 GCC 在编译 R 时可能因版本不兼容导致如下报错，设置 `SAGE_FAT_BINARY='yes'`（用于生成更通用目标机的二进制分发包）可规避该问题：

```text
/home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src/bin/exec/R: /usr/lib/x86_64-linux-gnu/libgomp.so.1: version `GOMP_4.0' not found (required by /home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src/lib/libR.so)
make[7]: *** Error sysdate
make[6]: *** [all] Error 1
make[6]: Leaving directory `/home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src/src/library/tools'
make[5]: *** [R] Error 1
make[5]: Leaving directory `/home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src/src/library'
make[4]: *** [R] Error 1
make[4]: Leaving directory `/home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src/src'
make[3]: *** [R] Error 1
make[3]: Leaving directory `/home/user/build/sage/snapperkob/sage_git/build/local/var/tmp/sage/build/r-3.1.1.p0/src'
Error building R.
```

打包与全量测试：

```bash
./sage --bdist x.y.z-fat   # 生成 .tar.gz 包文件
./sage --testall           # 运行测试
```

## 可选包与命令行启动

- 安装可选包：执行 `sage -i <package_name>`（注意包名含版本号），可选包列表见 [USTC 镜像](http://mirrors.ustc.edu.cn/sagemath/spkg/optional/)。
- 命令行全局启动（任选其一）：
  1. 建立软链接：`ln -s /path/to/sage-x.y.z/sage /usr/local/bin/sage`；
  2. 拷贝 `$SAGE_ROOT/sage` 至 `/usr/local/bin/` 并修改脚本中的 `SAGE_ROOT=/path/to/sage-version`。

## 编译耗时统计

测试环境：`Intel Core i5-3230M + 8GB RAM + Ubuntu 14.04.02 amd64`

| 项目 | `make` | `./sage --testall` |
| --- | --- | --- |
| 耗时 | 约 2.5h | 约 1.2h |
