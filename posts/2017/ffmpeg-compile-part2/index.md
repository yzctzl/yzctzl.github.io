---
title: "FFmpeg 源码编译安装 Part 2：扩展安装"
date: 2017-06-05
tags: ["AV", "FFmpeg", "Linux"]
description: "在 Ubuntu / Debian / Mint 下从源码编译安装 FFmpeg 及其常用扩展编解码器（Yasm、NASM、libx264、libx265、libfdk-aac、libmp3lame、libopus、libvpx）的完整步骤与卸载命令。"
---

> 本文同时发表在 [博客园 — ffmpeg源码编译安装（Compile ffmpeg with source） Part 2 ： 扩展安装](https://www.cnblogs.com/yaoz/p/6944942.html)。

## 在 Ubuntu / Debian / Mint 上编译 FFmpeg

本文记录在 Ubuntu、Debian 与 Mint 上从源码编译安装 FFmpeg 及常用扩展编解码器的步骤（前置概念请参考 [FFmpeg 源码编译安装 Part 1：通用部分](/posts/2017/ffmpeg-compile-part1/)）。若无需自定义非自由编解码器，直接执行 `sudo apt-get install ffmpeg` 安装源中二进制包即可。

## 获取依赖

安装基础构建依赖：

```bash
sudo apt-get update
sudo apt-get -y install autoconf automake build-essential libass-dev libfreetype6-dev \
  libsdl2-dev libtheora-dev libtool libva-dev libvdpau-dev libvorbis-dev \
  libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev pkg-config texinfo wget zlib1g-dev
```

> 服务器用户若不需要 `ffplay` 与 `x11grab`，可省略 `libsdl2-dev libva-dev libvdpau-dev libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev`。

创建源码下载目录：

```bash
mkdir -p ~/ffmpeg_sources
```

## 编译与安装

若不需要某个编解码器（例如 `opus` 对应的 `libopus`），跳过该小节并在最后 `./configure` 时去掉对应 `--enable-*` 参数即可。目录约定如下（详见文末 [撤销操作](#撤销操作)）：

- `~/ffmpeg_sources`：源码包下载目录，安装完成后可删除；
- `~/ffmpeg_build`：中间构建产物目录，安装完成后可删除；
- `~/bin`：最终生成的二进制文件目录（`ffmpeg`、`ffplay`、`ffprobe`、`x264`、`x265`）。

### Yasm

x264 与 FFmpeg 使用的 x86 汇编优化工具。若系统源版本 `>= 1.2.0` 可直接执行 `sudo apt-get install yasm`，否则源码编译：

```bash
cd ~/ffmpeg_sources
wget http://www.tortall.net/projects/yasm/releases/yasm-1.3.0.tar.gz
tar xzvf yasm-1.3.0.tar.gz
cd yasm-1.3.0
./configure --prefix="$HOME/ffmpeg_build" --bindir="$HOME/bin"
make
make install
```

### NASM

x264 等组件依赖的汇编器：

```bash
cd ~/ffmpeg_sources
wget http://www.nasm.us/pub/nasm/releasebuilds/2.13.01/nasm-2.13.01.tar.bz2
tar xjvf nasm-2.13.01.tar.bz2
cd nasm-2.13.01
./autogen.sh
PATH="$HOME/bin:$PATH" ./configure --prefix="$HOME/ffmpeg_build" --bindir="$HOME/bin"
PATH="$HOME/bin:$PATH" make
make install
```

### libx264

H.264 视频编码器（[H.264 编码指南](https://trac.ffmpeg.org/wiki/Encode/H.264)），配置 FFmpeg 时需启用 `--enable-gpl --enable-libx264`。系统源版本 `>= 118` 可直接 `sudo apt-get install libx264-dev`，否则编译安装：

```bash
cd ~/ffmpeg_sources
wget http://download.videolan.org/pub/x264/snapshots/last_x264.tar.bz2
tar xjvf last_x264.tar.bz2
cd x264-snapshot*
PATH="$HOME/bin:$PATH" ./configure --prefix="$HOME/ffmpeg_build" --bindir="$HOME/bin" --enable-static --disable-opencl
PATH="$HOME/bin:$PATH" make
make install
```

### libx265

H.265 / HEVC 视频编码器（[H.265 编码指南](https://trac.ffmpeg.org/wiki/Encode/H.265)）。系统源版本 `>= 68` 可直接 `sudo apt-get install libx265-dev`，否则编译安装：

```bash
sudo apt-get install cmake mercurial
cd ~/ffmpeg_sources
hg clone https://bitbucket.org/multicoreware/x265
cd ~/ffmpeg_sources/x265/build/linux
PATH="$HOME/bin:$PATH" cmake -G "Unix Makefiles" -DCMAKE_INSTALL_PREFIX="$HOME/ffmpeg_build" -DENABLE_SHARED:bool=off ../../source
make
make install
```

### libfdk-aac

AAC 音频编码器（[AAC 编码指南](https://trac.ffmpeg.org/wiki/Encode/AAC)），配置 FFmpeg 时启用 `--enable-libfdk-aac`（若同时开启 `--enable-gpl` 需追加 `--enable-nonfree`）。系统源可用 `sudo apt-get install libfdk-aac-dev`，否则源码编译：

```bash
cd ~/ffmpeg_sources
wget -O fdk-aac.tar.gz https://github.com/mstorsjo/fdk-aac/tarball/master
tar xzvf fdk-aac.tar.gz
cd mstorsjo-fdk-aac*
autoreconf -fiv
./configure --prefix="$HOME/ffmpeg_build" --disable-shared
make
make install
```

### libmp3lame

MP3 编码器（`--enable-libmp3lame`，要求版本 `>= 3.98.3`）：

```bash
sudo apt-get install libmp3lame-dev

# 或者编译源码
cd ~/ffmpeg_sources
wget http://downloads.sourceforge.net/project/lame/lame/3.99/lame-3.99.5.tar.gz
tar xzvf lame-3.99.5.tar.gz
cd lame-3.99.5
./configure --prefix="$HOME/ffmpeg_build" --enable-nasm --disable-shared
make
make install
```

### libopus

Opus 音频编码器（`--enable-libopus`，要求版本 `>= 1.1`）：

```bash
sudo apt-get install libopus-dev

# 或者编译源码
cd ~/ffmpeg_sources
wget https://archive.mozilla.org/pub/opus/opus-1.1.5.tar.gz
tar xzvf opus-1.1.5.tar.gz
cd opus-1.1.5
./configure --prefix="$HOME/ffmpeg_build" --disable-shared
make
make install
```

### libvpx

VP8 / VP9 视频编码器（`--enable-libvpx`，要求版本 `>= 0.9.7`）：

```bash
sudo apt-get install libvpx-dev

# 或者编译源码
sudo apt-get install git
cd ~/ffmpeg_sources
git clone --depth 1 https://chromium.googlesource.com/webm/libvpx.git
cd libvpx
PATH="$HOME/bin:$PATH" ./configure --prefix="$HOME/ffmpeg_build" --disable-examples --disable-unit-tests
PATH="$HOME/bin:$PATH" make
make install
```

### 编译 FFmpeg

```bash
cd ~/ffmpeg_sources
wget http://ffmpeg.org/releases/ffmpeg-snapshot.tar.bz2
tar xjvf ffmpeg-snapshot.tar.bz2
cd ffmpeg
PATH="$HOME/bin:$PATH" PKG_CONFIG_PATH="$HOME/ffmpeg_build/lib/pkgconfig" ./configure \
  --prefix="$HOME/ffmpeg_build" \
  --pkg-config-flags="--static" \
  --extra-cflags="-I$HOME/ffmpeg_build/include" \
  --extra-ldflags="-L$HOME/ffmpeg_build/lib" \
  --bindir="$HOME/bin" \
  --enable-gpl \
  --enable-libass \
  --enable-libfdk-aac \
  --enable-libfreetype \
  --enable-libmp3lame \
  --enable-libopus \
  --enable-libtheora \
  --enable-libvorbis \
  --enable-libvpx \
  --enable-libx264 \
  --enable-libx265 \
  --enable-nonfree
PATH="$HOME/bin:$PATH" make
make install
hash -r
```

编译完成后的二进制文件位于 `~/bin/`，将其加入 `PATH` 后可通过 `man ffmpeg` 查看帮助文档。

## 更新与撤销操作

更新 FFmpeg 时先清理旧构建产物，再重新执行编译步骤：

```bash
rm -rf ~/ffmpeg_build ~/ffmpeg_sources ~/bin/{ffmpeg,ffprobe,ffplay,ffserver,x264,x265}
```

完整撤销安装：

```bash
rm -rf ~/ffmpeg_build ~/ffmpeg_sources ~/bin/{ffmpeg,ffprobe,ffplay,ffserver,x264,x265,nasm}
sudo apt-get autoremove autoconf automake build-essential cmake libass-dev libfreetype6-dev \
  libmp3lame-dev libopus-dev libsdl2-dev libtheora-dev libtool libva-dev libvdpau-dev \
  libvorbis-dev libvpx-dev libx264-dev libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev mercurial texinfo zlib1g-dev
sed -i '/ffmpeg_build/c\' ~/.manpath
hash -r
```

## 参考

- [FFmpeg Wiki — CompilationGuide/Ubuntu](https://trac.ffmpeg.org/wiki/CompilationGuide/Ubuntu)
