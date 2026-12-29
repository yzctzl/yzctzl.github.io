---
title: "FreeBSD 目录结构——manual page of hier(7)"
date: 2018-09-16
tags: ["OS", "BSD"]
description: "FreeBSD 文件系统目录层次结构（hier(7)）中文整理，涵盖根目录、/boot、/dev、/etc、/lib、/rescue 与 /usr 等核心目录职责。"
---

> 本文同时发表在 [博客园 — FreeBSD目录结构——manual page of hier(7)](https://www.cnblogs.com/yaoz/p/9656762.html)。

FreeBSD 目录层次结构是理解系统整体的基础。最重要的文件夹是根目录，即 **`/`**。这个目录是在启动时第一个挂载的目录，里面包含了多用户操作系统必备的基本系统，也包含了在过渡到多用户操作期间挂载其他文件系统时的挂载点。

挂载点是可以将其他文件系统挂载到父文件系统（通常是根文件系统）的目录，详见 [Section 3.6, "Disk Organization"](https://www.freebsd.org/doc/handbook/disk-organization.html)。标准的挂载点包括 `/usr/`、`/var/`、`/tmp/`、`/mnt/` 和 `/cdrom/`，这些目录通常在 `/etc/fstab` 中定义并由系统在启动引导时通过 [rc(8)](https://www.freebsd.org/cgi/man.cgi?query=rc&sektion=8&manpath=freebsd-release-ports) 自动挂载。更多细节参见 [3.7.1. The `fstab` File](https://www.freebsd.org/doc/handbook/mount-unmount.html#disks-fstab) 与 [hier(7)](https://www.freebsd.org/cgi/man.cgi?query=hier&sektion=7&manpath=freebsd-release-ports)。

## manual page of hier(7)

- **`/`** 文件系统的根目录
  - **`/bin/`** 放置基本的单（多）用户环境下的程序
  - **`/boot/`** 系统引导启动时需要的程序和配置文件
    - **`defaults/`** 默认启动时配置文件；参见 [`loader.conf(5)`](https://www.freebsd.org/cgi/man.cgi?query=hier&apropos=0&sektion=7&arch=default&format=html)
    - **`dtb/`** 编译的扁平设备树（FDT）文件；参见 [fdt(4)](https://www.freebsd.org/cgi/man.cgi?query=fdt&sektion=4&apropos=0) 和 [dtc(1)](https://www.freebsd.org/cgi/man.cgi?query=dtc&sektion=1&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`firmware/`** 包含硬件固件的可加载内核模块，需要下载固件到里面才能起作用
    - **`kernel/`** 操作系统在启动时加载到内存的纯可执行内核以及内核模块
    - **`modules/`** 第三方可加载的内核模块；参见 [kldstat(8)](https://www.freebsd.org/cgi/man.cgi?query=kldstat&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`overlays/`** 编译的扁平设备树（FDT）层次；参见 [fdt(4)](https://www.freebsd.org/cgi/man.cgi?query=fdt&sektion=4&apropos=0) 和 [dtc(1)](https://www.freebsd.org/cgi/man.cgi?query=dtc&sektion=1&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`zfs/`** [zfs(8)](https://www.freebsd.org/cgi/man.cgi?query=zfs&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports) zpool 缓存文件
  - **`/cdrom/`** CD-ROM 设备的默认挂载点
  - **`/compat/`** 通常链接到 `/usr/compat`
  - **`/dev/`** 由 [devfs(5)](https://www.freebsd.org/cgi/man.cgi?query=devfs&sektion=5&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports) 管理的设备专用文件
    - **`fd/`** 文件描述符文件；参见 [fd(4)](https://www.freebsd.org/cgi/man.cgi?query=fd&sektion=4&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
  - **`/etc/`** 系统配置文件和脚本
    - **`defaults/`** 默认系统配置文件；参见 [rc(8)](https://www.freebsd.org/cgi/man.cgi?query=rc&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`bluetooth/`** 蓝牙配置文件夹
    - **`localtime`** 本地时区信息；参见 [ctime(3)](https://www.freebsd.org/cgi/man.cgi?query=ctime&sektion=3&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`mail/`** Sendmail 控制文件夹
    - **`mtree/`** mtree 配置文件夹；参见 [mtree(8)](https://www.freebsd.org/cgi/man.cgi?query=mtree&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`pam.d/`** 可插拔认证模块（PAM）库配置文件夹
    - **`periodic/`** 通过 [cron(8)](https://www.freebsd.org/cgi/man.cgi?query=cron&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports) 每天、每周或每月运行的脚本文件夹；参见 [periodic(8)](https://www.freebsd.org/cgi/man.cgi?query=periodic&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`rc.d/`** 系统和守护进程启动/控制脚本；参见 [rc(8)](https://www.freebsd.org/cgi/man.cgi?query=rc&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`security/`** OpenBSM 审计配置文件夹；参见 [audit(8)](https://www.freebsd.org/cgi/man.cgi?query=audit&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`ppp/`** PPP 配置文件夹；参见 [ppp(8)](https://www.freebsd.org/cgi/man.cgi?query=ppp&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`ssh/`** OpenSSH 配置文件夹；参见 [ssh(1)](https://www.freebsd.org/cgi/man.cgi?query=ssh&sektion=1&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
    - **`ssl/`** OpenSSL 配置文件夹
  - **`/lib/`** `/bin` 和 `/sbin` 中二进制文件所需的关键系统库
    - **`geom/`** [geom(8)](https://www.freebsd.org/cgi/man.cgi?query=geom&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports) 特定类库
  - **`/libexec/`** `/bin` 和 `/sbin` 中二进制文件所需的关键系统程序
  - **`/media/`** 其中包含的子文件夹被用作可移动媒体设备（如 CD、USB、软盘）的挂载点
  - **`/mnt/`** 空文件夹，常用作系统管理员的临时挂载点
  - **`/net/`** 自动挂载的 NFS 共享；参见 [auto_master(5)](https://www.freebsd.org/cgi/man.cgi?query=auto_master&sektion=5&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
  - **`/proc/`** 进程文件系统；参见 [procfs(5)](https://www.freebsd.org/cgi/man.cgi?query=procfs&sektion=5&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
  - **`/rescue/`** 用于紧急恢复的静态链接程序；参见 [rescue(8)](https://www.freebsd.org/cgi/man.cgi?query=rescue&sektion=8&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
  - **`/root/`** root 用户的家目录
  - **`/sbin/`** 对单（多）用户环境来说基本的系统程序和管理员工具
  - **`/tmp/`** 系统重启不必保存的临时文件
  - **`/usr/`** 包含主要的用户工具和应用程序
    - **`bin/`** 常用工具、编程工具和应用程序
    - **`compat/`** 用以支持其他操作系统（如 Linux）兼容性的文件
    - **`include/`** 存放标准 C include 文件
      - **`arpa/`** 用于互联网服务协议的 C include 文件
      - **`bsnmp/`** 用于 SNMP 守护进程的 C include 文件
      - **`c++/`** 存放 C++ include 文件
      - **`cam/`** 用于公共存取方法层（CAM）的 C include 文件
        - **`scsi/`** 公共存取方法层顶部的 SCSI 驱动
      - **`dev/`** 用作各类 FreeBSD 硬件编程的 C include 文件
        - **`ic/`** 描述独立于驱动器和总线的硬件电路的各种头文件
        - **`ofw/`** Open Firmware 的支持文件
        - **`pbio/`** Intel 8255 可编程外设接口卡；参见 [pbio(4)](https://www.freebsd.org/cgi/man.cgi?query=pbio&sektion=4&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
        - **`ppbus/`** 并行端口总线；参见 [ppbus(4)](https://www.freebsd.org/cgi/man.cgi?query=ppbus&sektion=4&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
        - **`usb/`** USB 子系统
        - **`utopia/`** ATM 物理芯片驱动程序接口；参见 [utopia(4)](https://www.freebsd.org/cgi/man.cgi?query=utopia&sektion=4&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports)
        - **`wi/`** [wi(4)](https://www.freebsd.org/cgi/man.cgi?query=wi&sektion=4&apropos=0&manpath=FreeBSD+11.2-RELEASE+and+Ports) WaveLAN 驱动
