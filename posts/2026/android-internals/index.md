---
title: "iDroid 基石（二）：Zygote/ART、沙箱、Binder 与图形外设"
date: 2026-12-27T02:00:00Z
tags: ["Android", "ART", "Binder", "SELinux", "Vulkan"]
featured: true
description: "基于 iDroid v0.15.2 系统整理宿主机 Android 侧涉及的全栈底层原理：涵盖两阶段 init、Zygote Pre-fork 静止与 ART 混合执行引擎、specializeAppProcess 逐系统调用降权与四重沙箱、Bionic/Scudo/linker64 与 Binder 事务与逐页复制，一直贯通至 SurfaceFlinger/Vulkan 渲染、MediaCodec、音频、输入传感器与分区存储全链路。"
---

> **背景说明**  
> 本文为个人笔记，与 iDroid 开发团队无关联，由 Gemini 协助梳理，承接 [iDroid 基石（一）：CPU、虚拟内存、并发与 Linux / XNU](/posts/2026/cpu-and-kernel/)，基于 [**iDroid (v0.15.2)**](https://github.com/tiann/iDroid/tree/v0.15.2) 版本系统整理宿主机 **Android** 侧涉及的底层系统原理：从两阶段 `init`、`Zygote`/ART 寄存器机与 GC/CoW 静止机制、`specializeAppProcess()` 逐系统调用降权与四重沙箱拦截，到 Bionic TLS/SCS/Scudo、`linker64` 命名空间与 Hidden API 边界、Binder 驱动的接收缓冲区与事务路径，一直拆解到 SurfaceFlinger/`VSyncPredictor`/`AHardwareBuffer`/双向 Sync Fence/HWC 合成规则/Vulkan 驱动替换、`MediaCodec`、`AudioTrack` 无锁环、输入/传感器/蓝牙/Camera2 与分区存储框架。

> 文中的 Android 源码统一按 [android-15.0.0_r1](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/service.cpp) 读，内核部分对照 [Linux 6.12 的 Binder 驱动](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c)。手机上跑的内核、厂商实现和目标 SDK 都可能不同，涉及 iDroid 怎么选路径的地方，我会直接指到项目代码。

拿安装界面里的两台 iPhone 14 举个例子。[Device.java](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Device.java#L15-L51) 里两台的产品标识都是 `iPhone14,7`，一台装 27.2.1，另一台装 18.6.2。只看型号，连该打开哪份数据目录都分不出来。看[这两个判断](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Device.java#L198-L205)，就知道为什么还得问一遍版本。

```java
boolean iphone() {
    return this == PHONE || this == PHONE_18;
}

boolean latest() {
    return this != PHONE_18;
}
```

`latest()` 在这里连版本号都没比较。要挑出新版 iPhone，两个条件得一起用。[安装器](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/install.go#L55-L78) 用 `iPhone14,7@18.6.2` 区分旧固件，Android 这边也给它单独留了 `phone18`。两套系统可以并排装，[一次只能跑一套](https://github.com/tiann/iDroid/blob/v0.15.2/README.md#L58-L65)。

---

## 导言：把桌面 Linux 改造成一部智能手机，状态空间与不变量变了什么？

在传统桌面或服务器 Linux 上，用户启动的大多数程序都跑在同一个登录账号（例如 `uid = 1000`）之下。它们共享家目录、彼此默认信任，进程间通常只交换少量控制消息，屏幕和音频往往由单个桌面会话统一托管。

把同一个 Linux 内核放进智能手机，系统面临的物理与安全前提全部变了。手机内存通常只有 6 到 12 GB，却要常驻几十个互不信任的第三方应用；应用里既装着支付软件、通讯录，也装着陌生来源的游戏和工具；屏幕以 120 Hz 刷新，音频按每 10 毫秒一帧连续输出，摄像头和硬件编解码器每秒吐出上百兆像素。要把 Linux 改造成能扛住这些约束的移动系统，整个 Android 用户态和内核扩展层必须严格维持四条全局不变量：

- **应用强隔离与不可写可执行不变量**：任意两个普通 App 之间默认完全隔离，既不能互相读取私有文件，也不能互相附加调试或窥探虚拟内存；单个 App 自身也不能把从网络下载的任意二进制放进可写数据目录后直接 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 执行。
- **冷启动延迟与物理内存共享不变量**：应用运行在托管运行时 [ART](https://source.android.com/docs/core/runtime) 之上，却必须在用户点击图标后的几百毫秒内亮屏，同时几十个并存进程不能在物理 RAM 里各自复制一份完全相同的系统类库元数据。
- **零信任受控硬件代理不变量**：普通 App 永远无权直接打开 `/dev/fb0`、`/dev/snd/*`、`/dev/input/event*`、蓝牙控制器或相机 ISP 节点；所有硬件访问必须收口到独立的高权系统服务，由内核盖章验证发送方身份后再代理执行。
- **高带宽零拷贝异步流转不变量**：120 FPS 显存帧、4K 视频帧和 48 kHz 实时音频跨进程流转时，控制信号和数据载荷必须彻底分层——控制面走强校验 IPC，数据面通过 [DMA-BUF](https://docs.kernel.org/6.12/driver-api/dma-buf.html) 文件描述符或无锁共享内存环零拷贝交接，并配合硬件同步原语避免 CPU 串行空等。

下面六章拆解的每一项 Android 机制，都是为了在这四条约束下消除具体工程矛盾而必然推导出的构造。

---

## 第一章：启动链、Zygote / ART 与 Android 四重沙箱边界

### 1.1 两阶段 `init`：为什么 SELinux 必须在任何普通守护进程之前就位？

手机通电后，Bootloader 校验内核镜像与 [`vbmeta`](https://source.android.com/docs/security/features/verifiedboot/avb) 哈希签名（AVB Verified Boot）并把控制权交给 [ARM64](https://developer.arm.com/documentation/ddi0487/latest) Linux 内核。内核完成页表、调度器、驱动探测与 `initramfs` 挂载后，拉起的 1 号用户态进程是 Android 专属的 **`/system/bin/init`**。

这里先看一个很容易忽略的安全时序问题：如果 [`init`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#80) 像桌面 Linux 那样先把各种网络服务和系统守护进程都拉起来，最后再加载强制访问控制策略，那么早期启动的进程在策略生效前就已经运行在无约束的超级域里，并且磁盘上挂载的只读分区在检验前就已经暴露。因此现代 Android 把 `init` 严格拆成了**第一阶段（First-Stage Init）** 和**第二阶段（Second-Stage Init）**。

对着 [init 的入口分派](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#80) 看，Android 15 把两阶段启动拆成了三个容易辨认的入口。第一阶段在初始根文件系统里挂载 `/dev`（[这里用 tmpfs](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/first_stage_init.cpp#331)）、`/proc`、`/sys` 等，按设备的 fstab 和验证启动配置准备逻辑分区及 [`dm-verity`](https://source.android.com/docs/security/features/verifiedboot/dm-verity) 映射。接着重新执行 `/system/bin/init selinux_setup`，由 [`SetupSelinux`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#73) 加载策略、设置执行模式并恢复 init 文件的安全标签。加载策略和切换到 [Enforcing](https://source.android.com/docs/security/features/selinux/implement) 是两个操作。最后带 [`second_stage`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#76) 再执行一次，这次 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 才能按新策略完成进程域转换。

进入第二阶段后，`init` 解析 `/system/etc/init/*.rc`、`/vendor/etc/init/*.rc` 和各 APEX 模块的启动脚本，在严格受 [SELinux](https://source.android.com/docs/security/features/selinux) 域规则约束的前提下，依次拉起全机原生核心守护进程：**[`servicemanager`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/cmds/servicemanager/ServiceManager.cpp)**（[Binder](https://developer.android.com/reference/android/os/Binder) 顶级命名服务）、**[`logd`](https://android.googlesource.com/platform/system/logging/+/android-15.0.0_r1/logd/main.cpp)**（集中日志守护进程）、**[`lmkd`](https://source.android.com/docs/core/perf/lmkd)**（低内存进程回收器）、**`surfaceflinger`**（全机显示合成器）、**[`audioserver`](https://source.android.com/docs/core/audio)**（音频与混音服务）、**`cameraserver`**（相机服务）、**[`netd`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/RouteController.cpp)**（网络策略路由与 DNS 守护进程）以及各类 Vendor HAL 进程。到这里，原生底座全部站齐，接下来才轮到拉起托管应用的世界。

---

### 1.2 ART 运行时、DEX 寄存器机与 Zygote 的 Pre-fork 静止机制

Android 的上层应用框架和绝大多数 App 都运行在托管运行时 **ART（Android Runtime）** 上。在讨论怎么启动应用之前，先要把 ART 内部跑的究竟是什么搞清楚。

传统的桌面 JVM 字节码是基于**操作数栈（Stack Machine）** 设计的：把两个数相加，需要先两条指令把局部变量压进操作数栈，再一条 `iadd` 弹出相加压回栈顶，再一条指令存回局部变量。这套设计字节码体积小，但指令条数多、内存栈读写频繁。Android 从早期 [Dalvik](https://source.android.com/docs/core/runtime/dalvik-bytecode) 延续到今天的 ART，把 Java/Kotlin 编译成了基于虚拟寄存器的 **DEX（Dalvik Executable）字节码**：单条 16-bit 编码指令（如 [`add-int v0, v1, v2`](https://arm.jonpalmisc.com/latest_aarch64/add_addsub_imm.html)）直接指定源和目的虚拟寄存器，指令条数比等价 JVM 字节码少约 30%–40%，大幅减少了解释器分发循环次数和访存开销，也更容易由后端编译器直接映射到 ARM64 的 `x0–x28` 物理寄存器。

现代 ART 并不是单一的解释器或纯 [AOT](https://source.android.com/docs/core/runtime) 编译器，而是一套**混合分层执行引擎**，在安装速度、存储空间、启动延迟和峰值性能之间找平衡：
- APK 安装时，系统先快速校验 DEX 字节码并把原始 DEX 打包成未压缩可直接 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) 的 **`.vdex`** 文件，不急着把整个几百兆的 App 全编译成机器码（避免安装一个 App 卡好几分钟）；
- App 前几次运行走汇编手写的快速解释器，热点循环与高频方法由后台 **JIT（Just-In-Time）编译线程**即时编成 ARM64 机器码放入进程内 JIT 代码缓存，同时把“哪些类和函数最热”记录到私有 **Profile 文件**；
- 等手机锁屏且插着充电器空闲时，后台任务 `bg-dexopt` 启动 **`dex2oat`**，只针对 Profile 里记录的热点方法做 **AOT（Ahead-Of-Time）提前编译**，把生成的原生位置无关 ARM64 代码写进 **`.oat`**（本质是一个标准 [ELF](https://gabi.xinuos.com/elf/) 共享库），并把预解析的类描述符、字符串表和热点类对象快照写进 **`.art`**（App Image）。下次启动时直接 `mmap` 进内存，立刻以原生速度执行。

而对于全系统所有 App 都会用到的核心类库（`java.lang.*`、`android.os.*`、`android.view.*` 等），系统在构建 ROM 时就提前编译成了全机共享的 **Boot Image**——包含对象堆镜像 `boot.art`（直接映射到固定虚拟地址，里面的类元数据和静态对象无需重新构造）和对应的原生代码镜像 `boot.oat`。与此同时，ART 现代垃圾回收器采用**并发复制回收（Concurrent Copying GC，简称 CC GC）**：把堆分成若干定长 Region，对象搬迁时不需要长时间冻结所有应用线程，而是通过编译期插桩的**读屏障（Read Barrier，ARM64 上配合 `Baker` 屏障检查对象头锁字里的转发标记）** 和记录跨代指针修改的 **Card Table（卡表，每 512 字节堆内存对应 1 字节脏标记）**，在应用线程运行的同时并发把存活对象搬迁整理完毕。

把 ART 的底座看清之后，现在对“如何启动一个新 App”做一次反事实推演。假设 Android 按标准 Unix 方式，用户每次点开图标都 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 加 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 拉起一个全新进程，从零初始化 ART 运行时、映射并校验 Boot Image、解析上千个 Android Framework 类的静态初始化块、加载系统通用字体和 Drawable 资源表、注册几百个核心 [JNI](https://developer.android.com/training/articles/perf-jni) 原生方法。这个朴素方案立刻会撞上两堵物理硬墙：第一，每次冷启动都要平白浪费几百毫秒重复执行完全一模一样的虚拟机初始化流程；第二，当后台驻留 20 个 App 时，每个进程都在各自私有匿名页里存着一份内容完全相同的 Framework 类静态对象和资源表，几百兆物理 RAM 被白白烧在重复数据上。

怎么同时消灭这两笔浪费？答案正是我们在 [第一篇](/posts/2026/cpu-and-kernel/) 第 2.4 节从硬件页表推导出来的 **Linux `fork()` + 写时复制（CoW）**。

Android 在 [`init`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#80) 阶段启动一个专门的母体进程——**[`Zygote`](https://source.android.com/docs/core/runtime/zygote)**（64 位进程名为 [`zygote64`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/rootdir/init.zygote64.rc)）。开机时 `Zygote` 一次性完成 ART 虚拟机初始化、映射 `boot.art`/`boot.oat`、主动预加载上千个高频 Framework 类（`/system/etc/preloaded-classes`）与系统公共资源、通过 `RegisterNatives` 绑定好 `libandroid_runtime.so` 的核心 JNI 表；做完这些重活后，打开本地 Unix 域套接字 `/dev/socket/zygote` 原地阻塞等待启动指令。

**就在 `Zygote` 准备调用 `fork()` 克隆出新 App 的那一毫秒，它会直面 [第一篇](/posts/2026/cpu-and-kernel/) 第 3.3 节证明过的多线程 `fork()` 死锁灾难！** 因为 ART 启动后，自己进程里已经默默跑起了好几条内部原生线程：负责内存回收的 GC 线程、负责热编译的 JIT 线程池、负责执行对象 `finalize()` 的 `FinalizerDaemon`、以及 `HeapTaskDaemon`。如果 `Zygote` 在这些线程依然活跃的时候直接调 `fork()`，Linux 内核只会把调用 `fork()` 的主线程复制到子进程，其他 ART 线程在子进程里瞬间消失；只要其中任何一条线程在 `fork()` 那一刻正好握着 ART 堆互斥锁或 [`malloc`](https://man7.org/linux/man-pages/man3/malloc.3.html) 锁，新生子进程里这把锁就会永远处于“已加锁但持锁者永不存在”的死锁态，App 还没画出一帧就会彻底卡死！

具体看 [ZygoteHooks 在 ART 里的 native 实现](https://android.googlesource.com/platform/art/+/android-15.0.0_r1/runtime/native/dalvik_system_ZygoteHooks.cc#253)。在 `fork()` 前，运行时协调守护线程、堆和 JIT 的状态，分叉后父子各做恢复。能在 `/proc/self/task` 里数出多少线程，和某把锁是否可用是两个问题。CoW 也只让父子暂时共享尚未写过的私有页。Binder 线程池另有自己的初始化入口，不能算在 GC 的 post-fork 回调里。

`Zygote` 派生的第一个关键子进程就是 **[`system_server`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/rootdir/init.rc#36)**——它作为整个 Android Java 系统服务的大本营，在内部拉起了管理组件与进程生命周期的 **AMS（ActivityManagerService）**、管理全机窗口层级的 **WMS（WindowManagerService）**、管理 APK 解析与权限分配的 **PMS（PackageManagerService）** 以及输入大管家 **`InputManagerService`**。从此每当你点击桌面图标，AMS 就往 `/dev/socket/zygote` 发一条启动参数包，`Zygote` 在几毫秒内克隆出新进程并把控制权交给子进程初始化。

---

### 1.3 `specializeAppProcess()` 逐系统调用降权轨迹与四重沙箱

刚从 `Zygote` [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 出来的子进程，手里攥着巨大的安全隐患：**`Zygote` 本身以 `root`（UID 0）身份和高度放宽的 `u:r:zygote:s0` SELinux 域运行，还握着父进程继承下来的 `/dev/socket/zygote` 监听套接字！** 如果直接让这个子进程去加载第三方 APK 里的 [DEX](https://source.android.com/docs/core/runtime/dalvik-bytecode) 或原生 `.so`，整台手机的隔离体系瞬间就会被彻底击穿。

跟 Android 15 的源码时，先搜 [`specializeAppProcess()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/com/android/internal/os/Zygote.java#433)，再进 [JNI](https://developer.android.com/training/articles/perf-jni) 找 [`SpecializeCommon`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#1896)。普通 fork 路径和预先孵化的 USAP 都会走到这里。下面按职责分组，实际执行顺序看这两段代码，[补充组、GID、seccomp 和 UID](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#1978)，[调整 capabilities 和切换 SELinux 域](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#2120)。特别注意，安装过滤器夹在改 GID 和改 UID 之间。

#### 第一道边界：文件描述符、补充组、应用 UID 与文件创建掩码

子进程不能继续拿着 `/dev/socket/zygote` 当服务端。Zygote 根据需要关闭或重新打开的一组 fd 处理继承关系，同时按进程参数设置 [`setrlimit`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) 和挂载命名空间，为不同用户准备各自的 `/storage` 视图。

[`SetGids`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#540) 最终用 [`setgroups()`](https://man7.org/linux/man-pages/man2/setgroups.2.html) 设置补充组。老 Android 内核中能见到用 `AID_INET`（3003）检查网络访问的实现。拿这个名字去找 [主线 Linux 6.12 的 inet_create](https://github.com/torvalds/linux/blob/v6.12/net/ipv4/af_inet.c#L250-L262) 却找不到那条 Android 专用检查。排查 `android.permission.INTERNET` 时得看设备实际的内核分支、应用 UID 和网络策略，不能仅凭组列表断言 [`socket()`](https://man7.org/linux/man-pages/man2/socket.2.html) 一定返回什么。

[`setresgid()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#2007)、[`setresuid()`](https://man7.org/linux/man-pages/man2/setresuid.2.html) 把真实、有效、保存的身份切到目标进程的 GID 和 UID。主用户 `u0` 下，普通应用编号从 10000 起，譬如 `u0_a215` 就是 10215。文件属主和访问位先挡住其他 UID，SELinux 还要再查一次。多用户、隔离进程及历史上的共享 UID，都会影响包名和 UID 之间的对应关系。

[`umask(0077)`](https://man7.org/linux/man-pages/man2/umask.2.html) 是另一个容易混淆的例子。假定没有默认 ACL，请求以 `0666` 创建文件，掩掉组和其他人的权限，才得到 `0600`。目录请求 `0777` 则剩 `0700`。`umask` 随 fork 继承，exec 后也还在，进程可以再改。Android 15 的 `SpecializeCommon` 并没有把它锁成常量。排查移植过来的程序为什么建不出预想的 `0755` 目录时，先看 `/proc/self/status` 里的 Umask，再看程序实际传了什么 mode。


`0077` 从哪儿来的？在 [init 拉起服务的子进程分支](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/service.cpp#684)里，`umask(077)` 就在 [`RunService`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/service.cpp#528) 之前。顺着父子进程往上找，比猜测某次打开文件时被改了权限靠谱得多。

#### 第二道边界：Capabilities、SELinux 和 Android 10 的执行限制

单靠 Linux UID 只能实现“进程防别人”，却防不住两类攻击：第一，它防不住 App 自己——一个恶意 App 完全可以走 HTTPS 下载一段 ARM64 恶意二进制存进自己合法拥有写权限的 `/data/data/<pkg>/files/` 目录，再 `chmod 0700` 后直接 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html)，把应用商店的静态代码审核绕得干干净净；第二，一旦某个高权系统服务被攻破拿到 UID 0，传统 Unix [DAC](https://source.android.com/docs/security/app-sandbox) 下的 root 可以横扫整台手机。

能力集也要看目标进程。普通应用、[`system_server`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/rootdir/init.rc#36) 和子 Zygote 走的分支不同，[`SetCapabilities`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#723) 按传入的掩码安排 permitted、effective 和 inheritable 集合。[`selinux_android_setcontext()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#2133) 再根据 UID、seinfo、进程名等选择目标域。`untrusted_app` 只是其中一类，具体规则看 [`seapp_contexts`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app_neverallows.te#96)。

SELinux 并不是一段在用户态跑的检查脚本，而是直接钩死在 Linux 内核每条核心路径上的 **[LSM](https://source.android.com/docs/security/features/selinux)（Linux Security Modules）** 回调函数里。每当你发起[系统调用](https://man7.org/linux/man-pages/man2/syscall.2.html)——`execve()` 触发 `security_bprm_check()`，[`open()`](https://man7.org/linux/man-pages/man2/open.2.html) 触发 `security_inode_permission()`，[`mmap(..., PROT_EXEC)`](https://man7.org/linux/man-pages/man2/mmap.2.html) 或 [`mprotect(..., PROT_EXEC)`](https://man7.org/linux/man-pages/man2/mprotect.2.html) 触发 `security_file_mprotect()`，甚至跨进程发 Binder 消息也会触发 `security_binder_transaction()`——Linux 内核都会把当前进程的安全标识符（SID）与目标客体的 SID 拼成四元组 **`(源域 Domain, 目标类型 Type, 客体类 Class, 请求动作 Permission)`**，先在内核高速哈希缓存 **AVC（Access Vector Cache）** 里查结果（命中只需几十纳秒），未命中再查完整策略数据库。

SELinux 在裁决时会同时执行两层正交校验，缺一不可。第一层是 **TE（Type Enforcement，类型强制）**：白名单规则表决定 `untrusted_app` 域对 [`app_data_file`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app.te#245)、[`apk_data_file`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app.te#437)、`binder_device` 等每类客体究竟允许哪些具体动作，凡是没明文写 `allow` 的一律拒绝并往内核日志吐一条 `avc: denied`。第二层是 **MCS（Multi-Category Security，多类别隔离）**：每个安装的 App 都会被分配一组按 UID 映射的唯一类别组合（如 `c215,c256,c512,c768`），打在进程和它私有目录下所有文件的扩展属性 `security.selinux` 上；即便两个 App 同属于 `untrusted_app` 域，策略中的 `mlsconstrain` 规则也强制要求“操作 `app_data_file` 时，源进程类别集合必须包含目标文件类别集合”，实现了一道完全独立于 UID 的硬隔离。

自 **Android 10（API 29）** 起，针对 `targetSdk >= 29` 的应用，SELinux 在 TE 规则里收紧了著名的 **[W^X](https://developer.android.com/about/versions/10/behavior-changes-10)（Write XOR Execute，可写与可执行严格互斥）** 规则：

```text
进程安全上下文 (Source): u:r:untrusted_app:s0:c215,c256,c512,c768
  ├─ /data/data/<pkg>/files/*          [Type: app_data_file]  ──► open/read/write 允许；execute/execute_no_trans 拒绝 (-EACCES)!
  └─ /data/app/.../lib/arm64-v8a/*.so  [Type: apk_data_file]  ──► open/read/execute 允许；write 拒绝 (-EACCES)!
```

这条策略的物理后果很直接：只要一个文件位于 App 私有可写目录（`app_data_file`），哪怕属主是你自己且 `chmod 0755`，App 进程对它调用 `execve()` 时在内核 `security_bprm_check()` 这一关就会直接吃到 `-EACCES`！（顺便厘清一个开发期最常让人犯迷糊的差异：通过 `adb shell run-as <包名>` 进入调试环境时，进程运行在策略专门放宽过的 **[`runas_app`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app_neverallows.te#67)** 域里，允许执行 `files/dev/` 里的测试二进制，方便开发脚本免重打 APK 快速迭代；但切回正式点击图标启动的 `untrusted_app` 域后，执行 `files/` 里的任何文件全都会立刻被 SELinux 拒绝。）除此之外，`untrusted_app` 的 SELinux 策略还收紧了四条在底层跨系统工程里极易撞墙的细项拦截：第一，**[`FILE__EXECMOD`](https://github.com/torvalds/linux/blob/v6.12/security/selinux/hooks.c#L3877-L3885)** 禁止对已被写时复制改脏的 [`MAP_PRIVATE`](https://man7.org/linux/man-pages/man2/mmap.2.html) 文件页再调用 `mprotect(..., PROT_EXEC)`（想在内存中给私有只读代码页打补丁再执行，必须先将其升格为匿名页或 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html)）；第二，**`file:link` / [`lnk_file:link`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app.te#28)** 禁止在 `app_data_file` 上创建硬链接（直接影响 WebKit NetworkCache 和 macOS `BOMCopier` 等强依赖硬链接的组件，必须准备复制回退）；第三，内核 [`ioctl(FICLONE)`](https://man7.org/linux/man-pages/man2/ioctl.2.html) 与 Linux 6.11+ 的 [`ioctl(PROCMAP_QUERY)`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/fs.h#L402-L425) 均可能被 SELinux 拒绝返回 [`EACCES`](https://man7.org/linux/man-pages/man3/errno.3.html)；第四，打开经 [SAF](https://developer.android.com/guide/topics/providers/document-provider) 传入的 FUSE 跨 UID 描述符时，试图再次 `open("/proc/self/fd/<N>")` 也会撞上 SELinux/FUSE 的 `EACCES`，只能直接 [`dup()`](https://man7.org/linux/man-pages/man2/dup.2.html) 复用已有 fd。

那么 `ikernel`、`fwprep` 和 [`gpu-host`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp) 从哪儿启动？看 [项目的 AndroidManifest.xml](https://github.com/tiann/iDroid/blob/v0.15.2/app/AndroidManifest.xml#L52-L64)，源文件里找不到 `android:extractNativeLibs` 这一行。再翻到 [app 的 Gradle 配置](https://github.com/tiann/iDroid/blob/v0.15.2/app/build.gradle.kts#L90-L98)，`jniLibs.useLegacyPackaging = true` 写在这里，安装时会把文件解出来。再看 [Kernel.java 拼命令行的地方](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Kernel.java#L202-L213)，它从 [`ApplicationInfo.nativeLibraryDir`](https://developer.android.com/reference/android/content/pm/ApplicationInfo) 下找 `libikernel.so`。文件名看起来像个库，用法却是可执行文件。[FirmwareInstall.java](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/FirmwareInstall.java#L117-L138) 里还有一个更直观的例子。

```java
// 省略目录参数和 Pin.wrap，保留能区分两套 iPhone 固件的部分
String libs = context.getApplicationInfo().nativeLibraryDir;
ProcessBuilder builder = new ProcessBuilder(libs + "/libfwprep.so", "install",
                                            "-device", device.model);
if (!device.latest()) Collections.addAll(builder.command(), "-version", device.version);
```

这里用的是安装时提取出来的文件。换一套打包配置，如果库只保留在 APK 里，照着这个路径去 `execve()` 就找不到文件了。

还有件容易忽略的事，绑定 `127.0.0.1` 只限制流量走本机，并不核对客户端是不是自己的另一个进程。端口能不能绑，得看当前网络命名空间的低端口阈值、[`CAP_NET_BIND_SERVICE`](https://man7.org/linux/man-pages/man7/capabilities.7.html) 和策略。如果只想给本应用的几个进程用，可以把 Unix 域套接字放在私有目录下，再用 [`SO_PEERCRED`](https://man7.org/linux/man-pages/man7/unix.7.html) 查对端身份。抽象名字 `@name` 没有目录访问位这一层保护。 对照 [hostlink 里的 peer_is_self](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/hostlink.cpp#L64-L73)，它取的是内核给出的对端 UID，和 `getuid()` 相等才算通过。同一个 UID 下的不同进程，这一步区分不了。

#### 第三道边界：不可撤销的 `seccomp-bpf` 系统调用白名单

即便锁死了 UID 和 SELinux，ARM64 Linux 内核仍向 [EL0](https://developer.arm.com/documentation/ddi0487/latest) 暴露着三百多个系统调用入口，其中大量冷门 syscall（如 `keyctl`、`userfaultfd`、[`io_uring`](https://android.googlesource.com/platform/system/sepolicy/+/android-15.0.0_r1/private/app_neverallows.te#313)、部分遗留调度与健壮锁接口）既不是普通 App 正常运行所需，又是内核提权漏洞的重灾区。

Android 从 8.0 开始给应用配置系统调用过滤。Android 15 下，[SetUpSeccompFilter](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#646) 按进程种类选择 Bionic 的 [`set_app_seccomp_filter()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/com_android_internal_os_Zygote.cpp#656) 等入口。这里 Zygote 尚未切到最终 UID。另一个容易混淆的调用点是 iDroid 自己的 [install_seccomp](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L3025-L3044)，它会先设 [`PR_SET_NO_NEW_PRIVS`](https://docs.kernel.org/6.12/userspace-api/no_new_privs.html)。 它的[七条 BPF 指令](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L3025-L3044)按返回 PC 选出 guest 的调用，Zygote 继承下来的限制仍然有效。

子进程继承已有 [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 约束，`execve()` 也不会把它们清掉。再追加过滤器时，按动作优先级合并结果，顺序是 `KILL_PROCESS > KILL_THREAD > TRAP > ERRNO > USER_NOTIF > TRACE > LOG > ALLOW`。比如 [共享锁一节](/posts/2026/cpu-and-kernel/) 提到的 [`set_robust_list`](https://man7.org/linux/man-pages/man2/set_robust_list.2.html)，项目记录了宿主拒绝它。具体怎么拒绝，得看所用策略。Bionic 的 [拒绝分支](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/seccomp/seccomp_policy.cpp#106) 返回 [`SECCOMP_RET_TRAP`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/seccomp/seccomp_policy.cpp#107)，会产生 [`SIGSYS`](https://man7.org/linux/man-pages/man7/signal.7.html)。它与直接终止整个进程的 [`SECCOMP_RET_KILL_PROCESS`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L37-L45) 有区别，不能光从进程最后死于哪个信号来推断。

#### 第四道边界：`lmkd` PSI 内存回收、多进程隔离与 Android 12+ `PhantomProcessList`

前三道沙箱锁死的是“能干什么”，第四道边界管的是**进程能不能一直活着，以及能派生多少个原生子进程**。

Linux 传统的内核 OOM Killer 反应太迟钝，往往要等到系统彻底无页可分、整台手机卡死十几秒才随机杀进程。Android 于是把内存回收搬到了用户态守护进程 **[`lmkd`](https://source.android.com/docs/core/perf/lmkd)（Low Memory Killer Daemon）**。在现代内核上，`lmkd` 不再靠笨拙的剩余内存阈值，而是直接订阅 Linux 内核的 **[PSI](https://docs.kernel.org/6.12/accounting/psi.html)（Pressure Stall Information，`/proc/pressure/memory`）** 指标——内核实时统计过去几百毫秒里“因为缺页换入/回收内存导致任务停顿的时间占比（`some` / `full`）”。一旦内存停顿超过轻/中/重度阈值，`lmkd` 立刻扫描 AMS 同步过来的各进程优先级分值 **`/proc/<pid>/oom_score_adj`**（范围 `-1000` 到 `+1000`，分越高越先死），从高到低直接发 [`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 清理：

| 进程状态类别 | 典型 [`oom_score_adj`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/init.cpp#966) 范围 | `lmkd` 回收顺位与工程含义 |
| --- | --- | --- |
| 原生系统核心 ([`init`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#80), `surfaceflinger`) | `-1000` 至 `-800` | 免疫杀进程 |
| 前台可见 Activity ([`FOREGROUND_APP_ADJ`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#6059)) | `0` | 最高应用存活优先级 |
| 可见/绑定常驻通知栏的前台服务 ([`PERCEPTIBLE_APP_ADJ`](https://android.googlesource.com/platform/system/memory/lmkd/+/android-15.0.0_r1/lmkd.cpp#100)) | `100` – `200` | 切后台后依然极难被杀；托管常驻原生引擎必须开启 Foreground Service |
| 普通后台服务 ([`SERVICE_ADJ`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#8647)) | `500` – `800` | 内存略紧即被回收 |
| 后台缓存进程 ([`CACHED_APP_MIN_ADJ`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#8641)+) | `900` – `999` | 首选牺牲品 |

当一个 App 需要在同一台手机上同时托管两套完全独立的重型实例（例如主屏幕全屏跑一套完整系统，同时在画中画小窗里再跑一套伴随手表系统）时，把两套 Java 状态硬塞进同一个进程会导致静态全局句柄、前台服务生命周期和崩溃域全部耦合在一起。Android 在 [`AndroidManifest.xml`](https://developer.android.com/guide/topics/manifest/application-element) 中支持为组件声明 **`android:process=":watch"`**：AMS 看到冒号前缀的私有进程名后，会通知 `Zygote` 单独再 `fork` 出第二个进程——它和主进程拥有完全相同的 UID 和 SELinux 类别（因此可以共享私有目录和 Unix 域套接字），但各自拥有独立的[虚拟地址空间](https://docs.kernel.org/6.12/arch/arm64/memory.html)、独立的 ART 堆和独立的前台服务存活周期，互不拖累。

顺着 `lmkd` 再往前想一步，就会撞见一个很微妙的进程树存活现象：假设前端 Java 界面进程通过 [`ProcessBuilder`](https://developer.android.com/reference/java/lang/ProcessBuilder) 拉起了底层原生主进程（以及由它派生出的一整棵原生子进程树），后来用户把 App 切到后台，或者屏幕发生特殊配置变更，导致 `lmkd` 把前端 Java 进程杀掉了。在 Linux 里，**父进程死亡并不会自动连带杀死它的子进程**——只要没有显式绑在同一个被清理的进程组里，底层原生进程树会被 `init` 收养，依然完好无损地在后台跑着！如果前端 Java 进程下次被用户点开重启时，傻乎乎地假设“自己刚启动就一定没有后端”，强行再去拉第二套原生主进程，就会立刻撞上共享内存冲突或把原本好端端运行着的状态强行推倒重来。因此健壮的架构必须显式设计**前后端解耦与重附着（Reattach）协议**：前端启动时先探测私有 Unix 套接字上是否已有活着的后端主进程应答，若活着就直接接管显示和输入流恢复画面，只在确实无应答时才执行冷启动。

可恰恰是因为通过 `ProcessBuilder` 派生的原生子进程脱离了 AMS 的托管视野，谷歌从 **Android 12（API 31）** 起引入了第四道边界里最容易坑到底层重型应用的机制——**[`PhantomProcessList`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/PhantomProcessList.java#126)（幽灵进程限制）**。它的内核实现很直接：`system_server` 利用 Android 的 **cgroup v2** 进程层级（每当 `Zygote` 启动一个 App，内核把它放进 `/acct/uid_<uid>/pid_<pid>` 对应的 cgroup 叶子目录；该 App 后续 `fork`/`exec` 出的任何原生子孙进程都会自动落进同一个 cgroup 的 `cgroup.procs` 文件里），周期性扫描全机所有不属于 AMS 登记在册的进程，统称为“幽灵进程”。Android 12+ 的默认策略非常严格：**全机所有 App 派生的幽灵进程总数上限默认只有 32 个**（且单个在后台持续高占 CPU 的幽灵进程也会被单独点名），只要超限，AMS 就会按最近活跃度把多余的原生子进程逐个 **`SIGKILL`** 强杀，并在系统退出原因（[`ApplicationExitInfo`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#4414)）里记下一笔 [`REASON_EXCESSIVE_RESOURCE_USAGE`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#9265)！

对于本身就要同时拉起几十上百个常驻守护进程的嵌入式或跨系统引擎来说，32 个子进程的硬顶会在系统开机走到一半时立刻触发连续强杀。普通 App 没有任何 API 能自行调大这个内核/AMS 全局上限——必须在首次引导流程里明确引导用户解除限制（Android 13+ 在“开发者选项 → 停用子进程限制”提供原生开关；Android 12 需通过无线调试或电脑 ADB 执行 `adb shell device_config put activity_manager max_phantom_processes 2147483647`），同时后端监控模块还要专门识别进程被 `SIGKILL` 批量清剿的特征，把真实根因直接报给用户排查。

和 `lmkd`、`PhantomProcessList` 并行约束后台存活能力的，还有 Android 6.0 引入、并在后续版本与各家定制 ROM 里越收越紧的电源管理体系——**Doze（低电耗模式）与 App Standby（应用待机分组）**。手机熄屏静止一段时间后，`DeviceIdleController` 会把整机切入 Doze 状态：强制暂停普通应用的后台网络访问、推迟 `AlarmManager` 定时器与后台任务、忽略常规唤醒锁，并根据使用频率把 App 归入 [`Active`](https://android.googlesource.com/platform/system/memory/lmkd/+/android-15.0.0_r1/lmkd.cpp#447) / `Working Set` / `Frequent` / `Rare` / `Restricted` 等待机分组逐步压低 CPU 配额；而在国产定制 ROM 上，厂商后台省电策略往往更激进，即便挂着前台通知服务，切到后台几十秒后也会被冻结后台进程组或把私有内存批量扫进 zRAM 交换区（这正是 [第一篇](/posts/2026/cpu-and-kernel/) 第 2.4 节讨论前台换入预热和 `smaps`/[`pagemap`](https://docs.kernel.org/6.12/admin-guide/mm/pagemap.html) 的直接诱因）。因此，需要维持后台活跃状态的重型 App 必须在引导阶段请求用户将其加入电池优化白名单（通过 [`PowerManager.isIgnoringBatteryOptimizations()`](https://developer.android.com/reference/android/os/PowerManager) 查询，并经 `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` 跳转系统设置）。更隐蔽的一条工程坑点在于：**部分厂商 ROM 会在系统更新、夜间清理或省电模式切换后，悄无声息地撤销用户先前已经授予的电池优化白名单，且不会给 App 发任何广播通知。** 如果 App 的提示状态机曾经记下“用户点过以后再说”就永久不再检测，撤销后用户完全蒙在鼓里；正确做法是只要观测到一次 `unrestricted == true`，就立刻清除历史忽略标记，这样日后一旦 ROM 静默撤销白名单，下次启动就能马上重新提醒用户恢复权限。

为了防止流氓应用滥用常驻服务绕过 Doze，**Android 12 到 Android 17** 对**前台服务（Foreground Service, FGS）与动态广播**进一步收紧了强契约：第一，通过 [`startForegroundService()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BackgroundService.java#L66-L74) 启动服务后得在几秒内调用 [`startForeground()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BackgroundService.java#L204-L219) 挂出通知，超时可能触发 [ForegroundServiceDidNotStartInTimeException](https://developer.android.com/develop/background-work/services/fgs/troubleshooting)；从 Android 12 起，除系统规定的例外，后台 App 不能直接拉起 FGS，违者抛出 [`ForegroundServiceStartNotAllowedException`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BackgroundService.java#L68-L76)。第二，Android 14+ 要求在 Manifest 与运行时双重声明具体 [`foregroundServiceType`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#14089)（例如 `specialUse` 配合 `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` 说明，或 `mediaPlayback` 配合 `MediaSession` + `PlaybackState` 绑定媒体通知与锁屏控制；Android 17 对未声明或错配的类型直接抛 `InvalidForegroundServiceTypeException`），其中 `dataSync` 类型在 Android 15+ 被限制每 24 小时最多运行 6 小时，超时系统回调 [`Service.onTimeout(startId, fgsType)`](https://developer.android.com/reference/android/app/Service)，若不立刻自停即崩溃；需要维持锁屏期间网络和 CPU 存活时，则必须合规持有 `PowerManager.PARTIAL_WAKE_LOCK` 与 [`WifiManager.WIFI_MODE_FULL_HIGH_PERF`](https://developer.android.com/reference/android/net/wifi/WifiManager)。第三，从 Android 13/14（`targetSdk >= 34`）起，动态注册非系统保护广播接收器必须显式传入 **[`RECEIVER_EXPORTED`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#14798) 或 [`RECEIVER_NOT_EXPORTED`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/services/core/java/com/android/server/am/ActivityManagerService.java#14800)**，否则直接抛出 [`SecurityException`](https://developer.android.com/reference/java/lang/SecurityException)；对敏感系统广播还需额外传入发送方权限字符串（如 `BLUETOOTH_PRIVILEGED`）防第三方伪造意图。顺带一提，当 Java 侧主线程或工作线程的 [`Looper`](https://developer.android.com/reference/android/os/Looper) 需要直接零轮询监听原生 Linux 管道或套接字时，Android 提供了 **`MessageQueue.addOnFileDescriptorEventListener()`**，把任意原生 fd 直接挂进 `Looper` 底层的 [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html) 循环里。

---

## 第二章：Android Native 运行时——Bionic、Scudo、ELF/`linker64`、JNI 与提权边界

跑完 [`specializeAppProcess()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/com/android/internal/os/Zygote.java#433) 后，新生的 App 主线程跳入 Java 层的 `ActivityThread.main()`，在原生层建起基于 Linux **[`epoll_wait()`](https://man7.org/linux/man-pages/man2/epoll_wait.2.html) + [`eventfd`](https://man7.org/linux/man-pages/man2/eventfd.2.html)** 的主线程 [`Looper`](https://developer.android.com/reference/android/os/Looper) 事件泵。不过对需要直接操控显存、套接字和底层系统调用的硬核工程来说，真正决定稳定性和性能天花板的，是 Android 的 **Native C/C++ 运行时**。如果你带着桌面 Linux glibc 的老经验直接往里写代码，很快就会在 Bionic、动态链接器命名空间和 ART 隐藏接口上连续碰壁。

### 2.1 Bionic `pthread_internal_t`、Scudo 分配器、无 SysV 与静态链接隔离

出于二进制体积、移动内存占用以及规避 LGPL 许可限制的考量，Android 从诞生第一天起就彻底抛弃了 GNU glibc，自研了一套 BSD 许可的 C 标准库——**Bionic**。它在四个底层机制上和桌面 Linux 截然不同。

先读 Bionic 的 [arm 和 arm64 分支](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/platform/bionic/tls_defines.h#77)。[`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html) 保存线程指针（TP），槽号是相对 TP 的偏移，前面还有负下标。把同一头文件里 x86 的定义挪过来，第一格就对不上了。[`pthread_internal_t`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/bionic/pthread_internal.h#65) 是槽中指针指向的对象，不能把它的起始地址直接当作 TP。

```text
Android 15，arm64，每格 sizeof(void*) = 8
 TP[-2]  TLS_SLOT_NATIVE_BRIDGE_GUEST_STATE
 TP[-1]  TLS_SLOT_BIONIC_TLS
 TP[ 0]  TLS_SLOT_DTV                 ← TPIDR_EL0 指向这一格
 TP[ 1]  TLS_SLOT_THREAD_ID           → pthread_internal_t
 TP[ 2]  TLS_SLOT_APP                 旧版曾在此放 errno
 TP[ 3]  TLS_SLOT_OPENGL
 TP[ 4]  TLS_SLOT_OPENGL_API
 TP[ 5]  TLS_SLOT_STACK_GUARD
 TP[ 6]  TLS_SLOT_SANITIZER
 TP[ 7]  TLS_SLOT_ART_THREAD_SELF
```

如果手里只有反汇编，怎么认出它在读哪一格？照着上图写两次读操作，假设当前跑的是 Android 15 的 arm64 宿主代码。

```asm
mrs  x9, tpidr_el0
ldr  x0, [x9, #8]      // TP[1]
ldur x1, [x9, #-8]     // TP[-1]
```

两条指令偏移的绝对值都是 8，方向刚好相反。`x0` 里是线程对象指针，`x1` 里是 Bionic 自己那块 TLS 的指针。这里用 [LDUR](https://arm.jonpalmisc.com/latest_aarch64/ldur_gen.html) 写负偏移，立即数直接按字节算。换到 guest 执行期间，`TPIDR_EL0` 里的值已经换过了，再套这张表就找错人了。

比如读线程对象指针，按上图从 TP 往后数 8 字节即可。再看另一个常被误当成 TLS 的寄存器 [`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869)。Android arm64 保留它供 [Shadow Call Stack](https://clang.llvm.org/docs/ShadowCallStack.html) 使用。开启 `-fsanitize=shadow-call-stack` 后，编译器可用 [`str x30, [x18], #8`](https://arm.jonpalmisc.com/latest_aarch64/str_imm_gen.html) 和 [`ldr x30, [x18, #-8]!`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html) 另存、恢复返回地址。它和普通调用栈分开分配，仍然是进程里的内存。即便某个库自己没启用这项插桩，进入启用它的代码前也要恢复正确的 `x18`。看 [iDroid 切回宿主时的顺序](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L230-L246)，换栈、恢复 `x18`、写 `TPIDR_EL0`，然后才 [`bl`](https://arm.jonpalmisc.com/latest_aarch64/bl.html) 到 C++。

Android 11 起，多数设备默认用 [Scudo](https://llvm.org/docs/ScudoHardenedAllocator.html)，低内存等配置有例外。小块从 Primary 的尺寸类分配，大块走 Secondary。TSD 和缓存可以按构建配置共享或独占，不能从 [`TLS_SLOT_SANITIZER`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/platform/bionic/tls_defines.h#96) 这个名字推出每线程一定独占缓存。分配器会检查带校验的块头，发现损坏可能直接终止进程。换分配器前还要想清楚，谁申请，谁 `free()`。

但 Scudo 的“安全优先”取向，在**高并发多线程生产者-消费者型的原生 GPU 翻译引擎**（例如 Rust/C++ 编写的命令解码与 [Vulkan](https://docs.vulkan.org/spec/latest/index.html) 提交库 `libreims_vgpu.so`，解码线程高频分配命令对象、渲染提交线程在另一条线程上高频释放）里会暴露出明显的吞吐短板：跨线程释放不仅频繁触发块头 CRC32 校验与隔离延迟，还容易在 Scudo 尺寸档位的共享区域锁上产生争用。为了把跨线程小块分配开销压下来，这类独立的重负载原生库在 Android 上常会内嵌带符号前缀（`_rjem_*`）的 **`jemalloc`** 作为库内全局分配器，借用 `jemalloc` 细粒度的线程本地缓存（`tcache`）与多 Arena 分区隔离锁竞争，同时不污染进程里其他代码使用的系统 Bionic Scudo。不过在 Android 上把 `jemalloc` 编译进动态加载的 `.so` 时，会踩中两处平台特有的链接器约束：第一，Android 的 [`linker64`](https://source.android.com/docs/core/architecture/partitions/linker-namespace) 为 [`dlopen()`](https://man7.org/linux/man-pages/man3/dlopen.3.html) 动态加载的库只预留了极少量的静态 **Initial-Exec TLS 槽位**，如果 `jemalloc` 沿用桌面 Linux 默认的 `initial-exec` TLS 模型，加载 `.so` 时可能直接因静态 TLS 槽位耗尽报错失败，因此必须开启 `disable_initial_exec_tls` 改走常规动态 TLS；第二，Android NDK 从 r23 起移除了传统的 `libgcc.a`、改用 `libunwind` 加 Clang `compiler-rt` 内建库，而上游构建脚本往往仍硬编码传递 `-lgcc`，编译期必须补上一份把 `-lgcc` 重定向到 `libunwind` 和 `compiler-rt` 的链接器脚本垫片才能顺利产出 ARM64 动态库。

与此同时，Bionic 刻意彻底删除了传统 Unix 的 **System V IPC（[`shmget`](https://man7.org/linux/man-pages/man2/shmget.2.html)/[`semget`](https://man7.org/linux/man-pages/man2/semget.2.html)/[`msgget`](https://man7.org/linux/man-pages/man2/msgget.2.html)）**。原因还是第一性原理里的隔离不变量：SysV 对象的标识符挂在全局内核命名空间里，就算创建它的进程被 [`lmkd`](https://source.android.com/docs/core/perf/lmkd) [`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 强杀，内核里的 SysV 共享内存段和信号量依然会作为孤儿资源永久泄漏占用内存，而且其它同 UID 进程容易撞名。Android 统一要求跨进程共享内存必须落成**文件描述符（fd）**（早年用 `/dev/ashmem`，现代内核直接使用标准 Linux **[`memfd_create()`](https://man7.org/linux/man-pages/man2/memfd_create.2.html)**）——只要持有该 fd 的所有进程都退出或关闭它，内核自动回收所有物理页，绝不泄漏。

第三，**日志隔离、单调条件变量、多进程存储与 [`LocalSocket`](https://developer.android.com/reference/android/net/LocalSocket) 运行时陷阱**。`Zygote` 拉起的所有 App 进程，在初始化阶段就已经把 `fd 0/1/2`（`stdin`/`stdout`/`stderr`）全部重定向到了 `/dev/null`，直接 `printf` 或 `fprintf(stderr, ...)` 写出去的字节全部石沉大海。Native [JNI](https://developer.android.com/training/articles/perf-jni) 库打日志必须调用 `liblog.so` 的 `__android_log_print()`，底层以非阻塞 `SOCK_DGRAM` 方式把带时间戳、PID/TID、优先级和 Tag 的二进制日志包写进 `/dev/socket/logdw`，由守护进程 [`logd`](https://android.googlesource.com/platform/system/logging/+/android-15.0.0_r1/logd/main.cpp) 统一存入内存环形缓冲。容易被忽略的一条读侧规则是 **`logd` 按 UID 强制读隔离**：普通无 `READ_LOGS` 权限的 App 直接执行 `logcat -d -v threadtime` 并不会报错，而是由 `logd` 过滤后**只返回本 UID 自己写过的日志条目**，刚好满足应用内自诊断与故障日志导出；而 App 经 [`ProcessBuilder`](https://developer.android.com/reference/java/lang/ProcessBuilder) 自己拉起的独立原生子进程（如 `ikernel`、[`gpu-host`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp)），则由父进程显式把子进程的 `stdout`/`stderr` 重定向到私有日志文件。在多进程与原生 POSIX 交互上，Bionic 与 ART 还藏着五处实战高频陷阱：一是标准 `pthread_cond_timedwait` 默认用会随 NTP 跳变的 [`CLOCK_REALTIME`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html)，必须改用 Bionic 的 `pthread_cond_timedwait_monotonic_np`（或 `pthread_condattr_setclock(CLOCK_MONOTONIC)`）；二是 Java 侧的 **[`SharedPreferences`](https://developer.android.com/reference/android/content/SharedPreferences)** 会在每个 Linux 进程内存里缓存 XML 映射且跨进程不失效（`MODE_MULTI_PROCESS` 早已失效），主进程与 `:watch` 子进程共享设置必须经主进程托管的 [`ContentProvider.call()`](https://developer.android.com/reference/android/content/ContentProvider) 单写者中转，本地关键状态文件则用 **`android.util.AtomicFile`**（借 `.bak` 原子重命名防断电写半截）加 `FileChannel.lock()`；三是 JVM/ART 的 `File.getCanonicalPath()` 在进程内缓存了路径解析结果，一旦符号链接被替换成目录会返回陈旧目标破坏沙箱路径收敛，安全检查必须改用 `Path.toRealPath()` 配合 `Files.readAttributes(..., NOFOLLOW_LINKS).fileKey()`（`(st_dev, st_ino)`）；四是在不具备 root 权限时扫描 `/proc` 枚举自己的原生子进程，如果直接去读所有 PID 的 `/proc/<pid>/exe` 会因跨 UID 触发海量 SELinux 拒绝耗掉近 8 秒，必须先 `Os.stat("/proc/<pid>").st_uid == myUid()` 过滤（且 APK 原地更新后仍在运行的旧二进制在 `/proc/<pid>/exe` 里会带上 `" (deleted)"` 后缀），而读取 APK 内部资源可直接把 [`ApplicationInfo.sourceDir`](https://developer.android.com/reference/android/content/pm/ApplicationInfo) 当成标准 ZIP 打开，获取真实系统语言列表（不受单应用语言覆盖影响）在 Android 13+ 需改查 `LocaleManager.getSystemLocales()`；五是 Android Java 包装的 **`LocalSocket`** 存在三条独特怪癖——调用 [`close()`](https://man7.org/linux/man-pages/man2/close.2.html) 不会唤醒另一条线程正在阻塞的 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html)/`accept()`（必须先调用 `Os.shutdown(fd, SHUT_RDWR)`），超时抛出的不是 `SocketTimeoutException` 而是普通 `IOException`，且调用无参单字节 `read()` 在部分 AOSP 版本会触发 CheckJNI 挂起异常 bug，必须改用字节数组重载 `read(byte[], off, len)`。

第四，**静态链接（`-static`）对特殊系统级引擎的决定性价值**。给 Java 加载的 JNI 库（如 `libidroidpanel.so`）必须是动态共享库（`.so`），由 `System.loadLibrary()` 经 `linker64` 载入。但假如某个原生独立进程需要在自己的 64 位地址空间里为另一套完整的客体操作系统预留出干净、连续的几十 GB 虚拟地址区间（例如 `[4 GiB, 96 GiB)`），它就**绝不能动态链接 Bionic**，而必须以 `-static` 编成无任何外部动态依赖的静态 ARM64 二进制——否则宿主机 `linker64` 一启动就会在 ASLR 随机位置映射十几个系统 `.so`、挂上外部 [`soinfo`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker_soinfo.h#159) 链并占用全局 TLS 向量，不仅随时可能撞坏客体系统预期的固定虚拟地址布局，还会引入不可控的宿主机动态链接器状态。

---

### 2.2 ELF 装载、`auxv`、全量 `BIND_NOW` 与 `linker64` 命名空间隔离

看清了静态与动态的边界，现在拆开一个正常动态链接 [ELF](https://gabi.xinuos.com/elf/) 程序在 Android 上被 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 装载的全过程。

Linux 内核解析 ELF 文件头和 Program Header Table，把所有 `PT_LOAD` 段按读/写/执行权限映射进 [`mm_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L788-L800) 的 [VMA](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L665-L677)，看到 **`PT_INTERP`** 指定了 `/system/bin/linker64` 后，把 [`linker64`](https://source.android.com/docs/core/architecture/partitions/linker-namespace) 自身也映射进地址空间，紧接着在主线程全新栈顶按严格对齐格式压入启动参数与 **辅助向量 `auxv`（`Elf64_auxv_t`）**，然后把 `PC` 拨给 `linker64` 的入口点：

```text
Linux ARM64 ELF 初始栈布局 (低地址 SP -> 高地址):
  [ argc ]
  [ argv[0], argv[1], ..., NULL ]
  [ envp[0], envp[1], ..., NULL ]
  [ auxv 数组 (每项 {uint64_t a_type; uint64_t a_val;}):
      (AT_PHDR,   主程序 Program Header 表地址)   (AT_PHNUM,  Program Header 数量)
      (AT_ENTRY,  主程序 _start 真实入口)         (AT_BASE,   linker64 映射基址)
      (AT_PAGESZ, 宿主机物理页大小, 常见 4096)     (AT_RANDOM, 指向 16 字节内核真随机种子)
      (AT_HWCAP,  ARM64 基础扩展位图: LSE/PACA/PACG/JSCVT/FP/ASIMD 等)
      (AT_HWCAP2, 扩展特性位图: BTI/MTE/AFP 等)    (AT_NULL,   0) ]
```

这里的 **[`AT_HWCAP`](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html) / `AT_HWCAP2`** 是 ARM64 硬件探测的核心机制：描述芯片指令集扩展的系统寄存器（如 [`ID_AA64ISAR0_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-id_aa64isar0_el1.html)）属于 [EL1](https://developer.arm.com/documentation/ddi0487/latest) 特权寄存器，普通 EL0 程序直接读它默认会触发 [`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 异常（除非内核专门开启 [MRS](https://arm.jonpalmisc.com/latest_aarch64/mrs.html) 仿真陷阱）。Linux 内核开机时遍历所有物理大中小核取功能**交集**（防止线程从小核迁到大核或反之时指令突然非法），整理成位图通过 `auxv` 塞进每个新进程栈顶，用户态只需调一次纯内存读取 [`getauxval(AT_HWCAP)`](https://man7.org/linux/man-pages/man3/getauxval.3.html) 就能零陷入摸清本机硬件底细。

接过控制权的 **`linker64`** 依次解析主程序的 `PT_DYNAMIC` 段，递归打开所有 `DT_NEEDED` 依赖库。和传统桌面 Linux 喜欢用“延迟绑定（Lazy Binding，首次调用外部函数时才经 [PLT](https://github.com/ARM-software/abi-aa/blob/2025Q1/aaelf64/aaelf64.rst) 跳进链接器解析地址并回写 GOT）”不同，**Android 默认对几乎所有原生二进制强制启用 `DF_BIND_NOW` + [`PT_GNU_RELRO`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker_phdr.cpp#1130)（全量提前重定位 + 重定位后只读保护）**：`linker64` 在进入 `main()` 之前就把所有外部函数地址填满 GOT 表，紧接着立刻调用 [`mprotect(..., PROT_READ)`](https://man7.org/linux/man-pages/man2/mprotect.2.html) 把整个 `.got` / `.got.plt` 所在的 [`RELRO`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker.cpp#3399) 页锁成只读！这样做的代价是启动略多几毫秒，换来的是彻底堵死了攻击者靠任意内存写篡改 GOT 表劫持控制流的经典攻击面。

除此之外，`linker64` 还实现了一项桌面 glibc 完全没有的强安全边界——**Linker Namespace（动态链接器命名空间）隔离**。

为什么要造这套机制？早期 Android 版本里，无数第三方 App 和游戏引擎为了省事，直接 [`dlopen("/system/lib64/libui.so")`](https://man7.org/linux/man-pages/man3/dlopen.3.html) 或 `dlopen("/vendor/lib64/...")` 去调用 AOSP 内部未公开的私有 C++ 符号。只要谷歌在下一版 Android 里给系统内部类增删一个成员变量，这些 App 就会在新系统上成片段错误崩溃，严重拖慢了整个生态的 Android 系统升级。从 Android 7.0（Project Treble）开始，`linker64` 在内部为每个加载的库对象 **[`soinfo`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker_soinfo.h#159)** 绑定了归属的 **[`android_namespace_t`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker.cpp#1607)**。每当代码调用 `dlopen()` 时，`linker64` 会先读取返回地址 **`__builtin_return_address(0)`**，反查“调用者指令正躺在哪个 `soinfo` 里”，进而确定它属于哪个命名空间，再严格按命名空间之间的单向链接白名单（[`android_namespace_link_t`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker.cpp#1419)）搜索目标 `.so`：

```text
Android Linker Namespace 单向隔离拓扑:
  [classloader-namespace]  (承载 App 私有 nativeLibraryDir 里的 lib*.so)
       │ 仅通过公开白名单链接到 system namespace (只放行 NDK 公开库: libc, libm, libdl, liblog, libandroid, libvulkan...)
       ▼
  [default / system namespace] (/system/lib64/*)  ◄── libui.so / libgui.so 等私有 C++ 库不对 App 开放直接符号链接!
       │ 仅通过受控 sphal (Same-Process HAL) / vndk 通道桥接
       ▼
  [sphal / vendor namespace] (/vendor/lib64/hw/vulkan.*.so, gralloc HAL 等芯片厂商闭源驱动)
```

把 `android_namespace_t` 这张图看透，就能一眼看穿后面第四章里一个乍看很隐蔽的真实工程机制：**为什么开源库 [`libadrenotools`](https://github.com/bylaws/libadrenotools) 能在完全不 root 的手机上，把 App 用的高通/ARM 官方闭源 Vulkan 驱动合法替换成 APK 自己打包的 Mesa Turnip 或 PanVK 开源驱动？**

真相一点都不神秘：系统 Vulkan Loader（[`/system/lib64/libvulkan.so`](https://source.android.com/docs/core/graphics/implement-vulkan)）平时在加载 GPU 驱动（ICD）时，会通过 Android 私有扩展接口 [`android_dlopen_ext()`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/linker/linker.cpp#2142) 向 `sphal` 命名空间请求 `/vendor/lib64/hw/vulkan.*.so`。`libadrenotools` 在加载系统 `libvulkan.so` 之前，利用 `linker64` 自身的命名空间构造接口和二进制 Hook 桩（把专门的 hook 库放在 App 的 [`nativeLibraryDir`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/content/pm/ApplicationInfo.java#1122)），拦截了 `libvulkan.so` 发起的 `android_dlopen_ext()` 与 `dlopen()` 调用，把它原本要找厂商路径的请求，合法地重定向去加载位于 App 私有可读取目录里的自定义开源驱动 `libvulkan_freedreno.so`（Turnip）或 `libvulkan_panfrost.so`（PanVK），并在必要时将新加载的驱动纳入允许访问 `sphal` 基础库的命名空间！整个过程 100% 发生在当前 App 自己进程的用户态虚拟地址空间里，既不触碰只读 `/vendor` 分区，也不越过任何 SELinux 规则。

---

### 2.3 JNI 引用、堆外缓冲区、非 SDK 接口与可选的权限后端

在真实复杂的 Android 应用里，Java 层负责对接生命周期、权限弹窗、蓝牙/相机/传感器等系统 SDK，C/C++ Native 层负责 120 Hz 显示提交、高性能像素转换和底层 Unix 套接字驱动，两边靠 **[JNI](https://developer.android.com/training/articles/perf-jni)（Java Native Interface）** 协同。这里有三个实战里极易引发隐蔽崩溃或性能暴跌的底层机理。

第一是 **[`JavaVM`](https://developer.android.com/training/articles/perf-jni) vs. 线程私有 `JNIEnv*` 与局部引用表泄漏**。整个进程只有一个全局共享的 `JavaVM*`，而 **`JNIEnv*` 严格绑定到单个线程且绝不可跨线程传递**（它内部指向当前线程的 ART `Thread*` 对象和局部引用表）。原生 C 线程（例如监听显示套接字的后台渲染线程）如果想回调 Java 方法汇报帧尺寸变更，必须先调用 `(*g_vm)->AttachCurrentThread(g_vm, &env, NULL)` 在 ART 里登记为托管可见线程并领到专属 `JNIEnv*`，线程结束前必须对称调用 `DetachCurrentThread()` 否则泄露线程对象。更要命的是 **JNI Local Reference Table（局部引用表）**：Native 代码每调用一次 `NewStringUTF`、`FindClass`、`GetObjectField` 返回的 `jobject`，ART 都会在当前线程的局部引用表里占一个槽位防止被 CC GC 误回收；从 Java 进来的短 JNI 调用返回后 ART 会自动批量清空整张表，**但由原生 [`pthread_create`](https://man7.org/linux/man-pages/man3/pthread_create.3.html) 常驻循环运行且 `AttachCurrentThread` 的线程永远不会“返回 Java”！** 如果在每秒跑 120 次的循环里忘了对每个临时 `jobject` 手动调 `DeleteLocalRef()`（或用 `PushLocalFrame`/`PopLocalFrame` 框住），几分钟内局部引用表就会溢出，ART 当场 `JNI ERROR (app bug): local reference table overflow` 杀掉整个进程。需要长期跨调用持有的类句柄或回调对象，必须显式升级为 **`NewGlobalRef()`**。

第二是 **堆外零拷贝 `DirectByteBuffer` 与 [NEON](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L886-L898) 向量化**。如果每秒把几十 MB 的摄像头 YUV 帧或解码后的视频帧封成普通 Java `byte[]` 传给 JNI，Native 侧调用 `GetByteArrayElements()` 时 ART 的并发复制 GC 经常被迫把整块数组拷贝一份（因为 GC 随时可能在后台搬迁 Java 堆对象，无法长期固定原始堆地址），瞬间引发剧烈 GC 抖动。正确路径是在 Java 侧分配堆外原生内存 **`ByteBuffer.allocateDirect(size)`**（底层直接 [`malloc`](https://man7.org/linux/man-pages/man3/malloc.3.html) 脱离 GC 堆管理），Native 侧调 `GetDirectBufferAddress()` 零拷贝拿到裸指针，紧接着直接用 ARM64 NEON SIMD 向量指令（如 `vld3q_u8`/`vst2q_u8` 一次装载/存储 48 字节）完成像素格式转换、裁剪和范围缩放，全程零堆拷贝、零 GC 分配。

还有一类问题，翻 AOSP 明明能找到这个方法，拿公开 SDK 编译却找不到。比方说给图层做颜色变换用的 [SurfaceControl.Transaction.setColorTransform](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/view/SurfaceControl.java#3283)。这就得看看 Android 对[非 SDK](https://developer.android.com/guide/app-compatibility/restrictions-non-sdk-interfaces) 接口的限制了。

从 Android 9（API 28）起，应用访问 [非 SDK 接口](https://developer.android.com/guide/app-compatibility/restrictions-non-sdk-interfaces) 会受到限制。能不能用，要看具体系统版本、应用的 target SDK 和接口所在的名单。反射和 JNI 查找也在检查范围里。所以读 [iDroid 的颜色变换实现](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java) 时，除了看它怎么找到方法，还得看查找失败时画面能不能照常显示。

再举个例子，能查到 [Wi-Fi](https://developer.android.com/develop/connectivity/wifi/wifi-scan) 的接口，和有权限拿到扫描结果，是两回事。看 [WifiLink 读扫描结果的地方](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/WifiLink.java#L700-L728)，这里为什么还要多问一次 [`HostPrivilege`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/HostPrivilege.java#L44-L54)？

先翻 [HostPrivilege 开头的注释](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/HostPrivilege.java#L44-L54)。这个版本把可选的高权限后端用在 Wi-Fi 操作上。没有授权时走普通 SDK，有 [Shizuku](https://github.com/RikkaApps/Shizuku-API) 授权时可以用 `ShizukuBinderWrapper`，Direct Root 则单独拉起 [`PrivilegeRootServer`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/PrivilegeRootServer.java#L47-L55)。三条路在这里分开。

Direct Root 有个实际问题。[`app_process`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/HostPrivilege.java#L446-L454) 拉起来的服务跟前端不在一个进程里，怎么把它的 [`IBinder`](https://developer.android.com/reference/android/os/IBinder) 交给前端？又怎么知道上一次启动留下的服务已经失效了？

先看 [PrivilegeBinderProvider.call()](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/PrivilegeBinderProvider.java#L31-L44)。服务端把 Binder 放进 [`Bundle`](https://developer.android.com/reference/android/os/Bundle) 交过来。接收端检查方法名，再读 [Binder.getCallingUid()](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/Binder.java#357)。这里写得很直白，UID 不等于 0 就抛 [`SecurityException`](https://developer.android.com/reference/java/lang/SecurityException)。用 ADB 身份运行的 Shizuku 走的是另一条路。

然后是 [acceptDirectRootBinder()](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/HostPrivilege.java#L367-L393)。Wi-Fi 桥还开着、当前模式允许、令牌也对得上，才保存服务端对象，同时清空这次的令牌。回给服务端的 `Bundle` 里又塞了一个前端自己的 Binder。这样双方都能注册 [`linkToDeath()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/Binder.java#1355)。前端进程死了，[服务端的死亡回调](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/PrivilegeRootServer.java#L234-L247)就会退出。

顺便说一下 [Binder.clearCallingIdentity()](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/Binder.java#480)。接收事务的线程在本地调用另一个对象，对方如果检查调用身份，可能仍看到原来的来访者。临时清掉身份后要在 `finally` 里用 [`restoreCallingIdentity()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/Binder.java#528) 恢复。跨进程再发起一笔 Binder 事务时，驱动会记录这次发送方的身份，原始来访者的 UID 不会自动沿途传下去。

最后，查应用时还要留意两件事。Android 的 [UserHandle.PER_USER_RANGE](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/UserHandle.java#44) 是 100000，普通应用的 UID 除以它取整数部分才是用户编号。以 Android 11 及以上为目标平台时，[包可见性](https://developer.android.com/training/package-visibility)还会影响查询结果。需要事先声明能查哪些包时，可以用 `<queries>`。查不到包，未必是用户没装。

---

## 第三章：Binder 内核驱动——Android 跨进程通信的大动脉

前面两章反复出现了一个核心幕后引擎：因为普通 App 被四重沙箱隔绝在所有硬件节点之外，它每一次申请屏幕图层、提交显存缓冲、打开音轨、查询网络状态、读取相机或注册系统服务，都必须经由 Android 自己写进 Linux 内核的字符设备驱动 **[`/dev/binder`](https://source.android.com/docs/core/architecture/ipc/binder-overview)**（以及专为 Vendor HAL 划分的 `/dev/hwbinder`、`/dev/vndbinder`）去跟高权系统服务对话。这一章我们把 Binder 驱动的物理页布局、核心内核数据结构和完整执行轨迹全部摊开。

### 3.1 第一性原理反事实推演：为什么 Linux 原生 IPC 撑不起 Android？

在深入内核代码之前，先照例问一句“Why”：Linux 早就自带了管道（Pipe）、Unix 域套接字（Unix Socket）和共享内存（Shared Memory），谷歌为什么非要在内核里另起炉灶维护一个几千行代码的 Binder 驱动？

把这三种传统 Linux IPC 放进现代智能手机的高频 RPC 场景里一检验，矛盾立刻暴露无遗：
- **管道和 Unix Socket 绕不开两次内存拷贝且缺乏对象语义**：发送方调用 [`write()`](https://man7.org/linux/man-pages/man2/write.2.html)/[`sendmsg()`](https://man7.org/linux/man-pages/man2/sendmsg.2.html) 时，CPU 先把数据从发送方用户态缓冲拷进内核 `sk_buff`（第 1 次拷贝）；接收方调用 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html)/[`recvmsg()`](https://man7.org/linux/man-pages/man2/recvmsg.2.html) 时，CPU 再把数据从内核拷进接收方用户态缓冲（第 2 次拷贝）。手机上每秒发生成千上万次窗口布局、输入状态和系统服务 RPC，双倍拷贝平白消耗大量内存带宽与缓存行；更麻烦的是，套接字只是无结构的字节流，它不知道“远程对象引用计数”“服务死亡通知”为何物，也没有内置的同步调用优先级继承。
- **传统共享内存虽然零拷贝，但彻底破坏安全隔离**：虽然两进程共享一块 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) 内存可以 0 次拷贝，但 [`SurfaceFlinger`](https://source.android.com/docs/core/graphics/arch-sf-hwc) 或 `system_server` 同时服务着全机上百个互不信任的 App。如果把同一块共享内存同时以可写权限映给多个 App，任何一个恶意 App 都能把别人的窗口描述符和队列头写花；而如果为每对通信进程单独建一堆共享内存 + 锁 + 信号量，不仅复杂度爆炸，还立刻撞上持锁崩溃死锁难题。

因此这里看 Binder 的五件事。大块数据要搬几遍，接收方拿到的页能不能写，调用身份从哪来，远程对象和 fd 如何翻译，最后是线程池、调度与死亡通知怎样配合。下面的“一次”只数事务载荷从发送方搬到接收方的次数。

---

### 3.2 `binder_mmap()`、接收缓冲区与一次拷贝

[第一篇](/posts/2026/cpu-and-kernel/) 说过同一物理页可以有多个虚拟地址。这里最关键的是**驱动写入的页，接收方已经能通过自己的映射读到**。不要求驱动常驻一块与用户区等大的连续内核映射。

先看 [libbinder 的 BINDER_VM_SIZE](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/binder/ProcessState.cpp#45) 和 [真正的 mmap 调用](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/binder/ProcessState.cpp#568)。默认映射长度是 `1 MiB - 2 × page_size`，所以 4 KiB 页时为 1016 KiB，[16 KiB 页](https://developer.android.com/guide/practices/page-sizes)时为 992 KiB。进程里并发的事务会共享这块空间，驱动起初拿一半作为异步事务预算。[`oneway`](https://source.android.com/docs/core/architecture/ipc/binder-threading) 还得算上其他在途事务的占用。Java 端见到 [`TransactionTooLargeException`](https://developer.android.com/reference/android/os/TransactionTooLargeException)，不能据此断定恰好哪个 [Parcel](https://developer.android.com/reference/android/os/Parcel) 超过了某条固定的单笔上限。

按 Linux 6.12 来看，[`binder_mmap()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L5950-L5996) 先限制 [VMA](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L665-L677) 的访问方式，[binder_alloc_mmap_handler](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L814-L871) 记录用户区起点、页数组和空闲区。具体写入时，[binder_alloc_copy_user_to_buffer](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L1227-L1256) 在循环里找到页，[`kmap_local_page()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L1245-L1253) 得到临时内核地址，拷完这一段再 [`kunmap_local()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L1247-L1255)。例如载荷从页尾前 12 字节起，长 20 字节，这个循环就得拷 12 字节再拷 8 字节。

```text
发送方 Parcel                  Binder 驱动                    接收方只读 VMA
offset + 0   ── 12 B ──►  page A，页内偏移 P - 12  ◄── 映射 A
offset + 12  ──  8 B ──►  page B，页内偏移 0       ◄── 映射 B

P = PAGE_SIZE。驱动另行处理事务头、偏移数组和特殊对象。
接收方拿到 buffer 地址，不用再从驱动缓冲区整包复制一遍。
```

把 [binder_alloc_copy_user_to_buffer() 的循环](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L1236-L1256) 缩一下，保留页内偏移和剩余字节数。下面的 `from` 指向发送方，`buffer` 属于接收方。

```c
while (bytes != 0) {
    page = binder_alloc_get_page(alloc, buffer, buffer_offset, &pgoff);
    size = min_t(size_t, bytes, PAGE_SIZE - pgoff);
    kptr = kmap_local_page(page) + pgoff;
    ret = copy_from_user(kptr, from, size);
    kunmap_local(kptr);
    if (ret)
        return bytes - size + ret;

    from += size;
    buffer_offset += size;
    bytes -= size;
}
```

顺手算一下错误分支。第一轮要拷 12 字节，如果 `copy_from_user` 返回 4，说明这次还有 4 字节没拷进去。下一页的 8 字节根本没动，所以函数返回 `20 - 12 + 4 = 12`。正常走完两轮时，前 12 字节和后 8 字节各自只搬了一遍。

围绕这块共享缓冲池，Binder 驱动在内核里维护着一套严密的对象图，以及几份精炼的 ABI 结构体：

```c
/* 用户态与 /dev/binder 交互的统一 ioctl(BINDER_WRITE_READ) 载荷 */
struct binder_write_read {
    binder_size_t    write_size;     /* 本次要交给驱动执行的命令缓冲长度 (BC_*) */
    binder_size_t    write_consumed; /* 驱动实际消费了多少字节 */
    binder_uintptr_t write_buffer;   /* 指向用户态命令流 */
    binder_size_t    read_size;      /* 本次准备接收驱动返回事件的缓冲长度 (BR_*) */
    binder_size_t    read_consumed;  /* 驱动实际写了多少字节 */
    binder_uintptr_t read_buffer;    /* 指向用户态事件接收区 */
};

/* 一笔跨进程调用事务的核心描述头 (伴随 BC_TRANSACTION / BR_TRANSACTION) */
struct binder_transaction_data {
    union {
        __u32            handle;     /* 发送时填写：目标服务在本进程的整数句柄 (0 = servicemanager) */
        binder_uintptr_t ptr;        /* 接收时填写：目标实体在服务端进程里的真实对象指针 (BBinder*) */
    } target;
    binder_uintptr_t cookie;         /* 服务端注册对象时附带的私有上下文指针 */
    __u32            code;           /* 远程方法编号 (例如 TRANSACTION_applyTransaction) */
    __u32            flags;          /* TF_ONE_WAY (异步) | TF_ACCEPT_FDS (允许传 fd) 等 */
    pid_t            sender_pid;     /* ★ 内核强制覆盖填入！发送方绝不可伪造 */
    uid_t            sender_euid;    /* ★ 内核强制覆盖填入！服务端权限校验的唯一信任源 */
    binder_size_t    data_size;      /* 序列化参数总字节数 */
    binder_size_t    offsets_size;   /* 偏移数组字节数：指明 data 里哪些偏移藏着 Binder 对象 */
    union {
        struct {
            binder_uintptr_t buffer;  /* 接收时直接指向接收方只读 mmap 区里的偏移地址！ */
            binder_uintptr_t offsets;
        } ptr;
        __u8 buf[8];
    } data;
};

/* 嵌在数据流里、需要内核驱动亲自拦截翻译的跨进程特殊对象头 */
struct flat_binder_object {
    struct binder_object_header hdr; /* hdr.type 决定翻译语义：
                                        BINDER_TYPE_BINDER : 本地实体 -> 给对端建 binder_ref 句柄
                                        BINDER_TYPE_HANDLE : 代理句柄，交由驱动翻译 */
    __u32            flags;          /* 最低调度优先级与安全标志 */
    union {
        binder_uintptr_t binder;     /* 本地实体的用户态指针 (BBinder*) */
        __u32            handle;     /* 远程对象的整数句柄 */
    };
    binder_uintptr_t cookie;
};
```


特别看一下 [binder_fd_object](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L97-L109)。它和上面的 [`flat_binder_object`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L75-L87) 保持了兼容的字段布局，但传单个 fd 时，驱动按 `binder_fd_object.fd` 来解释对应的槽。

在驱动内部，每个打开 [`/dev/binder`](https://source.android.com/docs/core/architecture/ipc/binder-overview) 的进程对应一个 **[`struct binder_proc`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L421-L463)**，里面挂着五块关键状态：管理 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) 空间碎片分配与合并的两棵红黑树（按空闲块大小排序的 **[`free_buffers`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L366-L374)** 与按地址排序的 **[`allocated_buffers`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L357-L365)**，每个切片由 [`struct binder_buffer`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.h#L42-L68) 描述）；存放本进程对外暴露的真实服务实体红黑树 **`nodes`**（每个节点是 [`struct binder_node`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L234-L267)，记录服务端本地 `ptr`/`cookie` 及跨进程强弱引用计数）；存放本进程持有的全部远程服务代理的两棵红黑树 **[`refs_by_desc`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L424-L432)**（按局部整数 `handle` 查）和 **[`refs_by_node`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L425-L433)**（按目标 `binder_node*` 去重，保证同一进程拿到同一个远程对象两次时永远返回相同 `handle`）；进程级待办事务队列 **`todo`**；以及管理 Binder 线程池的 **`threads`** 红黑树（每个线程对应一个 [`struct binder_thread`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L495-L503)，自带等待队列 `wait` 和记录同步递归调用链的 [`transaction_stack`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L502-L510)）。

---

### 3.3 端到端完整事务轨迹：一次带 DMA-BUF fd 的同步 RPC、优先级继承与崩溃清理

现在把前面所有结构体串成一条无跳步的真实执行时间线。假设 App 进程拿到了 `SurfaceFlinger` 的代理句柄 `handle = 5`（这步寻址本身靠向全机固定句柄 `0` 的 **[`servicemanager`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/cmds/servicemanager/ServiceManager.cpp)** 发起查询完成：开机时 `SurfaceFlinger` 先向句柄 `0` 注册名字，驱动为它在 `SurfaceFlinger` 的 [`binder_proc->nodes`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L421-L463) 里建好 [`binder_node`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L234-L267)；App 查名字时，`servicemanager` 在回复里塞入一个 [`BINDER_TYPE_HANDLE`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L33-L41)，驱动顺手在 App 的 `binder_proc->refs_by_desc` 里插入新 [`binder_ref`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L328-L342) 并分出局部整数 `5`），现在 App 要向 `SurfaceFlinger` 发起一笔携带 [DMA-BUF](https://docs.kernel.org/6.12/driver-api/dma-buf.html) fd 的同步提交：

发起调用时，App 线程在 EL0 把目标 `handle = 5`、方法号 `code`、序列化坐标参数，以及一颗把 DMA-BUF 文件描述符 `fd = 47` 包装为 [`BINDER_TYPE_FD`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L91-L109) 的 [`binder_fd_object`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L91-L109) 填进用户态 [`Parcel`](https://developer.android.com/reference/android/os/Parcel)，把这颗特殊对象在缓冲里的字节偏移写进 `offsets` 数组，封装好 [`binder_transaction_data`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L299-L311) 与 [`BC_TRANSACTION`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L489-L497) 命令码，调用 [`ioctl(binder_fd, BINDER_WRITE_READ, &bwr)`](https://man7.org/linux/man-pages/man2/ioctl.2.html) 经 [`svc #0`](https://arm.jonpalmisc.com/latest_aarch64/svc.html) 陷入内核。

驱动进入 [`binder_transaction()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L2987-L3032)，通过 [`refs_by_desc`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L424-L432) 把 `handle = 5` 查成 `binder_ref`，再找到目标 `binder_node` 和 `binder_proc`。[`binder_alloc_new_buf()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L568-L599) 从接收方的 [`free_buffers`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L366-L374) 里找一块合适的空间，按需装入页。普通数据段分段拷进去，遇到偏移表标出的对象要暂停做翻译，不能把目标缓冲当作原 Parcel 的逐字节副本。

[`sender_euid`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L316-L324) 取自内核保存的凭证。接收方看到的 PID 还取决于事务类型和 PID 命名空间，单向调用里可能是 0。传 fd 时，[binder_translate_fd](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L2345-L2395) 先查接收方是否接受、做安全检查并取得文件引用，记录待修补的偏移。等接收线程取事务，[binder_apply_fd_fixups](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L4611-L4665) 才分配新编号，先回填接收缓冲区，再安装文件引用。所以例子里的 47 和 83 可以指向同一个打开文件，数字碰巧相同也不奇怪。[`BINDER_TYPE_BINDER`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L31-L39) 等对象则走节点和引用的转换。

去 [binder_apply_fd_fixups()](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L4611-L4650) 里搜 `fd_install`，会发现它前面还有一整个循环。把链表遍历和错误清理收起来，成功路径大致是这样。

```c
// 第一轮，给每个待传递的文件预留编号，修补接收缓冲区
list_for_each_entry(fixup, &t->fd_fixups, fixup_entry) {
    int fd = get_unused_fd_flags(O_CLOEXEC);
    if (fd < 0)
        goto err;
    fixup->target_fd = fd;
    if (binder_alloc_copy_to_buffer(&proc->alloc, t->buffer,
                                    fixup->offset, &fd, sizeof(u32)))
        goto err;
}

// 第二轮，全部修补成功后才安装文件引用（省去链表清理）
list_for_each_entry(fixup, &t->fd_fixups, fixup_entry)
    fd_install(fixup->target_fd, fixup->file);
```

假设一笔事务带了两个 fd，第一枚已经分到了 83，第二枚却分配失败。这时还没进第二个循环，驱动只要按错误路径撤销预留、释放引用。回头看 `fixup->offset`，这里改的是接收方那份数据里的一个整数，发送方照样用 47。

同步调用可以通过 [`transaction_stack`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_internal.h#L502-L510) 找到嵌套回调原来等待的线程。这能处理部分重入场景，不能消除应用锁造成的死锁。目标线程的临时调度优先级还受节点最低优先级、是否允许继承实时策略以及资源限制约束，不能保证照搬发送者的 [`SCHED_FIFO`](https://man7.org/linux/man-pages/man7/sched.7.html)。驱动可通过 [`BR_SPAWN_LOOPER`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L429-L437) 请求用户态补线程，但 libbinder 的默认值 15 指驱动可请求的线程上限，进程主动加入线程池的线程还要另算。

`SurfaceFlinger` 的工作线程在 EL1 醒来后，于 [`binder_thread_read()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L4652-L4698) 里完成刚才 `fd = 83` 的最终安装，驱动只往它的 [`read_buffer`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L181-L189) 里拷入短短几十字节的 [`BR_TRANSACTION`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L380-L388) 结构体——里面的 `data.ptr.buffer` 直接指向它自己 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) 只读区里刚才那块 [`binder_buffer`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.h#L42-L68) 的起始虚拟地址。切回 EL0 后，整包数据连同已经生效的 `fd = 83` 早已完完整整躺在它的用户态地址空间里，直接只读解析，**第二次拷贝彻底消失**。处理完毕，`SurfaceFlinger` 再调 `ioctl` 发 [`BC_REPLY`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L490-L498) 把返回值按同样的一次拷贝写进 App 的 `mmap` 缓冲唤醒 App，同时发 **[`BC_FREE_BUFFER`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L502-L510)** 通知驱动把刚才占用的 `binder_buffer` 从 [`allocated_buffers`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder_alloc.c#L357-L365) 摘下并尝试与相邻空闲切片合并插回 `free_buffers` 红黑树。

如果 `SurfaceFlinger` 或任意服务端进程在半路突然崩溃被杀怎么办？Linux 内核清理退出进程的所有打开文件描述符时，关闭 [`/dev/binder`](https://source.android.com/docs/core/architecture/ipc/binder-overview) 会自动触发驱动的 **[`binder_release()`](https://github.com/torvalds/linux/blob/v6.12/drivers/android/binder.c#L6104-L6127)**。驱动遍历该死掉进程的 `binder_proc->nodes` 红黑树，把每一个还挂着客户端引用的 `binder_node` 标为死亡，并立刻向所有提前通过 [`BC_REQUEST_DEATH_NOTIFICATION`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L545-L553)（即 Java 层的 [`IBinder.linkToDeath()`](https://developer.android.com/reference/android/os/IBinder)）登记过死亡回调的客户端进程推送一条 **[`BR_DEAD_BINDER`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L443-L451)** 通知，同时把所有挂在它名下尚未回复的同步事务一律以 [`BR_DEAD_REPLY`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L393-L401) 立即唤醒调用方报错，绝不让客户端进程永久挂死。

另外，在自己用 [`ProcessBuilder`](https://developer.android.com/reference/java/lang/ProcessBuilder) 拉起独立 C/C++ 原生进程（例如独立渲染守护进程 [`gpu-host`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp)）并调用 Android AIDL/NDK 系统服务（如 `SurfaceFlinger`、`IAllocator`、[`APerformanceHint`](https://developer.android.com/ndk/reference/group/a-performance-hint) Power HAL 或厂商 QSPM HAL）时，极易踩中一个和 Zygote App 不同的盲区：**`Zygote` 孵化出来的 Java App 进程会自动启动 Binder 线程池，但普通 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html)/`exec` 启动的独立原生进程里根本没有运行中的 Binder 线程池！** 如果不先调用 `libbinder_ndk.so` 里的 **`ABinderProcess_setThreadPoolMaxThreadCount()`** 和 **[`ABinderProcess_startThreadPool()`](https://developer.android.com/ndk/reference/group/ndk-binder)** 启动至少一条驱动读循环线程，Android 的 `BackendUnifiedServiceManager` 会拒绝缓存任何 [AIDL](https://source.android.com/docs/core/architecture/aidl) 远程代理对象，而且 [`linkToDeath()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/binder/BpBinder.cpp#414) 死亡回调和异步系统通知全都永远收不到。

学完 Binder 的全部内核机械构造，为了与下一篇 [基石篇（三）：iOS (Darwin / XNU) 系统全栈内部原理](/posts/2026/ios-internals/) 第一章的 [Mach](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) IPC 形成严格的一一镜像对照，我们把两者的结构同构与三处核心同构破裂点先钉在总表里：

| 对比维度 | Android Binder (`/dev/binder`) | iOS Mach IPC ([`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) / [XPC](https://developer.apple.com/documentation/xpc)) | 同构与同构破裂结论 |
| --- | --- | --- | --- |
| **句柄局部性与内核背书** | 进程局部整数 `handle` (`binder_ref`)；驱动强制填 `sender_euid`/[`sender_pid`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L315-L323) | 进程局部 32 位 [Port Name](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L232-L255) ([`ipc_space`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_space.h#L121-L133))；内核强制追加 8 字 [`audit_token_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L755-L765)（含 `pidversion` 防 PID 复用） | **结构同构**：均提供不可伪造的内核身份背书与进程局部能力句柄 |
| **跨进程传文件描述符** | [`binder_fd_object (BINDER_TYPE_FD)`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L98-L106) 由驱动安装进目标 [`files_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/fdtable.h#L38-L70) | Mach [`fileport`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h) ([`fileport_makeport`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h#L46-L54)/[`fileport_makefd`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h#L47-L55)) 包装后随消息传递 | **功能同构，机制不同** |
| **接收所有权转移** | `binder_node` 永久绑死在创建者进程，`binder_proc` 销毁即死，**不可过继** | [`Receive Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 可通过消息原子转移给另一进程，连同队列中全部未读在途消息一并过继 | **同构破裂点 1**：Binder 无法原生表达 [`launchd`](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 代持端口、收到第一条消息后拉起守护进程再把接收权无缝移交的语义 |
| **权限代数与生命周期通知** | 强/弱引用计数 + `BR_DEAD_BINDER`（服务端死亡通知） | `Receive`/`Send`/`Send-Once`（服务端崩自动合成回复防挂死）、`Port Set`、`Dead-Name` 与 **`No-Senders`**（所有客户端撒手归零时反向通知服务端自动 GC） | **同构破裂点 2**：Mach 的权限代数与双向生命周期通知显著更精细 |
| **缓冲池隔离与大内存传输** | 全进程所有服务共享同一块 ~1 MiB `mmap` 池（异步限半），超限报 [`TransactionTooLargeException`](https://developer.android.com/reference/android/os/TransactionTooLargeException) | 每个端口拥有独立异步 FIFO 队列，且原生支持 OOL（Out-Of-Line）任意大块虚拟内存 CoW 映射传递 | **同构破裂点 3**：队列隔离粒度与大块数据原生支持截然不同 |

---

## 第四章：显示、图形渲染与硬件视频编解码全链路

跨进程控制面（Binder）已经彻底拆透。现在进入智能手机上数据吞吐量最高、延迟最敏感、硬件和驱动碎片化也最严重的子系统：**从 GPU 或硬件视频解码器画出一帧画面开始，它如何以 120 FPS、零像素拷贝、不撕裂且带着准确色彩矩阵的方式点亮手机屏幕？**

### 4.1 VSync 预测、`BufferQueue` 与 `ASurfaceControl` 原子事务

要理解 Android 图形合成器的全部设计，必须先从屏幕面板的物理扫描约束出发。现代手机 OLED 屏幕以严格的硬件周期逐行刷新（60 Hz 对应 16.67 ms，120 Hz 对应 8.33 ms），每当显示控制器（DPU）完成上一帧扫描、准备从屏幕第 0 行重新开始输出下一帧时，硬件会发出一次垂直同步脉冲——**[VSync](https://source.android.com/docs/core/graphics/implement-vsync)**。

App 刚开始画，SurfaceFlinger 就来取，自然只能拿到上一帧。两边都跟着刷新节拍工作，却要在不同的时刻醒来。旧版资料常把这一段统称为 `DispSync`。读 Android 15 要找的是 [VSyncPredictor](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/surfaceflinger/Scheduler/VSyncPredictor.cpp#296) 等调度组件。它用采样时间估计后续节拍，调度器按各自的工作时长安排唤醒。App 侧再从 [`Choreographer`](https://developer.android.com/reference/android/view/Choreographer) 取得回调。`VSYNC-app`、[`VSYNC-sf`](https://source.android.com/docs/core/graphics/implement-vsync) 是理解时序的两个观察点，前后相位并不固定。

传统的 Android 窗口画布流转基于经典的 **[`BufferQueue`](https://source.android.com/docs/core/graphics/arch-bq-gralloc)** 生产者-消费者模型：每个窗口背后有一组 3 到 4 块图形缓冲区，每个槽位严格按 **`FREE → DEQUEUED → QUEUED → ACQUIRED → FREE`** 四态流转。生产者（App 的 `RenderThread` 或 GPU）通过 `IGraphicBufferProducer` 借走一块 `FREE` 槽位变为 `DEQUEUED`，画完后归队变为 `QUEUED`；消费者（`SurfaceFlinger`）通过 [`IGraphicBufferConsumer`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/surfaceflinger/SurfaceFlinger.cpp#3837) 在 `VSYNC-sf` 拍子到来时取出最新一块 `QUEUED` 变为 `ACQUIRED` 送显，并在下一帧替换掉它时重新放回 `FREE`。

这套机制对普通列表和按钮游刃有余，但当你把一个 120 FPS 游戏、4K 视频流或另一套独立操作系统的实时画面塞进普通 [`View`](https://developer.android.com/reference/android/view/View) 里时，立刻暴露出两重硬伤：其一，普通 `View` 与整个 App 的按钮文字画在同一张主窗口画布里，主线程任何一次布局测量或 GC 停顿都会拖累画面掉帧；其二，原生渲染线程画出来的像素如果想画进 Java [`Canvas`](https://developer.android.com/reference/android/graphics/Canvas)，必须额外做一次 CPU 拷进 Bitmap 或多过一次纹理拷贝，内存带宽直接吃紧。

Android 的解法是 **[`SurfaceView`](https://developer.android.com/reference/android/view/SurfaceView)**：它在 Java 视图树里只占一块透明矩形占位，底层的 `SurfaceFlinger` 会绕过 App 主窗口，专门为它**单独建一个独立的合成图层（Layer，由 [`SurfaceControl`](https://developer.android.com/reference/android/view/SurfaceControl) 句柄代表）**，并在 App 主窗口对应的矩形区域打出一个全透明像素洞（Punch Hole），让背后的独立图层直接透出来！从此原生渲染线程彻底脱离 Java UI 线程束缚。

从 **Android 10（API 29）** 起，NDK 进一步开放了绕过传统 `BufferQueue` 间接层的底层直连接口——**[`ASurfaceControl`](https://developer.android.com/ndk/reference/group/native-activity)** 与 **`ASurfaceTransaction`**。原生 C 代码可以直接把 `SurfaceView` 对应的 `ASurfaceControl` 当成父节点，在下面挂载一棵受自己精确控制的**子图层树**（例如一个全屏主显示子图层，外加一个位置随时独立更新、不需要重画主画面的硬件鼠标光标子图层），然后把像素缓冲、源裁剪框（`source`）、目标屏幕矩形（`dest`）、旋转翻转变换（`transform`）、透明度（`alpha`）和目标刷新率全部打包进同一笔 **`ASurfaceTransaction`**，调用 [`ASurfaceTransaction_apply()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L923-L931) 原子下发。

为什么要大费周章把几何参数和像素缓冲塞进同一笔事务？做一个简单的反事实推演就明白：假设用户把手机从竖屏转到横屏，或者外部窗口尺寸突然变化；如果先更新了图层的目标显示矩形、几毫秒后才换上新分辨率的像素缓冲，屏幕就会肉眼可见地闪出一帧被强行拉扁或裁切的畸变残影！把两者绑进同一笔 `ASurfaceTransaction`，`SurfaceFlinger` 就能保证在**同一个 `VSYNC-sf` 合成周期内**让新几何与新像素严格同步生效。

屏幕支持 120 Hz，不等于应用一直按 120 Hz 收回调。内容变化、省电模式、温控和显示策略都可能让实际节拍改变。Android 12 起 [`ASurfaceTransaction_setFrameRateWithChangeStrategy()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L225-L233) 允许声明图层希望的帧率和切换策略。它是提示，不能强制面板工作在某个频率。尤其是 LTPO 屏，不能把 [`Display.getRefreshRate()`](https://developer.android.com/reference/android/view/Display) 的返回值直接当作面板此刻的扫描频率。

为了把 120 Hz 端到端延迟再压低一整帧，现代 Android 显示管线还围绕 **`ASurfaceTransaction`、[`FrameTimeline`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/view/Choreographer.java#1121) 与 ADPF** 引入了四项直接决定手感的高阶机制。第一是 **SurfaceFlinger 的 Latch Unsignaled（未触发即锁存）启发式**与缓冲 ID 缓存：只有当一笔事务是**纯单层只换缓冲**（不同时修改光标层、Z 序、几何矩形或可见性）时，SurfaceFlinger 才会不等 [Acquire Fence](https://source.android.com/docs/core/graphics/sync) 触发就提前把缓冲锁存并把 Fence 直接交给 DPU 硬件扫描等待——这一步直接省掉整整 1 拍 VSync（8.3 ms）；一旦同一笔事务里顺手改了几何或附带了第二个图层，Latch Unsignaled 就会失效多拖一整帧！同时 [`ASurfaceTransaction_setBuffer*`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L919-L927) 内部按 [`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer) ID 缓存句柄，客户端若对同一 ID 重复释放副本句柄，会触发 SurfaceFlinger 缓存失效报 `"invalid buffer id"`；从 Android 12（API 31）起应优先使用按缓冲槽位绑定释放回调的 **[`ASurfaceTransaction_setBufferWithRelease()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L270-L278)**，跨屏幕切换时用 **[`ASurfaceTransaction_reparent()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L1553-L1561)** 原子迁移子图层以保留所有权与栅栏，Android 14（API 34）起用 **[`ASurfaceControl_fromJava()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L1535-L1543)** 直接接管 `SurfaceView` 图层避免折叠屏外屏上的传统 `ANativeWindow` 裁剪异常。

Android 13 起，[`AChoreographer_postVsyncCallback()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L535-L543) 可以取得若干候选时间线，各有 [`vsyncId`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/view/Choreographer.java#1136)、`deadline` 和 [`expectedPresentationTime`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/view/Choreographer.java#777)。[`ASurfaceTransaction_setFrameTimeline`](https://developer.android.com/ndk/reference/group/native-activity#asurfacetransaction_setframetimeline) 用来说明打算赶哪一拍，[`setDesiredPresentTime()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/jni/android_view_SurfaceControl.cpp#1991) 表达期望的显示时间。要核对结果，还可以从完成回调取 present fence，查 [`SYNC_IOC_FILE_INFO`](https://github.com/torvalds/linux/blob/v6.12/drivers/dma-buf/sync_file.c#L374-L382)。这里量到的是同步点的时间，不能当作某个像素真正发光的时间。

第三是 **ADPF（Android Dynamic Performance Framework，[`APerformanceHint`](https://developer.android.com/ndk/reference/group/a-performance-hint) API 33–36）与 Linux [`uclamp_min`](https://docs.kernel.org/6.12/scheduler/sched-util-clamp.html)**：由于合成器线程每帧实际耗时很短（例如 1–2 ms），Linux EAS / `schedutil` / WALT 调度器看它的平均 CPU 利用率极低，常常把它丢在小核或压在最低频，导致偶发掉帧。ADPF 允许应用通过 [`APerformanceHint_createSession()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L188-L196) 把关键渲染与合成线程登记成一组提示会话，每帧上报 [`reportActualWorkDuration()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/surfaceflinger/SurfaceFlinger.cpp#2933) 与 [`updateTargetWorkDuration()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/surfaceflinger/SurfaceFlinger.cpp#2665)（API 34 起支持 `setThreads()`，API 36 起新增 `notifyWorkloadIncrease()`，并可结合 `/proc/<tid>/schedstat` 第 1 字段精确计量 guest 线程实际占用的 CPU 纳秒数），系统 Power HAL（`android.hardware.power.IPower`）据此在内核里拉高这批线程的 **`uclamp_min`（利用率下限钳位）** 强制提频或推上大核。实战中必须绕开三处真实 Android Power HAL 缺陷：部分机型 `preferredUpdateRateNanos == -1`（不支持 ADPF）、Android 13 存在 `updateTargetWorkDuration` 与 `reportActualWorkDuration` 跨线程并发读写采样向量的原生竞态（必须在同一线程串行调用），以及联发科 `mtkpower@impl` 拒绝线程数 $\ge 32$ 甚至部分厂商内核在传入超过 32 个 TID（128 字节缓冲）时触发栈溢出内核崩溃。

---

### 4.2 `AHardwareBuffer`、`gralloc` 修饰符与四级流水线双向 `sync_file` Fence

上面反复说原生线程把“一帧像素缓冲”零拷贝交给 `SurfaceFlinger`，**这块缓存在物理内存和内核眼里究竟是什么结构？**

它绝不是一块普通 [`malloc()`](https://man7.org/linux/man-pages/man3/malloc.3.html) 分配的线性字节数组。原因来自硬件局部性：CPU 习惯逐行顺序扫描像素，但 GPU 在做 2D 纹理双线性采样和三角形光栅化时，访问的是相邻的 `4×4` 或 `8×8` 二维像素块。如果像素按普通线性数组存放，同一列上下相邻的两个像素在物理地址上隔了一整行跨距（几 KB），缓存行命中率极差。因此现代移动芯片的图形内存分配器 **[`gralloc`](https://source.android.com/docs/core/graphics/arch-bq-gralloc) HAL** 分配出来的显存，通常会采用芯片私有的 **2D 瓦片（Tiling）布局，甚至开启硬件实时无损带宽压缩（高通 Adreno 叫 UBWC，ARM Mali 叫 [AFBC](https://docs.kernel.org/6.12/gpu/afbc.html)）**；同时，这块物理内存必须能被 GPU、显示控制器（DPU）以及视频编解码器（VPU）绕过 CPU 通过 DMA 与 IOMMU 直接访问——Linux 内核专门用 **[`DMA-BUF`](https://docs.kernel.org/6.12/driver-api/dma-buf.html)** 子系统统一抽象这种跨硬件设备共享的物理缓冲，对外暴露成一个标准的 Linux 文件描述符 `fd`。

Android 在 NDK 里把 `gralloc` 分配的 `GraphicBuffer` 封装为跨进程句柄 **[`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer)**。它内部包着一个 [`native_handle_t`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/nativewindow/AHardwareBuffer.cpp#553) 结构，里面装着的核心载荷就是内核的 **DMA-BUF `fd`** 外加宽高、像素格式、用途掩码（Usage Flags）与行跨距元数据。当独立渲染进程（如 [`gpu-host`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp)）画完一帧，通过 Unix 域套接字的 **[`SCM_RIGHTS`](https://man7.org/linux/man-pages/man7/unix.7.html)** 辅助消息把 `AHardwareBuffer` 的 DMA-BUF `fd` 传给宿主 App，宿主 App 再调 [`ASurfaceTransaction_setBuffer()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L919-L927) 经由 Binder 的 **[`BINDER_TYPE_FD`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/android/binder.h#L91-L109)** 交给 `SurfaceFlinger` 时，**跨越三个独立进程、经过三次系统调用，传递的始终只是区区几个字节的文件描述符编号，单帧高达十多兆字节的像素数据一比特都没有发生 CPU 内存拷贝！**

也正因为高通 UBWC 与 ARM AFBC 的瓦片压缩格式是不透明的芯片私有布局，当开源用户态 Vulkan 驱动（如 Mesa Turnip 或 PanVK）需要导入或导出系统 `gralloc` 分配的 `AHardwareBuffer` 时，驱动必须精确知道这块缓冲背后用的是哪一种 **DRM Format Modifier**（否则 GPU 按线性去写、DPU 按 UBWC 去读，屏幕瞬间变成满屏彩色马赛克）。Android 的官方 NDK 并没有直接暴露查询 Modifier 的函数，所以 Mesa 开源驱动需要通过进程内动态符号查找 `/system/lib64/libui.so` 中的 `android::GraphicBufferMapper::getPixelFormatModifier()`，查出准确的 64 位 Modifier 编码再配置 GPU 采样器与渲染目标。

**把零拷贝打通之后，立刻会遇到一个很棘手的硬件异步并发竞态。** GPU 和屏幕扫描硬件（DPU）是两条与 CPU 完全脱节的异步流水线：
- 当渲染进程调完 Vulkan `vkQueueSubmit()` 时，CPU 只是把渲染命令塞进了内核提交队列，**GPU 可能还要再等 3 到 5 毫秒才真正把新像素写完进这块 `AHardwareBuffer`**；如果 `SurfaceFlinger` 和 DPU 拿到 `fd` 就立刻扫上屏幕，屏幕上就会直接出现上半截旧画面、下半截新画面甚至满屏未初始化花屏的严重撕裂；
- 反过来，当宿主 App 把 `Buf A` 交给 `SurfaceFlinger` 后，DPU 可能正在逐行读取 `Buf A` 发往 OLED 面板，**还要再扫 8 毫秒才能扫完**；如果 GPU 这时候以为“既然提交出去了就空闲了”，立刻复用 `Buf A` 开画下一帧，同样会把屏幕上正在显示的画面直接画花！

做一次反事实推演：如果采用最朴素的 CPU 同步方案——渲染线程调 [`vkQueueWaitIdle()`](https://docs.vulkan.org/refpages/latest/refpages/source/vkQueueWaitIdle.html) 死等 GPU 画完再提交，提交后再死等 DPU 扫完再画下一帧——那么 GPU 渲染、App 事务提交、`SurfaceFlinger` 合成和 DPU 屏幕扫描四个阶段彻底变成单行道串行排队，原本能跑满 120 FPS 的硬件瞬间掉到 40 FPS。

Android 与 Linux 内核的 **[`sync_file`](https://docs.kernel.org/6.12/driver-api/sync_file.html)** 子系统用一套精巧的**显式同步栅栏（Explicit Sync [Fence](https://source.android.com/docs/core/graphics/sync)）** 彻底解开了零拷贝并行与读写互斥之间的矛盾。每个 Sync Fence 在用户态只是一个普通的 Linux `fd`，背后指向内核里的一个一次性单调状态对象 **[`struct dma_fence`](https://github.com/torvalds/linux/blob/v6.12/include/linux/dma-fence.h#L66-L110)**：它刚诞生时处于 **Unsignaled（未触发）** 状态，并且绑定到某一条具体的硬件命令队列；等到 GPU 执行完那笔渲染命令（或者 DPU 扫完最后一行像素）触发硬件中断那一微秒，内核驱动把它永久翻转为 **Signaled（已触发）** 状态并唤醒所有监听者（用户态还可以用标准 `poll(fd, POLLIN)` 异步等它，或者用 [`ioctl(SYNC_IOC_MERGE)`](https://man7.org/linux/man-pages/man2/ioctl.2.html) 把多把栅栏合并成一把）。

下面画的是缓冲足够、每个参与方都及时完成时的一种排法。换成 GPU 合成，或者消费者迟迟不释放缓冲，时间线就会变。

```text
时间轴:        VSync T0                     VSync T1                     VSync T2
                │                            │                            │
[GPU 渲染]     [录制并提交帧 N 到 Buf A]──►(导出 acquire_fence_N)──► [立刻录制并提交帧 N+1 到 Buf B]
                │                            │                            │
[App 线程]     (CPU 零等待! 立刻把 Buf A + acquire_fence_N 塞进 ASurfaceTransaction 提交给 SF)
                                             │                            │
[SurfaceFlinger]               (收到后不阻塞 CPU，把 acquire_fence_N 转交给 DPU 硬件；
                                当新帧替换掉先前在屏的 Buf A 时，在 OnComplete 回调里吐出 release_fence_A!)
                                             │                            │
[DPU 屏幕扫描]                               [硬件在内部等 acquire_fence_N 触发 -> 扫描输出 Buf A]
                                             └── release fence 就绪后，生产者才能复用 Buf A
```

Acquire Fence 跟着这次提交的缓冲走，限定消费者最早能读的时间。Release Fence 管的是上一块缓冲什么时候能再写。注意 [`ASurfaceTransaction_setOnCommit`](https://developer.android.com/ndk/reference/group/native-activity#asurfacetransaction_setoncommit) 只表示事务已提交，不能据此回收上一帧。看 [iDroid 的完成回调](https://github.com/tiann/iDroid/blob/v0.15.2/app/jni/display.c#L711-L744)，它在 [`ASurfaceTransaction_setOnComplete`](https://developer.android.com/ndk/reference/group/native-activity#asurfacetransaction_setoncomplete) 这条路径上取 [`ASurfaceTransactionStats_getPreviousReleaseFenceFd`](https://developer.android.com/ndk/reference/group/native-activity#asurfacetransactionstats_getpreviousreleasefencefd)。拿到了有效 fd 仍要等信号或把依赖传给下一次 GPU 提交。

当独立渲染进程（如 `gpu-host`）不是直接把缓冲提交给 [`SurfaceView`](https://developer.android.com/reference/android/view/SurfaceView)，而是需要把 Vulkan Swapchain 的离屏画面交给另一侧消费者（例如经由跨进程套接字转发给宿主机 [`ASurfaceTransaction`](https://developer.android.com/ndk/reference/group/native-activity)）时，Android 提供的标准桥梁是 **[`AImageReader`](https://developer.android.com/ndk/reference/group/media)**。它在进程内创建一个消费者侧 [`BufferQueue`](https://source.android.com/docs/core/graphics/arch-bq-gralloc)，暴露出对应的 `ANativeWindow` 作为 [`VK_KHR_android_surface`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_android_surface.html) 渲染目标；每画完一帧，消费线程调用 `AImageReader_acquireNextImageAsync()` 异步拿到 `(AImage*, acquire_fence)` 与底层 `AHardwareBuffer`，用完后调用 `AImage_deleteAsync(image, release_fence)` 带栅栏归还（注意 [`AHardwareBuffer_getId()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/nativewindow/include/android/hardware_buffer.h#620) 仅 Android 12+ 可用，Android 11 需借助 `AImageReader_setBufferRemovedListener` 维护自管 ID）。

走这条路时，**系统 [`/system/lib64/libvulkan.so`](https://source.android.com/docs/core/graphics/implement-vulkan) 在连接 `ANativeWindow` 时使用的是 [`NATIVE_WINDOW_API_EGL`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/gui/BufferQueueProducer.cpp#1144) 标识**，可能导致 [`vkQueuePresentKHR()`](https://docs.vulkan.org/refpages/latest/refpages/source/vkQueuePresentKHR.html) 内部调用 [`BufferQueueProducer::queueBuffer()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/gui/BufferQueueProducer.cpp#74) 时，同步阻塞在 [`Fence::waitForever("Throttling EGL Production")`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/libs/gui/BufferQueueProducer.cpp#756) 上。如果渲染提交和 `vkQueuePresentKHR()` 共用同一把 [`VkQueue`](https://docs.vulkan.org/spec/latest/chapters/synchronization.html) 锁，整个 GPU 命令提交线程都会被直接卡住。如果同一队列族还有空余队列，可以申请**第二条专用 `VkQueue` 只跑 `vkQueuePresentKHR()`**，免得渲染提交也跟着等。

不过，顺着新版 [DisplayOut](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/display_out.hpp#L3-L18) 找过去，可能一条 `acquireNextImageAsync` 的日志都看不到。看它给渲染库[注册的回调](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/display_out.hpp#L82-L94)和[开关的默认值](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/display_out.hpp#L217-L225)，两条路在这里分开了。

```cpp
sink.present = presents_ring() ? &DisplayOut::present_ahb_trampoline : nullptr;
```

默认打开。渲染库轮着画自己那几块缓冲，画完就把 `AHardwareBuffer` 和 fence 交给 [present_ahb](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/display_out.hpp#L647-L669)。PanVK 还会把它们排进 FIFO，让工作线程等 fence。设了 `IDROID_PRESENT_RING=0` 才会选前面讲的 [ImageReader 路径](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/display_out.hpp#L681-L705)。两条路都要等显示端归还缓冲，省掉中间一道队列，没省掉这次交接。

---

### 4.3 HWC 硬件叠加 vs. GPU 合成、色彩矩阵驱动缺陷与 1 像素圆角回退机制

当 `SurfaceFlinger` 在每个 [`VSYNC-sf`](https://source.android.com/docs/core/graphics/implement-vsync) 周期收齐全机所有可见窗口的 [`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer) 与几何属性后，它必须通过 **[HWC](https://source.android.com/docs/core/graphics/implement-hwc)（Hardware Composer HAL，HWC2 / [AIDL](https://source.android.com/docs/core/architecture/aidl) Composer）** 与芯片显示控制器做一次两阶段协商：**`validateDisplay()`** 与 **`presentDisplay()`**。

为什么不一律交给 GPU 合成？因为现代手机 SoC 的显示控制器（DPU）自带 4 到 8 个独立的硬件叠加通道（Overlay Plane）。在 `validateDisplay()` 阶段，`SurfaceFlinger` 把当前屏幕上的状态栏、导航条、主画面、硬件光标等所有图层清单递给 HWC；HWC 评估哪些图层可以直接绑进 DPU 硬件通道，在往 OLED 面板逐行发信号的瞬间实时按 Z 轴顺序混合输出——这些图层被标为 **`DEVICE`（HWC 硬件合成）**，全程不动用 GPU，也不需要把合成结果额外回写一遍内存，功耗最低。

但 DPU 硬件通道的算力很死板：如果图层数量超出硬件通道上限、或者某个图层要求高斯模糊、非 90 度任意旋转、复杂裁剪或圆角蒙版，HWC 可能会在 `validateDisplay()` 里把这些搞不定的图层改标为 **`CLIENT`（客户端 GPU 合成）**。`SurfaceFlinger` 收到回复后，先调用自带的 GPU 合成引擎（**RenderEngine**，基于 Skia + Vulkan/GLES）把所有 `CLIENT` 图层画到一块统一的临时帧缓冲里，再在 `presentDisplay()` 阶段把这块合好的帧缓冲连同其余 `DEVICE` 图层一起交给 DPU 扫出。

把这套 `validateDisplay()` 协商规则攥在手里，就能立刻看懂真实 Android 旗舰机上一个很隐蔽的硬件色彩坑。当上层需要给主显示图层施加一块 3×3 线性 RGB 色彩变换矩阵（用来还原 [Night Shift](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java#L145-L165) 护眼暖色与 True Tone 环境色温补偿）时，Android 框架里存在隐藏接口 [`SurfaceControl.Transaction.setColorTransform(sc, columns, translation)`](https://developer.android.com/reference/android/view/SurfaceControl)——SurfaceFlinger 按**列主序（Column-Major）** 读取这 9 个浮点权重，在线性光 RGB 空间里对每个像素做矩阵乘法。按 HWC 规范，如果某个图层带着非单位色彩矩阵且被标为 `DEVICE` 硬件直出，DPU 必须在自己的色彩校正管线里老老实实应用这块矩阵。

这里有个很直观的例子。开了 Night Shift，截屏看着偏黄，盯着手机却没变化。[ColorTransform.java 的注释](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java#L145-L158) 记的是 SM8850 上的现象。截屏由 SurfaceFlinger 合成，这块屏幕上的硬件合成器则接了矩阵，没把它用上。

以前的办法是给图层[加个 1 像素的圆角](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/view/SurfaceControl.java#3387)，让这台设备把图层交回 GPU 合成。现在得先问一句，[gpu-host 画这一帧时](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp#L5158-L5188)有没有把颜色调过了？如果已经调过，再让 SurfaceFlinger 乘同一个矩阵，颜色会偏两次。

比如一张照片停着没动，上一帧已经把蓝色乘了 0.8，我又把滑块拉到了 0.6。[ColorTransformState](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransformState.java#L8-L20) 等了 50 ms 还没等到新帧，就让 SurfaceFlinger 给蓝色补乘 `0.6 / 0.8 = 0.75`。换成可逆的三通道矩阵，算的就是 `M_target × inverse(M_baked)`。等带着 0.6 的新帧到了，[提交缓冲的同一笔事务](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java#L65-L108)里就把附加变换撤掉，圆角也设回 0。这样硬件合成器还有机会直接接手。

除此之外，这套 `SurfaceControl` 与窗口管理架构还支撑了移动端的沉浸全屏、外接大屏与画中画拓扑：
- **沉浸式窗口、刘海与视觉上下文**：现代 Android 全面屏靠 [`Window.setDecorFitsSystemWindows(false)`](https://developer.android.com/reference/android/view/Window) + [`WindowInsetsController`](https://developer.android.com/reference/android/view/WindowInsetsController)（`BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`）隐藏系统栏；注意一旦进入沉浸态，`getInsets(navigationBars())` 会返回 `0`，想获知底部/侧边手势条真实占位必须查 `getInsetsIgnoringVisibility()` 与 `mandatorySystemGestures()`；屏幕打孔坐标由 `DisplayCutout.getCutoutPath()`（API 31+）给出，查询特定屏幕最大窗口尺寸（API 30+）必须通过绑定目标 [`Display`](https://developer.android.com/reference/android/view/Display) 的视觉 `WindowContext`（`createDisplayContext(d).createWindowContext(TYPE_APPLICATION, null)`）而非 `ApplicationContext`，同时给窗口设上 `FLAG_ALT_FOCUSABLE_IM` 可阻止系统软键盘抢走外接物理键盘按键；识别当前系统导航模式（三键 vs. 手势）需通过 Activity `Resources`（而非不受 RRO 运行时资源覆盖影响的 `Resources.getSystem()`）查 `config_navBarInteractionMode`。
- **外接显示、PiP 与屏幕固定（Lock Task Mode）**：通过 [`DisplayManager`](https://developer.android.com/reference/android/hardware/display/DisplayManager) 监听 HDMI / USB-C DP-Alt 外接显示器热插拔，在副屏上创建 **[`Presentation`](https://developer.android.com/reference/android/app/Presentation)** 窗口即可输出独立桌面；通过 **[`PictureInPictureParams`](https://developer.android.com/reference/android/app/PictureInPictureParams)（PiP 画中画）**（宽高比硬性限制在 `[1:2.39, 2.39:1]`，API 31+ 支持 `setAutoEnterEnabled`，多窗口分屏下需监听 API 29+ `onTopResumedActivityChanged`）可将独立 `:watch` 进程缩小为悬浮小窗；而系统级屏幕固定模式（`startLockTask()` / `stopLockTask()`）会在 WMS 层拦截 Home、多任务和下拉栏，同时阻止拉起独立 `taskAffinity` 的新 Activity，直到显式退出固定态。

---

### 4.4 Android Vulkan 驱动生态：系统 Loader、三大 GPU 硬伤与无 root 换驱全链路

要在 Android GPU 上高效承接现代图形 API（特别是把苹果 [Metal](https://developer.apple.com/documentation/metal) 指令实时翻译成 Vulkan 管线），底层的图形引擎只能选择 **Vulkan**。与 OpenGL ES 把大量隐式状态校验、驱动内秘密同步、运行时着色器重编译和全局上下文锁全藏在驱动黑盒里不同，Vulkan 把显式命令缓冲录制（[`VkCommandBuffer`](https://docs.vulkan.org/spec/latest/chapters/cmdbuffers.html)）、预编译管线对象（[`VkPipeline`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L1293-L1301)）、精确的显存分配与图像布局屏障（[`VkImageMemoryBarrier`](https://docs.vulkan.org/spec/latest/chapters/synchronization.html)）以及多线程并发录制全部透明交给应用层，CPU 驱动开销极低，且与 Metal 的显式命令编码模型在架构上高度同构。

但在真实 Android 手机上把 Vulkan 用深用稳，必须彻底吃透三层桌面 Linux 根本不会遇到的底层真相。

第一层是 **Android 系统 Vulkan Loader（[`/system/lib64/libvulkan.so`](https://source.android.com/docs/core/graphics/implement-vulkan)）的不可替代性**。在桌面 Linux 上，开源或闭源驱动 ICD 自己直接实现 [`VK_KHR_swapchain`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_swapchain.html) 扩展与 X11/Wayland 交互；但在 Android 上，底层芯片厂商写在 `/vendor/lib64/hw/vulkan.*.so` 里的驱动 **根本不实现 `VK_KHR_swapchain`，也根本不直接跟 [`ANativeWindow`](https://developer.android.com/ndk/reference/group/native-activity) 或 `SurfaceFlinger` 说话！** 整个 Android 的 Swapchain 状态机（对接 `ANativeWindow` 借还 [`GraphicBuffer`](https://source.android.com/docs/core/graphics/arch-bq-gralloc)、传递 Acquire/Release Sync [Fence](https://source.android.com/docs/core/graphics/sync)）**全部写在系统自带的 `/system/lib64/libvulkan.so` Loader 里面**！系统 Loader 把标准 `VK_KHR_swapchain` 调用翻译成 Android 私有驱动扩展 **`VK_ANDROID_native_buffer`**（核心接口包括 [`vkGetSwapchainGrallocUsage2ANDROID`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/vulkan/libvulkan/driver.cpp#1480) 询问 [`gralloc`](https://source.android.com/docs/core/graphics/arch-bq-gralloc) 分配标志、`vkAcquireImageANDROID` 绑定入场 Fence、以及 `vkQueueSignalReleaseImageANDROID` 导出出场 Fence）后再转发给底层厂商 ICD。这意味着哪怕你要在用户态替换掉整个厂商 Vulkan 驱动，也**必须保留系统自带的 `libvulkan.so` Loader 做最外层呈现外壳**，绝不能抛开它裸调 ICD！

第二层是 **Android 全阵营移动 GPU 驱动的真实碎片化、硬件怪癖与内核观测**。即便各家旗舰机都在参数表里宣称“支持 Vulkan 1.3/1.4”，真正把高端着色器翻译器跑上去时，五大阵营各自暴露出截然不同的底线短板：
- **Qualcomm Adreno（高通骁龙，配合内核 `/dev/kgsl-3d0` KGSL 驱动）**：最新一代旗舰（如 Adreno 840）的官方闭源驱动功能较完整，且 KGSL 通过 `/sys/class/kgsl/kgsl-3d0/gpubusy`（两个空格分隔整数 `busy_us total_us`）向非特权进程暴露实时 GPU 利用率；但大量存量中高端机型（例如骁龙 8 Gen 2 的 **Adreno 740**）的高通官方驱动缺少 **[`shaderInt64`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L238-L246)** 或部分反馈循环扩展，直接掉在现代 Metal 翻译器的硬性底线之下。
- **ARM Mali（联发科天玑 / 部分 Exynos / Tensor，配合内核 `/dev/mali0` `kbase` 驱动）**：现代 Mali 采用 **CSF（Command Stream Frontend）** 架构（驱动内部会自起 `mali-event-handler` 线程），不同世代驱动短板各异——普遍缺失 [`VK_EXT_robustness2::nullDescriptor`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L17943-L17951)、[`logicOp`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3380-L3388) 或 **[`dualSrcBlend`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3379-L3387)**（缺失后者时哪怕混合公式未启用双源，创建 `VkPipeline` 也会直接失败导致合成器崩循环）；在图像压缩上，ARM Mali 同时拥有 **[AFBC](https://docs.kernel.org/6.12/gpu/afbc.html) 帧缓冲压缩** 与 **Transaction Elimination（CRC 瓦片比对跳过未变瓦片写回）**，可用 [`VK_EXT_image_compression_control`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L18688-L18696) 精准关闭有问题的 AFBC 而保留省带宽的 CRC；在宿主机内存零拷贝上，虽然 Mali 拒绝常规 `TILING_LINEAR` 采样图像，却允许通过 [`VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L2060-L2068) + `DRM_FORMAT_MOD_LINEAR` 直接就地映射；在 Mali r54p3 驱动上还存在两处经典陷阱——每个 `VkCommandPool` 的动态渲染缓存会为视图泄漏 2 个 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) 映射，若不带 [`VK_COMMAND_POOL_RESET_RELEASE_RESOURCES_BIT`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3147-L3155) 重置很快会撞爆 Linux **`vm.max_map_count`（约 65,530）**，且同一 [`VkRenderPass`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L738-L746) 对象跨线程同时 begin/end 存在未同步的内部写竞态；另外 Mali 上开启 [`shaderZeroInitializeWorkgroupMemory`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2596-L2604) 性能极差，而老款 Mali-G78 r38p0 则实际能跑 `shaderInt64` 却没在特性位里声明。
- **Imagination PowerVR（如 Pixel 10/11 系列）**：缺失 [`shaderOutputViewportIndex`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2579-L2587)；不支持对 `BGRA8Unorm` 直接执行 Compute Storage Image 写入（需建 `RGBA8Unorm` 视图手动交换 R/B）；D 系列 [`shaderTileImageReadFromHelperInvocation == false`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L19436-L19444) 导致 2×2 Quad 边缘 Helper Lane 读出脏值染花三角形轮廓；缓冲后备纹理即使行距一致也会被驱动额外拷进 Optimal 图像；且部分驱动版本（如 `26.1@6967606`）在次级命令缓冲继承动态渲染时会在 `RGXKickTA` 崩溃、对多重采样 `OpColorAttachmentReadEXT` 直接中止。
- **Samsung Xclipse（AMD RDNA 移动版，Exynos 1580/2400e）**：缺少 [`VK_EXT_external_memory_host`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_external_memory_host.html)，且把标为 `HOST_CACHED` 的 Vulkan 内存实际按 **`VM_IO | VM_PFNMAP`** 映射进 CPU（CPU 读带宽跌至 ~1.2 GB/s，比正常缓存 RAM 的 ~25 GB/s 慢 20 倍！），同时启动时急切预编译全部计算管线会瞬间冲爆 RSS 招来 [`lmkd`](https://source.android.com/docs/core/perf/lmkd) 强杀。
- **Huawei HiSilicon Maleoon 920（麒麟 T92）**：同样能跑却未声明 `shaderInt64`，驱动拒绝 `OpCapability *ArrayDynamicIndexing`，且对 `NoPerspective` [`InterpolateAtOffset`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L240-L248) 会误编译崩溃，必须依靠 [第一篇](/posts/2026/cpu-and-kernel/) 第 5.2 节的 [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html) 运行时重写器逐项改写。

第三层是 **无 root 换驱（Mesa Turnip / PanVK）的真实深水陷阱与 Vulkan 管线编译/缓存生命周期**。开源社区 **Mesa** 为 Adreno 和 Mali 编写了直接对接 `/dev/kgsl-3d0` 和 `/dev/mali0` 的用户态驱动 **Turnip（`libvulkan_freedreno.so`）** 与 **PanVK（`libvulkan_panfrost.so`）**。结合第二章 2.2 节的 [`linker64`](https://source.android.com/docs/core/architecture/partitions/linker-namespace) 命名空间 Hook 链路（`libidroid_vulkan.so` 垫片先查 `libui.so` 拿到 `GraphicBufferMapper::getPixelFormatModifier()` 并通过 [`MESA_ANDROID_GRALLOC_MODIFIER_FN`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_shim.c#L123-L131) 传给 Mesa，再经 [`libadrenotools`](https://github.com/bylaws/libadrenotools) 把系统 `libvulkan.so` 的 ICD 重定向到 Turnip/PanVK，串联 [`vulkan_adapt.c`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c) 做 1.1/1.2→1.3 转译并隐藏缺陷扩展），工程落地时还必须绕过五处 Mesa 在 Android 上的真实深坑：第一，Mesa 构建开关 **`-Dandroid-strict=true`** 会按 `platform-sdk-version` 隐藏较新的 KHR 扩展（例如在 API 33 上藏掉 [`VK_KHR_maintenance8`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L13608-L13616) 后，动态纹理偏移会被展开成 256 路分支，让 Mesa NIR 的 `nir_opt_peephole_select` 优化器卡死 5 分钟、吃掉 800 MB 内存）；第二，高通芯片上 Turnip 与 SurfaceFlinger 里的官方驱动必须对 UBWC 标志位 **`TPL1_DBG_ECO_CNTL1.TP_UBWC_FLAG_HINT`** 保持一致，否则 SurfaceFlinger 合成 Turnip 画出的 UBWC [`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer) 会布满菱形黑点（默认需设 `TU_DEBUG=noubwc` 兜底）；第三，老款 Linux 5.15 厂商内核的 KGSL 缺少 `IOCTL_KGSL_READ_CALIBRATED_TIMESTAMPS`，导致 Turnip 下缺失 [`VK_EXT_calibrated_timestamps`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L16261-L16269)；第四，PanVK 跑在 `mali_kbase` 上时，若带 `COMPOSER_OVERLAY` 标志分配缓冲，联发科 SurfaceFlinger 会显示黑屏（必须改用线性 `CPU_READ_OFTEN` 的 [`AImageReader`](https://developer.android.com/ndk/reference/group/media) 缓冲并在发布前等完 Acquire Fence，同时需配 `PAN_I_WANT_A_BROKEN_VULKAN_DRIVER=1`、`MESA_SHADER_CACHE_DIR`、`MESA_VK_ENABLE_SUBMIT_THREAD=1` 并受 Mali CSF `CS_FEATURES` 计分板槽位上限约束，例如 Zircon 只有 8 槽而非 16 槽）；第五，在 **Vulkan 管线编译与持久化缓存** 上，由于许多移动 GPU（如 Mali-G720）缺少 [`VK_EXT_graphics_pipeline_library`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L18438-L18446)、[`VK_EXT_shader_object`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L21359-L21367)、[`VK_KHR_pipeline_binary`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L12560-L12568) 等快速链接扩展，每一次管线创建都必须走完“AIR→SPIR-V + 驱动编译为硬件 ISA”两阶段，极易引发卡顿——因此必须把编译产物持久化进 **[`VkPipelineCache`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L1383-L1391)**（其 32 字节二进制头包含 [`vendorID`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2225-L2233)/[`deviceID`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3283-L3291)/[`pipelineCacheUUID`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3284-L3292)，跨 App 更新可复用、跨 Android [OTA](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/ota.go) 驱动升级自动失效），冷启动时节流写盘防写放大、收到 [`SIGTERM`](https://man7.org/linux/man-pages/man7/signal.7.html) 时先静止刷盘再退出防被 [`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 截断，对非首屏计算管线延迟到首次使用再编译防爆内存，且因 Android 厂商驱动的着色器编译器运行在 App 进程内部一旦踩 bug 就会直接发 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html) 崩掉整个渲染进程，必须用信号保护把 [`vkCreateGraphicsPipelines`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L1370-L1378) 隔离起来、将崩溃安全转成编译失败返回！

---

### 4.5 硬件视频编解码（`MediaCodec` / Codec2）与 YUV 精密色域转换

除了 3D 渲染，视频播放、屏幕镜像（AirPlay）和无线投屏（CarPlay）涉及每秒几十帧的 1080p/4K H.264/HEVC/VP9/AV1 压缩与解压。如果用 ARM64 CPU 软编软解，芯片会在几秒内撞上热降频墙并瞬间掉帧。Android 通过 **[`MediaCodec`](https://developer.android.com/reference/android/media/MediaCodec)** 向上层暴露 SoC 内置的专用硬件视频引擎（VPU），现代 Android 10+ 底层已从老旧的 OpenMAX（OMX）全面迁移至更注重零拷贝与隔离的 **Codec2（[`CCodec`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#1150)）HAL**（同样借助 Binder + [DMA-BUF](https://docs.kernel.org/6.12/driver-api/dma-buf.html) `GraphicBlock` 传递视频帧）。

`MediaCodec` 在交互上是一套严格的双队列异步状态机：选型阶段通过 **[`MediaCodecList`](https://developer.android.com/reference/android/media/MediaCodecList)** 过滤 [`isHardwareAccelerated()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L256-L264)、排除 `isSoftwareOnly()` 与 `isAlias()` 锁定真实 VPU 硬件编码/解码器；运行期间应用从输入缓冲队列取出空槽位（[`dequeueInputBuffer`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#3434)），填入带 [`BUFFER_FLAG_CODEC_CONFIG`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#285) 的 Annex B `csd-0`/`csd-1` 参数集或压缩码流 NAL 单元（解码时），或者在 **[`CONFIGURE_FLAG_ENCODE`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#2790)** 硬件编码模式下按厂商要求的 [`KEY_STRIDE`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/codec2/sfplugin/CCodec.cpp#1744)/[`KEY_SLICE_HEIGHT`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/codec2/sfplugin/CCodec.cpp#1750) 对齐上传 NV12/P010 原始帧（或经 [`COLOR_FormatSurface`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/codec2/sfplugin/CCodec.cpp#1711) 零拷贝送入，配合 [`BITRATE_MODE_CBR`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoEncoderLink.java#L119-L139)、[`PARAMETER_KEY_REQUEST_SYNC_FRAME`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoEncoderLink.java#L262-L286) 动态插关键帧与实时调码率），再经 [`dequeueOutputBuffer`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#3449) 取出成品并用 [`releaseOutputBuffer`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libstagefright/MediaCodec.cpp#3493) 归还硬件槽位。

实战中 `MediaCodec` 有三条直接决定视频流畅与不死锁的底层硬契约。第一是 **B 帧解码缓冲重排死锁与 API 31+ 厂商低延迟参数**：硬件 H.264/HEVC 解码器默认会在内部参考帧池（DPB）里攒上好几帧，以便严格按**显示顺序（PTS）** 吐出带 B 帧的视频；如果上游客户端（例如单帧往返驱动的 [`AVPlayer`](https://developer.apple.com/documentation/avfoundation/avplayer) 或动态壁纸解码）必须拿到第 $N$ 帧的输出才肯喂第 $N+1$ 帧，就会和 DPB 彼此死等卡死！除了标准 [`KEY_LOW_LATENCY`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L271-L279)，Android 12（API 31）新增了 [`getSupportedVendorParameters()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L333-L341) 探测厂商扩展参数——例如高通的 **`vendor.qti-ext-dec-picture-order.enable = 1`**（强制按解码序立吐）和三星的 **`vendor.sec-dec-output.display-delay.value = 0`**，一举解开 B 帧延迟与重排死锁。第二是 **硬件实例抢占（[`ERROR_RECLAIMED`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L306-L314)）**：手机 VPU 硬解路数有限，当后台或前台其他 App 打开视频/相机时，`MediaResourceManager` 会强行收回你的硬件实例并抛出 `MediaCodec.CodecException.ERROR_RECLAIMED`，调用方必须能捕获该异常并在前台重建解码器。第三是 **可见裁剪矩形（[`Image.getCropRect()`](https://developer.android.com/reference/android/media/Image)）**：硬解出来的 `Image` 宽高往往按 16×16 宏块向上对齐，真实有效画面边界必须以 `Image.getCropRect()`（及 [`MediaFormat`](https://developer.android.com/reference/android/media/MediaFormat) 的 `crop-left/top/right/bottom`）为准。

输出端有两条截然不同的数据路径：若是直接播放到屏幕，可以给 `MediaCodec` 绑定一个目标 [`Surface`](https://developer.android.com/reference/android/view/Surface)（即 [`ANativeWindow`](https://developer.android.com/ndk/reference/group/native-activity)），调用 `releaseOutputBuffer(index, true)` 让 VPU 解码出的 DMA-BUF 直接零拷贝送进屏幕图层；但如果消费方需要把解码出来的 YUV 图像精准塞进另一套系统的软件/显存缓冲区（比如满足 iOS [`CoreVideo`](https://developer.apple.com/documentation/corevideo) 要求的 `420v` 8-bit 或 `x420` 10-bit 有限色域布局），则不绑定 `Surface`，而是通过 [`getOutputImage()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L515-L523) 按 [`getCropRect()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/VideoDecoderLink.java#L538-L546) 取出 Y、U、V 三个 [`DirectByteBuffer`](https://developer.android.com/training/articles/perf-jni) 平面，交由 [JNI](https://developer.android.com/training/articles/perf-jni) 原生代码用 ARM64 [NEON](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L886-L898) 向量指令原地完成行裁剪和精确的整数色域映射：

对于 8-bit Full-Range `[0, 255]` 到 Limited-Range（视频标准 BT.709/BT.601 规定亮度 Y 位于 `[16, 235]`、跨度 `span = 219`，色度 UV 位于 `[16, 240]`、跨度 `span = 224`），为避免浮点舍入偏差，整数四舍五入映射公式为：
$$\text{out}_8 = 16 + \left\lfloor \frac{\text{in}_8 \times \text{span} + 127}{255} \right\rfloor$$
对于 10-bit HDR（[`P010`](https://developer.android.com/reference/android/graphics/ImageFormat) / `x420` 将 10-bit 有效位左对齐存放在 16-bit 无符号整数的高 10 位，即左移 6 位），标准有限色域范围对应亮度 `[64, 940]` 与色度 `[64, 960]`，同样只需纯整数乘法与位移即可在 NEON 寄存器里批量高精度换算完毕。

---

## 第五章：音频、触觉、输入外设与传感器子系统

画面点亮并流畅跑到 120 FPS 之后，把一部手机变成完整交互终端的剩下四条感官通道——声音、触觉震动、全品类输入外设以及姿态/环境光传感器——在 Android 上各自有着独立的服务边界与真实的底层硬件坑点。

### 5.1 `AudioTrack` / `AudioRecord` / `AudioFlinger` 无锁共享内存环与 `FastMixer`

和图形一样，普通 App 绝对碰不到 Linux ALSA 设备节点 `/dev/snd/pcmC*`，所有播放与录音都经由 **[`AudioTrack`](https://developer.android.com/reference/android/media/AudioTrack)** 和 **[`AudioRecord`](https://developer.android.com/reference/android/media/AudioRecord)** 对接系统原生守护进程 **[`audioserver`](https://source.android.com/docs/core/audio)** 里的 **[`AudioFlinger`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/services/audioflinger/AudioFlinger.cpp)**。

先做一次延迟与吞吐核算：标准立体声 48 kHz 16-bit/Float32 实时 PCM 音频，为了把操作反馈延迟压在 20 毫秒以内，每 5 到 10 毫秒就需要向音频服务投喂一包几百到几千字节的采样数据。如果每 10 毫秒都走一次 Binder 事务拷数据、切进程、醒线程，不仅 CPU 唤醒频繁耗电，一次后台 GC 或 Binder 线程池拥塞就会立刻造成声卡缓冲区欠载（Underrun），耳朵里瞬间听见刺耳的“咔哒”爆音！

以普通流式 PCM 播放为例。建音轨、设置音量、启停和切路由走 Binder，连续的采样则借共享内存传递。[`audio_track_cblk_t`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#65) 里记着进度。下面把控制块与采样区画在一起表示关系，具体布局取决于音轨模式。

```text
AudioTrack (App) <-> AudioFlinger (audioserver) 共享内存环布局:
┌─────────────────────────────────────────────────────────────────────────┐
│ audio_track_cblk_t (跨进程共享控制块):                                   │
│   mRear   生产者发布的位置（播放时由 App 推进）                          │
│   mFront  消费者已读到的位置（播放时由服务端推进）                       │
│   mFutex  (慢路径等待字: 仅在环彻底满/空时才触发共享 futex 休眠唤醒!)      │
├─────────────────────────────────────────────────────────────────────────┤
│ PCM 循环样本区 (例如 48 kHz 双声道 Float32 / Int16，总容量通常 20–80 ms)  │
└─────────────────────────────────────────────────────────────────────────┘
```

写一批 PCM 前，客户端用 acquire 读 [`mFront`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#786)，跟自己的 [`mRear`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#466) 算出空位，拷好后再用 release 发布新的 `mRear`。[取缓冲](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#212) 和 [还缓冲](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#389) 里能看到这对操作。录音时生产者和消费者反过来。环满了仍可能通过 [`mFutex`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#66) 等待，不能保证全程没有系统调用。普通音轨可在常规混音线程里做重采样和音效处理。[`PERFORMANCE_MODE_LOW_LATENCY`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/AudioLink.java#L486-L495) 只是申请低延迟，能否分到 [FastMixer](https://source.android.com/docs/core/audio/latency/design) 的快速音轨还得看输出设备、格式和可用槽位。

拿播放举例。空着 6 帧，现在要写 5 帧，`obtainBuffer()` 却只给了 2 帧。另 3 帧去哪儿了？对照 [AudioTrackShared.cpp 计算连续长度的地方](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#252)，把容量和环的物理长度都设成 8 帧，暂时不考虑计数器溢出。

```cpp
constexpr unsigned capacity = 8;
unsigned front = 4, rear = 6, requested = 5;
unsigned available = capacity - (rear - front);
unsigned start = rear & (capacity - 1);
unsigned first = std::min({requested, available, capacity - start});
```

`rear` 指向 6，往后只能写第 6、7 两格。把这两帧交回去，`rear` 推到 8，下一次从 `8 & 7 = 0` 开始写剩下的三帧。这里能用按位与，是因为 8 恰好是 2 的幂。源码里绕回用 `mFrameCountP2`，计算可用帧数时还得看实际缓冲区大小。

此外，在跨系统嵌套与手机实际日常交互场景里，还有五项直接影响音频、麦克风与触觉同步的实战机制。第一，**音频焦点仲裁（`AudioFocus`）与音量路由**：Android 通过 [`AudioFocusRequest`](https://developer.android.com/reference/android/media/AudioFocusRequest) 协调多应用互斥发声（处理 [`AUDIOFOCUS_GAIN`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/AudioLink.java#L122-L130)、`LOSS_TRANSIENT`、`CAN_DUCK` 及来电时的延迟焦点 `REQUEST_DELAYED`）；音量是两级串联缩放的（上游衰减后的 PCM 到 `AudioFlinger` 后再乘 Android 按外设类型独立记忆的 `STREAM_MUSIC` 音量），Android 14+ 还支持 `MediaRouter2.showSystemOutputSwitcher()` 唤起系统路由面板。第二，**`AudioTrack.getTimestamp()` 精确 HAL 延迟与 `FastMixer` 约束**：调用 `AudioTrack.getTimestamp(AudioTimestamp)` 可从 Audio HAL 拿到 [DAC](https://source.android.com/docs/security/app-sandbox) 硬件已播放帧位置与单调时间戳，借此算出从软件写环到扬声器出声的真实硬件延迟（用来把触觉马达敲击和屏幕声音严密对齐！）；同时注意 `FastMixer` 音轨锁死在混音器固定采样率，不支持 [`setPlaybackRate()`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrack.cpp#1272) 变速或系统空间音频/杜比音效（且 API 31+ 可用 [`setStartThresholdInFrames()`](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/libaudioclient/AudioTrackShared.cpp#98) 压低起播缓冲）。第三，**`AudioTrack.getRoutedDevice()`** 可实时确认当前音轨物理流向扬声器、USB-C 还是指定 MAC 的蓝牙 [A2DP](https://source.android.com/docs/core/connect/bluetooth) 设备。第四，**高频短促音频引发的 `AudioTrack.stop()/start()` 抖动与 OEM 调度器重置陷阱**：当用户在界面上连续打字、点按按钮或触发一连串短促提示音时，相邻两段有效 PCM 之间往往只隔着几十到两三百毫秒的静音间隙。如果音频桥接线程一见音频尾段排空就立刻调 `AudioTrack.stop()`，下一百毫秒声音一来再立刻 `AudioTrack.start()`，在多款 Android 厂商定制 ROM 上，反复启停低延迟 `AudioTrack` 会频繁触发音频服务和厂商内核调度钩子（例如 `reScheduleCpu()` 重算 CPU 集群与音频线程亲和性），直接造成几十毫秒的调度停顿和破音；可如果为了躲避启停干脆永远不调 `stop()`，真正静音时又会一直拖着 `AudioFlinger` 和 `FastMixer` 空转耗电。最稳妥的工程策略是引入**自适应静音保持窗口（Silence-Hold Policy）**：当真实音频排空后不立刻停止音轨，而是以很小的步长（每次写 10 ms 静音、且保证排在播放指针前面的静音余量不超过 20 ms，这样新声音一来几乎零延迟就能顶上去）维持一个短保持窗口——初始窗口为 100 ms，如果窗内或刚停轨 2000 ms 内又有新声音到来，就把下次保持窗口指数翻倍（最高封顶 400 ms）以平稳跨过连续按键突发，待连续稳定播放满 5000 ms 后再逐档衰减回 100 ms；只有真正跨过静音保持窗口仍无新样本时，才干净地调用 `stop()` 释放声卡通道。第五，**麦克风采集与回声消除（`AudioRecord` + [`AcousticEchoCanceler`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MicLink.java#L199-L207)）**：录音侧选用 `MediaRecorder.AudioSource.VOICE_RECOGNITION` 可避开通话通路里激进的自动增益与音色染色，配合 [`READ_NON_BLOCKING`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MicLink.java#L273-L281) 读取，并通过 `AcousticEchoCanceler.create(recorder.getAudioSessionId())` 将硬件回声消除绑定到同一音频会话，消掉扬声器外放漏入麦克风的啸叫。

---

### 5.2 触觉马达的物理差异（ERM vs. LRA）与厂商碎片化（OPPO / RichTap）

手机里的“震动”在物理构造上分成响应速度相差很大的两代器件：
- 老旧或入门机型使用的 **[ERM](https://developer.android.com/develop/ui/views/haptics)（偏心转子马达）**，本质是一颗转轴上挂着不对称铁块的直流小电机。通电后要靠电枢把重锤从静止加速转起来，断电后铁块还会凭惯性继续空转几十毫秒——它的启停响应时间长达 **30–50 毫秒**，无论怎么调电压，发出的都只有拖泥带水的低频“嗡嗡”声；
- 中高端手机普遍配备的 **LRA（横向线性谐振马达，如 X 轴线性马达）**，内部是一块悬在弹簧上的电磁质量块，通入频率刚好等于其机械谐振频率（通常在 170–235 Hz 左右）的交流脉冲电流时，质量块沿水平方向往复撞击，加上反相制动脉冲，**启动与刹停时间均短于 2 毫秒**，能干脆利落地打出类似真实机械开关的清脆“哒”一声！

为了发挥 LRA 的能力，**Android 11（API 30）** 在标准 [`Vibrator`](https://developer.android.com/reference/android/os/Vibrator) SDK 里引入了 **[`VibrationEffect.Composition`](https://developer.android.com/reference/android/os/VibrationEffect)** 组合原语（例如 [`PRIMITIVE_CLICK`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/VibrationEffect.java#1039)、[`PRIMITIVE_TICK`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/VibrationEffect.java#1045)、[`PRIMITIVE_LOW_TICK`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/VibrationEffect.java#1046)、[`PRIMITIVE_THUD`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/VibrationEffect.java#1040)），允许 App 按振幅缩放系数触发硬件预设的短促波形（且下发震动时标上 [`AudioAttributes.USAGE_GAME`](https://developer.android.com/reference/android/media/AudioAttributes) / `VibrationAttributes` 可避免在系统关闭“触摸反馈”开关时被静默吞掉）。但现实中的 Android 碎片化在这里再一次露头：相当多国产安卓旗舰机虽然装了顶级 X 轴线性马达，厂商却没有把自家精细调校的几十种短促波形映射到 AOSP 标准原语上（或者标准原语手感偏软），而是各自提供了私有触觉接口——最具代表性的是 **OPPO 的线性马达系统效果接口**（`OplusFeatureConfigManager` / `LinearmotorVibrator`），以及瑞声科技（AAC）在小米、一加、vivo 等众多旗舰上预装的 **RichTap 触觉引擎**（[`HapticPlayer`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/RichTapHaptics.java#L56-L63) / [`DynamicEffect`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/RichTapHaptics.java#L55-L63) 消费 HE 1.0 JSON 波形，需注意其内部线程池 [`mExcutor`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/RichTapHaptics.java#L73-L96) 遇到未捕获异常会直接打崩进程的已知缺陷）。

更深入一层，如果上游系统（比如把 Taptic Engine 抽象成 [`Actuator`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c) 音频设备的系统）送下来的不是“点一下”的离散指令，而是一段**连续的 48 kHz 触觉音频波形流**，怎么在 Android 手机上还原出清脆手感？这就必须在中间做一道实时的信号特征切分：连续分析波形的短时能量包络和峰值峭度，把里面持续时间极短、能量陡升陡降的**瞬态敲击脉冲（Transient）** 从平滑的**持续震动（Continuous）** 里剥离出来——瞬态脉冲按当前机型能力优先路由给系统 `PRIMITIVE_TICK/CLICK`、OPPO 效果或 RichTap 硬件敲击原语，持续震动则交回标准 `Vibrator` 的振幅包络（`VibrationEffect.createWaveform`）平滑驱动。

---

### 5.3 输入管线全链路与多类外设的真实内核陷阱

用户在手机上滑一下屏幕、压一下手写笔、按一下外接键盘或掰一下游戏手柄，事件在 Android 内部要穿过一条完整的三段式原生管线，才能抵达 App 窗口：

```text
物理硬件中断 -> Linux 内核 input 子系统 -> /dev/input/event* (struct input_event 事件流)
  │
  ▼ system_server 内的 InputReader 原生线程:
    ├─ 通过 EventHub 用 inotify 监控 /dev/input 热插拔，用 epoll 监听所有已打开的输入节点
    ├─ 按 Linux 多点触控 Type B 协议 (ABS_MT_SLOT / ABS_MT_TRACKING_ID / ABS_MT_POSITION_X/Y) 拼装手指快照
    └─ 根据设备能力位图分类为触摸屏、手写笔、键盘、鼠标或游戏手柄，做屏幕旋转坐标变换
  │
  ▼ system_server 内的 InputDispatcher 原生线程:
    ├─ 向 WMS 查询当前焦点窗口和各图层触摸热区，决定把事件投给哪个目标窗口
    ├─ ★ 内置 5 秒 ANR 看门狗：把事件塞给目标窗口后开始计时，若目标 App 主线程超过 5 秒未回 ACK 确认消费，
    │    立刻触发著名的“应用无响应 (ANR)”弹窗并抓取全进程调用栈！
    └─ 经由 WMS 为每个窗口预先建好的一对 AF_UNIX SOCK_SEQPACKET 套接字 (InputChannel) 发送二进制 InputMessage
       (为什么选 SOCK_SEQPACKET 而不是 SOCK_STREAM？因为它像 UDP 一样严格保留每条输入包的完整消息边界，
        又像 TCP 一样保证有序可靠不丢包！)
  │
  ▼ 前台 App 主线程 Looper (epoll 监听 InputChannel fd) -> ViewRootImpl -> MotionEvent / KeyEvent -> 回发 Finished ACK
```

看清了 [`InputReader → InputDispatcher → InputChannel`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/inputflinger/reader/InputReader.cpp#97) 这条主干道后，再逐一盘点五类输入外设在 Android 上的精确行为边界和真实坑点：

首先是 **多点触控、无缓冲输入与全面屏边缘导航手势的正面冲突**。[`MotionEvent`](https://developer.android.com/reference/android/view/MotionEvent) 为每根同时按下的手指维护跨帧持久的 [`pointerId`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/inputflinger/dispatcher/InputDispatcher.cpp#440)，并把两次 VSync 之间高频采样（例如 240 Hz 触控报点率）的中间点打包在历史序列（[`getHistoricalX`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/GamepadExtras.java#L176-L184)/`Y`）里交给应用做平滑插值；若希望绕过 [Choreographer](https://developer.android.com/reference/android/view/Choreographer) 的 VSync 输入批处理进一步压低触控与手写笔延迟，可调用 **[`View.requestUnbufferedDispatch(event)`](https://developer.android.com/reference/android/view/View)**。但在现代全面屏手势导航模式下，从屏幕最底部上滑（回桌面/多任务）以及从左右屏幕边缘向内滑（系统返回）都会被系统导航栏抢先截走，直接截断全屏应用自己的边缘交互。Android 10+ 提供了 `View.setSystemGestureExclusionRects()` 向系统申请排除区（但系统出于防止恶意流氓软件霸屏的安全考虑，严格限制单边垂直总排除高度不超过 200 dp）；而从 **Android 14（API 34）** 起，平台推出的**预测性返回手势（`OnBackInvokedCallback` / `OnBackAnimationCallback` + `BackEvent`）** 把手指从左侧还是右侧边缘开始拖、以及实时拖动进度 `0.0 → 1.0` 直接回调给应用，使得全屏交互能够清晰区分“从左边缘滑入还原为页面返回，从右边缘滑入或按策略触发系统 Home”。

其次是 **主动手写笔（Stylus）**。Android 在 `MotionEvent` 上把各家电磁笔和主动电容笔（如三星 S Pen）统一收敛为标准工具类型 `TOOL_TYPE_STYLUS` 与橡皮擦 `TOOL_TYPE_ERASER`，无需针对特定厂商引入闭源 SDK：笔尖悬空在屏幕上方几毫米移动时触发 `ACTION_HOVER_ENTER`/[`ACTION_HOVER_MOVE`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/inputflinger/dispatcher/InputDispatcher.cpp#744)/`ACTION_HOVER_EXIT`（带悬停坐标与距离）；落笔瞬间起，每个触控点自带精确笔压 `getPressure()`、笔杆倾斜角 `AXIS_TILT`、方位角 `AXIS_ORIENTATION` 以及笔身侧键状态 `BUTTON_STYLUS_PRIMARY`。

再看外接键鼠。[`KeyEvent`](https://developer.android.com/reference/android/view/KeyEvent) 上有 [`getScanCode()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/inputflinger/dispatcher/InputDispatcher.cpp#4825) 和 [`getKeyCode()`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/inputflinger/dispatcher/InputDispatcher.cpp#6752) 两个值。前者是设备相关的扫描码，后者是 Android 键码。要送给 guest 的 USB HID Usage 还得再转一次，翻一下 [MacControls 的按键映射](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MacControls.java#L825-L848) 就能看到为什么两边不能直接画等号。像 `Alt+Tab` 这种组合键，系统如果先处理了，应用也就收不到了。

鼠标又有个挺烦人的问题。有的蓝牙折叠键盘带一小块触摸板，一接上就同时报 [`SOURCE_KEYBOARD`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/GamepadInput.java#L126-L134) 和 `SOURCE_MOUSE`。人家只打算敲几个字，屏幕上怎么凭空多了个箭头？等到真有移动、点击或滚轮事件再切换指针状态就行。需要相对位移时，看看 [PanelView 申请指针捕获的地方](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/PanelView.java#L3405-L3424)，它先请求焦点，再调 [requestPointerCapture()](https://developer.android.com/reference/android/view/View)。能收到哪些按键和滚轮轴，还取决于设备和系统上报了什么。

最后是 **游戏手柄（Game Controller）、USB 触觉音频与两条现实内核坑**。Android 通过 [`InputDevice`](https://developer.android.com/reference/android/view/InputDevice) 暴露手柄的所有摇杆与模拟扳机轴（经 [`getMotionRange()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Gamepad.java#L56-L64) 读取量程、扁平死区 `flat` 和分辨率），并从 **Android 12（API 31）** 起在同一台 `InputDevice` 上一并开放了手柄自带的独立多马达协同震动（[`getVibratorManager()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Gamepad.java#L559-L567) + [`CombinedVibration.startParallel()`](https://developer.android.com/reference/android/os/CombinedVibration)）、手柄电池电量（[`getBatteryState()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Gamepad.java#L110-L118)）、手柄内置 IMU 陀螺仪/加速度计（[`getSensorManager()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/GamepadExtras.java#L65-L82)）以及玩家编号与 RGB 灯条（[`getLightsManager()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Gamepad.java#L532-L540)）。对于有线 USB-C 连接的索尼 DualSense 手柄，它的高频精细触觉其实走的是 USB 音频流（4 声道扬声器+左右音圈触觉 PCM），需要通过 Android **USB Host API（`UsbManager.getDeviceList()`）** 枚举 `USB_CLASS_AUDIO` / AudioStreaming 子类（`0x02`）下的等时输出端点（`USB_ENDPOINT_XFER_ISOC` + `USB_DIR_OUT`，区分播放与反馈端点），并与 [`AudioManager`](https://developer.android.com/reference/android/media/AudioManager) 枚举到的 `TYPE_USB_HEADSET` / `TYPE_USB_DEVICE` 音频设备一一关联后才能准确驱动！此外，真正适配任天堂手柄时会立刻撞上两条书本上绝不会写的硬坑：
- **Nintendo Joy-Con 分裂设备合并**：左右两只 Joy-Con 在物理上是两块独立的蓝牙芯片，Android 内核会把它们分别枚举成两台独立的 `InputDevice`。上层必须按枚举顺序追踪未配对的左手柄和右手柄，把它们动态配对合并成同一个逻辑双摇杆手柄槽位，并且向外汇报电量时取左右两半中**较低**的那一边，避免单边突然没电断连；
- **`hid-nintendo` 内核驱动玩家灯卡死缺陷**：在相当一部分 Android 手机自带的 Linux 内核中，负责任天堂 Switch Pro 手柄与 Joy-Con 的内核驱动 **`hid-nintendo`** 存在同步锁与蓝牙队列死锁 bug——一旦应用调用 Android `LightsManager.openSession()` 去控制任天堂手柄的玩家 LED 指示灯（甚至只是打开再关闭会话），内核驱动会同步阻塞整个 Linux 输入子系统工作队列，导致**整台手机的屏幕触控和物理按键当场彻底卡死**！因此在识别到任天堂手柄的 Vendor/Product ID 时，必须硬编码绕过其 [`LightsManager`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/Gamepad.java#L428-L437) 玩家灯会话。

---

### 5.4 `SensorManager` / Sensor Hub 硬件批处理与色温物理换算

手机里的加速度计、陀螺仪、磁力计和光线传感器并不是直接挂在主应用处理器（AP）的 I2C 总线上让主 CPU 死循环轮询的——那样主 CPU 永远睡不了觉，电池几小时就会见底。现代手机在 SoC 内部配了一颗极低功耗的 **[Sensor Hub](https://source.android.com/docs/core/interaction/sensors/batching) 协处理器**，挂着独立的硬件 FIFO 缓存，Android 的系统服务 **`sensorservice`** 通过 [Sensor](https://developer.android.com/reference/android/hardware/Sensor) HAL（CHRE / [AIDL](https://source.android.com/docs/core/architecture/aidl) Sensors HAL）统一托管所有 App 的订阅：只要没有任何 App 注册监听，Sensor HAL 就直接给对应物理传感器断电；多个 App 同时订阅同一颗传感器时，HAL 取所有请求里的**最高采样频率**配置硬件，再分别按各自频率分频回调，并且允许 App 指定 `maxReportLatencyUs` 把多个采样攒在 Sensor Hub 硬件 FIFO 里批量一次性唤醒主 CPU 送出，大幅降低唤醒功耗。

在姿态感知上，除了三轴原始数据（[`TYPE_ACCELEROMETER`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionSensors.java#L69-L77)、[`TYPE_GYROSCOPE`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionSensors.java#L70-L78)、[`TYPE_MAGNETIC_FIELD`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionSensors.java#L71-L79) 及其未校准变体；注意 **Android 12+ 默认将传感器采样率硬限在 200 Hz**，需声明 [`HIGH_SAMPLING_RATE_SENSORS`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/sensorservice/SensorService.cpp#104) 权限才能解锁更高频采样），Android 在 Sensor Hub 固件里跑着实时卡尔曼/互补滤波融合算法，暴露出极具实战价值的 **[`TYPE_GAME_ROTATION_VECTOR`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionSensors.java#L72-L80)**：它只融合高频低漂移的陀螺仪和校准重力的加速度计，输出四元数姿态，**刻意不引入磁力计**——因为室内钢筋、桌面扬声器和手机背面磁吸壳会让地磁场发生剧烈畸变，强行用带磁力计的 [`TYPE_ROTATION_VECTOR`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionSensors.java#L73-L81) 会导致画面姿态莫名其妙地突然甩头乱飘；把 `TYPE_GAME_ROTATION_VECTOR` 与 [`TYPE_GRAVITY`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/MotionLink.java#L26-L34) 重力矢量结合起来，就能稳定输出平滑的设备运动姿态与精确的四向横竖屏朝向。将 Android 传感器数据桥接给 iOS CoreMotion 时，还必须严谨处理四重物理坐标系与时钟转换：第一，Android 报告的是**单位 $\text{m/s}^2$ 的固有加速度**（平放屏幕朝上时 $+Z$ 轴读数为 $+9.80665$），而 Apple CoreMotion 报告的是**以 $g$ 为单位的指向地心重力**，必须取反并除以 `9.80665`；第二，Android 旋转矢量世界坐标系是 **ENU（东-北-天）**，而 CoreMotion 磁北参考系是 **NWU（北-西-天）**，必须绕 $Z$ 轴做 $90^\circ$ 四元数旋转；第三，平板或折叠屏等天然横屏设备需先按 [`Display.getRotation()`](https://developer.android.com/reference/android/view/Display) 做轴重映射；第四，[`SensorEvent.timestamp`](https://developer.android.com/reference/android/hardware/SensorEvent) 采用的是跨休眠单调的 **[`CLOCK_BOOTTIME`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html)**（而非休眠暂停的 `System.nanoTime()`/[`CLOCK_MONOTONIC`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html)），必须用采样年龄差 `readTime - eventTime` 重映射基准到客体单调时钟。

而在环境光感知上，标准 Android SDK 的 **[`TYPE_LIGHT`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/AmbientLight.java#L63-L74)** 只返回一个标量光照度（单位 `lux`），完全不包含环境光光谱偏冷（蓝白日光）还是偏暖（黄昏白炽灯）的信息。但越来越多中高端安卓手机在屏幕上方装了前置多通道色温传感器，并通过厂商自定义传感器类型把实时相关色温（CCT，单位开尔文 $T$）暴露出来（例如小米设备通过 `xiaomi.sensor.front_cct_strm` 或 `xiaomi.sensor.front_cct` 暴露）。拿到色温 $T$ 和照度 $Y = \text{lux}$ 之后，怎么还原出色彩管理体系所需的标准 CIE 1931 三刺激值 $(X, Y, Z)$？物理光学给出分段精确轨迹公式：
- 当环境偏暖（$T < 4000\text{ K}$）时，按 **普朗克黑体辐射轨迹（Planckian Locus，Kang 等人的三次多项式拟合）** 由 $10^3/T$ 算出色度坐标 $(x, y)$；
- 当环境偏中性/偏冷（$T \ge 4000\text{ K}$）时，按 **CIE 标准日光轨迹（Daylight Locus）** 算出色度坐标 $x$ 与 $y = -3.000 x^2 + 2.870 x - 0.275$；
- 最后用三刺激值几何关系把色度 $(x, y)$ 与照度 $Y$ 合成完整的环境光谱向量：
  $$X = \frac{x}{y} Y, \qquad Y = \text{lux}, \qquad Z = \frac{1 - x - y}{y} Y$$
这就把一颗原本只报标量温度的安卓厂商传感器，无缝接上了专业级原彩显示（[True Tone](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java#L145-L165)）的白平衡自适应算法。

---

## 第六章：连接性、相机、定位、电池与分区存储平台服务

最后把 Android 外围平台服务的完整版图收拢闭合——网络策略路由与 [464XLAT](https://www.rfc-editor.org/rfc/rfc6877)、[Wi-Fi](https://developer.android.com/develop/connectivity/wifi/wifi-scan) 隐私门控、从 Android 12 一路演进到 Android 17 的蓝牙全协议栈、[Camera2](https://source.android.com/docs/core/camera/camera3_requests_hal) 异步管道与 [`YUV_420_888`](https://developer.android.com/reference/android/graphics/ImageFormat) 内存几何，以及定位、蜂窝、电池和[分区存储](https://developer.android.com/about/versions/11/privacy/storage)的双向桥梁。

### 6.1 `netd` 策略路由（`fwmark` + `ip rule`）、464XLAT 直连路由与 Wi-Fi 定位门控

在桌面 Linux 上，绝大多数机器只维护一张主路由表（`main`），所有进程共享同一个默认网关。手机的网络环境要复杂得多：一台手机可能同时连着蜂窝 5G、公司 [Wi-Fi](https://developer.android.com/develop/connectivity/wifi/wifi-scan) 和一条只代理部分 App 的 VPN 隧道，甚至在 Wi-Fi 没网时系统把前台流量无缝切到蜂窝网，同时后台测试请求仍绑在 Wi-Fi 上。

Android 用系统守护进程 **[`netd`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/RouteController.cpp)** 重塑了 Linux 路由与域名解析架构：它为每一个活跃网络接口分配一个独立的 [`netId`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/RouteController.cpp#662) 和一张独立的 Linux 路由表，在内核网络套接字创建与连接路径上挂载一套 **[`fwmark`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/FwmarkServer.cpp)（Firewall Mark，32 位防火墙标记）** 机制——`netd` 经由 `fwmarkd` 套接字或 eBPF/Netfilter 规则，把每个套接字对应的目标 `netId`、是否显式绑定网络、是否受 VPN 保护以及网络权限位统统编码进 32 位 `fwmark` 字段，再由 Linux 内核的策略路由数据库（**`ip rule`**）按 `fwmark` 掩码和调用者 UID 范围把数据包精准导流到对应网络的独立路由表里。同时，**Android 上根本没有传统 Linux 的 `/etc/resolv.conf`**：Bionic 的 [`getaddrinfo()`](https://man7.org/linux/man-pages/man3/getaddrinfo.3.html) 全部经由本地 Unix 域套接字 **`/dev/socket/dnsproxyd`** 向 `netd` 发送文本协议命令（`getaddrinfo`、`gethostbyname`、`resnsend`），由 `netd` 按调用者 `netId`、系统加密 **Private DNS（DNS-over-TLS / DoT，可通过 [`LinkProperties.isPrivateDnsActive()`](https://developer.android.com/reference/android/net/LinkProperties) 观测）** 和 VPN 策略（部分全流量 VPN 用 `0.0.0.0/1 + 128.0.0.0/1` 拆分路由而非单一 `0.0.0.0/0` 劫持流量）统一完成解析。

除了默认上网路由，还有两项 Android 10–17 强约束网络机制对局域网发现与无线投屏至关重要：第一是 **无外网局部 Wi-Fi（[`WifiNetworkSpecifier`](https://developer.android.com/reference/android/net/wifi/WifiNetworkSpecifier)）+ 跨进程 [`Network.bindSocket(fd)`](https://developer.android.com/reference/android/net/Network) + `MulticastLock`**：无线 CarPlay 需要手机连上车机自带的 5 GHz 无互联网 Wi-Fi 热点、同时保持手机自己的蜂窝 5G 继续上网；通过 `WifiNetworkSpecifier.Builder` 配合移除 `NET_CAPABILITY_INTERNET` 申请到的 `Network` **绝不会成为系统默认路由**（Android 14+ 还新增了 `LocalOnlyConnectionFailureListener` 汇报接入失败）。想把子进程里新建的套接字发往车机热点，必须把套接字 fd 通过 [`SCM_RIGHTS`](https://man7.org/linux/man-pages/man7/unix.7.html) 交回 Android App 调用 **`Network.bindSocket(FileDescriptor)`**（内部请 `fwmarkd` 往该套接字刻上车机 Wi-Fi 的 `netId` 标记）；同时 Android Wi-Fi 固件默认在休眠和过滤模式下丢弃组播包，局域网 mDNS/Bonjour 发现必须显式持有 **[`WifiManager.MulticastLock`](https://developer.android.com/reference/android/net/wifi/WifiManager)**。第二是 **Android 16/17 新增的 `ACCESS_LOCAL_NETWORK` 局域网运行时权限**：新版本 Android 不再允许持有普通 `INTERNET` 权限的 App 随意访问 RFC 1918 私有网段和链路本地组播，未授予 `ACCESS_LOCAL_NETWORK` 时连 [`mDNSResponder`](https://www.rfc-editor.org/rfc/rfc6762) 都会直接撞 [`EPERM`](https://man7.org/linux/man-pages/man3/errno.3.html)！

当普通 App 通过 [`ConnectivityManager.registerDefaultNetworkCallback()`](https://developer.android.com/reference/android/net/ConnectivityManager) 监听默认网络变更、并从 `LinkProperties` 里提取当前 IPv4 地址、子网掩码、默认网关和 DNS 服务器时，在当今绝大多数运营商的 4G/5G 蜂窝网上都会遇到一种经典的双栈过渡架构——**[464XLAT](https://www.rfc-editor.org/rfc/rfc6877)（RFC 6877）**。由于公网 IPv4 地址早已枯竭，运营商基站现在常常只给手机分配**纯 IPv6 地址和前缀**；为了让手机上大量只写死了 IPv4 套接字的老程序照常工作，Android 会在本机自动拉起一个守护进程 **`clatd`**，创建一个虚拟网络接口（形如 `v4-rmnet_data0`），给本机分配一个 RFC 7335 保留的本地 IPv4 地址（`192.0.0.4`），并在数据包出站时无状态地把 IPv4 包头直接翻译成 IPv6 包头（把目标 IPv4 嵌进运营商的 NAT64 前缀）发往蜂窝网卡，回包时再反向剥离翻译回 IPv4。

**注意这个架构留给上层的一处极易踩空的细节**：在 464XLAT 这条堆叠出来的虚拟 IPv4 链路上，系统路由表里的 IPv4 默认路由 `0.0.0.0/0` **没有传统意义上的 IPv4 下一跳网关路由器地址（[`RouteInfo.getGateway()`](https://developer.android.com/reference/android/net/RouteInfo) 为空或全零 `0.0.0.0`）**，而是一条直接指向 `v4-rmnet_data0` 出接口的**直连路由（Direct Route）**！如果上层网络适配代码沿用老旧以太网思维，简单判定“找不到非零 IPv4 网关就认为没通 IPv4 互联网”，那么用户在纯 IPv6 蜂窝 5G 下就会大面积断网！

同样暗藏强约束的还有 **Wi-Fi 状态与扫描接口**。在现代室内定位技术里，只要收集周围三五个 Wi-Fi 路由器的 **BSSID（物理 MAC 地址）** 和信号强度 RSSI，对照云端热力库就能把人的物理位置精确锁定在几米之内——哪怕 GPS 根本没开。因此 Android 把读取当前连接热点的 SSID/BSSID、解析原始 802.11 信息元素（API 30+ [`ScanResult.InformationElement`](https://developer.android.com/reference/android/net/wifi/ScanResult)）以及调用 `WifiManager.startScan()` / [`getScanResults()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/WifiLink.java#L714-L724) 划入了最敏感的地理定位隐私：
- 必须同时拿到**精确位置权限（[`ACCESS_FINE_LOCATION`](https://developer.android.com/develop/sensors-and-location/location/permissions)）**（仅授予模糊位置 `ACCESS_COARSE_LOCATION` 时，系统依然会隐藏真实 SSID 并返回 `<unknown ssid>` 和空扫描列表），**并且手机系统总开关里的“位置信息（Location）”必须处于打开状态**；自 Android 12（API 31）起，[`ConnectivityManager.NetworkCallback`](https://developer.android.com/reference/android/net/ConnectivityManager.NetworkCallback) 默认抹去 [`WifiInfo`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/WifiLink.java#L453-L461) 里的 SSID/BSSID，必须在构造时传入 **[`FLAG_INCLUDE_LOCATION_INFO`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/WifiLink.java#L292-L300)**，且因“仅使用期间允许”在切后台时会被系统静默置为 `MODE_FOREGROUND` 拒放，代码需用 [`AppOpsManager.unsafeCheckOpNoThrow(OPSTR_FINE_LOCATION)`](https://developer.android.com/reference/android/app/AppOpsManager) 实时校验当前是否真正有权限；
- 从 **Android 9（API 28）** 起，为防后台 App 疯狂扫 Wi-Fi 耗电并偷窥位置，系统对前台 App 施加了**每 2 分钟最多触发 4 次 [`startScan()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/WifiLink.java#L789-L803)** 的硬节流（后台 App 更是被砍到每 30 分钟仅 1 次）。因此应用在调用扫描前必须先检查精确位置权限与定位总开关，并在撞上节流时做温和退避，避免无意义重试或抛 [`SecurityException`](https://developer.android.com/reference/java/lang/SecurityException)。

---

### 6.2 Android 蓝牙协议栈全分层与版本演进（Android 12 → 17）

蓝牙是 Android 权限模型、隐私限制与底层能力差异最大也演进最快的子系统。要彻底掌握它的行为边界，必须先看清 Android [蓝牙协议栈](https://source.android.com/docs/core/connect/bluetooth)的物理分层：

```text
App 进程 (BluetoothManager / BluetoothAdapter / BluetoothLeScanner / BluetoothGatt / BluetoothSocket)
  │ Binder IPC (权限校验 + 前台交互门控)
  ▼
com.android.bluetooth 系统服务进程 (Fluoride / Gabeldorsche 蓝牙主机协议栈 Host Stack)
  ├─ BLE 通路:     GATT (服务/特征值) ──► ATT (协议数据单元, 基础 MTU=23B) ──► SMP (配对加密) ──► L2CAP LE
  ├─ Classic 通路: A2DP (AVDTP/SBC 音频) | HFP (通话) | RFCOMM (串口流) | SDP (服务发现) ──► L2CAP BR/EDR
  └─ HCI (Host Controller Interface) ──► AIDL Bluetooth HAL ──► 物理蓝牙芯片控制器 (Link Manager + 射频基带跳频)
```

顺着这张分层图，从权限门控到每条协议的硬约束逐层拆清：

首先是 **权限体系与前台弹窗门控**。从 **Android 12（API 31）** 起，谷歌终于把蓝牙权限从“位置权限”里拆了出来，细分为三项“附近设备”运行时权限：**[`BLUETOOTH_SCAN`](https://developer.android.com/develop/connectivity/bluetooth/bt-permissions)**（扫描发现周边 BLE 和 Classic 设备，声明 `neverForLocation` 标志后无需再索要位置权限）、**`BLUETOOTH_CONNECT`**（连线外设、读取本机与远端设备名、查询已绑定设备列表）以及 **`BLUETOOTH_ADVERTISE`**（对外发送 BLE 广播或请求 Classic 可被发现）。而且 Android 严禁任何后台 App 静默打开蓝牙射频或突兀弹窗——一切请求开启蓝牙、授权权限或对外可见的确认弹窗，只能在 App 处于前台且紧跟明确用户操作时发起。

在 **BLE（低功耗蓝牙）与 GATT 通道**上，[`BluetoothLeScanner`](https://developer.android.com/reference/android/bluetooth/le/BluetoothLeScanner) 扫描周边广播包，每个发现结果携带 6 字节蓝牙地址、可连接标志、有符号信号强度 RSSI 以及最多 **62 字节的传统 BLE 广播载荷**（由 31 字节主广播 Advertising Data 与 31 字节扫描响应 Scan Response Data 拼接而成；值得留意一个版本缺口：Android 12 到 14 的公开 SDK 没有直接暴露区分 6 字节地址属于 `Public` 还是 `Random` 类型的公开字段，上层只能按地址高位比特与缓存上下文做保守推断）。连接外设通过 `device.connectGatt(ctx, false, callback)` 建立，底层跳频、链路维持与 SMP 加密配对完全由 `com.android.bluetooth` 托管，App 在 [`BluetoothGattCallback`](https://developer.android.com/reference/android/bluetooth/BluetoothGattCallback) 中按标准状态机依次执行服务发现（[`discoverServices`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BluetoothGattClient.java#L118-L126)）、特征值读取、带响应/无响应写入和通知订阅。在没有成功协商扩展 MTU 之前，标准 BLE ATT 协议的基础 **MTU 是 23 字节**——扣除 1 字节 ATT 操作码和 2 字节属性句柄，单次写入或通知的纯有效载荷上限是 **20 字节**。

在 **Classic BR/EDR（经典蓝牙）通道**上，调用 [`BluetoothAdapter.startDiscovery()`](https://developer.android.com/reference/android/bluetooth/BluetoothAdapter) 启动的是**全机独占射频时隙的 Classic Inquiry 搜索**，结果通过系统广播 `ACTION_FOUND` 异步送回（带 6 字节地址、24 位 Class of Device 设备类别、UTF-8 名称和可选 `EXTRA_RSSI`）。但有一个严重的射频物理约束：Classic Inquiry 需要蓝牙芯片在大量跳频信道上高频扫频，**它会剧烈抢占当前活跃链路的无线电时隙**——如果手机此刻正在连着蓝牙 A2DP 耳机听歌、打 HFP 蓝牙电话或维持高频 GATT 通信，贸然发动 Classic Inquiry 会直接造成音频卡顿断流甚至搜索本身失败！因此负责发现的上层状态机必须主动监测活跃连接，在有高优先级音频或活跃连接时退让停止 Inquiry。

如果要让别的设备搜到这台手机，普通 App 无权静默开启蓝牙 Page/Inquiry Scan，必须拉起系统弹窗 [`ACTION_REQUEST_DISCOVERABLE`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BluetoothPairing.java#L252-L260) 由用户显式批准一段限时窗口（如 45 秒）。同样，在经典蓝牙配对与密钥管理上，Android 守着一条铁的安全红线：**物理层的 SSP（Secure Simple Pairing）加密协商和最终生成的 128 位物理 Link Key 永远锁在蓝牙芯片与系统蓝牙栈内部，普通 App 绝对读不到 Link Key，也绝无权替用户静默点“确认配对”！** App 唯一能做的是注册广播监听 [`ACTION_BOND_STATE_CHANGED`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BluetoothPairing.java#L281-L289)，观察目标设备在用户亲手点完系统配对弹窗后，从 [`BOND_NONE → BOND_BONDING → BOND_BONDED`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BluetoothPairing.java#L187-L195) 完整走完物理绑定跃迁。

到了 **Android 13–17（API 33–37）**，平台持续修补了历史蓝牙 API 的竞态与观测盲区：Android 13（API 33）推出无状态的 `BluetoothGattCallback` 重载（把读取到的字节数组 `byte[]` 直接随回调参数传出，彻底消除旧版共用 `characteristic.getValue()` 引发的多线程并发覆盖，同时工程上仍需防同一 ACL 物理连接上共享 CCC 描述符通知的冲突）；Android 15（API 35）正式开放 [`BluetoothDevice.getAddressType()`](https://developer.android.com/reference/android/bluetooth/BluetoothDevice) 区分 `ADDRESS_TYPE_PUBLIC` 与 `RANDOM`；Android 16（API 36）新增 `ACTION_ENCRYPTION_CHANGE` 广播与 `EXTRA_KEY_SIZE`；到了 **Android 17（API 37+）**，平台补齐了按传输层（Classic BR/EDR vs. BLE）精确核验 [`getBondStatus`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/BluetoothPairing.java#L376-L384) 与 `EncryptionStatus` 强度的标准接口。配合前面 5.1 节的 [`AudioTrack.getRoutedDevice()`](https://developer.android.com/reference/android/media/AudioTrack)，应用无需触碰任何受保护物理密钥，就能严格证明“这台目标蓝牙耳机不仅已在系统层完成高强度加密 BR/EDR 绑定，而且当前媒体音频路由确实正物理流向这台耳机”，从而安全地把上游解码好的音频流送进真耳机发声。而对于需要在安全绑定 Classic 链路上建立面向流控制通道的场景（最典型的如无线 CarPlay 的 iAP2 协议），Android 暴露了标准的 **RFCOMM 套接字服务（`BluetoothAdapter.listenUsingRfcommWithServiceRecord`）**，底层直接走 L2CAP + RFCOMM 通道并自动复用系统级 BR/EDR 加密链路。

---

### 6.3 Camera2 HAL3 异步请求流水线、多摄 3A 闪光状态机与 `YUV_420_888` 精确内存寻址

现代智能手机普遍搭载广角、超广角、长焦、前置 3 到 5 颗物理摄像头，加上多帧降噪、HDR 融合和实时美颜的 ISP 计算摄影流水线。早年同步阻塞的 Camera1 接口根本描述不了“同时把一帧高分辨率 raw/YUV 喂给预览、另一帧喂给录像编码器、同时按帧动态调曝光对焦”的需求。Android 于是全面转向了底层对接 **[Camera HAL3](https://source.android.com/docs/core/camera/camera3_requests_hal)** 的全异步流水线模型——**Camera2**：

```text
CameraManager (枚举逻辑/物理摄像头 getPhysicalCameraIds()，查询静态 CameraCharacteristics:
               镜头内参 LENS_INTRINSIC_CALIBRATION / 物理焦距 / 传感器朝向 / 支持分辨率；
               独立手电筒走 setTorchMode() 或 API 33 turnOnTorchWithStrengthLevel(id, level)!)
  │ openCamera(id, stateCallback, handler)
  ▼
CameraDevice ──► createCaptureSession(输出 Surface 列表: 如预览 ImageReader[YUV_420_888] + 拍照 ImageReader[JPEG])
  │ 推入不可变 CaptureRequest (每帧独立指定曝光/对焦、API 30+ CONTROL_ZOOM_RATIO 多摄平滑变焦、
  │                            CONTROL_AE_TARGET_FPS_RANGE 帧率档、API 31+ SCALER_ROTATE_AND_CROP、闪光灯)
  ▼
CameraCaptureSession ──► 硬件 ISP 异步完成 3A 曝光与色彩处理 ──► ImageReader 回调取出 Image + TotalCaptureResult
```

在实际驾驭 Camera2 时，有四条超出基础预览的底层契约不能省略：第一是 **逻辑多摄变焦与手电筒独占移交**——现代手机把超广角、主摄、长焦聚合成一个逻辑相机 ID（[`getPhysicalCameraIds()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/hardware/camera2/CameraCharacteristics.java#747)），从 Android 11（API 30）起应使用 **[`CONTROL_ZOOM_RATIO`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L1474-L1483)**（支持 `< 1.0x` 切入超广角）而非老旧纯数字裁剪 `SCALER_CROP_REGION`，具体是否切换物理镜头由 HAL 决定；而 `cameraserver` 对闪光灯硬件执行严格独占所有权——平时 [`setTorchMode()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/TorchLink.java#L363-L371) 与 Android 13（API 33）多级调光 **[`turnOnTorchWithStrengthLevel()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/TorchLink.java#L301-L308)**（最大档位查 [`FLASH_INFO_STRENGTH_MAXIMUM_LEVEL`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/hardware/camera2/CameraCharacteristics.java#1447)）都要考虑相机权限。其他客户端打开 [`CameraDevice`](https://developer.android.com/reference/android/hardware/camera2/CameraDevice) 时可能抛 `CAMERA_IN_USE`，手电筒控制可以移交给活跃 [`CaptureRequest`](https://developer.android.com/reference/android/hardware/camera2/CaptureRequest) 的 [`FLASH_MODE_TORCH`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraFlash.java#L78-L91)。第二是 **闪光拍照的显式 3A/AE 预捕获状态机**：在 Camera2 上拍一张闪光照片绝不是设个 `FLASH_MODE_SINGLE` 就完事，常见的做法是先发 `CONTROL_AF_TRIGGER` 锁焦、再发 `CONTROL_AE_PRECAPTURE_TRIGGER` 驱动预闪测光（同时可从 `TotalCaptureResult` 的曝光时间、ISO `SENSOR_SENSITIVITY` 与光圈 `LENS_APERTURE` 估算 EV100），等 AE 状态收敛后再拍静态 JPEG 并解锁 3A。第三是 **流组合预算与优先级抢占恢复**：若 [`createCaptureSession`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L1686-L1699) 选的流组合不受支持，触发 [`onConfigureFailed()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L1664-L1686)，可以尝试降低分辨率/流数，且高优先级进程抢走相机时会回调 [`onDisconnected()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L609-L622)，应用需监听 [`CameraManager.AvailabilityCallback`](https://developer.android.com/reference/android/hardware/camera2/CameraManager) 待相机释放后恢复预览。

第四则是拿到 **[`ImageFormat.YUV_420_888`](https://developer.android.com/reference/android/graphics/ImageFormat)** 预览帧时的精确内存几何（同时预览消费用 [`acquireLatestImage()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L1877-L1889) 丢弃旧帧防积压）。但要是正等闪光那一帧，丢掉旧帧可能刚好就把照片丢了。看 [CameraLink 的取帧回调](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraLink.java#L1856-L1886)，等闪光时它按时间顺序一张张取，平时才追最新一张。

```java
boolean ordered = client.previewShots.awaitingFlash();
Image next = ordered ? source.acquireNextImage() : source.acquireLatestImage();
```

这里还有个容易忽略的数。预览队列留了三个位置，手里可能已经攥着一张等发送的图，剩下两个才够 [`acquireLatestImage()`](https://developer.android.com/reference/android/media/ImageReader#acquireLatestImage()) 比较新旧。拿到图以后还得看看每一行到底隔了多少字节。

`YUV_420_888` 并不是一种固定死的字节排布，而是一个描述“所有 4:2:0 8-bit 采样布局的通用容器”。调用 `image.getPlanes()` 会返回 3 个 [`Image.Plane`](https://developer.android.com/reference/android/media/Image.Plane) 对象（`planes[0]` 是全分辨率亮度 `Y`，`planes[1]` 是宽高减半的色度 `U/Cb`，`planes[2]` 是宽高减半的色度 `V/Cr`），每个平面各自给出两项决定正确步进的参数——**`rowStride`（相邻两行之间跨越的字节数）** 与 **`pixelStride`（同一行内相邻两个采样点之间跨越的字节数）**。任意坐标 `(x, y)` 处采样点在该平面 [`ByteBuffer`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraYuv.java#L20-L28) 里的精确字节偏移公式为：

$$\text{offset}(x, y) = y \times \text{rowStride} + x \times \text{pixelStride}$$

为什么会冒出这两个看似多余的跨距？背后全是芯片 DMA 的硬件约束：
- **行尾填充**。拿每像素 1 字节、宽 1080 的 Y 平面来说，`rowStride` 如果是 1152，相邻两行的起点就隔了 1152 字节。每行只拷 1080 字节，下一行从上一行起点加 1152 的位置读。尤其是最后一行，读完最后一个有效像素就该停了，别假定后面还有 72 字节能读。
- 亮度 Y 的 `pixelStride` 固定为 1，U、V 的行步长彼此相同，像素步长也彼此相同。但色度步长为 2 只说明同一平面的相邻样本隔两个字节，单凭这一点分不清 NV12 和 NV21。对照 [CameraYuv 的快速路径检查](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/CameraYuv.java#L61-L93)，还要确认两块视图的相对位置和可读范围。

比如不带裁剪、从各自 buffer 的当前位置起算，要读图像坐标 `(10, 6)`，亮度用 `(10, 6)`，色度用 `(5, 3)`。若 U 平面的 `rowStride = 1152`、`pixelStride = 2`，就读 `3 × 1152 + 5 × 2 = 3466` 字节处。带裁剪时先加回裁剪原点，再换算到各平面坐标。

写成 Java 就几行。这里读的是 `YUV_420_888` 的一个像素，`x`、`y` 相对裁剪框左上角，三个平面的 buffer 都还没被读过。`slice()` 让新视图的下标 0 对应原 buffer 的当前位置。

```java
static int sample(Image.Plane plane, int x, int y) {
    ByteBuffer data = plane.getBuffer().slice();
    int i = y * plane.getRowStride() + x * plane.getPixelStride();
    return data.get(i) & 0xff;
}

static int[] readYuv(Image image, int x, int y) {
    Rect crop = image.getCropRect();
    int sx = crop.left + x, sy = crop.top + y;
    Image.Plane[] p = image.getPlanes();
    int luma = sample(p[0], sx, sy);
    int u = sample(p[1], sx / 2, sy / 2);
    int v = sample(p[2], sx / 2, sy / 2);
    return new int[]{luma, u, v};
}
```

`data.get(i)` 用绝对下标，不会挪动下一次读的起点。Java 的 `byte` 有符号，样本 `0xff` 读出来是 `-1`，所以最后还得做一次 `& 0xff`。这里只拿单个像素验算，整帧转换时把三个视图提前取好，别在内层循环反复建。

---

### 6.4 定位、蜂窝状态、电池与 Scoped Storage 双向文件桥梁

最后补齐其余三项只读状态平台服务，以及 Android 严密[分区存储](https://developer.android.com/about/versions/11/privacy/storage)下的双向文件互通机制。

在系统感知服务方面，**定位**自 **Android 12（API 31）** 起由 AOSP 在 `system_server` 原生内置了零 Google Play Services 依赖的 **[`LocationManager.FUSED_PROVIDER`](https://developer.android.com/reference/android/location/LocationManager)**（配合 [`LocationRequest.Builder`](https://developer.android.com/reference/android/location/LocationRequest) 的 `QUALITY_HIGH_ACCURACY` / `BALANCED_POWER_ACCURACY` / `LOW_POWER` 功耗档位，在旧版系统回退至 [`GPS_PROVIDER`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/location/java/android/location/LocationManager.java#194) + [`NETWORK_PROVIDER`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/location/java/android/location/LocationManager.java#1918)），按需异步回报经纬度、海拔、水平/垂直误差半径、速度、航向以及基于 [`CLOCK_BOOTTIME`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html) 的跨休眠单调时间戳 [`Location.getElapsedRealtimeNanos()`](https://developer.android.com/reference/android/location/Location)（绝不能拿会跳变的挂钟 `getTime()` 算定位新鲜度）；**蜂窝状态**在双卡手机上需先经 **`SubscriptionManager.getActiveSubscriptionInfoList()`** 枚举活跃卡槽，为每个 [`subId`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/telephony/java/android/telephony/TelephonyManager.java#518) 实例化 **[`TelephonyManager.createForSubscriptionId(subId)`](https://developer.android.com/reference/android/telephony/TelephonyManager)** 并注册 API 31+ [`TelephonyCallback`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/telephony/java/android/telephony/TelephonyManager.java#17583)（`DisplayInfoListener` / `SignalStrengthsListener` / `ServiceStateListener`）——特别注意 5G 非独立组网（NSA）下基础 [`NetworkType`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/telephony/java/android/telephony/TelephonyManager.java#3131) 仍报 `LTE`，真实 5G / 5G+ 图标来自 `TelephonyDisplayInfo.OVERRIDE_NETWORK_TYPE_NR_NSA` / `NR_ADVANCED` 覆写字段；**电池信息**则通过系统粘性广播 [`Intent.ACTION_BATTERY_CHANGED`](https://developer.android.com/reference/android/content/Intent)（无需注册常驻接收器即可同步读取最近一次快照）配合 [`BatteryManager`](https://developer.android.com/reference/android/os/BatteryManager) 获取当前电量百分比、充电器接入状态、电池电流/电压和温度。

而在文件系统对外交互、跨应用分享与剪贴板上，自 **Android 10 / 11 强制推行 Scoped Storage（分区存储）** 以来，普通应用已经被剥夺了自由遍历 `/sdcard/` 公共目录的能力（申请高危权限 `MANAGE_EXTERNAL_STORAGE` 不仅极难通过商店审核，也违背最小权限原则）。为了在不破坏隔离的前提下，同时支持双向文件互通、导出下载与分享，Android 设计了一套完整的 URI 权限与提供者模型：

- **Android → App 内部只读授权（[SAF](https://developer.android.com/guide/topics/providers/document-provider) — Storage Access Framework）**：当 App 需要访问用户在手机公共存储里挑出来的某个文件夹（例如存放固件包或媒体文件的目录）时，App 发送系统意图 `Intent.ACTION_OPEN_DOCUMENT_TREE`。此时弹窗界面的进程是**系统自带的文件选择器（`DocumentsUI`）** 而非 App 自己——用户在系统界面里亲手选定目录并点“允许”后，系统才通过 URI 权限机制向 App 颁布一枚精确锁定在该目录树根节点的 `content://` URI，并允许 App 调用 [`ContentResolver.takePersistableUriPermission()`](https://developer.android.com/reference/android/content/ContentResolver) 把这份授权持久化保存跨越重启。此后 App 通过 [`DocumentsContract`](https://developer.android.com/reference/android/provider/DocumentsContract) / `ContentResolver.openInputStream()` 只能读取这棵子树下的文件，越出这棵目录树半步系统便直接拦截。
- **App 内部 → Android 系统暴露（[`DocumentsProvider`](https://developer.android.com/reference/android/provider/DocumentsProvider)）、下载发布与跨应用安全分享**：反方向上，在 `AndroidManifest.xml` 中注册继承自 **`DocumentsProvider`** 的内容提供者（受 `MANAGE_DOCUMENTS` 保护），实现 [`queryRoots()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/IosFiles.java#L172-L180)、[`queryChildDocuments()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/IosFiles.java#L219-L227)、[`openDocument()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/IosFiles.java#L318-L326)（含 [`ParcelFileDescriptor.open(..., handler, OnCloseListener)`](https://developer.android.com/reference/android/os/ParcelFileDescriptor) 监听写毕关闭）、[`findDocumentPath()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/IosFiles.java#L289-L297)、[`openDocumentThumbnail()`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/IosFiles.java#L375-L383) 以及 `ContentResolver.notifyChange()` 实时刷新“文件”应用视图，即可在系统文件选择器里无缝暴露虚拟目录。若要把文件直接保存到公共下载目录而无需任何存储权限，应插入 **`MediaStore.Downloads.EXTERNAL_CONTENT_URI`**，写入期间先标 **`IS_PENDING = 1`** 对其他应用隐藏半成品，写完 [`fsync`](https://man7.org/linux/man-pages/man2/fsync.2.html) 后再翻为 `IS_PENDING = 0` 原子发布。若要通过系统分享面板（`Intent.createChooser`）把私有文件或日志发给 Quick Share / 微信等外部 App，因 API 24+ 禁止 `file://` URI（抛 `FileUriExposedException`），必须经 `android:grantUriPermissions="true"` 的 [`ContentProvider`](https://developer.android.com/reference/android/content/ContentProvider) 生成 `content://` URI，同时挂上 [`FLAG_GRANT_READ_URI_PERMISSION`](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/AndroidFolder.java#L39-L47) 并将 URI 放进 **`Intent.setClipData()`**（这是确保临时读权限穿透 `createChooser` 传递给目标 App 的硬要求；同时纯文本 `EXTRA_TEXT` 受 Binder 1 MiB 限额约束须控制在 64 KiB 以内）。最后，从 **Android 10** 起平台加了两条严格的隐私/前台门控：后台禁止随意拉起新 Activity，且 **`ClipboardManager.getPrimaryClip()`** 只有在 App 拥有当前前台窗口焦点时才允许读取剪贴板内容，否则静默返回空。

---

## 本篇要点回顾

至此，本篇已完整梳理了 iDroid 项目中宿主机 Android 侧涉及的各层底层机制与工程边界：
- 启动、沙箱与生命周期（两阶段 [`init`](https://android.googlesource.com/platform/system/core/+/android-15.0.0_r1/init/main.cpp#80)/Zygote/ART/[`specializeAppProcess()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/com/android/internal/os/Zygote.java#433)；SELinux `app_data_file` [W^X](https://developer.android.com/about/versions/10/behavior-changes-10) + `FILE__EXECMOD`/`file:link`/`FICLONE`/[`PROCMAP_QUERY`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/fs.h#L402-L425)/FUSE [`EACCES`](https://man7.org/linux/man-pages/man3/errno.3.html)；按 API 演进的 [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 白名单 [`set_robust_list`](https://man7.org/linux/man-pages/man2/set_robust_list.2.html)/[`pidfd_open`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)/[`pidfd_getfd`](https://man7.org/linux/man-pages/man2/pidfd_getfd.2.html)/[`openat2`](https://man7.org/linux/man-pages/man2/openat2.2.html)/[`rseq`](https://docs.kernel.org/userspace-api/rseq.html)；[`lmkd`](https://source.android.com/docs/core/perf/lmkd) [PSI](https://docs.kernel.org/6.12/accounting/psi.html)、`:watch` 多进程与 Reattach、`PhantomProcessList` 32 进程硬顶、Doze/App Standby 与厂商静默撤销电池白名单、Android 12–17 FGS 类型强校验/`dataSync` `onTimeout()`/`MediaSession`/`WakeLock`、Android 13+ 动态广播 `RECEIVER_EXPORTED`/`NOT_EXPORTED` 与 `MessageQueue.addOnFileDescriptorEventListener`）；
- Native 运行时与提权桥接（Bionic [`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html)/[`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869) SCS/Scudo vs `jemalloc` + `disable_initial_exec_tls`/NDK r23+ `libgcc.a` 垫片、`pthread_cond_timedwait_monotonic_np`、[`logd`](https://android.googlesource.com/platform/system/logging/+/android-15.0.0_r1/logd/main.cpp) 按 UID 读隔离、[`SharedPreferences`](https://developer.android.com/reference/android/content/SharedPreferences) 缓存陷阱/`AtomicFile`/`File.getCanonicalPath()` 陈旧缓存/[`LocalSocket`](https://developer.android.com/reference/android/net/LocalSocket) `SHUT_RDWR` 与单字节 CheckJNI 陷阱、`/proc` `st_uid` 预过滤与 `" (deleted)"`、`LocaleManager`；[ELF](https://gabi.xinuos.com/elf/) `BIND_NOW`/[`linker64`](https://source.android.com/docs/core/architecture/partitions/linker-namespace) 命名空间与 [`libadrenotools`](https://github.com/bylaws/libadrenotools)；JNI/ART [Hidden API](https://developer.android.com/guide/app-compatibility/restrictions-non-sdk-interfaces)、[Shizuku](https://github.com/RikkaApps/Shizuku-API) & Direct Root `app_process` + [`ContentProvider.call()`](https://developer.android.com/reference/android/content/ContentProvider) + [`Binder.clearCallingIdentity()`](https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r1/core/java/android/os/Binder.java#483) + 多用户 UID + [`<queries>`](https://developer.android.com/training/package-visibility)）；
- Binder 内核驱动（[`/dev/binder`](https://source.android.com/docs/core/architecture/ipc/binder-overview) 逐页复制与对象翻译、独立原生进程 [`ABinderProcess_startThreadPool()`](https://developer.android.com/ndk/reference/group/ndk-binder)、以及 Binder vs. Mach IPC 同构破裂表）；
- 显示、多厂商 Vulkan 与硬件编解码（[`VSyncPredictor`](https://android.googlesource.com/platform/frameworks/native/+/android-15.0.0_r1/services/surfaceflinger/Scheduler/VSyncPredictor.cpp#296)/[`BufferQueue`](https://source.android.com/docs/core/graphics/arch-bq-gralloc)/[`SurfaceView`](https://developer.android.com/reference/android/view/SurfaceView)/[`ASurfaceControl`](https://developer.android.com/ndk/reference/group/native-activity) 与 Latch Unsignaled/`setBufferWithRelease`/`reparent`/[`ASurfaceControl_fromJava`](https://developer.android.com/ndk/reference/group/native-activity#asurfacecontrol_fromjava)；Android 13+ `FrameTimeline` + `SYNC_IOC_FILE_INFO` + `SurfaceFlinger --latency`；ADPF/[`APerformanceHint`](https://developer.android.com/ndk/reference/group/a-performance-hint)/[`uclamp_min`](https://docs.kernel.org/6.12/scheduler/sched-util-clamp.html)/PowerHAL 缺陷/`schedstat` 与 LTPO API 36 刷新率事件；[`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer)/双向 [`sync_file`](https://docs.kernel.org/6.12/driver-api/sync_file.html) Fence/[`AImageReader`](https://developer.android.com/ndk/reference/group/media) 与 `NATIVE_WINDOW_API_EGL` 双 [`VkQueue`](https://docs.vulkan.org/spec/latest/chapters/synchronization.html) 呈现解耦与直接提交 AHB 的缓冲环；[HWC](https://source.android.com/docs/core/graphics/implement-hwc) 色彩补偿与 1px 圆角回退、`WindowInsets` 沉浸态/`DisplayCutout`/视觉 `WindowContext`/RRO/PiP/Lock Task；系统 Vulkan Loader、Adreno/Mali/PowerVR/Samsung Xclipse/Huawei Maleoon 920 全阵营硬件与驱动缺陷、Mesa Turnip/PanVK `-Dandroid-strict`/`TP_UBWC_FLAG_HINT`/KGSL/`COMPOSER_OVERLAY`/CSF 计分板、Vulkan `VkPipelineCache` 32B UUID/编译故障信号隔离；[`MediaCodec`](https://developer.android.com/reference/android/media/MediaCodec)/Codec2 B 帧重排与 API 31+ 厂商低延迟参数、`ERROR_RECLAIMED`、`CONFIGURE_FLAG_ENCODE`、[`Image.getCropRect()`](https://developer.android.com/reference/android/media/Image) 与 8/10-bit 整数色域换算）；
- 音频、触觉、输入与传感器（[`AudioTrack`](https://developer.android.com/reference/android/media/AudioTrack) 无锁环/[`FastMixer`](https://source.android.com/docs/core/audio/latency/design)/自适应静音保持/`AudioFocus`/`getTimestamp()` HAL 延迟/[`AudioRecord`](https://developer.android.com/reference/android/media/AudioRecord)+`AcousticEchoCanceler`；[ERM](https://developer.android.com/develop/ui/views/haptics) vs LRA/`USAGE_GAME`/OPPO/RichTap；`InputChannel`/无缓冲输入/预测性返回/手写笔/键鼠 `dispatchKeyShortcutEvent`+`SemWindowManager`+`requestPointerCapture`/Joy-Con 与 `hid-nintendo`/USB Host `UsbManager` 等时端点关联 DualSense；[Sensor](https://developer.android.com/reference/android/hardware/Sensor) Hub/200 Hz `HIGH_SAMPLING_RATE_SENSORS`/Android ENU [`CLOCK_BOOTTIME`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html) → iOS NWU 坐标系换算/CCT 转 CIE XYZ）；
- 网络、蓝牙、相机与[分区存储](https://developer.android.com/about/versions/11/privacy/storage)（[`netd`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/RouteController.cpp) [`fwmark`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/FwmarkServer.cpp)/`/dev/socket/dnsproxyd`/Private DNS/464XLAT/[`WifiNetworkSpecifier`](https://developer.android.com/reference/android/net/wifi/WifiNetworkSpecifier)+[`Network.bindSocket`](https://developer.android.com/reference/android/net/Network)+`MulticastLock`/`ACCESS_LOCAL_NETWORK`/Wi-Fi `FLAG_INCLUDE_LOCATION_INFO`+[`AppOpsManager`](https://developer.android.com/reference/android/app/AppOpsManager)；Android 12–17 蓝牙全协议栈与 API 33–37 演进；[Camera2](https://source.android.com/docs/core/camera/camera3_requests_hal) 逻辑多摄 `CONTROL_ZOOM_RATIO`/3A 闪光状态机/API 33 多级手电筒与 `CAMERA_IN_USE` 移交/[`YUV_420_888`](https://developer.android.com/reference/android/graphics/ImageFormat)；AOSP 原生 [`LocationManager.FUSED_PROVIDER`](https://developer.android.com/reference/android/location/LocationManager)、多 SIM `SubscriptionManager`+5G 覆写、电池、SAF/[`DocumentsProvider`](https://developer.android.com/reference/android/provider/DocumentsProvider)/`MediaStore.Downloads` `IS_PENDING`/`ClipData` URI 分享与 Android 10+ 剪贴板焦点门控）。

宿主机 Android 的全栈内部机理与所有工程边界已经彻底闭合。接下来进入 **[iDroid 基石（三）：Mach、BSD、APFS、dyld 与 IOKit](/posts/2026/ios-internals/)**，继续拆解另一侧的 **iOS / [Darwin](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Architecture/Architecture.html) / XNU** 全栈底层机制。
