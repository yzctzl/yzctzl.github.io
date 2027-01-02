---
title: "iDroid 基石（三）：Mach、BSD、APFS、dyld 与 IOKit"
date: 2026-12-27T03:00:00Z
tags: ["iOS", "XNU", "Mach", "APFS", "IOKit"]
featured: true
description: "基于 iDroid v0.15.2 系统整理客体 iOS（Darwin / XNU）侧涉及的全栈底层原理：从 Mach 微内核 ipc_space、Port Rights 权限代数、mach_msg/MIG/XPC 与高阶虚拟内存，深入 BSD kqueue/Workloop/Turnstile、APFS SSV 与 AEA/LZFSE 固件容器、Mach-O/dyld_shared_cache Slide v5 与 launchd 多平台启动链，直至 IOKit/IOSurface/Metal、SEP/CodeSign/Seatbelt 与核心守护进程生态。"
---

> **背景说明**  
> 本文为个人笔记，与 iDroid 开发团队无关联，由 Gemini 协助梳理，承接 [iDroid 基石（一）：CPU、虚拟内存、并发与 Linux / XNU](/posts/2026/cpu-and-kernel/) 与 [iDroid 基石（二）：Zygote/ART、沙箱、Binder 与图形外设](/posts/2026/android-internals/)，基于 [**iDroid (v0.15.2)**](https://github.com/tiann/iDroid/tree/v0.15.2) 版本系统整理客体 **iOS（以及同源的 iPadOS / macOS / watchOS / tvOS / visionOS）** 侧涉及的全栈底层原理：从 Mach `ipc_space` 与权限代数、BSD `kqueue`/Turnstile/NECP、APFS/SSV/AEA/Cryptex，到 Mach-O/`dyld_shared_cache` Slide v5、`launchd` PID 1、IOKit 设备树/`IOSurface`/Metal/`AudioServerPlugIn`，以及 SEP/CodeSign/Seatbelt 与核心守护进程生态。

> 下面用 [XNU 11215.81.4](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/syscall_sw.c)、[dyld 1245.1](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp) 和 [objc4 928.3](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s) 这几份公开源码对照接口。固件里的私有实现可能已经变了。比如 [IOSurface](https://developer.apple.com/documentation/iosurface) 那张偏移表，数值取自 [iDroid 的兼容实现](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iosurface.cpp#L49-L72)，别把它当成所有真机都遵守的 ABI。

这次正好可以拿同一款 iPhone 14 的两套固件对着看。[默认的 27.2.1 和可选的 18.6.2](https://github.com/tiann/iDroid/blob/v0.15.2/README.md#L47-L65) 分别是 [`24B156` 和 `22G100`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/identity_test.go#L162-L193)。后面碰到 `identity::older()`，先看[它的定义](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/identity.cpp#L189-L195)，这里按 iOS 主版本分支。哪怕型号相同，启动时谁来建用户身份、一次触摸怎么打包、共享图像的附件从哪里开始读，都可能不一样。

---

## 导言：苹果操作系统的全局状态空间与四条核心不变量

研究 iOS 时最容易走弯路的地方，是拿标准 Linux 的“一切皆文件、UID 控权限、单内核平铺”直觉去硬套它。要自上而下握住 [XNU](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Architecture/Architecture.html) / Darwin 的全局地图，必须先把这套系统赖以运转的四条核心不变量立在最前面：

- **能力句柄与权限代数不变量（Capability-Based IPC）**：在 iOS 里，权限和资源访问的核心载体不是文件系统路径上的 `rwx` 位，而是**每个进程局部命名空间里持有的 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 权限（Rights）**。一个进程如果手里没有目标服务的 [`Send Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281)，它连向对方发送一字节的入口地址都不存在；而且端口的接收权、发送权、一次性发送权和生命周期归零通知构成了一套严密的内核状态机。
- **同一个接口，换了平台会怎样？** iPhone、iPad、Mac、Apple Watch 和 Apple TV 都能见到 XNU、Mach、BSD、[IOKit](https://developer.apple.com/documentation/iokit) 和 [Mach-O](https://developer.apple.com/library/archive/documentation/Performance/Conceptual/CodeFootprint/Articles/MachOOverview.html)。具体到一份程序能不能跑，还要看 `LC_BUILD_VERSION` 写的是哪个平台、设备树提供了什么硬件，以及 [`launchd`](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 启动了哪些服务。
- **进程还没起来，谁来接第一条消息？** [`dyld_shared_cache`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h) 让多个进程能映射同一批系统框架的代码页。另一头，`launchd` 可以替按需启动的服务先登记 Mach 端口，等消息到了再拉起进程。也有不少服务在开机时就已经跑起来了。
- **系统信任的是哪一份数据？** 签名系统卷（[SSV](https://support.apple.com/guide/security/signed-system-volume-security-secd698747c9/web)）保护卷里的内容。到了某个可执行文件，得看 [CodeDirectory](https://developer.apple.com/documentation/technotes/tn3126-inside-code-signing-hashes)、CDHash 和 [Entitlements](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles)。等进程跑起来，[Seatbelt](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/sandbox.cpp) 和接收请求的服务还要各自检查它能做什么。涉及设备密钥的操作，又会碰到 [Secure Enclave](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web)（SEP）。

下面六章沿着从内核最深处到用户态系统生态的因果顺序，把每一层机制彻底推演清楚。

---

## 第一章：Mach 微内核——`ipc_space`、Port Rights 代数、`mach_msg`、MIG、Voucher 与 XPC

### 1.1 为什么 Mach 要用“能力句柄 + 权限代数”取代文件路径？

先从第一性原理审视传统 Unix 的 IPC 设计。在传统 Unix 里，进程想找另一个守护进程干活，通常要先去文件系统里打开一个公开路径（比如 `/var/run/daemon.sock`），内核只检查你的 UID/GID 能不能访问这个路径。这种方式带着天然的“全局环境权限（Ambient Authority）”缺陷：只要文件放那儿，同 UID 的任何代码都能去连；而且“打开路径”本身绑死在文件系统命名空间上，无法自然表达“把某个内核内部对象（如一块虚拟内存区域或一条硬件驱动会话）临时授权给另一个隔离进程使用，并在对方用完撤手后自动回收”。

早期 [Mach](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 微内核设计者把操作系统最底层削减到三个最纯粹的一阶抽象：装[虚拟地址空间](https://docs.kernel.org/6.12/arch/arm64/memory.html)和资源表的容器 **`Task`**、真正上 CPU 执行指令的执行流 **`Thread`**，以及承担一切通信与能力传递的内核对象——**`Mach Port`（[`struct ipc_port`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_port.h#L119-L160)）**。

进程里拿到的 `mach_port_name_t` 是一个 32 位名字，得放回当前任务的 [`ipc_space`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_space.h#L121-L133) 查 [`ipc_entry`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_entry.h#L105-L117)，才知道它指向哪个对象、手上有哪些权利。`0` 和 `0xffffffff` 分别留给 [`MACH_PORT_NULL`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L214-L222)、[`MACH_PORT_DEAD`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L218-L226)。看 [XNU 的 MACH_PORT_INDEX 和 MACH_PORT_GEN](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L232-L255)，启用代数时通常以高 24 位作索引，低 8 位参与代数编码。头文件也提醒，不能拿这个算法去猜所有用户指定的名字。

假设第 7 个槽原来装着一个发送权，用完释放了，过一会儿又分给别的端口。旧名字还能用吗？看 [iDroid 的 name_of](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L445-L456)，高 24 位是下标，最低两位固定为 `11`，中间 6 位留给 `gen`。[释放表项](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L782-L795)时会把这一代加一，取低 6 位。

把 [ipc.cpp 的查找过程](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L445-L457) 也放在这里，省掉外层取当前任务的那一步。

```cpp
uint32_t name_of(int t, uint32_t index) {
    uint32_t gen = names(t)[index].gen;
    return (index << 8) | (gen << 2) | 3u;
}
uint32_t index_of(uint32_t name) { return name >> 8; }

Entry* entry_in(int t, uint32_t name) {
    if (!name || name == kDead || (name & 3u) != 3)
        return nullptr;
    uint32_t i = index_of(name);
    if (i >= kMaxNames) return nullptr;
    Entry& e = names(t)[i];
    return e.used && e.gen == ((name >> 2) & 0x3f) ? &e : nullptr;
}
```

代数从 0 变成 1，名字就从 `0x703` 变成 `0x707`。这时拿旧名字查，虽然也能找到第 7 个槽，核对代数时就过不去了。只有 6 位，递增 64 次还会绕回来。再换一个任务，`entry_in(b, 0x703)` 查的又是另一张表，和刚才那个槽没有关系。下面的图为了方便，都拿第 0 代举例。

配额也得分清出处。iDroid 定义的 [kMaxTaskRecvPorts](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.h#L21-L29) 是 16384，[本地分配前的检查](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L473-L539) 对 PID 1 例外。别的任务如果从消息中接过已有的接收权，即使超过配额也要处理交付，见 [MOVE_RECEIVE 的插入分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L4585-L4603)。这些数值是项目对这版 guest 的选择，不能当作所有 XNU 任务的统一上限。

**光有端口句柄远远不够，接下来立刻会遇到并发所有权与崩溃清理的硬问题：** 谁能从这个端口收信？多少人能往里发信？服务端处理同步请求一半崩了，死等回信的客户端怎么脱身？服务端为客户端建了一批对象，怎么知道所有客户端都撒手了可以释放内存？

为了用最少的概念把这些边界条件严密闭合，Mach 建立了一套数学上极规整的 **Port Rights（端口权限代数）**，包含四类核心权限与两类内核自动通知：

先看 **[Receive Right](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281)（接收权）**。一个端口只有一份接收权，不能同时交给两个任务。不过它可以随 [`MOVE_RECEIVE`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L1643-L1651) 放在消息里，正在移交时就不必属于某个用户任务。消息队列跟着端口对象走，因此接手一方还能继续读队列里的消息。

[XNU 的队列常量](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L379-L387) 里，普通端口的默认深度 `MACH_PORT_QLIMIT_DEFAULT` 是 5，可配置上限 `MACH_PORT_QLIMIT_MAX` 是 1024。为什么初值不能干脆给到最大？[iDroid 的注释](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L47-L56) 给了个实际例子，客户端会先查当前值再加 10。5 加到 15 没问题，1024 再加 10 就越界了。

其次是投递权限——**`Send Right`（发送权）**。同一个 `ipc_port` 可以同时被几十上百个 `Task` 持有 `Send Right`，而且在每个 `Task` 自己的 `ipc_space` 里用用户引用计数 **`urefs`** 记录本进程一共攥着几份（比如两个独立库都查到了同一个服务的端口，返回的是同一个 Port Name，但 `urefs` 变成 2，各自用完 [`mach_port_deallocate`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs) 减 1，减到 0 才真正归还内核）。发信方可以通过消息把自己的 `Send Right` 复制一份给第三方（[`COPY_SEND`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L1692-L1702)）或者直接让渡出去（[`MOVE_SEND`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L1660-L1668)）；持有 `Receive Right` 的进程还可以凭空凭接收权造出新的发送权发给客户端（[`MAKE_SEND`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/ipc.cpp#L4128-L4136)）。当目标端口队列满了（达到 `qlimit`），带阻塞选项的发送者会自动在端口队列上休眠，直到接收方读走消息腾出空位。

紧接着直面同步 RPC 的崩溃死结：客户端向服务端发一笔同步请求，需要临时给服务端一个“回信地址”。做一次反事实推演：如果客户端建一个临时端口，把它的普通 **`Send Right`** 塞进请求发给服务端，然后客户端原地 [`mach_msg(MACH_RCV_MSG)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) 等回信。现在假设服务端刚收到请求就因为空指针崩溃退出，或者服务端逻辑分支漏了回信直接销毁了这份 `Send Right`——客户端既没有收到回信，又不知道谁还攥着这个端口的发送权，于是**客户端线程就会永远死等在内核里，永远无法脱身！**

为了从根上消灭这个隐患，Mach 专门设计了 **`Send-Once Right`（一次性发送权）**：它不能被复制、没有 `urefs` 计数，天生只能用来发**恰好一封信**（发送完成后立刻作废销毁）；最关键的是内核给它绑了一条硬性契约——**只要持有 `Send-Once Right` 的服务端还没来得及发回信就销毁了这份权限（无论是手动释放还是进程意外崩溃退出），XNU 内核会自动替它往该临时端口投递一封 [`MACH_NOTIFY_SEND_ONCE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/notify.h#L76-L89) 系统通知消息！** 正在死等回信的客户端立刻被这封通知叫醒，精准得知“对端挂了、这笔调用彻底失败”，绝不永久挂死。

第四类权限是 **`Port Set`（端口集合）**。早期服务端往往要同时伺候几十个不同功能的端口，把几十个 `Receive Right` 加入同一个 `Port Set` 名字里，工作线程只需对这一个 `Port Set` 调用 `mach_msg` 接收，任意成员端口来了消息都会立刻唤醒它（在现代 iOS 上，`Port Set` 在很大程度上被直接挂进 [`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) 的 `EVFILT_MACHPORT` 机制接班，见第二章）。

最后，为了把跨进程生命周期管理彻底闭环，Mach 内核在端口状态转换时提供了两套方向相反的**自动异步通知**：
- **服务端死亡通知——`Dead-Name`（`MACH_NOTIFY_DEAD_NAME`）**：如果持有某端口唯一 `Receive Right` 的服务端进程崩溃退出或主动销毁了接收权，内核会把全系统所有指向该 `ipc_port` 的 `Send Right` 统一退化成 **`Dead Name`**（占位但不指向活端口，防止后续分配新端口时复用编号造成张冠李戴），并立即向所有提前调用 [`mach_port_request_notification(..., MACH_NOTIFY_DEAD_NAME, ...)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs#L305-L313) 登记过的客户端投递死亡通知。
- **客户端归零回收通知——`No-Senders`（`MACH_NOTIFY_NO_SENDERS`）**：反过来，服务端每服务一个客户端就会在堆里分配一份会话上下文对象，把对应端口的 `Send Right` 交给客户端。客户端可能把这份 `Send Right` 转手发给别的进程，也可能突然被强杀，服务端怎么知道**全系统最后一个持有该端口发送权的客户端已经彻底撒手、可以安全 `free()` 这份会话对象了**？只要服务端对端口登记了 `MACH_NOTIFY_NO_SENDERS`，内核就会严格维护一个全系统发送权总引用计数 [`ip_srights`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_port.h#L199-L207)——**这里藏着一个绝不能漏掉的并发不变量：`ip_srights` 不仅统计此刻躺在各个进程 `ipc_space` 表里的所有 `Send Right`，还必须把此刻正打包躺在各条消息队列里、尚未被对端 `copyout` 读走的在途消息里的 `Send Right` 也全部算进去！** 只有当进程表里的加上在途消息里的发送权总数彻底归零（且符合设定的 `mscount` 制造代数，防竞态误触发），内核才会往服务端的 `Receive Right` 投递一封 `MACH_NOTIFY_NO_SENDERS` 通知，服务端收到后干脆利落地回收内存！

把这张跨进程映射与权限代数画成全景状态图，Mach 微内核的骨架就彻底立起来了：

```text
Task A (客户端 ipc_space)                  XNU 内核全局对象                        Task B (服务端 ipc_space)
  name 0x703 ──(Send Right, urefs=2)──► ┌─────────────────────────────┐ ◄──(唯一 Receive Right)── name 0x503
                                        │  struct ipc_port            │
  Task C (另一客户端 ipc_space)          │   ├─ ip_receiver = Task B   │  ◄── 若 MOVE_RECEIVE 给 Task D，
  name 0x903 ──(Send Right, urefs=1)──► │   ├─ ip_srights = 2 (+在途!) │      ip_messages 里全部未读消息整包过继!
                                        │   ├─ ip_messages FIFO (≤5)  │
  (若 Task B 崩溃销毁 Receive Right:     │   ├─ ip_nsrequest (归零GC)   │
   A/C 退化为 Dead Name 并收死亡通知)    │   ├─ ip_context / ip_guard  │
                                        │   └─ ip_kobject (若为内核对象)│
                                        └─────────────────────────────┘
```

在现代 iOS 上，苹果还给 `ipc_port` 额外加了一道防野代码误关的保险——**Guarded Port（受保护端口）**。因为同一个进程里的所有库共享同一张 `ipc_space` 表，万一某个第三方库有 bug 算错了整数、对不属于自己的端口调了 `mach_port_deallocate`，可能会把 [`libdispatch`](https://developer.apple.com/documentation/dispatch) 或 [`libxpc`](https://developer.apple.com/documentation/xpc) 赖以生存的核心系统端口悄无声息关掉，导致几分钟后出现莫名其妙的崩溃。给关键端口调用 [`mach_port_construct`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs#L567-L575) 挂上 64 位秘密 `guard` 密钥与 [`guard_flags`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_kmsg.c#L2625-L2633)（如 `GUARD_STRICT`）后，任何没出示匹配 `guard` 密钥的修改或销毁尝试都会在当场被内核直接拦截，甚至直接触发 [`EXC_GUARD`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/exception_types.h#L96-L108) 异常把肇事代码当场定格在现场！

---

### 1.2 `mach_msg` 复杂消息二进制布局、完整收发轨迹、MIG、Voucher 与 XPC

在 [Mach 陷阱表](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/syscall_sw.c#L137-L154) 里，[`mach_msg_trap`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/mach_msg.c#L915-L923)、`mach_msg2_trap` 对应 31、47，arm64 调用桩用负号。[`MACH_SEND_MSG`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L1006-L1026) 和 `MACH_RCV_MSG` 可以单独用，也可以同时指定。组合调用省了一次用户态往返，发送和接收的结果仍然要分开看。比如请求可能已经送达，只是等回复时超时了。

下面按 arm64 用户态的消息格式列出几个常用字段，定义见 [message.h](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L601-L613)。一条消息里可以同时有不同大小的描述符，别拿最大那一种的 `sizeof` 乘个数去找正文。位域和对齐以目标 SDK 头文件为准。

```c
/* 固定 24 字节消息头 (位于每条 Mach 消息最前端) */
typedef struct {
    mach_msg_bits_t        msgh_bits;         /* remote [4:0]，local [12:8]，voucher [20:16]
                                                 bit 31 为 MACH_MSGH_BITS_COMPLEX */
    mach_msg_size_t        msgh_size;         /* 头及内联部分的长度，不含 OOL 指向的数据和 trailer */
    mach_port_name_t       msgh_remote_port;  /* 目标端口名 (发送时填对方 Send/Send-Once) */
    mach_port_name_t       msgh_local_port;   /* 本地回复端口名 (通常填 MAKE_SEND_ONCE 临时端口) */
    mach_port_name_t       msgh_voucher_port; /* 随消息附带的 Mach Voucher 端口名 (传 QoS / Persona) */
    mach_msg_id_t          msgh_id;           /* 协议 / MIG 路由方法编号 */
} mach_msg_header_t;

/* 紧跟在头后的复杂消息体描述区 (仅当 msgh_bits 置位 MACH_MSGH_BITS_COMPLEX 时存在) */
typedef struct {
    mach_msg_size_t        msgh_descriptor_count; /* 后面紧跟多少条内核需翻译的描述符 */
} mach_msg_body_t;

/* 常见描述符之一：移交端口权限 (12 字节) */
typedef struct {
    mach_port_name_t       name;        /* 待移交的端口名 */
    mach_msg_size_t        pad1;
    unsigned int           pad2 : 16;
    mach_msg_type_name_t   disposition : 8; /* MOVE_RECEIVE / COPY_SEND / MOVE_SEND / MAKE_SEND_ONCE... */
    mach_msg_descriptor_type_t type : 8;    /* MACH_MSG_PORT_DESCRIPTOR (0) */
} mach_msg_port_descriptor_t;

/* 常见描述符之二：OOL (Out-Of-Line) 跨进程大块虚拟内存页传递 (16 字节, arm64) */
typedef struct {
    void*                  address;     /* 发送方用户态大块内存起始地址 */
    boolean_t              deallocate : 8;  /* 1 = 发送后自动从发送方虚拟地址空间解除映射 */
    mach_msg_copy_options_t copy : 8;       /* 拷贝策略，VIRTUAL_COPY 不保证底层从不复制 */
    unsigned int           pad1 : 8;
    mach_msg_descriptor_type_t type : 8;    /* MACH_MSG_OOL_DESCRIPTOR (1) */
    mach_msg_size_t        size;            /* 字节长度 (可达数 MB 甚至数十 MB) */
} mach_msg_ool_descriptor_t;

/* audit_token_t 是接收端可请求的 audit trailer 中的一个字段 */
typedef struct {
    unsigned int           val[8]; /* {auid, euid, egid, ruid, rgid, pid, asid, pidversion} */
} audit_token_t;
```


用一条具体消息算一下。头 24 字节，描述符个数 4 字节，一个端口描述符 12 字节，一个 64 位 OOL 描述符 16 字节，不另带内联数据时 [`msgh_size = 24 + 4 + 12 + 16 = 56`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L597-L605)。即便 OOL 指向 2 MiB，头里仍然填 56。[三个 disposition 掩码](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L143-L155) 各只取 5 位，彼此间隔 8 位。接收时还要为请求的 trailer 另留空间。

现在顺着真实 CPU 与内核时间线，走完一次携带 **OOL 大块数据 + `Send-Once` 回复端口 + [`audit_token_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L755-L765)** 的完整 [`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) 同步调用轨迹：

假设 Task A 要发 2 MiB 数据并等一次回复。先填 `mach_msg_header_t`。[`msgh_remote_port`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L598-L606) 放服务端口在 A 这边的名字，[`msgh_local_port`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L599-L607) 放自己的回复端口名，`msgh_bits` 里指定 [`MACH_MSG_TYPE_MAKE_SEND_ONCE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L344-L352)，让对方拿到一次回复的权利。消息还有一份 [`mach_msg_ool_descriptor_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L476-L484)，所以要设置 `MACH_MSGH_BITS_COMPLEX`，填上描述符个数，再给出地址、长度和 [`MACH_MSG_VIRTUAL_COPY`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L354-L362) 等参数。对照 [XNU 的陷阱表](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/syscall_sw.c#L137-L154)，旧入口 `mach_msg_trap` 是 `-31`，`mach_msg2_trap` 是 `-47`，两者传参方式也有差别。

这里最容易填反的是 `msgh_bits`。假定客户端手里已经有一份发往服务端的发送权，也持有回复端口的接收权。只看 [消息头](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604)，省略后面的 OOL 描述符和收发调用。

```c
mach_msg_header_t h = {0};
h.msgh_remote_port = service;
h.msgh_local_port = reply;
h.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND,
                             MACH_MSG_TYPE_MAKE_SEND_ONCE)
            | MACH_MSGH_BITS_COMPLEX;
```

第一个参数跟着 `service` 走，发完这次请求，客户端还可以用它再发一次。第二个参数跟着 `reply` 走，服务端收到的是一次回复机会。假如你在服务端打印消息头，想拿端口回信，应该取哪个字段？先记住客户端填的这两行，等会儿看 `copyout` 的结果。

进入 `ipc_kmsg_copyin()`，内核在 Task A 的 [`ipc_space`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_space.h#L121-L133) 里把名字翻译成对象和权利。这次 `msgh_local_port` 的动作是 `MACH_MSG_TYPE_MAKE_SEND_ONCE`，于是从客户端的接收权造出一份单次发送权。大块 OOL 数据可以交给 [`vm_map_copy_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_kmsg.c#L1124-L1132) 描述。选择虚拟拷贝时，满足条件的映射可以推迟到写入才复制；是否还得处理首尾页、重建映射或实际复制，要继续看 [`vm_map_copyin`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_kmsg.c#L2415-L2423)。

翻译完成后，内核把这封 [`ipc_kmsg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_kmsg.c#L65-L73) 挂进目标服务端 [`ipc_port`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_port.h#L119-L160) 的 FIFO 队列，唤醒阻塞在接收端（或挂在 `EVFILT_MACHPORT` 上）的服务端线程（Task B）；由于客户端本次合并置位了 `MACH_RCV_MSG`，客户端线程紧接着在自己的临时回复端口上切出 CPU 休眠等待回信。

到 Task B 的 [`ipc_kmsg_copyout()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_kmsg.c#L4322-L4330)，头里两个端口换了观察方向。接收方看到的 `msgh_local_port` 是请求投递到的本地名字，`msgh_remote_port` 才是可用来回复的单次发送权。这两个名字都要按 B 的空间解释。OOL 描述符中的地址也换成 B 能用的地址，读完后由接收方按接口约定用 [`vm_deallocate`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs#L147-L155) 等释放。要核对来信者身份，应读内核附加的 [`mach_msg_audit_trailer_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L764-L772) 中的 `audit_token_t`，不能把正文里自报的 PID 当成凭据。

踩在 `mach_msg` 这块地基之上，苹果紧接着堆起了支撑整个 iOS 运行的三层关键协议：

第一层是 **[MIG](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs)（Mach Interface Generator）**。在 XNU 里，内核本身对外暴露的几乎所有核心操作——分配释放跨进程虚拟内存（[`mach_vm_allocate`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs)/`mach_vm_remap`）、读写线程寄存器状态（[`thread_get_state`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/thread_act.defs#L145-L160)）、查询系统时钟、遍历 IOKit 设备树和调用硬件驱动方法——都不是传统的 BSD 数字号 syscall，而是被包装成了一个个**内核对象端口（Kobject Port，[`ip_kobject != NULL`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_port.h#L167-L175)）**。用户态调用这些函数时，实际执行的是编译期由 MIG 工具生成的序列化桩代码：在 `mach_msg_header_t` 之后紧跟一段 **8 字节网络数据表示头 [`NDR_record_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/ndr.h#L39-L49)**（标明字节序、浮点与字符编码），随后平铺函数参数并打上专属 [`msgh_id`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L601-L609)（例如 `4800+` 路由给 VM 子系统、`3400+` 路由给 Task 子系统、`2800+` 路由给 IOKit 子系统），连同一个 `Send-Once` 回复端口寄给目标 Kobject Port（发送端还可走现代向量化陷阱 `mach_msg2_trap` / [`MACH64_MSG_VECTOR`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L1506-L1514)，并按接收端请求的尾部掩码返回 8 到 68 字节分档的 Trailer）；XNU 看到目标端口是 Kobject，不走跨进程队列，直接在当前陷入里按 `msgh_id` 查内核分发表调对应 C 实现，再把返回值打成 `msgh_id + 100` 的回信直接交还调用方。

围绕 Mach 端口与 Kobject，还有四套直接支撑调试器、垃圾回收器、[XPC](https://developer.apple.com/documentation/xpc) 容错与高阶内存管理的 XNU 核心原语不能遗漏。第一是 **接收权抢救与四级 Task Port 权限阶梯**：除了 [`Dead-Name`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 与 `No-Senders`，XNU 还支持 **[`MACH_NOTIFY_PORT_DESTROYED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/notify.h#L76-L89)（`msgh_id = 69`）**——若某个端口预先登记了端口销毁通知，当原持有者销毁该接收权时，端口不会死亡，而是连同未读队列一并把 `Receive Right` 抢救过继给通知接收者（`launchd` 和 XPC 借此实现服务重启无缝接管）；同时 `Send-Once Right` 投递永远不受端口 `qlimit` 上限阻塞，发送权引用计数达到 [`MACH_PORT_UREFS_MAX`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_right.c#L588-L596) 时进入饱和态不再溢出，而 [`mach_task_self()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/ipc_tt.c#L3439-L3447) 与线程端口受 Pinned 保护不可随意释放（强删返 [`KERN_INVALID_CAPABILITY`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/kern_return.h#L163-L166)）；对其他进程的 Task Port 句柄，现代 XNU 严格拆分为四级递减权限：**[`task_for_pid`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_traps.h#L351-L359)（Control 完整控制）> `task_read_for_pid`（只读内存）> `task_inspect_for_pid`（查线程/信息）> [`task_name_for_pid`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_traps.h#L356-L364)（仅作身份名）**。

第二是 **Mach 异常分发体系（`EXC_*`）与线程自省/停世（Stop-the-World）接口**：在真机 XNU 上，硬件页故障、非法指令、断点与守卫违规（共 [`EXC_TYPES_COUNT = 14`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/ipc_tt.c#L228-L236) 类，含 [`EXC_BAD_ACCESS`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/exception_types.h#L66-L78)、`EXC_BAD_INSTRUCTION`、`EXC_BREAKPOINT`、[`EXC_GUARD`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/exception_types.h#L96-L108)、`EXC_CORPSE_NOTIFY`）并不先转 BSD 信号，而是由内核沿 **线程异常端口 → 任务异常端口 → 宿主机异常端口** 三级顺序发送 MIG 异常消息（支持 [`EXCEPTION_DEFAULT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/ipc_tt.c#L4227-L4235)/`STATE`/`STATE_IDENTITY` 与 64 位 [`MACH_EXCEPTION_CODES`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/ipc_tt.c#L4262-L4270)），无人接手时才兜底转成 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html)/[`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html)/`SIGTRAP`；而 Boehm/IL2CPP/JavaScriptCore 等垃圾回收器则强依赖 [`task_threads()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/task.defs#L124-L132) 枚举全部线程、用 `thread_suspend()`/`thread_resume()` 冻结工作线程并经 **`thread_get_state()`** 读取各类寄存器视图（`ARM_THREAD_STATE64` flavor 6 及剥离 PAC 的 `NO_PTRAUTH` 标志、统一 flavor 1、`ARM_EXCEPTION_STATE64` 7、`ARM_DEBUG_STATE64` 15、[`ARM_NEON_STATE64`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/mig.cpp#L2287-L2295) 17）扫描栈根——同时 `thread_terminate()` 会以 [`KERN_DENIED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/kern_return.h#L326-L330) 拒绝强杀普通 pthread 线程（只允许终止裸 [`thread_create_running`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/task.defs#L260-L268) 线程），`thread_info()` 按 flavor 返回 `THREAD_BASIC_INFO(3)`/`IDENTIFIER(4)`/`EXTENDED(5)`/`SCHED_TIMESHARE(10)`，且对非实时策略查询 `POLICY_RR/FIFO(11/12)` 返回 `KERN_INVALID_POLICY`；此外内核还提供面向实时定时的 **`mk_timer`** 端口定时器、供优先级继承同步 RPC 复用的 **[`thread_get_special_reply_port()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_traps.h#L426-L434)** 以及可原子解耦发信号的 **`__semwait_signal`**。

第三是 **XNU 高阶 Mach VM 原语与延迟回收环 Dekker 握手**：除了基础 `mach_vm_allocate`，苹果运行时重度使用 [`mach_make_memory_entry_64`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs#L470-L478) 的多模式标志（`MAP_MEM_VM_SHARE` 共享、`MAP_MEM_VM_COPY` 快照复制、`MAP_MEM_NAMED_CREATE`、`MAP_MEM_LEDGER_TAGGED` 账本记账与 `mach_memory_entry_ownership`）、**`mach_vm_remap`**（例如 [`libobjc`](https://developer.apple.com/documentation/objectivec) 用它把一页固定代码模板映射成多个相邻可执行跳板页，实现零 JIT 的 Block→[IMP](https://developer.apple.com/documentation/objectivec/objective-c-runtime) 转换！）、[`mach_vm_copy`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs#L265-L273)（页级 [CoW](https://man7.org/linux/man-pages/man2/mmap.2.html) 拷贝）、[`mach_vm_region_recurse`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs#L420-L428)（递归遍历嵌套子映射）、**[`mach_vm_purgable_control`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs#L487-L495)**（在 `NONVOLATILE` / `VOLATILE` / `EMPTY` 三态间切换可丢弃缓存，内存紧时内核直接清零并标 `EMPTY`）、[`madvise(MADV_ZERO)`](https://man7.org/linux/man-pages/man2/madvise.2.html)，以及 [第一篇](/posts/2026/cpu-and-kernel/) 第 2.4 节介绍的延迟回收环内部精确同步——在 128 字节头部里，用户态 `mach_vm_reclaim_try_cancel` 与内核回收线程靠 `head`/`busy`/`tail` 三个原子游标执行 **Dekker 握手**，确保用户态刚从环里反悔取回的区间绝不会被内核并发回收。

第二层是 **[Mach Voucher](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_voucher.c)（跨进程上下文凭证）**。想象这样一个在手机上每秒发生几百次的调度难题：你手指刚划过屏幕，运行在最高优先级（`QOS_CLASS_USER_INTERACTIVE`，跑在大核）的 UI 线程向后台某个低优先级系统守护进程发了一条同步 XPC 请求并原地等结果；如果后台守护进程还在小核上按 `BACKGROUND` 优先级慢吞吞排队，前台 UI 线程就会被直接卡掉帧（典型的跨进程优先级反转）。另一个同样头疼的问题是**多租户 Persona**：当系统同时存在系统 Persona 与用户/企业隔离 Persona 时，一个全局共享的守护进程收到某 App 的写文件请求，怎么知道该按哪个 Persona 的容器身份去干活？

苹果用 **Mach Voucher** 一箭双雕地解决了这两件事：发送方可以把当前线程的优先级 QoS（重要性提升 `Importance`）、计费归属（`Bank`）和所属 **`Persona`** 编码成属性配方，交给内核生成一枚轻量级不可伪造的内核对象端口（Voucher），塞进 `mach_msg_header_t.msgh_voucher_port` 随消息一同寄出。接收方线程读到消息后，通过 `bsdthread_ctl(SET_SELF)` 或 `thread_set_mach_voucher()` 临时**领养（Adopt）** 这张 Voucher——内核调度器立刻自动把接收线程的优先级抬升到发起者的 QoS 等级，且任何内核权限检查和 Persona 查询都会立刻读取当前线程领养的 Voucher 身份；等请求处理完，线程再归还 Voucher，优先级回落原位。

第三层是 **XPC（`libxpc`）**。虽然 `mach_msg` 和 MIG 功能很强，但让每个业务守护进程自己手写字节序对齐、OOL 释放、断线重连和字典解析很容易引入内存漏洞。于是苹果在用户态 `libxpc` 里基于 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 封装了一套结构化键值对象 RPC 框架——**XPC**。在二进制传输层面上，`libxpc` 直接跑在标准 `mach_msg` 载荷里：每条 XPC 字典消息在行内数据段以固定的 4 字节魔数（`0x42133742`）和版本号开头，按 4 字节对齐依次平铺类型标签（字典、数组、字符串、64 位整数、UUID、小块数据等）；遇到大块二进制载荷、共享内存、Mach 端口或文件描述符时，则自动借用外层 `mach_msg` 的 OOL 描述符、Port 描述符或 [`fileport`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h) 零拷贝附带。每一条长连接 `xpc_connection_t` 背后其实是一对双向绑定的 Mach 端口（客户端握着服务端 `Send Right`，同时把自己的私有 `Receive Right` 的发送权交给服务端收事件），而类似 `launchd` 查询这类轻量同步请求则走 `xpc_pipe_routine`，底层正是借用临时 `Send-Once` 回复端口完成单次往返！现代 iOS 里上百个系统服务（`launchd`、`cfprefsd`、`com.apple.dnssd.service`、`locationd`、[`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502)、`SpringBoard`、[`installd`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m)）几乎清一色暴露 XPC 服务名，客户端只需向 `launchd` 提供的 [`TASK_BOOTSTRAP_PORT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/task_special_ports.h#L75-L88) 按反向域名（如 `com.apple.system.logger`）查询拿回 Send Right，即可建立强类型的 XPC 连接。

---

### 1.3 Mach Semaphore、Eventlink 与 Fileport（含 POSIX 记录锁陷阱）

在 Mach 层末尾，还有三个被现代 iOS 媒体、渲染与文件框架高频使用的跨进程低层原语，必须精确交代它们的语义边界。

首先是 **[Mach Semaphore](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c)（信号量端口）**。它把经典的计数信号量包装成内核对象端口（[`semaphore_create`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L95-L103) / [`semaphore_destroy`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L285-L293)），支持 [`semaphore_wait`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L789-L797)、[`semaphore_signal`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L495-L503)、[`semaphore_signal_all`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L553-L561)，并专门提供了一个合并原语 **[`semaphore_wait_signal(wait_sem, signal_sem)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c#L958-L966)**：在单次[系统调用](https://man7.org/linux/man-pages/man2/syscall.2.html)里原子地先唤醒另一个信号量、紧接着自己挂起等待目标信号量，省去一次陷入切换（注意边界细节：即便传入的 `signal_sem` 是 `0`，内核也必须先完成参数合法性检验再决定是否睡眠）。

其次是 **Mach [Eventlink](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_eventlink.defs)**。在 120 Hz 图形管线与实时音频引擎之间，连传统信号量和 [`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) 都嫌重。现代 XNU 新增了极低延迟的成对同步原语 **`Eventlink`**（[`mach_eventlink_create`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_eventlink.defs#L38-L46) 一次性建出一对互指的端点端口 `names[2]`）：每个端点在内核里维护一个 64 位单调递增计数器和绑定的等待线程。当 A 端调 `eventlink_signal()` 时，内核把对端 B 的计数器加 1 并立刻唤醒 B 端睡眠的线程；B 端调 `eventlink_wait(&count, signal, timeout)` 时，可选择先原子唤醒 A 端再等待自己的本地计数严格大于 `*count`，醒来后把最新计数写回 `*count`（若超时则保持进入等待时的计数）。线程绑定还支持三种模式：不绑定、绑定到指定单一线程，或者动态模式 **[`MELA_OPTION_ASSOCIATE_ON_WAIT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_eventlink.c#L381-L389)**（谁调 `wait` 就临时绑定给谁）；一旦任意一端调用 `eventlink_destroy()`，两端端口仍保留合法句柄身份，但后续所有 `wait`/[`signal`](https://man7.org/linux/man-pages/man7/signal.7.html) 立刻统一返回 **[`KERN_TERMINATED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/kern_return.h#L260-L262)**，干净地收尾退场。

最后是打通 Mach 世界与 BSD 文件世界的桥梁——**Mach [Fileport](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h)**。BSD 层有文件描述符 `fd`，Mach 层靠 Port 通信；如果进程 A 打开了一个敏感数据文件（或一块共享文件句柄），想通过 XPC/Mach 消息把这份已经打开的文件连同当前读写偏移量安全移交给沙箱里的进程 B，而进程 B 自己根本没有权限去 [`open()`](https://man7.org/linux/man-pages/man2/open.2.html) 那个路径，怎么办？XNU 提供了一对精炼的系统调用：**[`fileport_makeport(fd, &port)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h#L46-L54)** 把 `fd` 背后指向内核打开文件描述（Open File Description）的引用封装成一枚 Mach [`Send Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 端口，塞进普通 Mach/XPC 消息寄给进程 B；进程 B 收到后调用 **[`fileport_makefd(port)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h#L47-L55)**，内核就在进程 B 的 BSD fd 表里分出一个全新的空闲 `fd` 编号指向同一份打开文件描述！

这里必须呼应 [第一篇](/posts/2026/cpu-and-kernel/) 第 3.5 节提醒过的 **POSIX [`fcntl`](https://man7.org/linux/man-pages/man2/fcntl.2.html) 记录锁陷阱**：在 Linux/POSIX 语义下，进程内只要对同一个底层 inode **关闭任意一个重复的文件描述符副本**，内核就会把该进程对该文件持有的**全部 POSIX `fcntl` 字节范围锁统统解锁销毁**！假如某个底层兼容实现用 Linux Unix Socket 的 [`SCM_RIGHTS`](https://man7.org/linux/man-pages/man7/unix.7.html) 队列在幕后托管 Fileport 传递的文件描述符，在取出 fd 给接收方时必须格外小心：读取 `SCM_RIGHTS` 必须做到非破坏性复用，且绝不能在原进程里随意打开再关闭同一文件的辅助 fd，否则会悄无声息地把原进程数据库（如 [SQLite](https://www.sqlite.org/atomiccommit.html)）合法持有的写锁毁掉，直接引发数据损坏！

---

## 第二章：BSD / Darwin 层——`posix_spawn`、`kqueue`/Workloop/Turnstile/GCD 与 Darwin 网络栈

走出最内层的 Mach 微内核，外面紧紧包裹着一层源自 FreeBSD 并被苹果深度改造过的 **BSD / Darwin 层**。它提供了 POSIX 程序员熟悉的 `PID`、文件路径、Socket 与信号，但在进程派生、异步并发引擎和网络控制面上，苹果演化出了三套比标准 Linux 精细得多、也与整个上层框架强耦合的原生基础设施。

### 2.1 为什么 iOS 几乎不用 `fork()`：`posix_spawn`、`START_SUSPENDED`、`pid_suspend` 与无 `/proc` 探查

Linux 下常见的做法是先 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html)，再 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html)。iOS 普通第三方应用受沙箱约束，不能把任意创建进程当成可用的公共能力。对有权创建进程的系统组件来说，多线程 `fork()` 后只剩调用线程，其他线程手里的私有锁却可能被复制下来，具体例子见 [第一篇第 3.3 节](/posts/2026/cpu-and-kernel/)。若只是要带着指定文件描述符和属性启动新映像，[`posix_spawn()`](https://man7.org/linux/man-pages/man3/posix_spawn.3.html) 更合适。

因此，从 PID 1 `launchd` 到桌面外壳 [`SpringBoard`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/proc.cpp#L2013-L2021)，iOS 全系统创建进程统一走复合系统调用 **`posix_spawn()`**。单次系统调用就能在内核里原子完成：新建空壳 `Task` 与 [`proc`](https://man7.org/linux/man-pages/man5/proc.5.html)、执行 [`file_actions`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/spawn_internal.h#L467-L475)（打开/关闭/重定向目标 fd）、将父进程指定的一组预设 Mach 端口塞进子进程的 **[`PSPA_REGISTERED_PORTS`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/spawn_internal.h#L80-L88)** 数组、套上目标 **Persona** 与沙箱策略、最后把新 Mach-O 可执行文件连同 [`/usr/lib/dyld`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp) 和共享缓存全部装载映射到位。

[`POSIX_SPAWN_START_SUSPENDED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_exec.c#L2105-L2130) 解决的是启动顺序问题。看 [XNU 创建进程时处理挂起标志的分支](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_exec.c#L2105-L2131)，调用者可以先安排调试、异常端口或资源策略，再按相应接口恢复子进程。挂起和恢复要针对同一套挂起机制。映像已经映射并不表示代码和数据页都读进了内存，缺页仍然可以等到实际访问才处理。

与启动冻结一脉相承的，是 iOS 非常省电的后台生命周期控制——**[`pid_suspend(pid)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_proc.c#L5876-L5884) / [`pid_resume(pid)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_proc.c#L6103-L6111)**。当你按 Home 或上滑把一个 iOS App 切到后台几秒钟后，`runningboardd` / `SpringBoard` 并不会像传统桌面系统那样放任它在后台偷偷跑线程耗电，也不会立刻杀掉它让你下次重新冷启动，而是调 `pid_suspend()` 把该进程的挂起计数加 1：内核立刻冻结该进程的全部线程，不再给它分一微秒 CPU 时间片，但完整保留它的全部内存页。等你几分钟后点回这个 App，系统调用 `pid_resume()` 把挂起计数减回 0，所有线程瞬间原地苏醒无缝续接；只有当物理内存确实见底时，XNU 的 **Jetsam（`memorystatus`）** 机制才会按各进程后台优先级把最老的挂起进程成批杀掉腾出 RAM。

此外，Darwin 内核**根本不存在 Linux 的 `/proc` 虚拟文件系统**。想在 iOS 上查 CPU 核数、内存总量、网络接口表，或者查某个进程的虚拟内存区域文件路径、打开的文件描述符（包括 [`PROC_PIDFDSOCKETINFO`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/proc_info.h#L777-L785) 里的 Darwin 专属 TCP 状态码 `TSI_S_*`）和 Mach 端口统计，全部走两套纯二进制系统调用接口：**[`sysctl`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/sysctl.h)**（按整型 MIB 树查询和修改内核参数，如 `CTL_HW`、`CTL_KERN`、`CTL_NET`；注意 `sysctl.name`/`oidfmt` 遵循 `SYSCTL_OUT` 分段写出语义——缓冲不够返 [`ENOMEM`](https://man7.org/linux/man-pages/man3/errno.3.html) 时仍会写满能装下的部分并更新 `*oldlenp`，与 `name2oid` 不同）与 **[`proc_info`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L283-L291)**（如 [`PROC_PIDREGIONPATHINFO2`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L2315-L2323)、[`PROC_PIDLISTFDS`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/proc_info.h#L717-L725)、[`PROC_PIDTASKALLINFO`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/proc_info.h#L720-L728)）。

在进程治理、资源安全与信号投递上，Darwin/XNU 还内建了一整套 Linux 没有的系统级契约：
- **XNU 进程治理基础设施**：**OpenBSM 审计会话（Audit Sessions）**（`asid`/`auid`、`auditon`、[`setaudit_addr`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L538-L546)、[`audit_session_self`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L645-L653)/`port`/`join`）把 XPC 与钥匙串会话绑定到同一登录上下文；**Coalitions（进程联盟）** 把相关进程编入资源与 Jetsam 联合账本；**Jetsam 脏状态追踪（[`PROC_INFO_CALL_DIRTYCONTROL`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L3316-L3324) / [`PROC_DIRTY_ALLOWS_IDLE_EXIT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/proc_info.h#L842-L850)）** 让 [`libxpc`](https://developer.apple.com/documentation/xpc) 事务明确告知 `runningboardd` 某个守护进程当前是否“干净可空闲退出”；**Work Intervals（[`work_interval_ctl`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L781-L789)）** 为实时音频与渲染线程提供可跨线程加入的内核工作组端口（`os_workgroup`）；**Guarded File Descriptors（[`guarded_open_np`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L670-L678)/[`guarded_close_np`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L671-L679)/[`change_fdguard_np`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L673-L681)）** 给关键 fd 贴上 64 位守卫令牌（[`GUARD_CLOSE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L2608-L2616)/[`GUARD_DUP`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L2611-L2619)/[`GUARD_SOCKET_IPC`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/proc_info.c#L2614-L2622)），一旦别的库代码误调普通 [`close()`](https://man7.org/linux/man-pages/man2/close.2.html) 立刻触发 [`EXC_GUARD`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/exception_types.h#L96-L108) 强杀定位 bug；此外还有按线程/进程限速磁盘的 `iopolicysys`（`IOPOL_THROTTLE`/`UTILITY`/`IMPORTANT`）、查询 macOS 系统完整性保护状态的 `csrctl`、携带结构化命名空间与错误码的 **[`terminate_with_payload`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L822-L830) / [`abort_with_payload`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L823-L831)**、查询共享缓存基址的 [`shared_region_check_np`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L444-L452) 以及记录系统关键事件的 `record_system_event`（64 B 事件头 + 96 B 载荷）。
- **Darwin 用户态信号跳板 ABI（[`_sigtramp`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L400-L408)）与 `__DATA,__crash_info`**：与 Linux 靠内核 vDSO 注入 `__kernel_rt_sigreturn` 不同，Darwin 的 [`sigaction()`](https://man7.org/linux/man-pages/man2/sigaction.2.html) 传入的是 24 字节的 **[`struct __sigaction`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L99-L107)**，里面显式携带用户态 `libsystem_platform` 提供的跳板指针 **`sa_tramp`（`_sigtramp`）**（而输出参数 `oldact` 只有 16 字节、不含 `sa_tramp`）。投递信号时，XNU 先从目标栈 [`SP`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881) 向下避开 128 字节红区，压入由 `siginfo_t`（104 B）+ `ucontext64_t`（56 B）+ `mcontext64_t`（816 B）组成的 [`DarwinSigFrame`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L373-L381)，把 `(handler, infostyle [UC_TRAD=1 / UC_FLAVOR=30], dsig, &si, &uc)` 装进 `x0–x4`、[`orig_pc`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L580-L588) 放进 `lr`，然后跳入 `_sigtramp`；用户处理器跑完后由 `_sigtramp` 调 [`sigreturn(uc, infostyle)`](https://man7.org/linux/man-pages/man2/sigreturn.2.html) 归还现场（另外调用 `sigreturn(0, UC_SET_ALT_STACK / UC_RESET_ALT_STACK)` 仅切换备用栈标志而不恢复寄存器）。而当苹果系统库主动中止进程时，会把可读崩溃原因写入 Mach-O 的 **`__DATA,__crash_info`**（`crashreporter_annotations_t`）段供崩溃日志采集器读取。

---

### 2.2 `kqueue`、72 字节 `kevent_qos_s`、Turnstile、`EVFILT_WORKLOOP` 与 GCD 引擎

[第一篇第 4.1 节](/posts/2026/cpu-and-kernel/) 里用 [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html) 等一组 fd，信号可以转成 [`signalfd`](https://man7.org/linux/man-pages/man2/signalfd.2.html)，定时器用 `timerfd`，进程退出可以等 `pidfd`。Darwin 的 [`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) 则把事件种类写进 `filter` 字段。同一个 `ident`，选了不同的 filter，可能是 fd、进程号，也可能是 Mach 端口名。

把 [XNU 的 kevent_qos_s](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L115-L134) 和 [iDroid 的 Kev](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/kevent.cpp#L72-L85) 并排看。`ident` 到 `qos` 共 16 字节，`udata` 占 8，`fflags` 和 `xflags` 合占 8，`data` 占 8，最后 `ext[4]` 再占 32，刚好 72 字节。项目用 `static_assert` 检查这个大小。旧版 `kevent`、`kevent64` 的用户缓冲布局各不相同，不能拿 72 当它们的数组步长。

```c
/* XNU 现代异步事件核心结构：精确 72 字节 (对应 kernel/kevent.cpp 中的 Kev) */
struct kevent_qos_s {
    uint64_t ident;    /* 事件主体标识：fd 编号 / PID / 信号号 / Mach Port Name / 定时器 ID */
    int16_t  filter;   /* 事件过滤器类型：
                          EVFILT_READ / EVFILT_WRITE / EVFILT_SOCK (套接字连接与半关闭状态)
                          EVFILT_VNODE (文件改名/删除/写入/属性变化)
                          EVFILT_PROC (子进程 fork/exec/exit) / EVFILT_SIGNAL / EVFILT_TIMER
                          EVFILT_USER (用户态 NOTE_TRIGGER) / EVFILT_MEMORYSTATUS (Jetsam 水位)
                          EVFILT_MACHPORT (直接监听 Mach Port 或 Port Set!)
                          EVFILT_WORKLOOP (串行工作循环同步/异步协调!) */
    uint16_t flags;    /* EV_ADD | EV_DELETE | EV_ENABLE | EV_DISPATCH | EV_ONESHOT | EV_EOF... */
    int32_t  qos;      /* 携带 QoS 优先级位图与 _PTHREAD_PRIORITY_EVENT_MANAGER_FLAG 标记 */
    uint64_t udata;    /* 用户态私有上下文指针 (内核原样透传回来) */
    uint32_t fflags;   /* 过滤器专属细分标志 (如 NOTE_EXIT / MACH_RCV_MSG / NOTE_TRIGGER) */
    uint32_t xflags;   /* 扩展标志 */
    int64_t  data;     /* 过滤器返回数据 (可读字节数 / 定时器触发次数 / 子进程退出码) */
    uint64_t ext[4];   /* 扩展槽位：EVFILT_MACHPORT 用于传接收缓冲地址与大小，EVFILT_TIMER 传宽容度 */
};
```

注意 **[`EVFILT_MACHPORT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event.h#L76-L84)** 里的一项极高效率的合并优化：当你给 [`kevent_qos()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L896-L904) 传入一块数据缓冲（[`data_out`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L882-L890) + [`KEVENT_FLAG_STACK_DATA`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L138-L146)）并在 `EVFILT_MACHPORT` 上带上 [`MACH_RCV_MSG`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L1006-L1026) 时，一旦端口来信，**XNU 会在同一次 `kevent_qos` 返回里直接把整封 Mach 消息体（连同 [`audit_token_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L755-L765)）从 [`data_top`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/kevent.cpp#L1880-L1888) 往下拷进你的数据缓冲里**，顺手在 `ext[0]` 和 `ext[1]` 标明消息地址与长度！原本需要“先 `kevent` 醒来知道哪个端口可读，再单独调一次 [`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) 收信”的两次系统调用，被压缩成了一次完成！

但苹果并没有止步于让开发者自己手写 `while (1) kevent(...)` 循环。如果你写过 iOS 代码，就会发现几乎没人直接调 [`pthread_create()`](https://man7.org/linux/man-pages/man3/pthread_create.3.html)，大家全把异步回调扔给 **[GCD](https://developer.apple.com/documentation/dispatch)（Grand Central Dispatch，`libdispatch`）** 的队列或 **[`dispatch_workloop_t`](https://github.com/apple-oss-distributions/libdispatch/blob/2361ffb78a76f7ee488cd052eb0bc5c767118bf9/src/event/event_kevent.c)**。这里先做一次反事实推演：如果由用户态自己建固定数量的线程池去轮询 `kqueue`，会撞上两堵墙——第一，如果某几个工作线程在做磁盘 I/O 或同步等锁时阻塞了，固定池很快全部堵死，或者盲目开几百条线程把手机栈内存和上下文切换打爆；第二，用户态线程池根本看不见内核里正在等待它的高优先级调用者，一旦低优先级工作线程持有着一个串行 Workloop 锁、而高优先级 UI 线程正在等这个 Workloop，纯用户态调度根本无法跨线程/跨进程传递优先级继承！

苹果的解法是把线程池调度与优先级继承彻底下沉进 XNU 内核，构建了 **[`EVFILT_WORKLOOP`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L82-L90) + `XNU Turnstile` + `pthread workqueue`** 的铁三角闭环：

进程初始化时，`libpthread` 通过 **[`bsdthread_register()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/threads.cpp#L336-L345)** 向 XNU 内核一次性登记线程启动入口、工作队列入口 `wqthread`、`pthread_t` 结构体大小以及 `dispatchqueue_offset`、[`tsd_offset`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/threads.cpp#L461-L469)、[`mach_thread_self_offset`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/threads.cpp#L179-L190) 等关键偏移量。此后用户态创建 `dispatch_workloop_t` 时，不再自己开常驻线程，而是通过 [`kevent_id(..., KEVENT_FLAG_WORKQ | KEVENT_FLAG_WORKLOOP)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L902-L910) 在内核里建一个按 ID 索引的动态 Workloop `kqueue`，并把该服务的 `EVFILT_MACHPORT` 挂上去。具体调度交互走 [`workq_kernreturn()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/pthread/pthread_workqueue.c#L3711-L3719) 的一组操作码（[`WQOPS_QUEUE_REQTHREADS`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/pthread/pthread_workqueue.c#L3737-L3745) / `REQTHREADS2` 按需请线程、`THREAD_RETURN` 归还线程、`KEVENT_RETURN` / `WORKLOOP_RETURN` 归还并同步提交新 kevent、[`SHOULD_NARROW`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/threads.cpp#L1041-L1049) 检测过载收窄）：内核严格区分**受限队列（Constrained，活跃线程数 `wq_thactive_count` 受物理核数上限约束，线程阻塞时立刻让出名额）**、**超额队列（Overcommit，不受核数限制）**、独占的**事件管理器线程（Event Manager）**，以及支撑现代 Swift `async/await` 任务的 **Swift Concurrency 协作线程池（[`WQ_FLAG_THREAD_COOPERATIVE = 0x01000000`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/pthread/pthread_workqueue.c#L2945-L2953)）**——如果内核在向 `wqthread` 传递标志位时漏掉了 `WQ_FLAG_THREAD_COOPERATIVE`，`libdispatch` 会把该线程误当成普通根队列线程，导致所有 Swift 异步任务永久饥饿！此外，内核把就绪事件数组排在 `pthread_t` 下方、把合并收进来的 Mach 消息体排在事件数组下方，且每次工作线程调用 `THREAD_RETURN` 归还回休眠池时，必须彻底清除本轮领养的 Mach Thread [Voucher](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_voucher.c)，绝不能把上一个请求的 QoS 或 Persona 污染到下一个任务。

现在看一条高优先级 XPC 请求到达时的完整内核联动轨迹：

```text
客户端发出 XPC/Mach 消息 (消息头携带高优先级 USER_INTERACTIVE Voucher)
  │
  ▼ XNU 内核把 ipc_kmsg 放进目标端口队列，激活挂载其上的 EVFILT_MACHPORT knote
目标进程的 EVFILT_WORKLOOP (平时零常驻用户态线程空转!)
  │ 1. 若该 Workloop 当前正被另一条低优先级线程占着，XNU 立刻经由【Turnstile 等待队列对象】
  │    把新到达消息的高优先级 QoS 动态传递给当前持锁/占用 Workloop 的线程 (跨线程/跨进程优先级继承!)
  │ 2. 若该 Workloop 空闲，内核评估本进程当前活跃工作线程数与 CPU 核数并发上限：
  ▼
XNU 内核 pthread workqueue 线程池调度器
  ├─ 池里有休眠空闲线程 ──► 直接唤醒它，并将其有效 QoS 抬升至消息 Voucher 指定的优先级
  └─ 无空闲且未达并发上限 ──► 内核直接凭空派生一条新工作线程加入线程池
  │ 内核直接把该工作线程的 PC 拨向 bsdthread_register 登记的 workq_func，
  │ 并把刚刚就绪的 kevent_qos_s 事件数组与收好的 Mach 消息体直接拍到它的线程栈上！
  ▼
用户态 libdispatch Workloop 醒来直接执行业务回调
  │ 回调跑完，工作线程调用 workq_kernreturn(WQOPS_THREAD_RETURN) 交还自己回内核休眠池等待下次征调
```

正是这套由内核直接掌管的 `EVFILT_WORKLOOP` + [`Turnstile`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/turnstile.c) 优先级传递 + `pthread workqueue` 自动弹性伸缩引擎，让 iOS 上百个拆分极细的系统守护进程在空闲时几乎零线程占用，一旦有高优先级触摸或 XPC 涌入又能瞬间按正确 QoS 唤醒大核执行，彻底消除传统线程池的呆滞与优先级反转。

---

### 2.3 `/dev/fsevents` 与 Darwin 三层网络基础设施（NECP、`configd`/双轨 DNS、Skywalk）

在文件系统变更监听上，虽然 [`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) 提供了 [`EVFILT_VNODE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/vfs/vfs_fsevents.c#L2441-L2449)，但它要求监听者必须为**每一个被盯住的目录或文件单独打开一个 `fd`**——如果想监控整个磁盘或成千上万个目录（比如 Spotlight 索引或备份服务），瞬间就会耗尽整个进程的 [`RLIMIT_NOFILE`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) 文件描述符上限。因此 Darwin 在内核 VFS 层内置了一个全局字符设备 **[`/dev/fsevents`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fsevents.h)**。它采用两阶段描述符模型：监听进程（如 `fseventsd`）先 [`open("/dev/fsevents")`](https://man7.org/linux/man-pages/man2/open.2.html) 拿到控制描述符，再立刻调用 **[`ioctl(FSEVENTS_CLONE)`](https://man7.org/linux/man-pages/man2/ioctl.2.html)** 向内核克隆出一枚属于自己的私有事件队列描述符，同时传入自己关心的事件类型位图、需要屏蔽的设备列表、环形队列深度上限以及紧致/扩展输出格式标志，并可随时通过 [`FSEVENTS_GET_CURRENT_ID`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fsevents.h#L153-L161) 查询最新单调事件时间戳 ID。此后全机任何进程在任何目录上执行创建、删除、改名、写关闭或改权限时，XNU 都会在 VFS 路径里顺手把一条携带路径与文件元信息（[`FSE_ARG_FINFO`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fsevents.h#L115-L123)：inode、设备号、权限、UID、文档 ID）的轻量记录塞进各订阅者的环形队列。这里还有一条保证系统吞吐不被慢消费者拖垮的关键语义——**非阻塞丢弃与 [`FSE_EVENTS_DROPPED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fsevents.h#L69-L77) 哨兵**：全机文件写入绝不能因为某个监听者读得慢或已挂起而被内核阻塞；一旦某个订阅者的定长环（例如 1 MiB）写满，内核直接丢弃后续事件并置上溢出标志，等监听者再次来读时向其投递一条显式的 `FSE_EVENTS_DROPPED` 记录，通知上层“中间有事件漏掉，请自行扫描目录校准”，而不是静默丢失路径变更。

与此同时，Darwin 的 **VFS 文件系统接口**也远远超出了传统 POSIX `stat`/`open` 的范畴，苹果框架重度依赖七组专有系统调用与块设备设施：第一是位图驱动的批量属性查询 **[`getattrlist`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/vfs/vfs_attrlist.c#L3454-L3478) / `setattrlist` / `getattrlistbulk`**（通过 `struct attrlist` 勾选所需属性位，变长字符串用 [`attrreference_t`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_fs.cpp#L490-L495) 相对偏移打包，用来读取卷能力位 `ATTR_VOL_CAPABILITIES` / `VOL_CAP_FMT_CASE_SENSITIVE`、创建时间 [`ATTR_CMN_CRTIME`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_fs.cpp#L1900-L1908)、跨改名持久文档号 `ATTR_CMN_DOCUMENT_ID` + `UF_TRACKED` + `FSIOC_CAS_BSDFLAGS` 以及卷真实 ID `ATTR_CMNEXT_REALFSID`）；第二是按持久化文件 ID 直开文件的 **`openbyid_np(fsid_t, objid)`** 与反向查路径的 **`fsgetpath` / `fsgetpath_ext`**（支撑 `NSURL.fileReferenceURL` 的 volfs 格式 `.file/id=<vol>.<inode>` 与书签）；第三是禁止路径任意一级穿越符号链接的特殊前缀 **`/.nofollow/`**（内核 `CN_NOFOLLOW_ANY`）以及线程私有工作目录 **`__pthread_chdir` / `__pthread_fchdir`**；第四是 [APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf) 原生零拷贝克隆 **`clonefileat`**、支持原子交换两文件的 **[`renameatx_np(RENAME_SWAP | RENAME_EXCL)`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_fs.cpp#L3557-L3573)**、统计目录空间的 APFS `fsctl`（`'J'` / `DIR_STATS_OP`）、建文件时直接指定 Data Protection 安全等级的 **`open_dprotected_np`**，以及带 `kauth_filesec` 扩展 ACL 的 `*_extended` 调用家族（如 [`fchmod_extended`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_fs.cpp#L3185-L3204)）；第五是内核代码签名与隔离 [`fcntl`](https://man7.org/linux/man-pages/man2/fcntl.2.html)（`F_ADDSIGS`、`F_CHECK_LV`、`F_ADDFILESIGS_FOR_DYLD_SIM`）；第六是块设备与 [`.dmg`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/udif.go) 挂载栈（带缓存块设备 `/dev/disk*` vs. 原始字符设备 `/dev/rdisk*`、`DKIOC*` 包括 `DKIOCUNMAP` 回收块、虚拟磁盘驱动 `IOHDIXController` / `AppleDiskImagesController` 配合 `diskarbitrationd` 与 `KernelEventAgent`）。

而在网络与系统通知层上，除了标准 BSD Socket 之外，苹果叠了四层彼此咬合的控制面与数据面基础设施：

第一层是 **[NECP](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.h)（Network Extension Control Protocol）**。与 Linux 靠 [`netd`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/RouteController.cpp) + [`fwmark`](https://android.googlesource.com/platform/system/netd/+/android-15.0.0_r1/server/FwmarkServer.cpp) 规则表决定流量走向不同，XNU 在内核里建了一套由**策略会话（[`necp_session`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.c#L320-L328)）** 与**客户端路径评估器（`necp_client`）** 组成的前置策略引擎：`configd` 和 VPN 扩展（`NEPacketTunnelProvider` 配合 `utun` 虚拟隧道接口）通过 [`necp_session_open()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.h#L1660-L1668) 往内核下发全局策略规则（例如哪些 App 必须走某块接口、哪些流量禁止走蜂窝网）；而现代 iOS 的核心网络框架 **[`Network.framework`](https://developer.apple.com/documentation/network)**（WebKit/Safari、URLSession、App Store 和绝大部分系统守护进程底层全走它）在发送第一个 TCP SYN 或 UDP 包之前，必须先调 **[`necp_open()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.h#L1655-L1663)** 打开一个 NECP 控制描述符，再调 **[`necp_client_action()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.h#L1657-L1665)** 向内核注册一个 `necp_client` 并填入目标域名/IP/端口/协议参数，请内核套用上述策略评估路径（检查当前有没有活跃物理接口 `en0`？有没有有效默认路由？策略规则是不是要求流量改道 VPN 扩展？）。**只有内核的 NECP 状态机明确回复 [`NECP_CLIENT_RESULT_NETAGENT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.h#L750-L758) / `Satisfied`（路径已满足）并为其分配好流标识（Flow），`Network.framework` 才会真正调用 Darwin 专属的复合系统调用 [`connectx()`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L816-L824)（单次陷入合并源地址绑定、目标连接以及 TCP Fast Open 首发数据）建立连接！**（此外 Darwin 还提供多路径 TCP 协议族 `AF_MULTIPATH` 与批量收发包系统调用 `recvmsg_x`/`sendmsg_x`。）

NECP 还有两个很关键的高级语义：第一是**跨进程 client 移交**——例如无线屏幕镜像时，`airplayd` 先建好并评估完一个 NECP client，随后把它的 client UUID 移交给负责音视频流传输的 `avconferenced` 进程去接管继续操作；第二是**路径变更实时唤醒**——一旦底层宿主机从 Wi-Fi 切到 5G、或者本机源 IP 与默认路由发生变化，内核必须立刻把所有活跃 NECP 描述符置为可读（通过 `kqueue` 唤醒所有正在监听的 `Network.framework` 客户端重算路径）。此外，现代 Safari 访问网页时会优先尝试基于 UDP 443 的 **HTTP/3（QUIC）**，而 QUIC 强依赖完整的 NECP 多流路径迁移状态；如果内核尚未实现 QUIC 所需的全部 NECP 流细节，对 UDP 443 的 `connectx()` 明确返回 **[`ENETUNREACH`](https://man7.org/linux/man-pages/man3/errno.3.html)**，WebKit 就会立刻按照 RFC 规范平滑降级回成熟的 TCP HTTPS，保证所有网页正常打开。

第二层是 **`configd`（`SCDynamicStore`）、双轨 DNS、Darwin [`PF_ROUTE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L521-L529) / [`PF_SYSTEM`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L535-L543) 与 Apple80211 Wi-Fi 控制面**。在 iOS 上，静态网络配置保存在 `/Library/Preferences/SystemConfiguration/preferences.plist`（通过 `CurrentSet` → `Sets` → `NetworkServices` 与 `__LINK__` 引用组织服务排序），运行期全机接口 IP、默认网关、主活跃网络服务（`State:/Network/Global/IPv4`）、DNS 配置（`State:/Network/Global/DNS`）以及代理（`State:/Network/Global/Proxies`）由 **`configd`** 维护在 **`SCDynamicStore`** 动态键值库里；查询内核路由表走 `{CTL_NET, PF_ROUTE, 0, AF_INET, NET_RT_FLAGS, RTF_GATEWAY}` 返回紧致排列的 [`struct rt_msghdr`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/dns/idroid-dns.c#L367-L375) 与 4 字节对齐的 `sockaddr`（按 `RTA_*` 掩码排列）。iOS 内部并存**两条独立的 DNS 解析通道**（走 `Network.framework` 的应用经 XPC 访问 `com.apple.dnssd.service`，而走 BSD [`getaddrinfo()`](https://man7.org/linux/man-pages/man3/getaddrinfo.3.html) 的 C/C++ 库依赖 [`mDNSResponder`](https://www.rfc-editor.org/rfc/rfc6762)，均需遵循 RFC 1035 报文格式与 RFC 6761 `localhost` 解析规则；在纯 IPv6 蜂窝 [464XLAT](https://www.rfc-editor.org/rfc/rfc6877) 缺少 IPv4 网关时，必须向 `configd` 额外发布匹配根域 `MatchDomains = [""]` 的补充解析器以防 `mDNSResponder` 判定断网）。

在接口事件与 Wi-Fi 控制面上，XNU 使用专属协议族 **`PF_SYSTEM`**：其中 **`SYSPROTO_CONTROL`** 通过 `CTLIOCGINFO` 把反向域名转换成内核控制 ID（例如系统流量统计服务 `com.apple.network.statistics` 即 **`ntstat`**），而 **`SYSPROTO_EVENT`** 广播 24 字节头 `KevHeader` 的内核网络与无线事件（如 [`KEV_NETWORK_CLASS`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/net/necp.c#L2167-L2175) 的 `KEV_DL_LINK_ON/OFF`，以及 `KEV_IEEE80211_CLASS` 的 `SCAN_DONE`/`ASSOC_DONE`/`LINK_CHANGED`）；iOS 的 `wifid` 与设置面板则通过 **`SIOCGA80211`（`0xc02869c9`）** / **`SIOCSA80211`（`0x802869c8`）** 传入 40 字节 `apple80211req` 请求（读取 SSID/BSSID/RSSI/噪声/信道/功率、发起 `SCAN_REQ` 并循环拉取 `SCAN_RESULT` 直到 `EIO` 结束），热点加密能力则直接解析原始 IEEE 802.11 信标里的 **Information Elements TLV**（类型 `0` 为 SSID、`1/50` 为速率、`48` 为 RSN 安全信息，内含 OUI `00:0f:ac` 的 CCMP 与 PSK/SAE/802.1X 认证套件）。

第三层是 **[Skywalk](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/skywalk/os_skywalk.h) 用户态零拷贝网络通道**。对于极低延迟或高频小包数据面，传统内核协议栈的 `mbuf` 分配与用户/内核态频繁切换成了瓶颈。现代 XNU 引入了 **Skywalk** 框架——通过专属系统调用 `__nexus_open()` / `__channel_open()` / `__channel_sync()` 在内核与用户态进程之间建立共享内存交换枢纽 **`nexus`**，其中面向进程间点对点通信的形态叫 **User Pipe（用户管道）**：内核在共享内存里划出成对的定长数据包环（Packet Ring）、槽位（Slot）与缓冲片（Buflet）数组，发送进程填好包并更新环索引后调 `__channel_sync`，接收进程直接从同一块共享内存读走（例如 iOS 27 上音频服务与 `bluetoothd` 间传输编码后的 [A2DP](https://source.android.com/docs/core/connect/bluetooth) 蓝牙音频帧走的就是按键值配对的 Skywalk 用户管道）。

第四层是跨全系统的轻量级事件与剪贴板基础设施——**`notifyd`（`<notify.h>`）** 与 **`UIPasteboard`**。当不需要传复杂 XPC 字典、只需要通知几十个守护进程“定位变了”“网络切了”“闹钟改了”或共享一个 64 位整型状态字时，Darwin 全系统都走 `notifyd`（[`notify_post`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/dns/idroid-dns.c#L721-L733) 广播命名事件、`notify_register_dispatch` 订阅回调、`notify_set_state`/`notify_get_state` 读写共享 64 位状态值，极低开销且跨进程零轮询）。而在剪贴板上，iOS 的 **`UIPasteboard.generalPasteboard`** 施加了严格的隐私前台门控——后台进程或无前台状态的扩展无法读取系统剪贴板，只有当前应用处于 `UIApplicationStateActive` 时才可访问（与 macOS Carbon `PasteboardCreate(kPasteboardClipboard)` 的宽松策略截然不同）。

---

## 第三章：固件打包、加密归档与存储格式（IPSW / OTA / Cryptex / AEA / LZFSE / APFS / `.dmg`）

内核与系统调用底座彻底看清之后，现在退后一步看磁盘与固件本身。和 Linux 发行版直接给你一个解开就能跑的 `.tar.gz` 根文件系统不同，苹果官方发布的固件层层包裹在多套专有容器、加密校验归档和现代 [CoW](https://man7.org/linux/man-pages/man2/mmap.2.html) 文件系统里。要把一套完整未修改的 iOS 固件无损展开成可运行的根目录，必须把这四层格式全部摸透。

### 3.1 IPSW、OTA 与 OS / App Cryptex 分离拓扑

苹果为 iPhone、iPad 和 Mac 发布的完整恢复固件包叫 **[IPSW](https://github.com/blacktop/ipsw)**，它的最外层其实是一个标准 ZIP 归档（支持 HTTP `Range` 分片请求读取末尾 Central Directory 索引并做 ZIP CRC32 校验，因此工具完全不必先把 8–10 GB 的整包全部下完落盘，就能直接按需只拉取构建根文件系统所需的那几个成员）；而 Apple TV（tvOS）并不发布完整 IPSW，必须通过全量 **[OTA](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/ota.go)** 升级包提取系统镜像。

与 IPSW 直接内嵌整块 [APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf) 磁盘镜像不同，现代 OTA 升级包的载荷采用苹果专为增量与流式部署设计的 **[Apple Archive](https://developer.apple.com/documentation/applearchive)（[`AAR`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/aar.go)）** 格式（外层同样包裹在 AEA 加密归档或分块压缩流里）。一条 Apple Archive 流由连续的条目（Entry）组成：每个条目以 4 字节魔数 **`"AA01"`** 或 **`"YAA1"`** 加小端 `u16` 头部长度开头，随后是一串“3 字节字段名 + 1 字节类型编码 + 字段值”的变长字段（例如 `TYP` 标明文件 `'F'`/目录 `'D'`/软链接 `'L'`、`PAT` 为路径、`LNK` 为链接目标、`MOD` 为权限位、`YOP = 'E'` 标明外层 OTA 归档里的内层分段）；大块二进制数据字段（类型 `A`/`B`/`C`）在头部只声明字节长度，实际数据块紧跟在条目头之后按字段顺序连续流式排列。OTA 传输层还把整条 Apple Archive 流切成固定大小的压缩块，封装在 **`"pbz"` + 算法字母** 魔数的分块容器里（头部给出大端 `u64` 块大小，随后每块各自记录解压后大小与存储大小，两者相等即表示该块未压缩原文存储），并在外层通过 `payload.000`、`payload.001` 分片以及 **`links.txt`** 硬链接清单还原整棵根文件系统树——这样无需先拼出一个十多 GB 的完整块设备镜像，就能流式并发解包落盘。

拆开现代 iOS（例如 iOS 27）的 IPSW，真正决定整套系统能否运行的核心载荷只有四个成员：
- **[Device Tree](https://devicetree-specification.readthedocs.io/en/stable/devicetree-basics.html)（设备树，例如 `d27ap.dtree`）**：描述该机型全部硬件节点、屏幕参数、总线地址与芯片特性的二进制树，开机时交给 IOKit 组装硬件对象注册表；
- **System 卷镜像**：包含 `/sbin/launchd`、全部系统 App、系统框架资源文件、`/System/Library/xpc/launchd.plist` 总缓存与底层命令行工具；
- **OS [Cryptex](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/image.go) 镜像**：这是苹果从 iOS 16 开始推行的一项重要解耦架构。早年，高达数 GB 的全系统动态库总缓存 **[`dyld_shared_cache`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h)** 直接躺在只读加密密封的 System 卷里；哪怕只是修复一个 WebKit 浏览器的紧急安全漏洞，苹果也得重新编包、重新生成整卷哈希树、让全球用户下载好几个 GB 重刷整个系统分区。引入 **Cryptex（Cryptographically Signed Disk Image Extension）** 后，苹果把 `dyld_shared_cache` 单独剥离进一个可独立签名、独立热更新的 **OS Cryptex** 镜像，开机挂载到 **`/System/Cryptexes/OS`**！（不过必须留意跨设备差异：像 Apple Watch 的 watchOS 出于存储精简，至今**没有独立的 OS Cryptex**，它的共享缓存依然直接躺在 System 卷里；因此固件准备工具与加载器必须先查 `/System/Cryptexes/OS`，不存在时自动回退查 System 卷。）
- **App Cryptex 镜像**：体积小得多，专门承载 Safari 设置面板及相关独立升级组件，挂载到 **`/System/Cryptexes/App`**。

---

### 3.2 AEA 完整密码链（HPKE / HKDF / 链式 HMAC）与 LZFSE / LZRaven 高速压缩

从现代 [IPSW](https://github.com/blacktop/ipsw) 里解出来的 System 卷与 [Cryptex](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/image.go) 卷镜像，外层并不是裸磁盘镜像，而是封在 **AEA（Apple Encrypted Archive）** 格式里。很多人望文生义以为 AEA 不可解密，其实 AEA 协议支持多种加密配置（Profile）：用于苹果公开发布固件的 AEA 镜像属于“签名防篡改 + 公开解密密钥”的验证归档格式。

拆开一份 `AEA1` 文件，它的内部是一套逐级派生的严密现代密码链：文件头紧跟着一段受 [HMAC](https://www.rfc-editor.org/rfc/rfc2104) 认证的明文元数据区（Auth Data），里面包含指向苹果公开密钥服务的 `com.apple.wkms.fcs-key-url` 以及一个经过 **[HPKE](https://www.rfc-editor.org/rfc/rfc9180)（RFC 9180，`DHKEM(P-256) + HKDF-SHA256 + AES-256-GCM`）** 封装的密文块 `com.apple.wkms.fcs-response`。解密端先取回对应 PKCS#8 ECDSA P-256 私钥解开 HPKE 拿到基础密钥，再通过 **[HKDF-SHA256](https://www.rfc-editor.org/rfc/rfc5869)** 逐层派生出整棵密钥树——主密钥 **`AEA_AMK`** → 根头加密密钥 **`AEA_RHEK`** 与按簇号派生的簇密钥 **`AEA_CK`** → 簇头加密密钥 **`AEA_CHEK`**、数据段加密密钥 **`AEA_SK`** 与填充密钥 **`AEA_PAK`**。完整性校验则采用**反向/前向链式 HMAC-SHA256**：根头 HMAC 链入第 0 簇头 HMAC，每个簇头又覆盖下一簇头以及本簇全部数据段的校验和（**MurmurHash2-64** 或 SHA-256）；每个数据段用独立派生密钥与 IV 做 **AES-256-CTR** 解密后，再交给段内压缩算法（[`LZFSE`](https://github.com/lzfse/lzfse)、`LZVN`、魔数 `0x094d425a` 的 [`LZBITMAP`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/decmpfs.go#L131-L139)、`LZMA`/`XZ` 或 `zlib`）解压还原。

而在 AEA 内部、[OTA](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/ota.go) 分块流以及 [APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf) 透明压缩中，苹果大面积淘汰了传统慢速的 zlib/DEFLATE，转而使用两套自研压缩算法：主打极高解压吞吐的 **LZFSE**（结合 LZ77 滑动窗口匹配与基于 ANS 非对称数字系统的有限状态熵编码 **FSE**，在 [ARM64](https://developer.arm.com/documentation/ddi0487/latest) 上的解压速度可达 zlib 的 2 到 3 倍，同时压缩率持平甚至更优），以及在最新固件与 OTA 载荷（`pbzm` / 算法号 `0xD05`）中全面铺开的下一代算法 **[LZRaven](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/lzraven/lzraven.go)（[`COMPRESSION_LZRAVEN`](https://developer.apple.com/documentation/compression)）**。LZRaven 按 **512 KiB** 切片并带 `0xecca002b` 块头，内部由三层协同加速：前端采用类 LZMA 的 **14 状态 LZ77**（维护 `rep0..rep3` 四个高频重复距离与上下文自适应概率表）；熵编码层则采用 **8 路交错的自适应 4-bit 半字节 rANS（range Asymmetric Numeral Systems）编码器**（概率刻度 `probScale = 1 << 14`，借助 SWAR 4×16-bit 向量在单条 64 位寄存器运算里完成 CDF 查表与自适应更新，并在末尾 8 个 rANS 终态里直接打包 32 字节尾字面量）；解码完成后，还要经过一层 **指令集分支目标反滤波（Branch Unfiltering）**——专门把压缩前为了提高匹配率而把相对偏移转成绝对 PC 的 **ARM64 [`BL`](https://arm.jonpalmisc.com/latest_aarch64/bl.html)/[`ADRP`](https://arm.jonpalmisc.com/latest_aarch64/adrp.html)** 和 **x86 `CALL`/`JMP`** 指令逐条还原回原始相对跳转！

---

### 3.3 APFS 内部结构、SSV 加密哈希树、`decmpfs` 透明压缩与 HFS+/UDIF `.dmg`/稀疏镜像

把 AEA 剥开后，落到眼前的就是苹果现代闪存文件系统 **[APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf)（Apple File System）** 的完整磁盘镜像。而在安装旧版 macOS 商业软件、工具盘或系统镜像时，还会完整遇到苹果的整套历史与外围存储格式家族：
- **分区表层**：先识别 **GPT**（`EFI PART` 头与 APFS/HFS+ 分区类型 GUID）、传统 **Apple Partition Map（APM，`ER`/[`PM`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-pm.html)）** 或 **MBR（类型 `0xaf`）** 定位目标分区偏移；
- **[HFS+](https://developer.apple.com/library/archive/technotes/tn/tn1150.html) / HFSX（Apple TN1150）**：大端 1024 字节 Volume Header、以 **1904-01-01 UTC（`Unix - 2082844800`）** 为纪元的时间戳、由 Catalog / Extents-Overflow / Attributes 三棵 B-tree（带叶节点双向链表与末尾倒序记录偏移表）组织的文件系统；每个数据叉（`HFSPlusForkData`）内联 8 个物理区段、超出后溢出进 Extents B-tree；文件名采用 UTF-16BE 且把 `/` 与 `:` 互换转义；符号链接用类型 `slnkrhap`、文件硬链接用 `hlnkhfs+` 指向隐藏目录 `\0\0\0\0HFS+ Private Data/iNodeN`、目录硬链接用 [`fdrpMACS`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/hfs.go#L1326-L1339) 指向 `.HFS+ Private Directory Data\r/dir_N`；特别注意 32 字节 `com.apple.FinderInfo` 里存在经典的 `fdLocation == {-1, -1}`（`hfs_zero_hidden_fields`）代码签名杂物问题；
- **[UDIF](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/udif.go) `.dmg` 与稀疏镜像**：单文件磁盘镜像 **UDIF `.dmg`** 在文件末尾带 512 字节大端 **`koly`** 尾标（附整卷数据叉 CRC32），指向一段 XML `blkx` 表，里面每条分区映射封装在 204 字节 **`mish`** 头 + 40 字节分块条目里，支持 Zero、Raw、Ignore、早期苹果 **ADC（`0x80000004`）** LZ77、zlib、bzip2、[LZFSE](https://github.com/lzfse/lzfse) 与 LZMA/XZ 分块解压（加密镜像外层则包裹在 `encrcdsa`/`cdsaencr` 头部里）；而按需增长的稀疏镜像分两种——由目录、[`Info.plist`](https://developer.apple.com/documentation/bundleresources/information-property-list)、`bands/<hex>` 分片文件与 `token` 组成的 **Sparse Bundle（`UDSB`）**，以及以 4 KiB 大端 `sprs` v3 头加波段偏移表构成的单文件 **Sparse Image（`UDSP`）**。

回到 APFS，要把 APFS 镜像里的内容精准、无损地还原到宿主机目录并满足未修改固件的运行假设，必须吃透 APFS 的五块核心构造：

第一是 **APFS 容器的分层 B-tree 拓扑**。APFS 把物理磁盘组织成一个共享空间池——**NX 容器（Container）**，核心元数据结构是一套纯[写时复制](https://man7.org/linux/man-pages/man2/mmap.2.html)（CoW）的指针树：

```text
APFS 物理磁盘镜像结构 (块大小通常为 4096 字节):
  [NX Container Superblock (nx_superblock_t, 块 0 及检查点区最新事务 xid)]
    ├─► [Container Object Map B-tree (omap_phys_t)]: 把逻辑对象 ID (OID) + 事务号 (XID) 映射到真实物理块号
    │     (这层间接映射正是 APFS 能瞬间打零拷贝快照、崩溃原子回滚的数学根基!)
    └─► [APFS Volume Superblock (apfs_superblock_t)]: 指向卷根目录树根 OID
          └─► [File-System B-tree (按 (Inode ID << 4 | Record Type) 排序的键值对 B+ 树)]:
                ├─ INODE 记录 (uid/gid/mode/flags/mtime/nlink)
                ├─ DREC  目录项记录 (父 inode + UTF-8 文件名 -> 子 inode)
                ├─ FILE_EXTENT 物理数据区段记录 (逻辑文件偏移 -> 物理磁盘块号与长度)
                └─ XATTR 扩展属性记录 (包括最关键的 com.apple.decmpfs!)
```

第二是 **System 卷 SSV（Signed System Volume）加密密封与 Data 卷分离**。现代 iOS 和 macOS 在同一个 APFS 容器内划分了两个分工彻底隔离的逻辑卷：只读的 **System 卷** 在苹果出厂构建时，把整卷所有文件数据块和 File-System B-tree 元数据块一层层往上算出了一棵完整的 **Merkle 密码学哈希树（Seal）**（记录在 `integrity_meta_phys_t` 中；注意 iOS 27.2.1 的 SSV 完整性元数据已把 `im_hash_type` 从 SHA-256 `0x1` 升级为 **SHA3-256 `0x106`**！），根哈希由硬件安全启动链验签锁定——系统运行起来之后，**System 卷在物理与语义上绝对不可写**；一切运行时变更——用户照片、第三方 App 容器、系统偏好 plist、[SQLite](https://www.sqlite.org/atomiccommit.html) 数据库、缓存日志——全部落在挂载于 `/private/var`（macOS 挂载于 `/System/Volumes/Data`，通过 **`VolGroupUUID`**、合成节点 `/.resolve/33`、用户态文件系统框架 `com_apple_filesystems_lifs` 以及 `storagekitd` 依赖的 `AppleAPFSContainerScheme`/`AppleAPFSMedia` `disk1`/`disk2` 与 System 卷成对绑定）的可写 **Data 卷**里，并通过 APFS **Firmlink（硬性双向跨卷链接）** 在根目录视觉上拼成一棵统一的文件树。另外有一个启动细节：iOS 首次开机初始化流程中，`fsck` 和部分存储服务会去检查块设备 `/dev/disk0s1` 上是否存在合法的 APFS 结构，因此在脱离苹果物理 NAND 闪存运行时，往往还需要调用固件自带的 `newfs_apfs` 格式化出一块轻量级稀疏 APFS 磁盘镜像应付 `fsck` 检查，而真正庞大的系统文件树则直接平铺在宿主文件系统的根目录里以获取原生 I/O 性能。

第三是 **大小写敏感度与 Casefold 差异**。iOS 的 APFS 卷默认是**区分大小写（Case-Sensitive）** 的，这与 Linux ext4/f2fs 天然一致；但 macOS 传统上默认采用**保留大小写、查找时不区分大小写（Case-Insensitive / Casefold）**，且应用会通过 `pathconf(_PC_CASE_SENSITIVE / _PC_CASE_PRESERVING)` 与 [`getattrlist(ATTR_VOL_CAPABILITIES)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/vfs/vfs_attrlist.c#L3454-L3478) 主动探测卷特性。许多 macOS 应用在代码里把 `Resources/Icon.png` 写成 `resources/icon.png` 照样能打开——一旦把它们搬到区分大小写的 Linux 目录里就会报 [`ENOENT`](https://man7.org/linux/man-pages/man3/errno.3.html)，因此内核文件路径解析层必须针对 macOS 的用户/应用目录（如 `/Users/darwin/`）专门开启大小写折叠查找。

第四是 **[`decmpfs`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/decmpfs.h) 透明文件压缩（容易踩空的“全空文件”陷阱与全类型编解码）**。为了把十几 GB 的系统塞进紧凑闪存，APFS 对海量系统脚本、plist、资源文件甚至部分二进制启用了透明压缩标志 `UF_COMPRESSED`：在 APFS 的正常文件数据区（`FILE_EXTENT`）里，**这些文件的大小赫然是 0 字节！** 它们真正的内容被压缩后，藏在了扩展属性 **`com.apple.decmpfs`**（小文件直接内联在 xattr 里）或者独立的资源叉 **`com.apple.ResourceFork`**（大文件按 **64 KiB** 切片、每片独立压缩，便于内核随机按页 `pread` 而不用从头解压整份文件）中。`com.apple.decmpfs` 的头部固定 16 字节：4 字节魔数 `0x636d7066`（小端 ASCII `"cmpf"`）、4 字节 [`compression_type`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/decmpfs.h#L144-L152) 以及 8 字节小端原始解压后大小 [`uncompressed_size`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/decmpfs.h#L118-L126)。全部压缩类型按奇偶成对区分“内联在 xattr 中”还是“存放在 64 KiB 分块资源叉中”：类型 `1/9`（内联）与 `10`（资源叉）为未压缩原文，类型 `3/4` 为 **zlib**，类型 `7/8` 为 **LZVN**，类型 `11/12` 为 **LZFSE**，而较新固件里还广泛出现了类型 `13/14` 的 **[`LZBITMAP`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/decmpfs.go#L131-L139)**（针对位图与结构化数据的苹果轻量压缩）。不仅如此，如果某个 64 KiB 分块压完反而比原文大，编解码器会直接在原文前加一个算法专属的“未压缩标记字节”原样存盘（zlib 为低半字节 `0xf` 如 `0xff`、LZVN 为 `0x06`、LZFSE 为任意非 `'b'` 字节、LZBITMAP 为 `0xff`）；资源叉本身的索引表也分两套格式——历史最久的类型 `4` 采用经典 Mac Resource Fork 头加 `(offset, length)` 对表，而类型 `8/10/12/14` 则是干脆的 `n_chunks + 1` 个小端偏移量数组（末项指向资源叉末尾）。在真实 XNU 上，文件系统驱动在用户态 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html) 时透明解压这些字节；但离线把 APFS 镜像解包到 Linux 宿主目录时，Linux 根本不认识 `com.apple.decmpfs`，**解包器必须当场识别 `UF_COMPRESSED`、完整支持这五类编解码与两套资源叉分块表并还原出真实明文文件**，否则解出来满屏都是 0 字节空壳，系统一步都跑不动！

第五是 **硬链接与 Clone 语义**。APFS 镜像里同一份物理 inode 往往被多个目录项硬链接共享（或者通过 CoW Clone 共享相同物理块）。离线解包器遍历 File-System B-tree 时，先一次性建齐所有目录树，再按 inode 去重——每个物理文件内容只解压并落盘一次，其余指向同一 inode 的路径直接创建硬链接（或按需复制），把解压时间和手机闪存磨损压到最低。

---

## 第四章：可执行文件、`dyld_shared_cache` Slide v5 与 `launchd` 多平台启动链

根文件系统在磁盘上铺平之后，XNU 内核怎么把磁盘上的第一份静态二进制唤醒成一整棵运行中的 iOS 进程树？这一章把 Mach-O 格式、[`dyld_shared_cache`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h) 的 64 位链式重定位位布局、内核启动栈 [`KernelArgs`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp#L965-L973) 以及 PID 1 `launchd` 的按需交权轨迹串成一条严丝合缝的因果链。

### 4.1 Mach-O 格式与“一核六系统”的多平台共源机制

与 Linux 世界统一的 [ELF](https://gabi.xinuos.com/elf/) 对应，苹果全平台的可执行文件、动态库（`.dylib`）、驱动扩展包（`.bundle` / `.driver`）以及动态链接器 [`/usr/lib/dyld`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp) 本身，全部采用 **Mach-O** 格式。一个 Mach-O 文件在磁盘上既可以是单一架构的 **Thin** 二进制（以 32 位魔数 `0xfeedfacf` 开头），也可以是把多种架构切片（如 `arm64` 和 `arm64e`）拼在同一份文件里的 **Fat / Universal** 二进制（以大端魔数 `0xcafebabe` 开头，后接按 $2^{\text{align}}$ 字节对齐的 [`fat_arch`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/fat.h#L48-L64) 目录表——注意这和 Java `.class` 文件魔数相同，装载器通过核验大端切片数 `nfat_arch < 0x20` 加以区分）。

紧跟在 [`mach_header_64`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L70-L82) 后面的是一串紧密排列的 **Load Commands（加载命令）**，它们直接规定了内核与动态链接器的全部动作：
- **[`LC_SEGMENT_64`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L294-L302)**：定义每个内存段的虚拟地址、虚拟大小、文件偏移和初始/最大读写执行权限——包括常见的低 4 GiB 空白区，即空指针陷阱区 **[`__PAGEZERO`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L588-L596)**、只读代码段 **[`__TEXT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L593-L601)**、重定位后改只读的 **[`__DATA_CONST`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/common/DyldSharedCache.cpp#L329-L337)**、可写数据段 **[`__DATA`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L602-L610)** 以及保存符号表与重定位信息的 **[`__LINKEDIT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L620-L628)**； 这个大小并非写死，[macOS 的装载路径](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.cpp#L247-L264)还会按主程序实际声明的大小调整可用地址下界。
- **[`LC_LOAD_DYLINKER`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L276-L284)**：指定用户态动态链接器路径（统一为 `/usr/lib/dyld`）；
- **[`LC_MAIN`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L312-L320) / [`LC_UNIXTHREAD`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L267-L275)**：给出程序入口相对偏移与默认主线程栈大小；
- **[`LC_CODE_SIGNATURE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L299-L307)**：指向文件末尾内嵌的代码签名超级块（见第六章 6.2 节）；
- **[`LC_ENCRYPTION_INFO_64`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L316-L324)**：标记代码段是否被 App Store FairPlay DRM 加密（`cryptid == 1`）；
- **[`LC_BUILD_VERSION`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L322-L330)**：拿 `platform` 这个字段来说，macOS、iOS、tvOS 和 watchOS 分别是 1、2、3、4。到了 visionOS，[设备是 11，模拟器是 12](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/tvgraphics.go#L19-L29)。改一个整数，原来的 iOS 驱动就能拿去用了？翻一下 [fwprep 处理图形包的代码](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/tvgraphics.go#L65-L81)，这里还要准备平台对应的 Metal 扩展，[检查头部空间](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/tvgraphics.go#L225-L251)。平台号说明这份映像为谁构建，依赖的库和服务能不能接上，还得逐个看。

---

### 4.2 `dyld`、`dyld_shared_cache` 与 Slide Info v5 链式重定位精确位布局

在 [第二篇](/posts/2026/android-internals/) 第一章里，我们看到 Android 靠 [`Zygote`](https://source.android.com/docs/core/runtime/zygote) + [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 解决了托管应用冷启动慢和系统框架内存重复占用的问题；苹果原生生态以 [Objective-C](https://developer.apple.com/documentation/objectivec) / Swift / C++ 为主，没有 Java 虚拟机，也从不靠 `Zygote` 克隆 App。它解决同一个物理矛盾的方案叫 **[`dyld_shared_cache`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h)（共享动态库缓存）**。

假设一个 App 间接依赖几百个系统库。即使每个库都单独存一个文件，干净的只读代码页也能靠文件映射共享。麻烦在于，每次启动还要查依赖、绑定符号、修指针。几个进程如果把同一页各自改了一遍，原先能共享的页就变成了多份私有脏页。

苹果的解法是在出厂编译固件时，就把这几百个系统框架提前全局合并、去重重复字符串与 Objective-C 选择器表、排定彼此固定的相对偏移，打包成一套高达数 GB 的预链接巨型镜像集合——主缓存 **`dyld_shared_cache_arm64e`** 连同几十个编号子缓存（Subcache，例如 `.01`、`.02` 存放只读代码与常量，少量 `.dylddata` 子缓存集中存放全系统真正可写的全局变量与数据页，以及供符号化用的 `.symbols` 文件），由内核映射到全机所有进程共享的固定高地址段（未随机化基址通常从 `0x180000000` 起步）。

这里的 `slide` 是用户空间共享缓存相对于首选地址的偏移，和内核映像的 KASLR 是两回事。缓存整体平移后，镜像间的相对距离没变，内部的绝对指针却要跟着调整。`arm64e` 上还有一部分槽位带认证信息。下面只看磁盘上怎么找到这些位置，不能由此断定真机开机时一定一次性写完全部页。

苹果在现代 `arm64e` 共享缓存里设计了高度紧凑的 **[Slide Info v5](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L499-L544) 链式重定位（[Chained Fixups](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/include/mach-o/fixup-chains.h#L248-L269)）**：它干脆不再另存位置表，而是把“下一个待修复指针距离当前槽位有多少个 8 字节步长（`next`）”直接编码进**每一个待修复 64 位指针槽位本身的高位空闲比特里**，把同一 [16 KiB 页](https://developer.android.com/guide/practices/page-sizes)内所有待修复指针串成一条单向链表！

对照 [dyld_cache_slide_info5](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L499-L544)，先读 `version`、[`page_size`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L307-L315)、[`page_starts_count`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L309-L317) 和 [`value_add`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L313-L321)。16 KiB 是这里的示例，页面大小要读头字段。每页有一个 `uint16_t` 起点，`0xFFFF` 表示跳过整页。最容易混的是两个单位，[`page_starts`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h#L374-L382) 给的是页内**字节**偏移，后续 `next` 才按 8 字节计。两种槽位的位域见 [fixup-chains.h](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/include/mach-o/fixup-chains.h#L248-L269)。

```text
dyld_cache_slide_info5 64 位链式指针槽位 (raw) 精确比特布局:

  位段:   [63]   [62 : 52]    [51]   [50]    [49 : 34] / [41 : 34]      [33 : 0]
          ┌───┬─────────────┬──────┬───────┬──────────────────────────┬──────────────┐
auth = 0: │ 0 │ next (11b)  │      0 (保留)     │    high8 (8b)       │ target (34b) │
(普通指针) └───┴─────────────┴──────┴───────┴──────────────────────────┴──────────────┘
          解码结果: value = (value_add + target + slide) | (high8 << 56)

          ┌───┬─────────────┬──────┬───────┬──────────────────────────┬──────────────┐
auth = 1: │ 1 │ next (11b)  │ key  │addrDiv│      diversity (16b)     │ target (34b) │
(PAC指针) └───┴─────────────┴──────┴───────┴──────────────────────────┴──────────────┘
          解码结果: ptr = value_add + target + slide;  value = PAC_sign(ptr, key[IA/DA], diversity, addrDiv?&slot:0)
          (当关闭硬件 PAC 密钥且以 slide = 0 离线展开时，直接退化为纯裸指针: value = value_add + target!)

链式推进: 若 next == 0 则本页重定位结束；否则下一个待修复指针位于 current_offset + next * 8 字节处。
```


比如第 2 页（从 0 数），`page_size = 0x4000`、`start = 0x28`，第一项离映射开头就是 `0x8028`。若 `next = 3`，下一项应在 `0x8040`。拿这两个偏移对照 [fwprep 读页表和推进链的循环](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/cache.go#L557-L618)，第一步把 start 原样加上去，第二步才乘 8。

把 `cache.go` 里跟地址有关的几行抽出来，写成一个只读的 Go 小函数。传进来的 `mapping` 已经从当前映射的文件偏移处切好，`start` 也已经排除了表示本页没有重定位项的 `0xffff`。

```go
func walk(mapping []byte, page, pageSize, start uint32) bool {
    off := uint64(page)*uint64(pageSize) + uint64(start)
    for off+8 <= uint64(len(mapping)) {
        raw := binary.LittleEndian.Uint64(mapping[off : off+8])
        next := (raw >> 52) & 0x7ff
        fmt.Printf("%#x -> next=%d\n", off, next)
        if next == 0 {
            return true
        }
        off += next * 8
    }
    return false
}
```

假设 `0x8040` 那一项的 `next` 是 0，这段代码也会先打印 `0x8040` 再退出。把判断挪到打印前面，最后那项就漏了。原来的 `fwprep` 还要在原地写回指针，所以得先从旧值里取出 `next`，写完再去读这个字段就晚了。

iDroid 给 guest 安排了固定的共享缓存基址，`fwprep` 因而能按 `slide = 0` 提前展开这些链。[缓存准备代码的文件说明](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/cache.go#L26-L61) 还列了和线程指针、宿主指令支持相关的改写。位于可执行段的指令处理和数据页里的指针重定位是两件事，数量也要按具体缓存统计。
- 多个进程映射同一份准备好的文件，干净的只读代码页就有机会一直共用。若运行时还要修改某个调用点，该页的共享情况就得另看。
- 数据映射用 [`MAP_PRIVATE`](https://man7.org/linux/man-pages/man2/mmap.2.html) 时，各进程写到哪一页，哪一页才需要分开。子缓存有几个、怎样命名，以这份缓存的映射表为准。

当内核把主可执行文件 Mach-O、共享缓存和 [`/usr/lib/dyld`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp) 全部映射到位，准备把 `PC` 拨向 `/usr/lib/dyld` 入口之前，内核必须在主线程初始栈顶按 XNU 的专属二进制契约压入 **[`KernelArgs`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp#L965-L973)**（与 [第二篇](/posts/2026/android-internals/) 第 2.2 节 Linux [ELF](https://gabi.xinuos.com/elf/) 的 `auxv` 形成精准镜像对照）：

```text
XNU ARM64 启动栈布局 KernelArgs (低地址 SP -> 高地址):
  [ exe.mh         ]  ◄── 主可执行文件 mach_header_64 映射地址 (Linux 靠 auxv AT_PHDR，XNU 直接放栈顶!)
  [ argc           ]
  [ argv[0..argc-1], NULL ]
  [ envp[0..nenv-1], NULL ]
  [ apple[]: 苹果专属环境变量风格契约数组, 以 NULL 结尾 ]
      ├─ "executable_path=/private/var/..."   (★ 必须经 vn_getpath 规范化软链接，否则 NSBundle 前缀校验全部失败!)
      ├─ "ptr_munge=0x..."                    (混淆 jmp_buf 等敏感内部指针的每进程随机掩码)
      ├─ "main_stack=top,size,lo,0"           (主线程栈精确几何边界，供 libpthread/GCD 探测栈范围)
      ├─ "executable_file=dev,ino" & "dyld_file=dev,ino"
      ├─ "executable_cdhash=<40位十六进制>"    (本例取主程序 CodeDirectory 的 SHA-256 前 20 字节)
      ├─ "arm64e_abi=os"                      (声明按系统级 arm64e ABI 语义运行)
      ├─ "th_port=0x..."                      (主线程自己的 Mach Port Name，libpthread 启动即用)
      └─ "stack_guard=0x..." & "malloc_entropy=0x...,0x..."
```

同时，`dyld_shared_cache` 绝不只是把一堆代码段物理拼在一起那么简单——它还把整个 Objective-C 运行时（`libobjc.A.dylib`）与现代 **`dyld4`** 启动加速所需的核心只读索引表全都在出厂构建时预先算死固化在里面：
- **Objective-C 预优化表（[`objc_opt_t`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/common/DyldSharedCache.cpp#L1920-L1928)）与相对方法列表**：iOS 上所有 UI 框架都运行在 Objective-C 动态派发之上，如果每个 App 启动时都要现场遍历 400 个框架去给几十万个选择器字符串（Selector）去重、合并类哈希表和协议表，冷启动依然会卡住好几百毫秒。共享缓存直接内嵌了只读的全局 Selector 完美哈希表与类名哈希表；更巧妙的是，现代 `arm64e` 的类方法列表（`method_list_t`）不再存放 64 位绝对函数指针，而是改存 32 位**相对偏移量（Relative Method Lists，距当前结构地址的有符号 32 位位移）**——因为相对偏移不受 ASLR `slide` 影响，整块方法元数据彻底摆脱重定位写脏，永久保持全机物理只读共享！
- **`dyld4` 预构建闭包（[`PrebuiltLoader`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/Loader.cpp#L652-L660) / [`LaunchClosure`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/common/DyldSharedCache.cpp#L978-L986)）**：现代 `dyld4` 提前把系统二进制的依赖图、符号绑定结果和初始化顺序固化进共享缓存的预构建加载器里，进程启动时直接查预构建闭包完成绑定，跳过耗时的运行时前缀树（Export Trie）符号搜索；同时 `dyld` 在加载每个新镜像时，都会把它串进位于自己 [`__DATA_DIRTY,__all_image_info`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp#L1048-L1056) 段的全局已加载镜像链表里——这也是调试器、崩溃日志收集器和栈回溯符号化工具定位每个动态库基址的唯一权威账本。

在进程跳进 `dyld` 之前，XNU 内核除了在栈顶按 [`exec_copyout_strings`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_exec.c#L5691-L5699) 升序排列参数字符串并压好 `KernelArgs`，还会把另一页同等关键的只读页面钉在每个进程的固定高地址上——**Commpage（`0xFFFFFC000` 主只读页与 `0xFFFFF4000` 只读配置页）**。Linux 靠栈顶的 `auxv`（[`AT_HWCAP`](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html)）和 `vDSO` 函数向用户态通报 CPU 特性与时钟；XNU 干脆把核心数、硬件能力位图 **`cpu_capabilities64`**（例如 FP16、LSE、LSE2、RCpc、JSCVT、[PAuth](https://docs.kernel.org/6.12/arch/arm64/pointer-authentication.html)；注意绝不能误报苹果私有 ABI 扩展如 `SME`/`AMX`/`TPRO`）、时间基准参数、逻辑核数与内存页大小全部写进固定物理地址的 Commpage 里，让 [`libSystem`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp#L810-L818) 和 [`libdispatch`](https://developer.apple.com/documentation/dispatch) 用一条普通 [`ldr`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html) 零陷入直接读取。顺带交代三组在苹果固件二进制中零星出现、非苹果芯片上绝不能放任的专属底线约束：第一，**Apple 私有 [EL0](https://developer.arm.com/documentation/ddi0487/latest) 系统寄存器**——`S3_6_C15_C1_5`（**SPRR / TPRO**，苹果用于给 [`MAP_JIT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/mman.h#L127-L130) 与 [`MAP_TPRO`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/Loader.cpp#L1614-L1622) 内存页做每线程纳秒级 [W^X](https://developer.android.com/about/versions/10/behavior-changes-10) 权限翻转、免去 [TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html) Shootdown 的专有寄存器）、`S3_3_C13_C0_5`（ARMv9.2 SME 懒矩阵状态 [`TPIDR2_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr2_el0.html)）和 `S3_4_C15_C10_5/6`（苹果自研计数器 `ACNTPCT_EL0`），在非苹果硬件上执行它们都会触发 [`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html)；第二，**`libcorecrypto.dylib` 的 FIPS 140 开机自检（POST）**——每个进程启动时 `corecrypto` 会对自己的 [`__TEXT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L593-L601) 代码段做一次完整的 [HMAC-SHA256](https://www.rfc-editor.org/rfc/rfc2104) 完整性哈希校验，哪怕离线工具或运行时热打桩改动了它里面**哪怕 1 个字节的机器指令**，进程都会在初始化阶段当场中止，因此所有共享缓存补丁与热打桩都必须严格避开 `corecrypto` 的 `__TEXT`；第三，**macOS [`libsystem_malloc`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L1022-L1030) 的 xzone 40 位固定地址保留区**——macOS 堆分配器会硬编码尝试保留 `0x7180000000` 起的 24 GiB 高位虚拟地址（需 40 位用户虚拟地址空间），而许多 Android 手机内核只开了 39 位虚拟地址空间（上限 `0x8000000000` = 512 GiB 且高位被宿主占据），需要针对性补丁重定位。

这页 Commpage 里藏着一个在并发工程里构思极深、但一旦忽略就会让整机框架莫名卡死的字段：**偏移 `+0x180` 处的 [`_COMM_PAGE_CPU_QUIESCENT_COUNTER`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/arm/commpage/commpage.c#L232-L240)（全核静止计数器）**。为什么要造它？先想一想全 iOS 代码里调用频次最高的初始化原语——**`dispatch_once` / `os_once`**（每个单例、每个延迟初始化的全局表、每个 `NSString` 常量每次访问都要走它）。如果 `dispatch_once` 每次检查“这个单例是不是已经初始化完了”都像常规多线程代码那样执行一条带 [`Acquire`](https://en.cppreference.com/w/cpp/atomic/memory_order.html) [内存屏障](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)的 [`ldar`](https://arm.jonpalmisc.com/latest_aarch64/ldar.html)（回顾 [第一篇](/posts/2026/cpu-and-kernel/) 第 3.1 节的 ARM64 弱内存序！），成千上万次热路径读取都要被内存屏障拖慢。可如果不加 `Acquire` 屏障，线程 A 初始化完单例的字段、紧接着把 `token` 写成 `~0`（已完成），线程 B 在另一颗 CPU 核心上用普通无屏障 `ldr` 看到 `token == ~0` 后，ARM64 乱序执行引擎完全可能提前读到单例里还没对 B 可见的旧脏内存！

XNU 用一条基于全局时间静止点的数学构造，彻底省掉了热路径上的那条 `Acquire` 屏障：当线程 A 跑完初始化闭包后，它并**不立刻把 `token` 写成 `~0`**，而是先从 Commpage `+0x180` 读出当前的 `_COMM_PAGE_CPU_QUIESCENT_COUNTER` 值 $C_0$，把 $C_0$ 写进 `token`（此时 `token` 既不是“未开始 0”，也不是“对全核完全就绪 `~0`”，而是处于“已初始化但尚未跨过全局静止窗口”的中间态）。在真机 XNU 里，每当所有在线物理 CPU 核心至少经历过一次内核态上下文切换或时钟中断（这在硬件上隐式意味着每颗核都已执行过完整的指令/内存[同步屏障](https://docs.vulkan.org/spec/latest/chapters/synchronization.html)），内核就把 `_COMM_PAGE_CPU_QUIESCENT_COUNTER` 加 1。此后每当再有线程调用 `dispatch_once` 发现 `token` 既非 `0` 也非 `~0` 时，它会用慢路径检查当前 Commpage 计数器是否已经比 `token` 里记下的 $C_0$ **前进了至少 4 步**（在最慢的 100 Hz 即 10 ms 调度节拍下，4 步对应至少 12 ms 以上，保证此前可能跑在任何一颗核心上、手里还攥着旧推测读取的线程都已经过内核同步）；一旦满足前进 4 步，才把 `token` 正式翻成 `~0`——从此以后，全机所有线程只需一条无屏障普通 `ldr` 看到 `~0` 即可放心直接用！反过来想，如果你映射了一页静态 Commpage 却忘了让 `+0x180` 往前推进（例如在 guest 陷入时以至少 4 ms 为步进间隔、最高 250 Hz 原子递增它），所有走完初始化的 `dispatch_once` 令牌就永远卡在中间值翻不成 `~0`，直接读令牌的底层代码会永远误判为“尚未初始化”而反复重入或死等。

只要内核交出的 `KernelArgs` 与 Commpage 分毫不差，完全未修改的苹果原生 `/usr/lib/dyld` 就能立刻跑通预构建闭包与初始化器链，稳稳跳进 `/sbin/launchd` 的 `main()`！

---

### 4.3 `launchd`（PID 1）、`launchd.plist` 总缓存、按需交权轨迹与多平台外壳

`/sbin/launchd` 是苹果全系列操作系统中绝对不可替代的 1 号进程（事实上，[`dyld`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/dyldMain.cpp) 和 `libSystem` 内部多处直接写死了 `if (getpid() == 1)` 的分支来执行 PID 1 专属初始化，比如把 `stdin`/`stdout`/`stderr` 指向 `/dev/null` 并跳过向自己查询 Bootstrap Port）。

在十年前的老版本 macOS 上，`launchd` 开机时会扫描 `/System/Library/LaunchDaemons/*.plist` 里几百个零散的 XML 文件。但在现代 iOS 固件上，为了把开机耗时压到极致并配合只读 SSV 密封，**`launchd` 早已不再扫描 [`LaunchDaemons`](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 目录——它只读取唯一一份在构建固件时预编译好的二进制总缓存 `/System/Library/xpc/launchd.plist`！** 任何往 `/System/Library/LaunchDaemons/` 里直接丢新 `.plist` 文件的尝试都会被 iOS 的 `launchd` 彻底视而不见；想在系统里新增自定义守护进程或关闭硬件不存在的服务，必须直接编译修改这份总缓存。

`launchd` 读完总缓存，拿到了全机两百多个系统服务的配置清单。如果此时一口气把两百个守护进程全 [`posix_spawn`](https://man7.org/linux/man-pages/man3/posix_spawn.3.html) 出来，不仅手机开机慢如蜗牛，有限的内存也会瞬间被一堆平时根本用不上的后台进程吃空。这里，我们在第一章 1.1 节推导出的 **Mach [`Receive Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 跨进程原子移交能力** 终于迎来了它在整个操作系统里最精彩的舞台——**Mach Service 按需拉起（On-Demand Launch）**，完整执行轨迹如下：

开机初始化时，`launchd` 压根不启动那些非核心守护进程，而是自己遍历 [`launchd.plist`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go) 里所有声明了 `MachServices` 的条目，**亲自替它们把各自的 [`ipc_port`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_port.h#L119-L160) 全建好，由 `launchd` 自己代持所有这些端口唯一的 `Receive Right`**，同时把它们全部挂进 `launchd` 自己的 `EVFILT_MACHPORT` 监听池里。此后，某个已经跑起来的进程（比如 [`SpringBoard`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L494-L502)）通过自己的 [`TASK_BOOTSTRAP_PORT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/task_special_ports.h#L75-L88) 向 `launchd` 查询 `"com.apple.locationd"` 时，`launchd` 直接把对应端口的一份 `Send Right` 发给 `SpringBoard`——注意，此时 `locationd` 进程连影子都还没有！

举个简化的例子。假设 `com.apple.locationd` 这个名字登记成按需启动的 Mach 服务，客户端先拿到发送权，第一条消息可以先在端口上排队。服务管理器观察到端口有消息后启动服务，服务报到并取得接收权，就能读到早先排队的请求。这里起作用的是端口对象和队列在移交期间仍然存在。真实服务是否常驻、何时 check-in、是否重试，要看这版固件的服务配置。[launchd 的公开说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 能解释按需启动，不能证明这个私有服务在每一版 iOS 上的调用时序。

前面说过 [Mach Voucher](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_voucher.c) 能随消息带上调用方的信息。那系统刚起来，用户的 **Persona** 由谁建？看 [personas()](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_misc.cpp#L198-L222)，iOS 27 上 iDroid 给 UID 501 预置了编号 1000 的个人身份。照搬到 18.6.2，App 却拿不到自己的共享容器。

原因就在那个 UUID。旧版 `usermanagerd` 第一次启动时自己生成 UUID，看到 1000 已经有人登记就跳过了。等 `containermanagerd` 来核对，名字对不上。所以旧版要留出这一项，等它自己注册。系统代理那一项照常建。再往下看，各个平台连负责桌面的进程都不一样。

- **iPhone / iPad（iOS / iPadOS）**：拉起负责硬件输入与图层合成的 **[`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502)**，以及负责桌面图标、锁屏 Cover Sheet、灵动岛、控制中心和多任务切换的 **`SpringBoard`**（系统偏好叠加层里，`/Library/Managed Preferences/mobile/*.plist` 优先级高于用户默认配置，如 [`SBDontLockEver`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/data.go#L906-L914) 可关闭锁屏；而特性开关 `os_feature_enabled()` 则读取 `/Library/Preferences/FeatureFlags/Domain/*.plist`）；
- **Apple Watch（watchOS）**：由 **[`Carousel`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L746-L754)** 取代 `SpringBoard` 承载表盘与蜂窝应用网格；表盘框架 **`NanoTimeKit`** 通过 `NTKFaceStyleIsAvailable`/`NTKGPUIsEnabled` 门控表盘渲染；配对与同步由 `com.apple.nanobuddy.plist`（[`ForceNoBuddy`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/data.go#L95-L106)）与 **`com.apple.pairedsync.plist`（`PSYWatchSyncState`）** 管控——注意未完成同步标记时，`MTSystemStateListener`/`MTTimerServer` 会拒绝启动闹钟和计时器；秒表运行在 `NTSStopwatchModel` 上，而 `healthlited` 会严格断言系统 Mach 时间基准恰好等于 **24 MHz（`125/3`）**；
- **Apple TV（tvOS）与 HomeView（HomeAccessory）**：tvOS（仅发布 [OTA](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/ota.go)、无 [IPSW](https://github.com/blacktop/ipsw)）由 **[`PineBoard`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L837-L854)** 担当桌面外壳，其显示协商读取 `tvDisplay`（[`DisplayAttributes`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L503-L511)/[`ColorElements`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L523-L531)/[`TimingElements`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L535-L543)），输入不是直接触控而是 **Siri Remote 间接触控板**驱动焦点引擎与视差滚动（需合并两颗 HID 服务给 `_GCAppleTVRemoteControllerManager`），音频除 HDMI 插孔控制外还加载基于 BNNS/AMX 的 `EnhanceDialogue`（`enhance_dialogue.dspg`）人声增强 DSP；而 **HomeView（`HomeAccessory17,1`）** 虽然 `LC_BUILD_VERSION` 标为 tvOS 平台，却采用类似 watchOS 的无 OS [Cryptex](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/image.go) IPSW 结构，在 1088×1088 方形直触屏上拉起专属外壳 **`BreadBoard`**；
- **Mac（macOS）**：拉起 **[`WindowServer`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L1704-L1712)**、`loginwindow` 与 **Aqua** 图形会话。macOS 在用户态与 iOS 存在一整套独立基础设施：本地账号与密码校验存储在 **OpenDirectory `dslocal`**（`/private/var/db/dslocal/nodes/Default/{users,groups}/*.plist`，管理员属 `admin` GID 80，密码哈希采用 [`ShadowHashData`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L2668-L2676) 里的 **RFC 2898 [`SALTED-SHA512-PBKDF2`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L2131-L2147)** 40,000 次迭代）；后台任务除系统级 `LaunchDaemons` 外，大量桌面组件（如 [`MenuBarAgent`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L872-L883)）按 [`LimitLoadToSessionType = Aqua`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L1463-L1471) 托管在用户会话 **[`LaunchAgents`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L1446-L1454)** 与 [`SystemLibraryTreeState`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L1338-L1346) XPC 域中；HiDPI 屏幕缩放由 `DisplayVendorID-610/DisplayProductID-a045` 显示覆盖 plist 里的 **12 字节大端 `scale-resolutions`** 与 `target-default-ppmm` 控制（配合 [`IOMFBMaxSrcPixels`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L488-L496)、`CAEnableIOSurfaceCompression`、[`CAUseSWCursor`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L3020-L3028)）；输入法、剪贴板、窗口枚举和跨进程通知分别走 Carbon **TIS（`TISCopyCurrentKeyboardInputSource`/`UnicodeHexInput`）**、`PasteboardCreate`、`CGWindowListCopyWindowInfo`、`CFNotificationCenterGetDistributedCenter`、AppKit 直接多点触控（`NSScreenTouchCapabilitiesMultiTouch`/`NSTouchTypeDirect`）与 [`IconServices`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/macos.go#L3633-L3641)（`store.index`）图标缓存。
- **Apple Vision Pro（visionOS）**：[这版只做了单屏显示](https://github.com/tiann/iDroid/blob/v0.15.2/README.md#L52-L61)。在平面屏幕上用指针横向翻页，很容易点开图标。[seedVisionHome](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/vision.go#L18-L40) 给首次安装的 `24N124` 排了一页桌面，把“设置”也放进来。已有 `RealityLauncher` 偏好文件就直接返回，免得下次准备固件时又把用户排好的图标挪回去。

---

### 4.4 Objective-C 运行时、消息派发、Method Swizzling 与 `DYLD_INSERT_LIBRARIES` 注入机制

把 `launchd`、[`SpringBoard`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L494-L502)、`MobileTimer`、[`MapKit`](https://developer.apple.com/documentation/mapkit) 和 `AirDrop` 这些苹果闭源二进制全部拉起来之后，很快会遇到一类单靠修改内核系统调用解决不了的问题：比如 `SpringBoard` 的顶部状态栏布局类只认苹果自家几款 iPhone 的屏幕分辨率，遇到 Android 手机的非标宽高比（例如 `780×1688 @2x` 或 `1080×2400 @3x` 加上居中的打孔摄像头）时直接返回 `Nil`，导致状态栏时钟消失；或者 AirDrop 分享面板、MapKit 桌面小组件、时钟闹钟状态需要和宿主机联动。我们既不能重新编译苹果的闭源框架，也不想在磁盘上暴力硬改几十处编译后的汇编机器码——**为什么 iOS 生态里只要写几十行干净的 `.m` 动态库代码，就能在运行时无缝接管苹果私有类的单个方法？**

一切都源于苹果上层系统框架的根基——**[Objective-C](https://developer.apple.com/documentation/objectivec) 运行时（`libobjc.A.dylib`）的完全动态消息派发模型**，以及 `dyld` 原生支持的进程内动态库注入机制。

先和 C++ 做一个本质对比。C++ 的虚函数调用在编译期就把方法名抹成了固定整数偏移量（例如“取虚表 `vtable[3]` 跳转”），程序一旦编译完成，类的成员布局与方法槽位就彻底焊死在机器码里；一旦基类增删一个虚函数，所有依赖它的外部动态库全得重编（经典的脆弱基类问题）。Objective-C 从 Smalltalk 继承了一套截然不同的设计：每个对象的头 8 个字节是一个指向其类对象的 **`isa` 指针**（现代 64 位 ARM64 上叫 **Non-pointer `isa`**，把类指针地址、内联引用计数 [`extra_rc`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-object.h#L365-L373)、是否存在弱引用标志位和正在析构标志位全压缩塞进这 64 比特里）；顺着 `isa` 找到对应的 **[`objc_class`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.h#L2712-L2724)** 结构体，里面存着父类指针 `superclass`、一张供热路径秒查的方法缓存哈希表 **[`cache_t`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-cache.mm)**（由成对的 `(SEL, IMP)` 16 字节槽位构成），以及指向可读可写类元数据 `class_rw_t` 的指针（内部挂着从镜像只读区 [`class_ro_t`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.h#L1698-L1706) 加载并可动态追加的 **[`method_list_t`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.h#L1331-L1339)** 方法列表）。

当 Objective-C 代码写下 `[receiver doSomething:arg]` 时，编译器生成的并不是直接 [`bl`](https://arm.jonpalmisc.com/latest_aarch64/bl.html) 跳转，而是把方法名编译成一个全进程全局去重的 C 字符串指针——**选择器 [`SEL`](https://developer.apple.com/documentation/objectivec/objective-c-runtime)**（由 [`sel_registerName("doSomething:")`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L9640-L9648) 返回，所以比较两个方法名只需比较 64 位指针相等），然后把 `(receiver, SEL, arg)` 装进 `x0, x1, x2` 统一调用一段手写汇编热路径 **[`objc_msgSend`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s#L574-L586)**。`objc_msgSend` 的物理执行非常直接：通过掩码从 `x0` 的 `isa` 解出 `objc_class*`，按 `SEL` 算出哈希槽索引，用一条 16 字节原子的 [`ldp`](https://arm.jonpalmisc.com/latest_aarch64/ldp_gen.html) 指令同时读出该槽位里的 `(cached_sel, cached_imp)`（这里正好与 [第一篇](/posts/2026/cpu-and-kernel/) 第 1.4 节讨论的 **ARMv8.4 [LSE2](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html) 128 位单拷贝原子 `ldp` 防撕裂** 严丝合缝地闭环！），命中则直接 [`br cached_imp`](https://arm.jonpalmisc.com/latest_aarch64/br.html) 尾跳转进入真实 C 函数实现 **`IMP`**（函数签名固定为 `ReturnType (*IMP)(id self, SEL _cmd, ...)`）；若缓存未命中，才进入慢路径 [`lookUpImpOrForward`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L7518-L7526) 沿 `superclass` 继承链遍历 `method_list_t` 找到 `IMP` 并填回 `cache_t`。

看透了“`SEL`（名字）与 `IMP`（函数指针）在运行时才查表绑定、且 `class_rw_t` 位于进程可写内存”这一事实，Objective-C 最核心的动态扩展能力——**Method Swizzling（运行时方法交换）**——就成了顺理成章的推论。只要一段代码运行在目标进程的地址空间之内，它可以调用 `libobjc` 公开的运行时 API：用 `objc_getClass("私有类名")`（注意 Swift 暴露给 ObjC 的类往往带模块前缀如 `"AirDrop.AirDropNavigationController"`）拿到苹果未公开类的句柄，用 [`class_getInstanceMethod(cls, sel)`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L7250-L7258) 找到目标实例方法——**若要替换类方法（`+foo`），必须先用 [`object_getClass(cls)`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L2548-L2556) 取到它的元类（Metaclass）**——再用 [`method_getTypeEncoding`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L4664-L4672) 确认精确的 **`@encode` ABI 类型编码串**（例如 `"B56@0:8..."` 或结构体 `"{CGRect=...}"`，用 [`class_addMethod`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L8320-L8328)/[`class_replaceMethod`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L8330-L8338) 动态增补方法时类型编码错一位就会导致参数压栈错位），接着通过 [`method_setImplementation`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L4704-L4712)、[`method_exchangeImplementations`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.mm#L4723-L4731) 或 `imp_implementationWithBlock` 原子替换 `IMP` 并保存旧函数指针（`libobjc` 会在修改时自动清空受影响类的 `cache_t` 缓存），必要时还可以用 `objc_setAssociatedObject` 给未修改的苹果对象挂载额外状态，或手动成对调用 `willChangeValueForKey:` / `didChangeValueForKey:` 触发 KVO 属性观测。但有一类现代编译优化方法天生无法靠 `libobjc` Swizzling 拦截——标记了 **[`__attribute__((objc_direct))`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/objc-runtime-new.h#L267-L275)** 的方法会被 Clang 直接编译成普通 C 函数的静态 `bl` 跳转，压根不经过 `objc_msgSend` 也不在 `x1` 传 `SEL`，遇到这类方法只能退回离线二进制代码补丁。顺带记牢一条贯穿整个 CoreFoundation / Foundation（`CFAbsoluteTime` / `NSDate`）与时钟/闹钟守护进程的基准常量：苹果时间纪元不是 Unix 的 1970-01-01，而是 **2001-01-01 00:00:00 UTC**（即 $\text{CFAbsoluteTime} = \text{UnixTime} - \mathbf{978307200}$）。

最后一个问题：**我们自己编译的小动态库（`.dylib`），怎么在不篡改苹果签名后的系统主程序的前提下，合法进驻到 `SpringBoard`、`MobileTimer` 或 `MapKit` 进程里，并在主程序执行第一行逻辑前完成 Swizzling？**

答案正是 `dyld` 原生提供的环境变量 **[`DYLD_INSERT_LIBRARIES`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/DyldProcessConfig.cpp#L1836-L1848)**（对应 Linux `ld.so` 的 `LD_PRELOAD`）。在 [`launchd.plist`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go) 中为特定目标进程配置 `EnvironmentVariables -> DYLD_INSERT_LIBRARIES = /usr/lib/libfoo.dylib` 后，当该进程启动进入 `dyld` 时，`dyld` 会在装载主程序及其依赖框架的同时，主动把列表里的 `.dylib` 也映射进同一地址空间、完成符号重定位，并在进入主程序 `main()` 之前，优先执行该 `.dylib` 里所有标记了 **`__attribute__((constructor))`** 的 C 构造器函数和 Objective-C 类的 **`+load`** 方法！当然，在真机 iOS 上，带有 `CS_RESTRICT` 标志或受强化运行时保护的系统二进制会让 `dyld` 忽略 `DYLD_INSERT_LIBRARIES`；但在内核可控、允许对受控系统服务放行注入环境变量的环境里，`DYLD_INSERT_LIBRARIES` + Objective-C Method Swizzling 构成了一条极干净的进程内适配总线——既保持磁盘上所有苹果固件原文件一比特不改，又能以几十行代码精准修补十余项跨平台界面、传感器、小组件、时钟与分享行为差异。

---

## 第五章：IOKit 硬件对象树、显示/图形/媒体与音频管线

`launchd` 与系统外壳站起来之后，它们立刻要寻找屏幕、背光、触摸屏、GPU、声卡、触觉马达和各种传感器。这一章把苹果从最底层的硬件树一直到 120 FPS 渲染、视频硬解与发声震动的整条链路彻底拆通。

### 5.1 Device Tree → IOKit Registry → 代数安全的 Matching/Termination → `IOUserClient`

Linux 习惯在 `/dev/` 下摆满各种设备字符文件，由上层靠五花八门、互不统一的 [`ioctl`](https://man7.org/linux/man-pages/man2/ioctl.2.html) 魔数操作硬件；XNU 选择了彻底面向对象的驱动框架——**IOKit**（基于受限嵌入式 C++ 子集 `libkern`，核心基类是带引用计数的 [`OSObject`](https://developer.apple.com/library/archive/documentation/DeviceDrivers/Conceptual/IOKitFundamentals/Introduction/Introduction.html)、[`OSDictionary`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L1251-L1259)、[`OSNumber`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L5743-L5751)、[`OSData`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L283-L291)、[`OSString`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L4824-L4832) 与 `IOService`）。

开机时，Bootloader 把封装在 **IM4P ASN.1 DER 容器**（`SEQUENCE { IA5String "IM4P", type, desc, OCTET STRING payload }`，载荷常带 `bvx*` [LZFSE](https://github.com/lzfse/lzfse) 压缩）里的二进制 **扁平设备树（Flattened [DeviceTree](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go)）** 递给 XNU。扁平设备树采用小端序递归节点布局：每个节点以 `{nprops, nchildren}` 两个 32 位整数字头起笔，紧跟 `nprops` 条“32 字节补零属性名 + 32 位长度 + 按 4 字节对齐的键值数据”——注意长度字段最高位 **`bit 31`** 是 iBoot 占位符标记，真机启动时由 iBoot 从板载非易失出厂配置区 **`syscfg`（`syscfg-v2-data` / macOS `'SCfg'` 头）** 填实；设备树还承载了整机若干决定框架分支的开关节点（例如 `ane` 决定 `HasAppleNeuralEngine`、`filesystems:e-apfs` 标明分卷、`backlight` 里的 16.16 定点 `EDRPotentialHeadroom`/`EDRReferenceHeadroom`，以及 `/chosen` 下的**降级熔丝状态**：当 `certificate-production-status = 1` 且 `effective-production-status-ap = 0` 时，`mobileactivationd` 会将设备视作工厂研发态而免于联网拉取苹果激活票据；同时 Data 卷里的 `/private/xarts/<UUID>.gl` gigalocker 与 `persona.kb` 负责配合 `usermanagerd` 持久化身份）。IOKit 照着设备树组装成全系统共享的 **[`IOKit Registry`](https://developer.apple.com/library/archive/documentation/DeviceDrivers/Conceptual/IOKitFundamentals/TheRegistry/TheRegistry.html)（硬件注册表树）**：从根节点 [`IOPlatformExpertDevice`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L1683-L1691) 往下分出 `arm-io` 总线，挂出 `disp0`、`backlight`、`hid`、`gpu`、`als`、[`AppleSMC`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L8300-L8308)（系统管理控制器，经 `libSMC` 暴露电源与温控键）和 `charger` 等上百个 `IOService` 节点。

用户态程序怎么与某颗硬件节点安全交互？整条链路严格分成三个阶段，全走第一章讲过的 Mach [MIG](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs) 通道：

第一阶段是 **查找设备与代数安全的热插拔订阅**。用户态向全局唯一的 IOKit 主端口（`IOMasterPort` / `kIOMainPortDefault`）发送 MIG 请求并附上序列化好的 `OSDictionary` 匹配字典（例如查找 [`IOProviderClass == "AppleHIDTransport"`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L2484-L2492)），拿回代表目标 `IOService` 节点的 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 句柄（[`io_service_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp#L2618-L2626)）。对于蓝牙键盘、鼠标、游戏手柄、外接显示器或无线 CarPlay 屏幕这类随时会热插拔的设备，[`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502) 等服务还会调用 `IOServiceAddMatchingNotification` 分别订阅 **[`kIOMatchedNotification`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L554-L562)（新设备上线）** 与 **[`kIOTerminatedNotification`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L558-L566)（设备拔出销毁）**（内核通过 [`msgh_id = 53`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp#L1037-L1045) 即 **`kOSNotificationMessageID`** 的 Mach 消息投递全部匹配与兴趣通知，且旧路径同时支持 XML 文本形式的 `OSSerialize`）。这里藏着一个极易出竞态的细节：如果一台外设刚拔掉半毫秒又重新插上，旧设备的延迟 Termination 回调绝对不能误伤新上线的设备实例！因此 IOKit 为每个通知注册和设备实例都绑上了严格单调递增的**对象代数 / Registry Entry ID**，确保回调精准对应到唯一一次生命周期。

第二阶段是 **建立专属客户端会话（[`IOUserClient`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp)）**。拿到 `io_service_t` 节点句柄只代表“看见了这颗硬件”，并不能直接发控制指令。客户端必须调用 [`IOServiceOpen(service, mach_task_self(), type, &connect)`](https://developer.apple.com/documentation/iokit)：驱动在内核侧为本次连接专门实例化一个独立的 **`IOUserClient`** 对象（记录该客户端的权限状态和私有上下文），把对应的 Mach Port（[`io_connect_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp#L3255-L3263)）返还给用户态。

第三阶段是 **统一方法派发、二进制对象序列化（`OSSerializeBinary`）与共享内存映射**。此后用户态对该硬件的一切查询与控制，全部收口为向 `connect` 端口发送统一的 MIG 调用——**`IOConnectCallMethod(connect, selector, scalarIn, scalarInCnt, structIn, structInSize, scalarOut, &scalarOutCnt, structOut, &structOutSize)`**（仅靠一个整型 `selector` 区分具体驱动方法，标量数组、定长结构体和大块 OOL 结构清晰分槽），而需要高频大带宽零拷贝交互的通道（比如 GPU 命令提交环、HID FastPath 传感器共享页、显示状态页），则通过 **`IOConnectMapMemory()`** 把内核驱动分配好的物理内存页直接映射到用户态地址空间。

在这个过程中，无论是向内核递交 `IOServiceAddMatchingNotification` 匹配字典、从 IOKit 注册表读取某个硬件节点的属性树，还是给后文要讲的 [`IOSurface`](https://developer.apple.com/documentation/iosurface) 设置色彩空间附件（`IOSurfaceSetValues`），用户态与内核态之间都不能直接传 C++ 对象指针，必须把 `OSDictionary`/[`OSArray`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L4510-L4518)/`OSNumber`/`OSString`/`OSData` 对象图序列化成一段扁平字节流。早期 XNU 用的是冗长的 XML plist；现代 iOS/macOS 在所有高频 IOKit 路径上统一采用紧凑的 32 位字对齐二进制格式——**`OSSerializeBinary`**。它以 4 字节签名 `0x000000d3`（或 `0x000000d4`）开头，后面紧跟一串 32 位标签字 `key`：最高位 `bit 31`（`0x80000000`）标明“当前元素是所属字典或数组的最后一项”，`bits[30:24]` 编码对象类型（`0x01` 字典、`0x02` 数组、`0x03` 集合、`0x04` 数值、`0x08` 符号、`0x09` 字符串、`0x0A` 原始字节、`0x0B` 布尔值），低 24 位存长度或位宽，载荷按 4 字节对齐紧随其后。特别需要留意一个容易漏实现的类型——**类型 `12`（`0x0C`，对象引用 `kOSSerializeObject`）**：解析器每遇到一个新对象就顺次压入一张索引表 [`objs_[]`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L242-L250)，当同一个字符串键或数值在整棵属性树里重复出现时，流里不再重复写字节，而是发一条类型 `12` 标签，低 24 位直接填先前对象的表下标实现反向引用去重！任何只做朴素递归解析而忘了维护 `objs_[]` 反向引用表的实现，一碰到复杂 `IOSurface` 附件字典或深层注册表节点就会立刻解析失败。

---

### 5.2 直接决定系统能否稳定点亮的六组核心 IOKit 服务

在真机固件跑起来的过程中，有六组 IOKit 服务只要属性或行为差了一毫厘，系统就会黑屏、陷入无限看门狗重启，或导致电源、相机与视频管线失效：

首先是 **[`IOMobileFramebuffer`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go#L718-L751) 与 [`AppleARMBacklight`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L5182-L5192) / `libEDR` 的 100 秒背光看门狗链**。[`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502) 启动时通过 `IOMobileFramebuffer` 打开主显示控制客户端，查清屏幕物理分辨率、缩放因子与 **32.32 定点** [VSync](https://source.android.com/docs/core/graphics/implement-vsync) 刷新率，每帧按 **[`SwapBegin`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L8173-L8181) → `SwapSetLayer` → [`SwapEnd`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L8177-L8185) → [`FrameInfo`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L2939-L2947)** 事务周期提交合成表面；每当 CoreBrightness 算出一组新的 [Night Shift](https://github.com/tiann/iDroid/blob/v0.15.2/app/src/dev/idroid/panel/ColorTransform.java#L145-L165) / True Tone 3×3 线性色彩矩阵时，以 **S31.32 有符号定点数**通过 **`selector 55`（`IOMobileFramebufferSetMatrix`）** 下发给显示管线。在灵动岛机型上还藏着一个显示硬件细节：真机静止状态下的黑色药丸区域是由 OLED 面板硬件 **Gain Map（显示增益图）** 物理遮黑的，根本不画进普通帧缓冲里；在非苹果面板上必须配置 `SBAlwaysRenderSystemApertureFillOnGPU` 迫使 GPU 把药丸画出来，同时由设备树 `product` 节点下的 `island-notch-location`、`artwork-device-subtype` 与 `display-corner-radius` 向 UIKit 与 MobileGestalt 宣告屏幕几何。而在 iPad（LCD 面板）固件上，还藏着一条非常隐蔽的跨服务依赖链：`backboardd` 里的 `BrightnessControl` 与 `CoreBrightness` 在初始化时，会去 IOKit 树里匹配 **`backlight-control`（即 `AppleARMBacklight` 节点及其校准曲线属性）**；只有成功匹配到这个节点，系统才会拉起负责高动态范围亮度映射的 **`libEDR`** 服务！如果设备树里漏配了 `AppleARMBacklight` 节点，`libEDR` 就永远不会启动——结果 [CoreAnimation](https://developer.apple.com/documentation/quartzcore) 每次处理屏幕亮灭或显示状态切换时都会无限期阻塞等待 `libEDR` 就绪，**恰好卡满 100 秒后触发 `SpringBoard` 的背光看门狗（Watchdog），强杀并循环重启 `SpringBoard`！**

其次是包罗万象的 **`IOHID` 家族（USB HID 1.11 报告描述符、`HIDServiceFilter`、`GameControllerIO`、[`IOHIDResource`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L7312-L7320)、FastPath 与 ALS）**。iOS 把所有人工输入和环境/运动感知统一按标准 **USB HID Usage Page 分类法** 抽象进 [`IOHIDEventService`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L7251-L7259)：`0x01` 通用桌面（键鼠/手柄）、`0x0B` 电话静音拨片、`0x0C` 消费控制（音量/电源/表冠）、`0x0D` 数字化仪（多点触控与 Apple Pencil）、`0x20` 传感器朝向，以及苹果私有的 `0xFF00`/`0xFF0C`（AOP/FastPath/ALS）。所有外设与虚拟设备的输入包格式均由 **USB HID 1.11 Report Descriptor（报告描述符）** 定义——它是一套由 Main（Input/Output/Collection）、Global（Usage Page、Logical Min/Max、Report Size、Report Count、Report ID）和 Local（Usage）短条目构成的紧凑位流语法，区分 Array（离散键码数组）与 Variable（位域坐标），其中多点触控遵循 Digitizer **分帧报告法则**（同一物理帧若手指超过单包槽位数，后续续包的 `Contact Count` 必须填 `0` 表明隶属同一帧，这对 CarPlay 虚拟多指触控注入至关重要）。在此之上，IOHID 支撑了六类关键外设与插件链路：
- 主屏幕多点触控、物理按键与 iPad 上的 **Apple Pencil**（上报压力、倾角、方位角、悬停与双击手势映射给 `UIPencilInteraction`）；
- 外接键盘、鼠标与游戏手柄（注意 iPhone 固件需检测到已接入鼠标 HID 服务且开启 AssistiveTouch 指针开关才画光标，而 iPad 原生显示光标）；并且游戏手柄的震动马达与灯条反馈在 iOS 侧采用 **`HIDServiceFilter` 插件包 ABI**——插件由 `backboardd`/`hidd` 通过 `IOHIDServiceFilterCreateWithClass` 加载进事件流，再经带特权选项 `0x1000` 的 **[`NSXPCConnection`](https://developer.apple.com/documentation/foundation/nsxpcconnection)** 与 `gamecontrollerd`（`GCDriverServerInterface` / `GCDriverClientInterface`）双向通信，抹平 DualShock/Xbox 与 Switch 震动语义差异；
- 动态虚拟输入接口 **`IOHIDResource`**：允许用户态守护进程向内核动态注入一块自带完整 USB HID 报告描述符的虚拟 HID 设备！最典型的使用者是无线 CarPlay 的 **`airplayd`**——当车机连上来后，`airplayd` 通过 `IOHIDResource` 注入代表车载触控屏（支持最多 5 指触控布局）和方向盘/旋钮物理按键的虚拟 HID 设备，并打上专属 **[`displayUUID`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L2032-L2085)**，让车机屏幕触控与手机主屏完全隔离；
- 零陷入运动通道 **[`IOHIDLib`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go#L1039-L1047) FastPath**：通过 [`IOConnectMapMemory`](https://developer.apple.com/documentation/iokit) 映射共享内存环形页，让 `locationd` 零陷入读取 100 Hz 融合姿态与重力朝向驱动屏幕自动旋转；
- 彩色环境光传感器 **ALS**：挂在 IOKit 树里的 `als` 节点声明 [`PrimaryUsagePage = 0xFF00`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L4036-L4044)、[`PrimaryUsage = 4`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L4037-L4045) 以及 **[`ALSSensorType = 9`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go#L1055-L1063)**，接收 CIE XYZ 三刺激值环境光谱报告喂给 `CoreBrightness` 算出 True Tone 原彩矩阵。

同一根手指点在同一个位置，换套固件，送进去的数据也得换。[iOS 18 的输入分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L4118-L4127) 会把事件整理成一个公共头，后面紧跟各条事件数据。[hid_report_ios18](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L4183-L4226) 还把触摸和指针坐标从 `double` 转成 16.16 定点数。比如 `0.5` 写进去是 `32768`。这里要是只改坐标没改事件长度，第一条或许还能读，下一条的起点就错了。

第三组是 **触觉就绪门闩（[`AHSFirmwareReadyNotifier`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L1286-L1294)）**。iOS 的触觉服务端启动后会先去 IOKit 注册表里查找名为 `AHSFirmwareReadyNotifier` 的节点，确认 Taptic Engine 固件已加载完毕；缺了这颗节点，触觉服务就会一直按“硬件未就绪”静默拒绝对外提供震动。

第四组是 **[`MobileGestalt`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go#L1330-L1338) 硬件身份缓存陷阱**。上层 `UIKit` 和 `SpringBoard` 并不会在每次排版布局时都麻烦内核去查 IOKit——它们全去问系统库 **`MobileGestalt`**（查询 `ArtworkDeviceSubType`、`DeviceCornerRadius`、`DeviceSupportsDynamicIsland`、`region-info`、`regulatory-model-number` 等键值）。因为真机 iPhone 买回家一辈子不会换屏幕尺寸，苹果为了让开机更快，让 `MobileGestalt` 在首次查询完之后把全部答案永久持久化缓存到 **`systemgroup.com.apple.mobilegestaltcache/Library/Caches/com.apple.MobileGestalt.plist`**，直到系统升级 OS Build 版本号才失效重建！一旦底层物理屏幕分辨率、缩放比例或屏幕形态发生变化，必须主动删掉这份磁盘缓存强迫它重算，否则 `SpringBoard` 会一直按老分辨率排版。

第五组是 **电源与电池计量树（[`AppleSmartBattery`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/registry.go#L970-L978) / [`IOPMPowerSource`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L1839-L1847) / [`IOPMrootDomain`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOService.cpp#L1565-L1573) → `powerd`）**。状态栏电池百分比、充电闪电图标、低电量模式切换以及系统电池健康页，全部由电源管理守护进程 **`powerd`** 驱动。`powerd` 启动后在 IOKit 注册表里找到继承自 `IOPMPowerSource` 的 **`AppleSmartBattery`** 节点，读取它的实时属性字典（当前电量百分比、满充容量、电压 mV、充放电电流 mA、摄氏 0.1 度单位的电池温度、循环次数、外接电源接入位与充电状态），并向该节点注册通用兴趣通知（`IOServiceAddInterestNotification`）。每当真实电量或插拔充电器状态变化时，内核把最新读数更新到全进程共享的电池状态区，并向 `powerd` 登记的通知端口寄出一条 **[`kIOPMMessageBatteryStatusHasChanged`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/battery.cpp#L39-L47)** 消息——`powerd` 收到后立刻重读属性并广播给全机应用和 `SpringBoard` 刷新状态栏，而不需要任何轮询。

第六组是 **硬件图像缩放与色彩空间转换加速器（[`AppleM2ScalerCSCDriver`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L8004-L8012) / `IOSurfaceAccelerator`）**。在相机实时预览、视频硬解后转 RGB 渲染、以及 [VideoToolbox](https://developer.apple.com/documentation/videotoolbox) 像素传输（`VTPixelTransferSession`）和 [CoreMedia](https://developer.apple.com/documentation/coremedia) 管线里，系统频繁需要向专用缩放驱动 **`AppleM2ScalerCSCDriver`** 的 selector 1 递交一份 `0x1b0` 字节的缩放请求（携带 16.16 定点源矩形和变换位掩码 [`kMirrorX = 1`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/scaler.cpp#L697-L705)、`kMirrorY = 2`、`kTurn = 4`，例如 iPad 后置摄像头预览请求组合变换 `6`），把一块 [`IOSurface`](https://developer.apple.com/documentation/iosurface) 缩放、镜像、旋转并转换色彩空间（必要时带预乘 Alpha Porter-Duff Source-Over 叠加 `over`）写进目标 `IOSurface`。在像素编码上需精确遵守 [CoreVideo](https://developer.apple.com/documentation/corevideo) 规约：苹果 10 位双平面 YCbCr（`'x420'`/`'xf20'`）把 10 位有效码值**左对齐存放在 16 位字的高 10 位**（解码取 `word >> 6`）；视频有限范围（Video Range）把亮度 Y 映在 8 位 `[16..235]` / 10 位 `[64..940]`、色度 Cb/Cr 映在 8 位 `[16..240]`（中心 128/512）；当附件未显式声明色彩矩阵时，CoreVideo 按分辨率阈值自动选型——宽 $\ge 1280$ 或高 $\ge 720$ 选 **BT.709**，以下选 **BT.601**。

---

### 5.3 图形与媒体栈：`IOSurface` 16 KiB 状态页、`backboardd`、Metal/`IOGPU` 与 VideoToolbox

现在顺着“App 画图 → 显存交接 → 窗口合成 → GPU 翻译 → 视频编解码”四环，把苹果图形媒体栈的底层数据结构全部摊开。

`IOSurface` 允许进程间共享图像存储，公开 API 可从 [IOSurface 框架](https://developer.apple.com/documentation/iosurface) 查。下面这张图专门画 **iDroid v0.15.2 的兼容布局**。看 [iosurface.cpp 的偏移常量](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iosurface.cpp#L49-L72)，状态页大小取的是 guest 的 `vm::kPage`，像素区从 `+0x4000` 开始，和 Android 宿主是否采用 4 KiB 页无关。应用不应按这个偏移去解析真机私有对象。

```text
iDroid 的 IOSurface 映射（节选）
  +0x0000 ┌────────────────────────────────────────────────────────────────────┐
          │ kStatePage (16 KiB 共享状态页):                                     │
          │   +0x00 kStRegistryId   (全局唯一对象 ID)                           │
          │   +0x0C kStSeed         (内容版本，不能单独表示 GPU 已完成)          │
          │   +0x18 kStUseCount     (使用计数，另须处理异步工作的完成条件)        │
          │   +0x20 kStAttachSeed   (附加元数据版本号)                          │
          │   +0x28 kStAttachSize   (附加元数据大小)                            │
          │   +0x2D kStDisplayable  (是否允许直接送显标志)                       │
          │   +0x30 (18) / +0x34 (27)  批量附件区起点                         │
          │   +0x3FF0 kStCpuWritten (ikernel 记录 CPU 写入)                     │
          │   +0x3FF8 kStOnGpu      (ikernel 自用的状态字)                        │
  +0x4000 ├────────────────────────────────────────────────────────────────────┤
          │ 像素平面内存区 (Plane 0 [Y / BGRA], Plane 1 [UV]...)                │
          └────────────────────────────────────────────────────────────────────┘
```

图里差的这 4 字节会影响什么？假设两套系统都从 `+0x34` 开始取色彩信息，旧版就从附件区的第 5 个字节开始读了。把 [BulkLayout](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iosurface.cpp#L59-L65) 里常用的四列摘出来，长度也得跟着换。表里都是字节数，27 的附件长度来自 [`kBulkAttachments`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iosurface.h#L46-L53)。

| 固件 | 状态页内起点 | 附件长度 | 设置请求长度 | 请求里 Surface ID 的偏移 |
| --- | --- | --- | --- | --- |
| iOS 18.6.2 | `0x30` | `0x74` | `0x90` | `0x88` |
| iOS 27.2.1 | `0x34` | `0x84` | `0xa0` | `0x98` |

所以看见画面尺寸没错、颜色却不对，除了查像素平面，还可以顺手查一下附件。两个版本的像素都从 `+0x4000` 开始，单看这个地址发现不了差别。

在跨进程传递方式上，`IOSurface` 支持两种寻址路径：早年允许通过全局整型 **Surface ID** 调用 `IOSurfaceLookup(id)` 直接查找；现代沙箱环境下则严禁猜数字越权偷窥别人画面，强制要求通过 **`IOSurfaceCreateMachPort(surface)`** 把它包装成一枚受控的 Mach [`Send Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 端口，塞进 XPC / Mach 消息安全移交给目标进程（例如 App 把画好的一帧递给 [`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502)），接收方再调 `IOSurfaceLookupFromMachPort(port)` 映射进自己的地址空间。此外须留意两条 `IOSurface` 语义：`IOSurface` 映射默认**不随 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 继承给子进程**，且苹果 GPU 无损压缩像素格式的 fourcc 会在编码里带上 `'&'` 标记。

第二环是 **[CoreAnimation](https://developer.apple.com/documentation/quartzcore)、`backboardd` 与软硬件双合成器**。每个 iOS App 在自己进程里用 CoreAnimation（`QuartzCore`）维护图层树，把需要离屏栅格化的内容画进 `IOSurface`，再经由 Render Server 通道提交给全局窗口合成守护进程 **`backboardd`**（内部核心类是 **`CA::WindowServer`**）。有趣的是，`backboardd` 内部其实自带两套完整的合成引擎：默认情况下 `AccelServer::renderer()` 走 **[Metal](https://developer.apple.com/documentation/metal) 硬件加速合成**；但苹果在固件里保留了一套完备的后备 **CPU 软件合成器 `Server::sw_renderer()`**！在没有 Metal 硬件设备时，把渲染器切到 `sw_renderer()` 就能把桌面画出来（不过要注意两个很深的固件细节：一是 iOS 27 的系统图片资源目录里，有超过四千张系统图标只保留了 Display P3 广色域版本，如果窗口服务器把显示器声明成 sRGB，应用加载图标直接拿到 `nil` 崩溃；二是一旦开启 P3，WebKit 和 UIKit 会默认分配 16-bit 半浮点 `RGBAh` 或 10-bit `RGBA10XR` 离屏缓冲，软件合成器逐像素做标量浮点解包会吃掉大量 CPU，所以软件合成模式下需要把高色深图层格式温和回退到 8-bit `ARGB8`/`XRGB8`，同时仍对外保留 P3 广色域声明以通过资源查表；而在硬件渲染模式下，若底层 [Vulkan](https://docs.vulkan.org/spec/latest/index.html) 驱动缺少 [`VK_EXT_attachment_feedback_loop_layout`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_attachment_feedback_loop_layout.html)，可通过托管偏好关闭 **`CAEnableDeepFramebuffer`** 避免触发双平面 `RGB10A8_2P_XR10` 原地混合，并用 `CA_VIBRANT_CLAMP_LIMIT=1` 控制毛玻璃活力钳位；另需留意主屏幕实时时钟图标 `SBHClockApplicationIconImageView` 会靠 `CADisplayLink` 以约 10–11 Hz 持续重绘秒针）。

第三环是 **Metal、[`IOGPU`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L1026-L1034) 用户态驱动分层与 iOS OpenGL ES 兼容层**。很多初次接触跨系统图形工程的人都会问一个核心问题：“苹果芯片的私有 GPU（AGX）指令集和寄存器全部闭源保密，怎么可能把未修改 iOS App 里的 Metal 渲染丝滑翻译到 Android Vulkan 上跑？”

答案藏在苹果给 Metal 设计的**清晰用户态驱动插件边界**里——根本不需要去逆向模拟任何一颗苹果 GPU 硬件寄存器！整条加载与执行链路干净利落：
- 当任何 iOS App 或 `backboardd` 调用 **`MTLCreateSystemDefaultDevice()`** 时，系统自带的 `Metal.framework` 会去 IOKit 注册表里查找图形加速器节点（例如由内核暴露的虚拟加速器节点 **[`RgfxAccelerator`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L2261-L2269)**），读取节点属性里写明的用户态驱动包名称；
- 紧接着，`Metal.framework` 直接调用 [`dlopen()`](https://man7.org/linux/man-pages/man3/dlopen.3.html) 加载位于 `/System/Library/Extensions/` 下的对应驱动包（例如 **`reims-graphics.bundle`**），并把上层几乎全部高层 Metal 对象调用——[`MTLBuffer`](https://developer.apple.com/documentation/metal/mtlbuffer)、[`MTLTexture`](https://developer.apple.com/documentation/metal/mtltexture)、着色器 AIR 中间码编译、`MTLRenderPipelineState`、[`MTLCommandBuffer`](https://developer.apple.com/documentation/metal/mtlcommandbuffer)、`MTLRenderCommandEncoder` 以及跨进程同步原语 **[`MTLSharedEvent`](https://developer.apple.com/documentation/metal/mtlsharedevent)**——统统委托给这个用户态驱动 bundle 去实现！
- 这个用户态驱动 bundle 只需链接苹果私有桩库 `IOGPU.framework`，把高层的 Metal 渲染命令序列化进通过 [`IOConnectMapMemory`](https://developer.apple.com/documentation/iokit) 映射好的共享命令环，再经由 [`IOUserClient`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp) 和宿主侧高速共享内存 RPC 直接交给 Android 侧的 **[`gpu-host`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/gpu-host.cpp) / `metal2vulkan`**，实时编译成 [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html) 并录制进 Vulkan [`VkCommandBuffer`](https://docs.vulkan.org/spec/latest/chapters/cmdbuffers.html) 画到 [`AHardwareBuffer`](https://developer.android.com/ndk/reference/group/a-hardware-buffer) 里！

同时，iOS 上层框架还会依赖四组未公开的 Metal 私有驱动契约与 **OpenGL ES → Metal 兼容架构**：第一，`Metal.framework`（`initLimits`）和 `MetalPerformanceShaders` 会核验硬件是否属于苹果 GPU 家族（例如 A15 / Apple7），遇到非 Apple 家族会直接中止；第二，`SplashBoard` 的启动快照采用 **ImageIO ATX** 预分块 ASTC 格式（按驱动的 `MTLTextureLayout` 预先排布瓦片），由 CoreAnimation 经 `newTextureWithBytesNoCopy:length:descriptor:deallocator:` 零拷贝载入；第三，横屏模式下 CoreAnimation 会保持底层物理显示 `IOSurface` 仍为竖屏内存布局，而给它创建一张宽高互换并标上 `rotation = 3` 的旋转 Metal 纹理（渲染按横屏尺寸、采样仍见竖屏物理内存）；第四，iOS 上的 OpenGL ES 实际是通过系统内置的 **[`AppleMetalGLRenderer`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iokit.cpp#L1033-L1041)** 翻译到底层 Metal 的——它调用 `GPUCompiler.framework/.../libLLVM.dylib` 配合 `OpenGLES.framework/libGLVMPlugin<ver>.dylib`（`oglCodeGenServiceGenerateIR`，对应 macOS 的 `libGLDPlugin`）把 GL 着色器降级为 AIR，并直接调用多项未公开 Metal SPI：通过 **`setYInvert:`** 把 EAGL 渲染缓冲按自底向上存储、通过 **`setColorResolveTexture:...yInvert:atIndex:`** 执行通道中途延迟 MSAA 解析（含 RGBA→BGRA 跨格式）、用私有图元类型 **`6`** 提交保留末顶点激发规则的 `GL_TRIANGLE_FAN`、调用单参 `setPrimitiveRestartEnabled:` 和 `cameracaptured` 使用的 `setAlphaTestReferenceValue:`，并把 OpenGL ES 的 $[-w, w]$ 裁剪深度重映射到 Metal $[0, w]$。

第四环是 **[CoreMedia](https://developer.apple.com/documentation/coremedia) (`CMBaseObject`)、[VideoToolbox](https://developer.apple.com/documentation/videotoolbox) 编解码双端插件 SPI、H.264/HEVC 码流与 AirPlay 2 / CarPlay 链路**。苹果的音视频捕获与编解码生态统一构建在一套名为 **`CMBaseObject`** 的纯 C 面向对象虚表运行时（[`CMDerivedObjectCreate`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/avc.cpp#L52-L60)、[`CMBaseObjectGetDerivedStorage`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/avc.cpp#L53-L61)）之上：相机捕获框架 `CMCapture` 经由它加载 `/System/Library/MediaCapture/ISP.mediacapture`（按机型 `AVCaptureSession.plist` 与 `BWImageQueueSinkNode`、`Accelerate/vImage` 组建预览流），而 `VideoToolbox.framework` 则经由它分别支持**编码器插件**（`H264H7.videoencoder` 导出 [`H264H7EncoderRegister`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/airplay/plugin.m#L16-L24) → [`VTRegisterVideoEncoderWithInfo`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/encoder.m#L625-L633)，通过 [`VTEncoderSessionSetPixelBufferAttributes`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/encoder.m#L627-L635) 与 [`VTEncoderSessionEmitEncodedFrame`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/encoder.m#L628-L636) 承接 AirPlay HEVC 与 CarPlay `'ftvc'` H.264 编码）与**解码器插件**（`VTRegisterVideoDecoderWithInfo` 按 [`VTRating`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/avc.cpp#L689-L697) 优先级注册，在 iOS 上隔离运行在独立 XPC 服务 **`videocodecd`** 内、而在 macOS 上直接进程内调用 `VTDecompressionSessionCreateWithOptions`）。

在底层视频码流封装上，苹果 CoreMedia 与 Android `MediaCodec` 存在几处极易踩坑的格式分叉：iOS 的 [`CMBlockBuffer`](https://developer.apple.com/documentation/coremedia/cmblockbuffer) 采用 **4 字节长度前缀的 AVCC / HVCC** 格式，并把参数集打包在 `avcC` / `hvcC` / VP9 `vpcC` / AV1 `av1C` 附加盒子里（同时用 [`kCMSampleAttachmentKey_DependsOnOthers`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/avc.cpp#L539-L547) / `NotSync` 标明帧间依赖），而 Android `MediaCodec` 要求 **`00 00 00 01` 起始码的 Annex-B** 流；HEVC 码流还须正确处理开放 GOP 的 `CRA`/`RASL`/`RADL` 前导帧与 [`nuh_temporal_id_plus1`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/avc.cpp#L507-L515) 时域分层；H.264 参考帧号须遵守 H.264 §8.2.5.2 的 `PrevRefFrameNum` 连续性规则，而 AirPlay 镜像还会在 [`NegotiationDetails`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/encoder.m#L552-L560) 里协商 [`EncoderFirstMbInRecvSlices`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/encoder.m#L399-L407)。围绕 AirPlay 2 与无线 CarPlay，还有三处非常具体的原生系统约束：
- **AirPlay 2 音频时钟同步（802.1AS gPTP / `IOTimeSync` vs. NTP）**：AirPlay 2 向 HomePod 或多房间音箱串流音频时，默认要求使用 IEEE **802.1AS（gPTP）** 亚微秒级精密网络时钟，底层强依赖 XNU 内核的 **`IOTimeSync`** 驱动家族来初始化 `senderNetworkClock`；一旦宿主环境缺少硬件时间戳和 `IOTimeSync`，会话音频升级就会以 `-16060` 直接失败。苹果在 `AirPlaySender`（`endpoint_getPreferredNetworkClockType`）里原生保留了一条偏好开关——在 `com.apple.airplay.plist` 中写入 **`forceAirPlay2NTP = 1`**（并配合处理 `rtPTPClockServer` 路径），就能把同一条 AirPlay 2 会话平滑切换为纯软件 NTP 时钟同步；
- **无线 CarPlay 的蓝牙 iAP2 → Wi-Fi 切换**：无线 CarPlay 并不是一上来就扫 Wi-Fi 的，而是先通过经典蓝牙 [RFCOMM](https://source.android.com/docs/core/connect/bluetooth) 建立 **iAP2** 控制会话（链路帧以 `0xff 0x5a` 魔数同步，内嵌 `0x4040` 控制消息）。车机通过苹果原厂 iAP2 消息 **`0x5701`（`WiFiInformation`）** 和 **`0x5703`（`WiFiConfigurationInformation`）**，或直连盒子发出的 **`0x4301`（`CarPlayStartSession`）**，把车载 5 GHz Wi-Fi 热点 SSID、WPA 密钥、信道和连接端口通告给手机，手机侧完成 Wi-Fi 接入后再把高码率 H.264 画面和触控回传全切到 Wi-Fi 链路；
- **车载解码器对 H.264 SPS VUI 时钟信息的严格校验**：`ftvc` 编码器送往车机的 H.264 码流里，序列参数集（SPS）的 **VUI（Video Usability Information）`timing_info`** 字段（`num_units_in_tick`、`time_scale`、`fixed_frame_rate_flag`）必须精确匹配实际帧率——在码流中修补 SPS 时，还必须严格按比特级解包 **RBSP 防竞争字节（`00 00 03`）** 与 **指数哥伦布编码（Exp-Golomb `ue(v)`）** 才能无损改写 VUI 字段并重新封回合法 NAL 单元。

现在把一帧画面串起来。假设 App 往 `IOSurface` 里画，合成器从里面读。先把这块存储的 Mach 端口交给对方，对方就能找到像素了，可这时候 GPU 也许才刚开始画。怎么办？

拿 [MTLSharedEvent](https://developer.apple.com/documentation/metal/mtlsharedevent) 举个例子。双方约好这一帧对应事件值 42，绘制端把信号排在绘制命令之后，合成端等事件值达到 42 再读。CPU 可以先把这帧交出去。等到下一轮要覆盖同一块存储，还得确认合成端已经用完。这里有两个方向的等待，少一个都可能花屏。

下面把同一块缓冲区连用两帧。假设两边已经拿到了同一个 `MTLSharedEvent`，上一帧用完的信号值是 41。这一帧画好后发 42，合成端读完后发 43。用 Swift 把等待插在实际读写之前，发信号放在对应的 encoder 结束之后。

```swift
// 绘制端
draw.encodeWaitForEvent(event, value: 41)
encodeDrawing(draw, surface)
draw.encodeSignalEvent(event, value: 42)
draw.commit()

// 合成端
compose.encodeWaitForEvent(event, value: 42)
encodeComposition(compose, surface)
compose.encodeSignalEvent(event, value: 43)
compose.commit()
```

`draw` 和 `compose` 是两条命令缓冲区，两个 `encode…` 辅助函数各自完成编码并结束 encoder。这里的 `commit()` 只负责提交。合成端收到 42 可以开始读，可绘制端想拿这块内存画下一帧，得等 43。多块缓冲区如果能乱序完成，就不能照搬这条串行时间线，否则后面一帧先发出更大的值，前面的等待也会被满足。

再回头看图里的 `kStUseCount` 和 `kStSeed`。一个记使用情况，一个标记内容变化，单看这两个数都回答不了 GPU 执行到哪条命令了。这是用 [Metal 的同步接口](https://developer.apple.com/documentation/metal/synchronizing-events-between-a-gpu-and-the-cpu) 举例说明先后次序，具体系统版本的 Core Animation 与 `backboardd` 怎么传递完成信号，还得看相应版本的实现。

把这套 iOS 图形与同步链路与 [第二篇](/posts/2026/android-internals/) 第四章拆透的 Android [`SurfaceFlinger`](https://source.android.com/docs/core/graphics/arch-sf-hwc) / `AHardwareBuffer` / Vulkan 体系并排对照，两者的同构面与精确破裂点立刻水落石出：

| 对比维度 | Android 显示与图形栈 | iOS 显示与图形栈 | 同构与同构破裂结论 |
| --- | --- | --- | --- |
| **跨进程显存句柄** | `AHardwareBuffer`（包裹 Linux [DMA-BUF](https://docs.kernel.org/6.12/driver-api/dma-buf.html) `fd` + [`gralloc`](https://source.android.com/docs/core/graphics/arch-bq-gralloc) UBWC/AFBC 修饰符） | `IOSurface`（像素平面 + 前置 **16 KiB `kStatePage`** 共享状态页，支持 ID 与 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 双寻址） | **核心功能同构，元数据布局破裂**：Android 跨进程不带统一共享状态页，而 iOS 客户端直接无锁读写 `kStSeed`/`kStUseCount`/[`BulkLayout::state`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/iosurface.cpp#L57-L76) |
| **跨进程 GPU 同步** | [`sync_file`](https://docs.kernel.org/6.12/driver-api/sync_file.html) 可以携带一个或多个 [`dma_fence`](https://github.com/torvalds/linux/blob/v6.12/include/linux/dma-fence.h#L66-L110)，分别看生产者交付和消费者释放的时机 | `MTLSharedEvent` 可以等待指定的时间线值 | 桥接时要说明每个 fence 对应哪个值、由谁发信号。`IOSurface` 的使用计数不能代替完成通知 |
| **窗口合成器** | `SurfaceFlinger` + [HWC](https://source.android.com/docs/core/graphics/implement-hwc) 硬件叠加通道（`DEVICE` vs RenderEngine `CLIENT`） | `backboardd` (`CA::WindowServer`)，支持 Metal `AccelServer` 与内置 CPU `sw_renderer()` | **架构同构**：均在独立系统进程内按 VSync 合成全机应用图层 |
| **图形 API 与驱动边界** | Vulkan（显式命令缓冲 + 系统 Loader `VK_ANDROID_native_buffer` + 厂商/Mesa ICD） | Metal（显式命令编码 + IOKit 节点指定用户态 `.bundle` + `IOGPU.framework`） | **高度结构同构**：两者同属现代显式低开销图形 API，使高层命令到 Vulkan 的实时翻译（`metal2vulkan`）无须模拟硬件寄存器 |

---

### 5.4 CoreAudio 音频与触觉插件栈（`AudioServerPlugIn`：`Speaker` + `Actuator`）

在声音和触觉震动上，苹果同样留了一套非常干净的标准插件接口。iOS 全机的音频路由、App 音频会话优先级（[`AVAudioSession`](https://developer.apple.com/documentation/avfaudio/avaudiosession)，决定来电话或切歌时谁静音谁避让）、多应用混音、音量键对数曲线以及侧面静音拨片，全部运行在未修改的系统守护进程 **`coreaudiod`**（以及负责媒体策略的 **`audiomxd`**）内部。

`coreaudiod` 原生支持苹果公开文档化的第三方硬件声卡驱动接口——**[`AudioServerPlugIn`](https://developer.apple.com/documentation/coreaudio)**（以 `.driver` bundle 形式安装在系统音频插件目录，基于苹果的 **`CFPlugInCOM`** 虚表 ABI：通过 [`Info.plist`](https://developer.apple.com/documentation/bundleresources/information-property-list) 的 `CFPlugInFactories`/`CFPlugInTypes` 暴露 `IUnknown` 兼容接口 `QueryInterface`/`AddRef`/[`Release`](https://en.cppreference.com/w/cpp/atomic/memory_order.html) 与 [`AudioServerPlugInDriverInterface`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L1251-L1259)，并在内部维护 **`PlugIn → Device → Stream / Control`** 四层对象树）。实时硬件时钟对齐依赖插件实现的 **[`GetZeroTimeStamp()`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L1117-L1125)** 回调——周期性返回 `(sampleTime, hostTime, seed)` 零点时钟锚点，让 `coreaudiod` 精确锁定声卡速率不漂移；而各平台的音量控制架构也存在明显差异（iOS 由 `MediaExperience.framework` / [`AVSystemController`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L386-L394) 配合 `volumes` plist 统一管理，macOS 走 CoreAudio HAL 自身的 [`kAudioVolumeControlClassID`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L757-L765)/[`kAudioMuteControlClassID`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L799-L807)，iPad 采用 4 声道扬声器 DSP，tvOS 则需要 `kAudioJackControlClassID` HDMI 插孔控制）。只要插件向 `coreaudiod` 注册并同时暴露出两台虚拟音频设备，就能直接接管整套声音与震动管线：
- 第一台是命名为 **[`Speaker`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c)** 的 48 kHz 立体声输出设备（精确匹配固件内建扬声器的默认路由配置）：一旦音频启动，`coreaudiod` 内部的高优先级实时音频线程就会按固定硬件节拍周期回调插件的 [`DoIOOperation(kAudioServerPlugInIOOperationWriteMix)`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c#L1161-L1169)，把全机所有 App 已经混音完成、且按当前音量键缩放完毕的浮点 PCM 样本直接喂进插件缓冲；
- 第二台是 UID 命名为 **`Actuator`** 的虚拟音频输出设备——**这是 iOS 触觉架构里高度统一的一层抽象：iOS 驱动 Taptic Engine 线性马达的底层机制，本质上就是把点击、滚轮刻度、通知震动等触觉事件合成为特定频率和包络的连续音频波形，像播放声音一样送往名为 `Actuator` 的音频设备！**

因此，音频插件只需把 `Speaker` 周期回调吐出的 PCM 写进宿主音频通道交由 Android `AudioTrack` 播放，把 `Actuator` 周期回调吐出的触觉波形送往宿主触觉通道做瞬态敲击检测后交由 Android 线性马达执行，就能在完全不动 iOS 上层音频与 CoreHaptics 框架一比特代码的前提下，100% 复现整套音量、静音、混音和触觉体验！

---

## 第六章：安全基石、应用安装与核心系统守护进程生态

走到全篇最后一章，把支撑现代 iOS 安全运行、应用分发和日常高频体验的最后四块拼图彻底闭合：硬件安全隔区、代码签名与沙箱、应用容器与扩展，以及分工极细的系统守护进程生态。

### 6.1 SEP、AppleKeyStore (`aks`) 与 AppleCredentialManager (`acm`)

在真机 iPhone 上，苹果在 A 系列 SoC 内部塞进了一颗完全独立于主 CPU 的微型处理器——**[SEP](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web)（Secure Enclave Processor，安全隔区）**，它跑着独立的 L4 微内核系统，握着出厂烧录在芯片熔丝里的硬件根密钥（UID Key），主 CPU 的 XNU 内核本身都读不到它的内存。整台 iOS 设备的文件级数据保护（Data Protection）、钥匙串（[Keychain](https://developer.apple.com/documentation/security/keychain-services)）加密以及锁屏认证全部扎根在 SEP 上。

用户态系统守护进程（如 `securityd`、`UserEventAgent`、`SpringBoard`）并不直接跟 SEP 硬件寄存器对话，而是经由两个标准的 IOKit 驱动客户端与它交互：
- **[AppleKeyStore](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/aks.h)（`aks`）**：负责管理 Data Protection 的各安全等级类密钥（Class A 锁屏不可访问、Class C 首次解锁后可访问、Class D 随时可访问，以及仅限设密码本机可用的 **`key_class_akpu = 12`**）以及 Keychain 条目的密钥信封——其中 [IOUserClient](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp) 的 **selector 10/11** 执行 [第一篇](/posts/2026/cpu-and-kernel/) 第 3.5 节讲过的 RFC 3394 / RFC 5649 AES Key Wrap/Unwrap，**selector 43** 负责 DER 引用密钥协议。这里有一条绝对不能违反的持久化不变量：**如果每次重启系统都随机生成一把全新的 AKS 主密钥，那么上次开机存进 Data 卷里的全部 Keychain 凭据、Wi-Fi 密码和应用加密偏好就会瞬间全部变成无法解密的乱码！** 因此跨系统运行时，必须在 rootfs 之外安全持久化保存一份 per-installation 的 AKS 主密钥，并在系统第一次 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html) 派生任何子进程之前一次性加载进共享内核态，确保全机所有进程、跨越任意多次重启都看到完全一致的密钥环。
- **[AppleCredentialManager](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/acm.h)（`acm`）**：负责管理锁屏密码验证、Face ID / Touch ID 生物识别上下文与系统授权令牌状态——底层走 **`'DRCS'`** 协议帧，解析并评估 [`SecAccessControl`](https://developer.apple.com/documentation/security/secaccesscontrol) 携带的 DER 访问控制列表（ACL），支撑失窃设备保护（Stolen Device Protection / `SEPControl`）以及 macOS 的 `SecurityAgent` 与 `ctkd` 凭证链。

---

### 6.2 代码签名精确二进制结构（`CS_SuperBlob`/`CS_CodeDirectory`/CDHash/DER）与 Seatbelt 沙箱

iOS 对执行代码守着一条比 Android [W^X](https://developer.android.com/about/versions/10/behavior-changes-10) 更彻底的安全底线：**全系统绝不允许映射执行任何一页未经代码签名校验的二进制机器码**（除非持有专门的动态代码签名豁免如 JIT 进程）。这条规则由用户态 `dyld` 和内核态分页/验证钩子共同把关，底层数据结构全部封装在每个 Mach-O 末尾的 **[`LC_CODE_SIGNATURE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/EXTERNAL_HEADERS/mach-o/loader.h#L299-L307)** 区域里。

打开 `LC_CODE_SIGNATURE` 指向的文件偏移，里面躺着一套采用 **大端序（Big-Endian）** 编码的嵌套容器——**[`CS_SuperBlob`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L270-L285)**（精确格式与 [`kernel/codesign_parse.h`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/codesign_parse.h) 解析逻辑完全一致）：

```text
Mach-O LC_CODE_SIGNATURE 内部精确二进制结构 (所有长度/魔数均为大端序 Big-Endian):
┌───────────────────────────────────────────────────────────────────────────────┐
│ CS_SuperBlob 头部 (12 字节 + 8 * count 字节索引表):                            │
│   magic = 0xfade0cc0 | total_length | count = N                               │
│   BlobIndex[0..N-1]: { uint32_t type; uint32_t offset; }                      │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 0 / 0x1000..0x1004] CS_CodeDirectory (magic = 0xfade0c02):            │
│   ├─ 示例 hashType = 2 (SHA-256)，pageSize = 12 表示 2^12 字节                 │
│   ├─ identifier (如 "com.apple.SpringBoard"), teamID, flags                   │
│   └─ 普通连续布局中按页记录摘要，槽数读 nCodeSlots                            │
│      ★ 这个 SHA-256 示例取 CodeDirectory 摘要的前 20 字节作 CDHash             │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 5] XML Entitlements Blob (magic = 0xfade7171): plist 文本权限清单      │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 7] DER Entitlements Blob (magic = 0xfade7172): ASN.1 DER 二进制权限表  │
│            (与 XML 权限表分别占用不同的签名槽位)                              │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 0x10000] CMS Signature Blob (magic = 0xfade0b01，若存在)              │
└───────────────────────────────────────────────────────────────────────────────┘
```



这里的页大小由 [CS_CodeDirectory](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L212-L264) 自己描述，[`pageSize`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L224-L232) 存的是指数，0 另有特殊含义，跟运行时的 VM 页大小不能直接画等号。一个签名还可能有几份不同摘要类型的 CodeDirectory。对照 [Apple 的 TN3126](https://developer.apple.com/documentation/technotes/tn3126-inside-code-signing-hashes) 和 [iDroid 对所选目录的记录](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/codesign_parse.h#L83-L105)，应先说清选中了哪份目录，再谈它的 CDHash。
读这张图时，有几个偏移特别容易算错。
- **从哪儿开始算？** `hashOffset` 指向第一个代码槽。往后是代码摘要，往前才是 [特殊槽位](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L110-L126)。例如 XML [Entitlements](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles) 在 [`hashOffset - 5 * hashSize`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L216-L224)，DER Entitlements 在 `hashOffset - 7 * hashSize`。这里存的是摘要，权限表本身要去对应的 Blob 里读。`0x20400` 是 [引入可执行段字段的版本门槛](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L234-L256)，后续版本还加了别的字段。
- **权限表有多长？** 对照 [XNU 取 DER 权限表的分支](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_proc.c#L3442-L3479) 和 [csops_copy_token](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_proc.c#L3198-L3222)。假设有一份 300 字节的 Blob，先传 8 字节缓冲区，会得到 [`ERANGE`](https://man7.org/linux/man-pages/man3/errno.3.html)，同时在偏移 4 处读到大端的 `00 00 01 2c`。如果只传 4 字节，照样是 `ERANGE`，但这回连头都放不下，根本拿不到所需长度。至于哪个服务会放行这个调用，还要看调用者身份和服务自己的授权规则。
- **Ad hoc 签名**也能带 CodeDirectory 和页摘要，但没有可供验证签名者身份的 CMS 证书链。能读出 `LC_CODE_SIGNATURE`、能校验内容、系统允许这个文件执行，分别是不同层次的判断。普通 iOS 设备还要满足平台的签名与配置策略，不能从 guest 里一次装载成功推断真机会放行。

与代码签名并肩作战的另一道防线，是苹果内核态的 **MACF 强制访问控制策略家族**——涵盖 **[Seatbelt](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/sandbox.cpp) 沙箱（`sandbox.kext`）** 与 **macOS Quarantine 隔离策略**：
- **Seatbelt 规则字节码、沙箱扩展令牌与 Data Vaults**：与 Android [SELinux](https://source.android.com/docs/security/features/selinux) 采用全局静态四元组标签表不同，Seatbelt 的策略源文件是用类似 Scheme 的 S 表达式写成的规则树，编译成紧凑字节码后经 `sandbox_init()` / `__mac_syscall("Sandbox", ...)` 绑定到进程，结合 App Sandbox 权限（如 `com.apple.security.temporary-exception.files.absolute-path.*`、`no-sandbox`）按路径前缀、Mach 服务、网络端口和 [sysctl](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/sysctl.h) 逐项裁决。而当受限沙箱里的 App 需要合法读取外部文件（例如通过文件选择器选中的文档）时，高权系统服务会经 `sandbox_extension_issue` 签发一枚由 [HMAC](https://www.rfc-editor.org/rfc/rfc2104) 认证的分号分隔能力串——**沙箱扩展令牌（Sandbox Extension Token，形如 `<64位十六进制MAC>;00;<type>;00000000;<target_pid>;<flags>;<class>;01;0;<subject>`）**，覆盖 `com.apple.sandbox.container`、`.read-write`、`.read-only`、`.execute` 等类别，由目标 App 经 `__mac_syscall("Sandbox", ...)` 消费放行；反过来，标记了 **`com.apple.rootless`** 扩展属性存储类的目录属于 **Apple Data Vault（数据保险库）**（外加 macOS SIP 对 `/Library/Apple`、`/private/var/protected/xprotect` 的数据卷保护），一旦进程进入沙箱，哪怕 UID 是 root 也无法打开 Data Vault。
- **macOS Quarantine MACF 策略（`com.apple.quarantine`）**：在 macOS 上，浏览器、DMG 解包器和 `NSURLQuarantinePropertiesKey` 通过 `libquarantine` 调用 **`__mac_syscall("Quarantine", 80/81)`** 并在下载落盘的 bundle 上打上 `com.apple.quarantine` 扩展属性（`<flags>;<hex_time>;<agent>;<uuid>`），由 Gatekeeper 与 LaunchServices 在首次启动时据此触发来源验签拦截。

---

### 6.3 应用容器（MCM）、`LaunchServices`、FairPlay DRM、App Extensions 与 Rootless 生态

在磁盘隔离上，iOS 绝不把第三方 App 散装进 `/Applications` 系统只读目录，而是由 **[`MobileContainerManager`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L294-L302)（`containermanagerd` / MCM）** 在可写 Data 卷 `/private/var/containers/` 下按类型管理独立 UUID 容器（[`MCMAppContainer`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L735-L743) 应用包、[`MCMAppDataContainer`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L609-L617) 应用数据、[`MCMSharedDataContainer`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L826-L834) 共享 App Group、[`MCMPluginKitPluginDataContainer`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L829-L837) 扩展数据）：每个容器目录内都放有一份 **`.com.apple.mobile_container_manager.metadata.plist`**（记录 `MCMMetadataIdentifier`、`MCMMetadataUUID`、`MCMMetadataContentClass`），而跨容器归属关系（如扩展与宿主 App、App Group 的引用）则持久化在 **`references.sqlite3`** 中。

安装一款 `.ipa` 的核心流转由 **[`installd`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m)** 与 **[`LaunchServices`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L594-L602)（`lsd`）** 协同完成：`installd` 校验签名与 [Entitlements](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles)、创建双 UUID 容器并解压落盘（注意 `.ipa` 作为 ZIP 包时，解压器必须读取 **ZIP Central Directory 里的 Unix 外部文件属性模式位**才能正确识别包内 `S_IFLNK` 符号链接，并兼容部分工具如 TrollDecrypt 生成的 Data Descriptor 局部头 size=0 压缩项），随后通过 XPC 通知 LaunchServices 更新编译后的二进制注册表缓存 **`.csstore`**（可通过私有接口 [`_LSPrivateRebuildApplicationDatabasesForSystemApps:internal:user:`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L64-L71) 触发全量重建；苹果可卸载自带 App 则由 `/private/var/staged_system_apps` 配合 `/System/Library/AppPlaceholders` 安装登记）——只有 LaunchServices 完成登记并发出通知，桌面外壳 [`SpringBoard`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L228-L236) 才会把新 App 图标画到主屏幕。

这里也顺手回答一个常见疑问：**为什么直接从官方 App Store 下载提取出来的 `.ipa` 无法在未激活的独立环境里直接跑，而开发者编译包或未加密 `.ipa` 可以？** 原因就在前面 4.1 节提到的 **[`LC_ENCRYPTION_INFO_64`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L268-L276)** 加载命令：App Store 分发的所有商业二进制都被打上了 **`cryptid = 1`** 的 **FairPlay DRM** 加密壳，其 [`__TEXT`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L1146-L1154) 代码段在磁盘上是密文，只有在真机通过 Apple ID 激活拿到对应硬件解密密钥后，XNU 内核的加密分页器才会在缺页换入时实时解密；而未加密的 `.ipa` 里面躺着明文的 `Payload/*.app`，解压注册即可直接由 `dyld` 装载执行。

另外，由于 iOS 严格限制普通 App 在后台长期驻留或直接跨沙箱互读数据，苹果推出了一套以 [`CFBundlePackageType = "XPC!"`](https://developer.apple.com/documentation/bundleresources/information-property-list) 打包、由 `pluginkit`/`pkd` 按需拉起并通过 XPC 交互的轻量级隔离插槽架构——**[App Extensions](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/)（应用扩展）**：
- **Share Extension（分享扩展，`com.apple.share-services`）**：挂入 iOS 全局分享表单，通过 `NSExtensionContext`、`NSItemProvider`、[`UTType`](https://developer.apple.com/documentation/uniformtypeidentifiers)（及 `UTImportedTypeDeclarations`）交换类型化载荷，并用 `startAccessingSecurityScopedResource` 临时解锁跨沙箱安全作用域 URL 权限，将选中的 `.ipa` 交给本地安装守护进程；
- **[FileProvider](https://developer.apple.com/documentation/fileprovider) Extension（文件提供者扩展，`com.apple.fileprovider-nonui`）**：向系统“文件（Files）”App 注册虚拟存储源，核心由三套协议协同——`NSFileProviderEnumerator` 枚举目录并用**增量同步锚点（Sync Anchor）** 通知变更（锚点过期抛 [`NSFileProviderErrorSyncAnchorExpired`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/share/Folder.m#L187-L195) 触发全量重扫）、通过 [`writePlaceholderAtURL:`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/share/Folder.m#L252-L260) 写入 `.icloud` 风格占位文件按需物化，以及依赖强制声明的共享 App Group 容器（`NSExtensionFileProviderDocumentGroup` 配合 [`container_set_code_signing_info_for_identifier`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L288-L296)）在宿主与应用间安全传递文件。

回到第三章讲的只读系统卷。装一个额外的软件包，它的文件放哪儿？看 [fwprep 里的 bootstrap.go](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/bootstrap.go#L5-L15)，这版可选的 Rootless 环境用的是 Procursus 和 Irisin。用户打开这个选项以后，安装器才去取两份包，先铺底层目录，再叠上包管理器的文件，最后一起放到 `/private/var/jb`。

把文件解压出来，桌面图标就有了吗？这里还得分两步。包的安装状态、文件清单和维护脚本归 `dpkg` 管，桌面要找应用则得问 LaunchServices。[idroid-installd](https://github.com/tiann/iDroid/blob/v0.15.2/guest/installer/idroid-installd.m#L23-L36) 启动时会检查一次，收到 FIFO 通知还会再检查。前面那台装 18.6.2 的 iPhone [没有这个选项](https://github.com/tiann/iDroid/blob/v0.15.2/README.md#L63-L65)。

---

### 6.4 支撑整机日常体验的核心系统守护进程生态

走到全篇终点，我们把日常点开“设置”、连蓝牙耳机、开相机、看地图、刷状态栏时，在用户界面背后各司其职的几组核心 iOS 系统守护进程与框架接口串成完整图景：

- **蓝牙中枢 `bluetoothd` 与 H4 [HCI](https://source.android.com/docs/core/connect/bluetooth) 协议栈**：统一托管全机 BLE、Classic BR/EDR 扫描/配对与无线音频。在底层，`bluetoothd` 通过 `BT_HCI_TRANSPORT=VIRT:VIRT:...` 指向虚拟 **H4 HCI** 字节流通道与控制器通信：每帧开头是 1 字节包类型标识（**`0x01` HCI Command、`0x02` ACL Data（含分段重组 PB 标志位）、`0x04` HCI Event**），上层 L2CAP 使用固定通道 ID（**`0x0001` 经典信令、`0x0004` BLE ATT**），流量控制依靠控制器回送 **`Number_Of_Completed_Packets`** 归还信用槽，BLE 广播按长度-类型-值（AD TLV）拆包。在 iOS 27 上，点开“设置 → 蓝牙”时 `bluetoothd` 同时下发 BLE 扫描、Classic Inquiry 搜索与 Page Scan 指令；配对走标准 HCI Connection Request 与 SSP 状态机；A2DP 音频经 keyed [Skywalk](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/skywalk/os_skywalk.h) 用户管道发出（SBC 44.1/48 kHz）；无线 CarPlay 走经典蓝牙 RFCOMM 的 iAP2 控制通道。
- **定位中枢 `locationd`**：全机唯一直接持有定位硬件与融合定位源的服务，统一弹起授权框。其内部原装内置的 **[`CLSimulationManager`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/location/idroid-location.m#L38-L46)** 通道允许持有对应私有 Entitlement 的本地守护进程持续喂入外部定位修复（并在外接物理 GPS 时自动让位），让全机未修改 App 按各自正常授权拿到精准定位。
- **相机捕获中枢 `cameracaptured`**：通过 [`CMCapture`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/camera/provider.m#L1342-L1350) 插件 `/System/Library/MediaCapture/ISP.mediacapture` 对接图像帧源，负责多摄 3A、缩放与基于 Metal 的实时预览流。
- **状态栏、手表协同、AirDrop（AWDL）、CoreMotion、锁屏壁纸、拖拽、时钟与 [MapKit](https://developer.apple.com/documentation/mapkit) 小组件**：
  - 顶部状态栏蜂窝信号格数、运营商名与 4G/5G 图标，由独立守护进程经 `SystemStatus` 框架的 **`STStatusBarOverridesStatusDomainPublisher`** 合法覆写；应用切换与前后台控制走 `SpringBoardServices`（`SBSCopyFrontmostApplicationDisplayIdentifier`/`SBSSuspendFrontmostApplication`）、`AXSpringBoardServer` 与 `CFUserNotificationDisplayNotice`；
  - iPhone 与 Apple Watch 的跨设备配对、通知同步与数据转发，由 **`wcd`（WatchConnectivity Daemon）** 通过 Mach Service 承担；
  - 分享表单里的 **AirDrop** 原生依赖苹果闭源点对点链路协议 **AWDL（Apple Wireless Direct Link，基于特定 Wi-Fi 芯片信道跳频，非苹果无线驱动无法接入）**，因此通过 [`DYLD_INSERT_LIBRARIES`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/DyldProcessConfig.cpp#L1836-L1848) + [Method Swizzling](https://developer.apple.com/documentation/objectivec/objective-c-runtime) 接管 AirDrop 面板转交 Android Quick Share；
  - 设备姿态与步数等运动数据经 IOHID FastPath 汇总给 **`CoreMotion`**；
  - 锁屏壁纸、时钟字体与景深海报由 **`PosterBoard`** 管理，配置保存在 **`PRBPosterExtensionDataStore/<n>/Extensions/<provider>/configurations/<UUID>`**（含待机角色 [`PRPosterRoleAmbient`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/posters.go#L37-L45)）；跨 App 拖放由 **`druid`** 协调；系统闹钟、倒计时与秒表由 iOS **`MobileTimer`**（`MTAlarmManager`/`MTTimerManager`/`MTFuture`）与 watchOS **`NanoTimer`** 承载；
  - 主屏幕 **MapKit** 小组件通过进程内 Swizzling 调整 `MKMapSnapshotOptions`（[`_useSnapshotService`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/maps/MapSnapshot.m#L20-L27)/[`_rendersInBackground`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/maps/MapSnapshot.m#L21-L27)）切为进程内渲染，消除跨进程快照黑块。

---

## 本篇要点回顾

至此，本篇已系统梳理了 iDroid 项目中 iOS / macOS / tvOS / watchOS / HomeView / visionOS 侧涉及的核心底层机制：
- Mach 微内核与高阶 VM（[`ipc_space`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_space.h#L121-L133)、Port Rights 权限代数、[`MACH_NOTIFY_PORT_DESTROYED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/notify.h#L76-L89)、四级 Task Port、[`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604)/[`mach_msg2_trap`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/syscall_sw.c#L137-L154)/MIG 8B [`NDR_record_t`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/ndr.h#L39-L49)/Voucher/XPC；`EXC_*` 异常分发体系、`task_threads`/`thread_suspend`/[`thread_get_state`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/thread_act.defs#L145-L160) 各类 flavor、`mk_timer`、Special Reply Port、Semaphore/Eventlink/Fileport；`mach_make_memory_entry_64`、[`mach_vm_remap`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs) Block→[IMP](https://developer.apple.com/documentation/objectivec/objective-c-runtime)、`mach_vm_purgable_control`、`MADV_ZERO` 与延迟回收环 Dekker 握手）；
- BSD/Darwin 层、VFS 与网络控制面（[`posix_spawn`](https://man7.org/linux/man-pages/man3/posix_spawn.3.html)/`START_SUSPENDED`/`pid_suspend`/Jetsam 脏追踪/OpenBSM Audit Sessions/Coalitions/Work Intervals/Guarded FDs/`iopolicysys`/`csrctl`/`terminate_with_payload`/[`sysctl`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/sysctl.h) `SYSCTL_OUT`/`proc_info`；Darwin `_sigtramp` `DarwinSigFrame` 与 `__DATA,__crash_info`；[`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) 72B [`kevent_qos_s`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/event_private.h#L115-L127)/`EVFILT_WORKLOOP`+[Turnstile](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/turnstile.c)+`pthread workqueue` 与 Swift Concurrency `WQ_FLAG_THREAD_COOPERATIVE`；[`/dev/fsevents`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fsevents.h) `FSEVENTS_CLONE`+`FSE_EVENTS_DROPPED`；Darwin VFS [`getattrlist`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/vfs/vfs_attrlist.c#L3454-L3478)/`openbyid_np`/`fsgetpath`/`/.nofollow/`/`__pthread_chdir`/`clonefileat`/`renameatx_np`/`open_dprotected_np`/`kauth_filesec`/`IOHDIXController`/`DKIOC*`；NECP/`connectx`/`AF_MULTIPATH`/`configd`+双轨 DNS/`PF_ROUTE`/`PF_SYSTEM` `ntstat`+`KevHeader`/Apple80211 `SIOCGA80211`+802.11 IE TLV/Skywalk `__nexus_*`+`__channel_*`/`notifyd`/`UIPasteboard`）；
- 固件容器、加密压缩与存储格式（[IPSW](https://github.com/blacktop/ipsw) / [OTA](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/ota.go) [`AAR`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/aar.go) `AA01`+`pbz`+`links.txt` / [Cryptex](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/image.go)；AEA `AEA1` [HPKE](https://www.rfc-editor.org/rfc/rfc9180) RFC 9180 + [HKDF](https://www.rfc-editor.org/rfc/rfc5869) 密钥树 + 链式 [HMAC](https://www.rfc-editor.org/rfc/rfc2104) + AES-256-CTR；[LZFSE](https://github.com/lzfse/lzfse) 与 [LZRaven](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/lzraven/lzraven.go) 8 路 rANS + 14 态 LZ77 + ARM64/x86 反滤波；[APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf) B-tree/SSV `SHA3-256` `0x106`/macOS `VolGroupUUID`+`/.resolve/33`/Casefold/全类型 [`decmpfs`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/decmpfs.h) 含 `LZBITMAP`；HFS+/HFSX TN1150、[UDIF](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/udif.go) `.dmg` `koly`/`mish`/ADC、UDSB/UDSP 与 GPT/APM/MBR）；
- 可执行文件、启动链、多平台与 [Objective-C](https://developer.apple.com/documentation/objectivec) 运行时（Mach-O Thin/Fat、`LC_BUILD_VERSION` 跨平台重签名；[`dyld_shared_cache`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/cache-builder/dyld_cache_format.h) Slide v5、`KernelArgs`/`exec_copyout_strings`、Commpage `_COMM_PAGE_CPU_QUIESCENT_COUNTER`、`SPRR`/`TPRO`/[`TPIDR2_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr2_el0.html)/`ACNTPCT_EL0`、`libcorecrypto` FIPS `__TEXT` 自检、macOS `xzone` 40 位地址冲突；`launchd` 按需交权、iOS/iPadOS `SpringBoard`、watchOS `Carousel`/`PairedSync`/`NanoTimeKit`/`healthlited`、tvOS `PineBoard`/Siri Remote/`tvDisplay`、visionOS `RealityLauncher`、HomeView `BreadBoard`、macOS `WindowServer`/OpenDirectory `dslocal` PBKDF2/Aqua `LaunchAgents`/Display Overrides/Carbon TIS；ObjC `isa`/[`objc_msgSend`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s#L574-L586)/`objc_direct`/Metaclass Swizzling/`@encode`/[`DYLD_INSERT_LIBRARIES`](https://github.com/apple-oss-distributions/dyld/blob/dyld-1245.1/dyld/DyldProcessConfig.cpp#L1836-L1848)/`CFAbsoluteTime` 2001 纪元）；
- IOKit、图形、媒体与音频（`IM4P` / 扁平设备树 / `syscfg` / 降级熔丝 / `xART` / `OSSerializeBinary` / `kOSNotificationMessageID=53` / `AppleSMC`；`IOMobileFramebuffer` S31.32/`SwapBegin`–`SwapEnd`/灵动岛 Gain Map/`AppleARMBacklight` 100s 看门狗；USB HID 1.11 Report Descriptor/Usage Pages/`HIDServiceFilter`/`GameControllerIO`/`IOHIDResource`/FastPath/ALS、`MobileGestalt`、`AppleSmartBattery`→`powerd`、`AppleM2ScalerCSCDriver` 10-bit `x420`；[`IOSurface`](https://developer.apple.com/documentation/iosurface) 16 KiB 状态页、[`backboardd`](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/launchd.go#L488-L502)、`Metal`/`IOGPU`/ATX `MTLTextureLayout`/横屏旋转/`AppleMetalGLRenderer`+`libGLVMPlugin` GLES 兼容层；`CMBaseObject`/VideoToolbox 编解码双端 SPI/AVCC-HVCC vs Annex-B/RBSP+Exp-Golomb VUI/AirPlay 2 gPTP vs `forceAirPlay2NTP`/CarPlay iAP2；[`AudioServerPlugIn`](https://developer.apple.com/documentation/coreaudio) `CFPlugInCOM`+`GetZeroTimeStamp`+多平台音量与 [`Speaker`](https://github.com/tiann/iDroid/blob/v0.15.2/guest/audio/idroid_audio.c)/`Actuator`）；
- 安全基石、应用安装与守护进程生态（[SEP](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web) [`aks`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/aks.h) selector 10/11/43 & `akpu`、[`acm`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/acm.h) `'DRCS'`/DER ACL；CodeSign [`CS_SuperBlob`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L270-L285)/[`CS_CodeDirectory`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/cs_blobs.h#L212-L264) 特殊槽位、XML 与 DER 权限表、`csops` 缓冲区长度与 [`ERANGE`](https://man7.org/linux/man-pages/man3/errno.3.html)；[Seatbelt](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/sandbox.cpp) 沙箱扩展令牌/Data Vaults `com.apple.rootless`/macOS Quarantine MACF；MCM `references.sqlite3`/LaunchServices `.csstore`/IPA ZIP `S_IFLNK`/App Extensions `XPC!`/[`FileProvider`](https://developer.apple.com/documentation/fileprovider) Sync Anchor+Placeholder/Rootless `/private/var/jb`、Procursus 与 Irisin；`bluetoothd` H4 [HCI](https://source.android.com/docs/core/connect/bluetooth)+L2CAP 固定 CID、`locationd`、`cameracaptured`、`SystemStatus`、`wcd`、AirDrop AWDL、`PosterBoard`、`druid`、`MobileTimer`/`NanoTimer`、[MapKit](https://developer.apple.com/documentation/mapkit)）。

至此，iDroid 项目涉及的硬件、双内核、Android 与 iOS/Darwin 三篇底层原理笔记已全部梳理完毕。
