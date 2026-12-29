---
title: "iDroid 基石（三）：Mach、BSD、APFS、dyld 与 IOKit"
date: 2026-12-27T03:00:00Z
tags: ["iOS", "XNU", "Mach", "APFS", "IOKit"]
featured: true
description: "基于 iDroid v0.12.0 系统整理客体 iOS（Darwin / XNU）侧涉及的全栈底层原理：从 Mach 微内核 ipc_space、Port Rights 权限代数、mach_msg/MIG/XPC 与高阶虚拟内存，深入 BSD kqueue/Workloop/Turnstile、APFS SSV 与 AEA/LZFSE 固件容器、Mach-O/dyld_shared_cache Slide v5 与 launchd 多平台启动链，直至 IOKit/IOSurface/Metal、SEP/CodeSign/Seatbelt 与核心守护进程生态。"
---

> **背景说明**  
> 本文由 Gemini 协助梳理，承接 [iDroid 基石（一）：CPU、虚拟内存、并发与 Linux / XNU](/posts/2026/cpu-and-kernel/) 与 [iDroid 基石（二）：Zygote/ART、沙箱、Binder 与图形外设](/posts/2026/android-internals/)，基于 [**iDroid (v0.12.0)**](https://github.com/tiann/iDroid/tree/v0.12.0) 版本系统整理客体 **iOS（以及同源的 iPadOS / macOS / watchOS / tvOS）** 侧涉及的全栈底层原理：从 Mach `ipc_space` 与权限代数、BSD `kqueue`/Turnstile/NECP、APFS/SSV/AEA/Cryptex，到 Mach-O/`dyld_shared_cache` Slide v5、`launchd` PID 1、IOKit 设备树/`IOSurface`/Metal/`AudioServerPlugIn`，以及 SEP/CodeSign/Seatbelt 与核心守护进程生态。

---

## 导言：苹果操作系统的全局状态空间与四条核心不变量

研究 iOS 时最容易走弯路的地方，是拿标准 Linux 的“一切皆文件、UID 控权限、单内核平铺”直觉去硬套它。要自上而下握住 XNU / Darwin 的全局地图，必须先把这套系统赖以运转的四条核心不变量立在最前面：

- **能力句柄与权限代数不变量（Capability-Based IPC）**：在 iOS 里，权限和资源访问的核心载体不是文件系统路径上的 `rwx` 位，而是**每个进程局部命名空间里持有的 Mach Port 权限（Rights）**。一个进程如果手里没有目标服务的 `Send Right`，它连向对方发送一字节的入口地址都不存在；而且端口的接收权、发送权、一次性发送权和生命周期归零通知构成了一套严密的内核状态机。
- **单内核多平台同源不变量**：iPhone（iOS）、iPad（iPadOS）、Mac（macOS）、Apple Watch（watchOS）和 Apple TV（tvOS）跑的是同一套 XNU 内核、同一套 Mach/BSD/IOKit 对象体系和同一套 Mach-O/`dyld` 运行时。它们之间的形态差异不靠在内核里写一堆硬编码分支，而是由固件携带的 **Device Tree（设备树）**、二进制头里的 **`LC_BUILD_VERSION` 平台编号** 以及 **`launchd.plist` 服务总表** 共同决定。
- **预链接共享与按需拉起不变量**：iOS 没有 Java 虚拟机母体（Zygote），也不走“开机一股脑启动两百个常驻后台进程”的老路。它靠出厂预链接的巨型镜像 **`dyld_shared_cache`** 让全机进程零拷贝共享几百个系统框架的代码页，再靠 PID 1 **`launchd`** 预先代持所有系统服务的端口接收权，直到真有消息寄到门口才按需拉起对应守护进程并无缝交权。
- **全链路密封与加密信任不变量**：从磁盘上用哈希树整体密封的只读系统分区（APFS SSV），到每个 Mach-O 按 4 KiB 分页签名的 `CDHash` 与 DER 编码细粒度权限声明（Entitlements），再到内核态策略字节码沙箱（Seatbelt）与独立安全协处理器（SEP），整套系统的信任链从冷启动第一条指令一路穿透到每一次跨进程 XPC 调用。

下面六章沿着从内核最深处到用户态系统生态的因果顺序，把每一层机制彻底推演清楚。

---

## 第一章：Mach 微内核——`ipc_space`、Port Rights 代数、`mach_msg`、MIG、Voucher 与 XPC

### 1.1 为什么 Mach 要用“能力句柄 + 权限代数”取代文件路径？

先从第一性原理审视传统 Unix 的 IPC 设计。在传统 Unix 里，进程想找另一个守护进程干活，通常要先去文件系统里打开一个公开路径（比如 `/var/run/daemon.sock`），内核只检查你的 UID/GID 能不能访问这个路径。这种方式带着天然的“全局环境权限（Ambient Authority）”缺陷：只要文件放那儿，同 UID 的任何代码都能去连；而且“打开路径”本身绑死在文件系统命名空间上，无法自然表达“把某个内核内部对象（如一块虚拟内存区域或一条硬件驱动会话）临时授权给另一个隔离进程使用，并在对方用完撤手后自动回收”。

早期 Mach 微内核设计者把操作系统最底层削减到三个最纯粹的一阶抽象：装虚拟地址空间和资源表的容器 **`Task`**、真正上 CPU 执行指令的执行流 **`Thread`**，以及承担一切通信与能力传递的内核对象——**`Mach Port`（`struct ipc_port`）**。

每个 `Task` 内部都维护着一张私有的句柄映射表 **`struct ipc_space`**（地位类似 Linux 的 `files_struct`），它的核心数组 `is_table[]` 里每一项是 `struct ipc_entry`。用户态代码永远拿不到内核 `ipc_port*` 的裸地址，只能拿到一个进程局部的 32 位非零整数——**Port Name（`mach_port_name_t`）**（`0` 为 `MACH_PORT_NULL`，`0xffffffff` 为 `MACH_PORT_DEAD`）。为了让端口销毁后槽位快速复用时绝不误伤拿着旧编号的野代码，XNU 把 32 位 Port Name 巧妙地拆成了两部分编码：**高 24 位（`name >> 8`）是 `is_table` 的数组下标索引，低 8 位（`name & 0xff`）中的高 6 位是该槽位每次复用递增的代数（Generation Bits）**，最低两位固定置 1！于是每个新进程刚启动拿到内核预先塞好的固定特殊端口时，你会看到一组极有规律的十六进制编号：`0x103` 是自己的 Task Port、`0x203` 是 Host Port、`0x303` 是 Host Priv Port、`0x403` 是 Clock Port（下标 1、2、3、4 搭配代数 0 和低两位 `0b11`）。

顺带一提一个关乎全系统稳定性的配额不变量：为了防止某个存在端口泄漏 bug 的用户态守护进程把全机全局端口表吃光，内核会对每个非 `launchd`（`pid != 1`）的 Task 施加普通接收端口数上限（例如 `16384`），超出后 `mach_port_allocate` 直接返回 `KERN_NO_SPACE`；但对于别人通过消息移交进来的接收权（`MOVE_RECEIVE`）或销毁通知（`PORT_DESTROYED`），内核即便超过配额也必须放行交付，绝不能把在途所有权直接丢进黑洞。

**光有端口句柄远远不够，接下来立刻会遇到并发所有权与崩溃清理的硬问题：** 谁能从这个端口收信？多少人能往里发信？服务端处理同步请求一半崩了，死等回信的客户端怎么脱身？服务端为客户端建了一批对象，怎么知道所有客户端都撒手了可以释放内存？

为了用最少的概念把这些边界条件严密闭合，Mach 建立了一套数学上极规整的 **Port Rights（端口权限代数）**，包含四类核心权限与两类内核自动通知：

首先是全系统唯一拥有者权限——**`Receive Right`（接收权）**。对于内核里任意一个活着的 `struct ipc_port`，系统严格维持一条全局唯一性不变量：**在任意时刻，全系统有且仅有一个 `Task` 持有它的 `Receive Right`**。这个端口上挂着一条专属的异步 FIFO 消息队列，XNU 的默认队列深度上限是 **`MACH_PORT_QLIMIT_DEFAULT = 5`**（最高可调到 `MACH_PORT_QLIMIT_MAX = 1024`——这里藏着一个真实固件的边界陷阱：比如 CoreMedia 的 `FigRPC` 服务端在初始化时，会先查端口当前的队列上限，再把它设置成 `当前值 + 10`！如果某个内核实现图省事把默认队列上限直接设成最大值 `1024`，`1024 + 10 = 1034` 超出上限就会被拒绝，直接把媒体服务搞崩）。最核心的是，与 Android Binder 的 `binder_node` 永久绑死在创建进程完全不同，Mach 的 **`Receive Right` 可以通过消息原子转移给另一个进程（`MACH_MSG_TYPE_MOVE_RECEIVE`）**——移交那一刻，不仅接收身份换了主人，连同该端口 FIFO 队列里已经寄到、尚未读走的**全部在途消息也会原封不动一并过继给新主人**！

其次是投递权限——**`Send Right`（发送权）**。同一个 `ipc_port` 可以同时被几十上百个 `Task` 持有 `Send Right`，而且在每个 `Task` 自己的 `ipc_space` 里用用户引用计数 **`urefs`** 记录本进程一共攥着几份（比如两个独立库都查到了同一个服务的端口，返回的是同一个 Port Name，但 `urefs` 变成 2，各自用完 `mach_port_deallocate` 减 1，减到 0 才真正归还内核）。发信方可以通过消息把自己的 `Send Right` 复制一份给第三方（`COPY_SEND`）或者直接让渡出去（`MOVE_SEND`）；持有 `Receive Right` 的进程还可以凭空凭接收权造出新的发送权发给客户端（`MAKE_SEND`）。当目标端口队列满了（达到 `qlimit`），带阻塞选项的发送者会自动在端口队列上休眠，直到接收方读走消息腾出空位。

紧接着直面同步 RPC 的崩溃死结：客户端向服务端发一笔同步请求，需要临时给服务端一个“回信地址”。做一次反事实推演：如果客户端建一个临时端口，把它的普通 **`Send Right`** 塞进请求发给服务端，然后客户端原地 `mach_msg(MACH_RCV_MSG)` 等回信。现在假设服务端刚收到请求就因为空指针崩溃退出，或者服务端逻辑分支漏了回信直接销毁了这份 `Send Right`——客户端既没有收到回信，又不知道谁还攥着这个端口的发送权，于是**客户端线程就会永远死等在内核里，永远无法脱身！**

为了从根上消灭这个隐患，Mach 专门设计了 **`Send-Once Right`（一次性发送权）**：它不能被复制、没有 `urefs` 计数，天生只能用来发**恰好一封信**（发送完成后立刻作废销毁）；最关键的是内核给它绑了一条硬性契约——**只要持有 `Send-Once Right` 的服务端还没来得及发回信就销毁了这份权限（无论是手动释放还是进程意外崩溃退出），XNU 内核会自动替它往该临时端口投递一封 `MACH_NOTIFY_SEND_ONCE` 系统通知消息！** 正在死等回信的客户端立刻被这封通知叫醒，精准得知“对端挂了、这笔调用彻底失败”，绝不永久挂死。

第四类权限是 **`Port Set`（端口集合）**。早期服务端往往要同时伺候几十个不同功能的端口，把几十个 `Receive Right` 加入同一个 `Port Set` 名字里，工作线程只需对这一个 `Port Set` 调用 `mach_msg` 接收，任意成员端口来了消息都会立刻唤醒它（在现代 iOS 上，`Port Set` 在很大程度上被直接挂进 `kqueue` 的 `EVFILT_MACHPORT` 机制接班，见第二章）。

最后，为了把跨进程生命周期管理彻底闭环，Mach 内核在端口状态转换时提供了两套方向相反的**自动异步通知**：
- **服务端死亡通知——`Dead-Name`（`MACH_NOTIFY_DEAD_NAME`）**：如果持有某端口唯一 `Receive Right` 的服务端进程崩溃退出或主动销毁了接收权，内核会把全系统所有指向该 `ipc_port` 的 `Send Right` 统一退化成 **`Dead Name`**（占位但不指向活端口，防止后续分配新端口时复用编号造成张冠李戴），并立即向所有提前调用 `mach_port_request_notification(..., MACH_NOTIFY_DEAD_NAME, ...)` 登记过的客户端投递死亡通知。
- **客户端归零回收通知——`No-Senders`（`MACH_NOTIFY_NO_SENDERS`）**：反过来，服务端每服务一个客户端就会在堆里分配一份会话上下文对象，把对应端口的 `Send Right` 交给客户端。客户端可能把这份 `Send Right` 转手发给别的进程，也可能突然被强杀，服务端怎么知道**全系统最后一个持有该端口发送权的客户端已经彻底撒手、可以安全 `free()` 这份会话对象了**？只要服务端对端口登记了 `MACH_NOTIFY_NO_SENDERS`，内核就会严格维护一个全系统发送权总引用计数 `ip_srights`——**这里藏着一个绝不能漏掉的并发不变量：`ip_srights` 不仅统计此刻躺在各个进程 `ipc_space` 表里的所有 `Send Right`，还必须把此刻正打包躺在各条消息队列里、尚未被对端 `copyout` 读走的在途消息里的 `Send Right` 也全部算进去！** 只有当进程表里的加上在途消息里的发送权总数彻底归零（且符合设定的 `mscount` 制造代数，防竞态误触发），内核才会往服务端的 `Receive Right` 投递一封 `MACH_NOTIFY_NO_SENDERS` 通知，服务端收到后干脆利落地回收内存！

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

在现代 iOS 上，苹果还给 `ipc_port` 额外加了一道防野代码误关的保险——**Guarded Port（受保护端口）**。因为同一个进程里的所有库共享同一张 `ipc_space` 表，万一某个第三方库有 bug 算错了整数、对不属于自己的端口调了 `mach_port_deallocate`，可能会把 `libdispatch` 或 `libxpc` 赖以生存的核心系统端口悄无声息关掉，导致几分钟后出现莫名其妙的崩溃。给关键端口调用 `mach_port_construct` 挂上 64 位秘密 `guard` 密钥与 `guard_flags`（如 `GUARD_STRICT`）后，任何没出示匹配 `guard` 密钥的修改或销毁尝试都会在当场被内核直接拦截，甚至直接触发 `EXC_GUARD` 异常把肇事代码当场定格在现场！

---

### 1.2 `mach_msg` 复杂消息二进制布局、完整收发轨迹、MIG、Voucher 与 XPC

有了端口和权限代数，真正负责运送一切数据的统一引擎是 Mach 陷阱 **`mach_msg_trap` / `mach_msg2_trap`**。它可以单次陷入只发、只收，更常见的是同时置位 `MACH_SEND_MSG | MACH_RCV_MSG`，把“发请求 + 阻塞等回信”合并成一次系统调用往返，砍掉一半 EL0↔EL1 陷入开销。

一条完整的 Mach 复杂消息在用户态内存里的精确 C 结构体布局如下：

```c
/* 固定 24 字节消息头 (位于每条 Mach 消息最前端) */
typedef struct {
    mach_msg_bits_t        msgh_bits;         /* [7:0] remote 权限动作 | [15:8] local 权限动作 |
                                                 [23:16] voucher 权限动作 | [31] MACH_MSGH_BITS_COMPLEX */
    mach_msg_size_t        msgh_size;         /* 消息总字节数 (4 字节对齐) */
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
    mach_msg_copy_options_t copy : 8;       /* PHYSICAL / VIRTUAL (CoW 零拷贝!) / OVERWRITE */
    unsigned int           pad1 : 8;
    mach_msg_descriptor_type_t type : 8;    /* MACH_MSG_OOL_DESCRIPTOR (1) */
    mach_msg_size_t        size;            /* 字节长度 (可达数 MB 甚至数十 MB) */
} mach_msg_ool_descriptor_t;

/* 接收时当调用方指定 MACH_RCV_TRAILER_AUDIT，由 XNU 内核强行追加在消息末尾的身份凭据 */
typedef struct {
    unsigned int           val[8]; /* {auid, euid, egid, ruid, rgid, pid, asid, pidversion} */
} audit_token_t;
```

现在顺着真实 CPU 与内核时间线，走完一次携带 **OOL 大块数据 + `Send-Once` 回复端口 + `audit_token_t`** 的完整 `mach_msg` 同步调用轨迹：

发起调用时，客户端线程（Task A）在 EL0 填好 `mach_msg_header_t`：`msgh_remote_port` 填服务端端口的 `Send Right`，`msgh_local_port` 填客户端自己的临时回复端口名并在 `msgh_bits` 里标注 **`MACH_MSG_TYPE_MAKE_SEND_ONCE`**，置位 `MACH_MSGH_BITS_COMPLEX`，在描述符区放上一条指向 2 MiB 数据的 `mach_msg_ool_descriptor_t`（`copy = MACH_MSG_VIRTUAL_COPY`），然后通过 `svc #0x80`（Mach 陷阱号 `-31` 或 `-47`）陷入 XNU 内核。

进入内核后，XNU 执行 **`ipc_kmsg_copyin()`** 翻译整条消息：首先在 Task A 的 `ipc_space` 里查出 `msgh_remote_port` 对应的真实内核 `ipc_port*`（目标服务端端口），为 `msgh_local_port` 凭接收权造出一份新的 `Send-Once Right` 放进内核消息包 **`struct ipc_kmsg`**；接着处理 OOL 描述符——如果数据很大且选了 `VIRTUAL_COPY`，内核**绝不逐字节把 2 MiB 拷进内核堆**，而是直接操作发送方的 `vm_map`，把这 2 MiB 对应的物理页表项标成写时复制（CoW），生成一个轻量级的 `vm_map_copy_t` 对象挂在 `ipc_kmsg` 上（若发送方同时置位了 `deallocate = 1`，连 CoW 都省了，直接把映射从发送方摘下来过继给消息包！）。与此同时，内核读取当前发送进程的内核安全凭证，把绝对无法伪造的 8 个 32 位整数 **`audit_token_t`** 提前封进 `ipc_kmsg` 尾部——注意第 8 个字段 **`pidversion`**（全系统单调递增的进程唯一版本号），它彻底封死了传统 Unix 靠 `pid` 鉴权时的经典竞态漏洞（即便恶意进程发完消息立刻退出、新进程碰巧复用了同一个 `pid`，`pidversion` 也完全不同，服务端一眼识破）。

翻译完成后，内核把这封 `ipc_kmsg` 挂进目标服务端 `ipc_port` 的 FIFO 队列，唤醒阻塞在接收端（或挂在 `EVFILT_MACHPORT` 上）的服务端线程（Task B）；由于客户端本次合并置位了 `MACH_RCV_MSG`，客户端线程紧接着在自己的临时回复端口上切出 CPU 休眠等待回信。

服务端线程（Task B）醒来进入 **`ipc_kmsg_copyout()`**：内核把消息里的每个内核 `ipc_port*` 权限（包括刚才客户端造出来的 `Send-Once Right` 回复端口）插入 Task B 自己的 `ipc_space`，分配出属于 Task B 的局部 Port Name 并写回消息头；遇到 `vm_map_copy_t` 时，内核在 Task B 的 `vm_map` 里直接划出一段 2 MiB 空闲虚拟区间把同一批物理页以 CoW 方式映射进去，把新虚拟地址填回 OOL 描述符的 `address` 字段（接收方用完后需显式 `vm_deallocate` 释放这段虚拟映射）；最后按接收方请求的尾部掩码，把内核盖章的 **`audit_token_t`** 紧贴消息末尾一并拷回 Task B 的用户态接收缓冲区。Task B 在 EL0 收到消息，先拿着 `audit_token_t` 核验客户端是否拥有合法权限，处理完业务后把结果发往刚才领到的 `Send-Once` 回复端口，内核立刻把结果送回客户端并唤醒客户端线程，同时销毁这份一次性发送权！

踩在 `mach_msg` 这块地基之上，苹果紧接着堆起了支撑整个 iOS 运行的三层关键协议：

第一层是 **MIG（Mach Interface Generator）**。在 XNU 里，内核本身对外暴露的几乎所有核心操作——分配释放跨进程虚拟内存（`mach_vm_allocate`/`mach_vm_remap`）、读写线程寄存器状态（`thread_get_state`）、查询系统时钟、遍历 IOKit 设备树和调用硬件驱动方法——都不是传统的 BSD 数字号 syscall，而是被包装成了一个个**内核对象端口（Kobject Port，`ip_kobject != NULL`）**。用户态调用这些函数时，实际执行的是编译期由 MIG 工具生成的序列化桩代码：在 `mach_msg_header_t` 之后紧跟一段 **8 字节网络数据表示头 `NDR_record_t`**（标明字节序、浮点与字符编码），随后平铺函数参数并打上专属 `msgh_id`（例如 `4800+` 路由给 VM 子系统、`3400+` 路由给 Task 子系统、`2800+` 路由给 IOKit 子系统），连同一个 `Send-Once` 回复端口寄给目标 Kobject Port（发送端还可走现代向量化陷阱 `mach_msg2_trap` / `MACH64_MSG_VECTOR`，并按接收端请求的尾部掩码返回 8 到 68 字节分档的 Trailer）；XNU 看到目标端口是 Kobject，不走跨进程队列，直接在当前陷入里按 `msgh_id` 查内核分发表调对应 C 实现，再把返回值打成 `msgh_id + 100` 的回信直接交还调用方。

围绕 Mach 端口与 Kobject，还有四套直接支撑调试器、垃圾回收器、XPC 容错与高阶内存管理的 XNU 核心原语不能遗漏。第一是 **接收权抢救与四级 Task Port 权限阶梯**：除了 `Dead-Name` 与 `No-Senders`，XNU 还支持 **`MACH_NOTIFY_PORT_DESTROYED`（`msgh_id = 69`）**——若某个端口预先登记了端口销毁通知，当原持有者销毁该接收权时，端口不会死亡，而是连同未读队列一并把 `Receive Right` 抢救过继给通知接收者（`launchd` 和 XPC 借此实现服务重启无缝接管）；同时 `Send-Once Right` 投递永远不受端口 `qlimit` 上限阻塞，发送权引用计数达到 `MACH_PORT_UREFS_MAX` 时进入饱和态不再溢出，而 `mach_task_self()` 与线程端口受 Pinned 保护不可随意释放（强删返 `KERN_INVALID_CAPABILITY`）；对其他进程的 Task Port 句柄，现代 XNU 严格拆分为四级递减权限：**`task_for_pid`（Control 完整控制）> `task_read_for_pid`（只读内存）> `task_inspect_for_pid`（查线程/信息）> `task_name_for_pid`（仅作身份名）**。

第二是 **Mach 异常分发体系（`EXC_*`）与线程自省/停世（Stop-the-World）接口**：在真机 XNU 上，硬件页故障、非法指令、断点与守卫违规（共 `EXC_TYPES_COUNT = 14` 类，含 `EXC_BAD_ACCESS`、`EXC_BAD_INSTRUCTION`、`EXC_BREAKPOINT`、`EXC_GUARD`、`EXC_CORPSE_NOTIFY`）并不先转 BSD 信号，而是由内核沿 **线程异常端口 → 任务异常端口 → 宿主机异常端口** 三级顺序发送 MIG 异常消息（支持 `EXCEPTION_DEFAULT`/`STATE`/`STATE_IDENTITY` 与 64 位 `MACH_EXCEPTION_CODES`），无人接手时才兜底转成 `SIGSEGV`/`SIGILL`/`SIGTRAP`；而 Boehm/IL2CPP/JavaScriptCore 等垃圾回收器则强依赖 `task_threads()` 枚举全部线程、用 `thread_suspend()`/`thread_resume()` 冻结工作线程并经 **`thread_get_state()`** 读取各类寄存器视图（`ARM_THREAD_STATE64` flavor 6 及剥离 PAC 的 `NO_PTRAUTH` 标志、统一 flavor 1、`ARM_EXCEPTION_STATE64` 7、`ARM_DEBUG_STATE64` 15、`ARM_NEON_STATE64` 17）扫描栈根——同时 `thread_terminate()` 会以 `KERN_DENIED` 拒绝强杀普通 pthread 线程（只允许终止裸 `thread_create_running` 线程），`thread_info()` 按 flavor 返回 `THREAD_BASIC_INFO(3)`/`IDENTIFIER(4)`/`EXTENDED(5)`/`SCHED_TIMESHARE(10)`，且对非实时策略查询 `POLICY_RR/FIFO(11/12)` 返回 `KERN_INVALID_POLICY`；此外内核还提供面向实时定时的 **`mk_timer`** 端口定时器、供优先级继承同步 RPC 复用的 **`thread_get_special_reply_port()`** 以及可原子解耦发信号的 **`__semwait_signal`**。

第三是 **XNU 高阶 Mach VM 原语与延迟回收环 Dekker 握手**：除了基础 `mach_vm_allocate`，苹果运行时重度使用 `mach_make_memory_entry_64` 的多模式标志（`MAP_MEM_VM_SHARE` 共享、`MAP_MEM_VM_COPY` 快照复制、`MAP_MEM_NAMED_CREATE`、`MAP_MEM_LEDGER_TAGGED` 账本记账与 `mach_memory_entry_ownership`）、**`mach_vm_remap`**（例如 `libobjc` 用它把一页固定代码模板映射成多个相邻可执行跳板页，实现零 JIT 的 Block→IMP 转换！）、`mach_vm_copy`（页级 CoW 拷贝）、`mach_vm_region_recurse`（递归遍历嵌套子映射）、**`mach_vm_purgable_control`**（在 `NONVOLATILE` / `VOLATILE` / `EMPTY` 三态间切换可丢弃缓存，内存紧时内核直接清零并标 `EMPTY`）、`madvise(MADV_ZERO)`，以及 [00a](/posts/2026/cpu-and-kernel/) 第 2.4 节介绍的延迟回收环内部精确同步——在 128 字节头部里，用户态 `mach_vm_reclaim_try_cancel` 与内核回收线程靠 `head`/`busy`/`tail` 三个原子游标执行 **Dekker 握手**，确保用户态刚从环里反悔取回的区间绝不会被内核并发回收。

第二层是 **Mach Voucher（跨进程上下文凭证）**。想象这样一个在手机上每秒发生几百次的调度难题：你手指刚划过屏幕，运行在最高优先级（`QOS_CLASS_USER_INTERACTIVE`，跑在大核）的 UI 线程向后台某个低优先级系统守护进程发了一条同步 XPC 请求并原地等结果；如果后台守护进程还在小核上按 `BACKGROUND` 优先级慢吞吞排队，前台 UI 线程就会被直接卡掉帧（典型的跨进程优先级反转）。另一个同样头疼的问题是**多租户 Persona**：当系统同时存在系统 Persona 与用户/企业隔离 Persona 时，一个全局共享的守护进程收到某 App 的写文件请求，怎么知道该按哪个 Persona 的容器身份去干活？

苹果用 **Mach Voucher** 一箭双雕地解决了这两件事：发送方可以把当前线程的优先级 QoS（重要性提升 `Importance`）、计费归属（`Bank`）和所属 **`Persona`** 编码成属性配方，交给内核生成一枚轻量级不可伪造的内核对象端口（Voucher），塞进 `mach_msg_header_t.msgh_voucher_port` 随消息一同寄出。接收方线程读到消息后，通过 `bsdthread_ctl(SET_SELF)` 或 `thread_set_mach_voucher()` 临时**领养（Adopt）**这张 Voucher——内核调度器立刻自动把接收线程的优先级抬升到发起者的 QoS 等级，且任何内核权限检查和 Persona 查询都会立刻读取当前线程领养的 Voucher 身份；等请求处理完，线程再归还 Voucher，优先级回落原位。

第三层是 **XPC（`libxpc`）**。虽然 `mach_msg` 和 MIG 功能很强，但让每个业务守护进程自己手写字节序对齐、OOL 释放、断线重连和字典解析很容易引入内存漏洞。于是苹果在用户态 `libxpc` 里基于 Mach Port 封装了一套结构化键值对象 RPC 框架——**XPC**。在二进制传输层面上，`libxpc` 直接跑在标准 `mach_msg` 载荷里：每条 XPC 字典消息在行内数据段以固定的 4 字节魔数（`0x42133742`）和版本号开头，按 4 字节对齐依次平铺类型标签（字典、数组、字符串、64 位整数、UUID、小块数据等）；遇到大块二进制载荷、共享内存、Mach 端口或文件描述符时，则自动借用外层 `mach_msg` 的 OOL 描述符、Port 描述符或 `fileport` 零拷贝附带。每一条长连接 `xpc_connection_t` 背后其实是一对双向绑定的 Mach 端口（客户端握着服务端 `Send Right`，同时把自己的私有 `Receive Right` 的发送权交给服务端收事件），而类似 `launchd` 查询这类轻量同步请求则走 `xpc_pipe_routine`，底层正是借用临时 `Send-Once` 回复端口完成单次往返！现代 iOS 里上百个系统服务（`launchd`、`cfprefsd`、`com.apple.dnssd.service`、`locationd`、`backboardd`、`SpringBoard`、`installd`）几乎清一色暴露 XPC 服务名，客户端只需向 `launchd` 提供的 `TASK_BOOTSTRAP_PORT` 按反向域名（如 `com.apple.system.logger`）查询拿回 Send Right，即可建立强类型的 XPC 连接。

---

### 1.3 Mach Semaphore、Eventlink 与 Fileport（含 POSIX 记录锁陷阱）

在 Mach 层末尾，还有三个被现代 iOS 媒体、渲染与文件框架高频使用的跨进程低层原语，必须精确交代它们的语义边界。

首先是 **Mach Semaphore（信号量端口）**。它把经典的计数信号量包装成内核对象端口（`semaphore_create` / `semaphore_destroy`），支持 `semaphore_wait`、`semaphore_signal`、`semaphore_signal_all`，并专门提供了一个合并原语 **`semaphore_wait_signal(wait_sem, signal_sem)`**：在单次系统调用里原子地先唤醒另一个信号量、紧接着自己挂起等待目标信号量，省去一次陷入切换（注意边界细节：即便传入的 `signal_sem` 是 `0`，内核也必须先完成参数合法性检验再决定是否睡眠）。

其次是 **Mach Eventlink**。在 120 Hz 图形管线与实时音频引擎之间，连传统信号量和 `mach_msg` 都嫌重。现代 XNU 新增了极低延迟的成对同步原语 **`Eventlink`**（`mach_eventlink_create` 一次性建出一对互指的端点端口 `names[2]`）：每个端点在内核里维护一个 64 位单调递增计数器和绑定的等待线程。当 A 端调 `eventlink_signal()` 时，内核把对端 B 的计数器加 1 并立刻唤醒 B 端睡眠的线程；B 端调 `eventlink_wait(&count, signal, timeout)` 时，可选择先原子唤醒 A 端再等待自己的本地计数严格大于 `*count`，醒来后把最新计数写回 `*count`（若超时则保持进入等待时的计数）。线程绑定还支持三种模式：不绑定、绑定到指定单一线程，或者动态模式 **`MELA_OPTION_ASSOCIATE_ON_WAIT`**（谁调 `wait` 就临时绑定给谁）；一旦任意一端调用 `eventlink_destroy()`，两端端口仍保留合法句柄身份，但后续所有 `wait`/`signal` 立刻统一返回 **`KERN_TERMINATED`**，干净地收尾退场。

最后是打通 Mach 世界与 BSD 文件世界的桥梁——**Mach Fileport**。BSD 层有文件描述符 `fd`，Mach 层靠 Port 通信；如果进程 A 打开了一个敏感数据文件（或一块共享文件句柄），想通过 XPC/Mach 消息把这份已经打开的文件连同当前读写偏移量安全移交给沙箱里的进程 B，而进程 B 自己根本没有权限去 `open()` 那个路径，怎么办？XNU 提供了一对精炼的系统调用：**`fileport_makeport(fd, &port)`** 把 `fd` 背后指向内核打开文件描述（Open File Description）的引用封装成一枚 Mach `Send Right` 端口，塞进普通 Mach/XPC 消息寄给进程 B；进程 B 收到后调用 **`fileport_makefd(port)`**，内核就在进程 B 的 BSD fd 表里分出一个全新的空闲 `fd` 编号指向同一份打开文件描述！

这里必须呼应 [00a](/posts/2026/cpu-and-kernel/) 第 3.5 节提醒过的 **POSIX `fcntl` 记录锁陷阱**：在 Linux/POSIX 语义下，进程内只要对同一个底层 inode **关闭任意一个重复的文件描述符副本**，内核就会把该进程对该文件持有的**全部 POSIX `fcntl` 字节范围锁统统解锁销毁**！假如某个底层兼容实现用 Linux Unix Socket 的 `SCM_RIGHTS` 队列在幕后托管 Fileport 传递的文件描述符，在取出 fd 给接收方时必须格外小心：读取 `SCM_RIGHTS` 必须做到非破坏性复用，且绝不能在原进程里随意打开再关闭同一文件的辅助 fd，否则会悄无声息地把原进程数据库（如 SQLite）合法持有的写锁毁掉，直接引发数据损坏！

---

## 第二章：BSD / Darwin 层——`posix_spawn`、`kqueue`/Workloop/Turnstile/GCD 与 Darwin 网络栈

走出最内层的 Mach 微内核，外面紧紧包裹着一层源自 FreeBSD 并被苹果深度改造过的 **BSD / Darwin 层**。它提供了 POSIX 程序员熟悉的 `PID`、文件路径、Socket 与信号，但在进程派生、异步并发引擎和网络控制面上，苹果演化出了三套比标准 Linux 精细得多、也与整个上层框架强耦合的原生基础设施。

### 2.1 为什么 iOS 几乎不用 `fork()`：`posix_spawn`、`START_SUSPENDED`、`pid_suspend` 与无 `/proc` 探查

在桌面 Linux 上，新建一个子进程的标准手法是 `fork()` 紧跟 `execve()`。但在现代 iOS 上，`fork()` 对第三方 App 几乎全面禁用（普通 App 调 `fork()` 会被沙箱直接拦下并返回 `EPERM`），连系统核心守护进程之间也极少直接用 `fork()`。原因很简单：iOS 几乎每一个进程一启动就已经内置了 GCD 线程池和大量全局 Objective-C/CoreFoundation 锁，多线程 `fork()` 带来的死锁隐患（[00a](/posts/2026/cpu-and-kernel/) 第 3.3 节）防不胜防；而且先克隆出一份跟父进程沙箱一模一样的副本再去降权，不如直接由内核原子创建一个干净壳子来得安全可控。

因此，从 PID 1 `launchd` 到桌面外壳 `SpringBoard`，iOS 全系统创建进程统一走复合系统调用 **`posix_spawn()`**。单次系统调用就能在内核里原子完成：新建空壳 `Task` 与 `proc`、执行 `file_actions`（打开/关闭/重定向目标 fd）、将父进程指定的一组预设 Mach 端口塞进子进程的 **`PSPA_REGISTERED_PORTS`** 数组、套上目标 **Persona** 与沙箱策略、最后把新 Mach-O 可执行文件连同 `/usr/lib/dyld` 和共享缓存全部装载映射到位。

在 `posix_spawnattr_t` 标志位里，有一个被 `launchd`、`SpringBoard` 和调试器高度依赖的核心开关——**`POSIX_SPAWN_START_SUSPENDED`**。带上它时，XNU 会把新进程的所有内存页、共享缓存和初始栈全部铺好，但在**把 CPU 交给子进程第一条指令之前，强行把新进程的挂起计数置为 1 并冻结主线程**！为什么要多此一举？因为父进程（尤其是 `launchd` 和 `runningboardd`）需要趁新进程连 `dyld` 的第一条指令都还没跑起来、没有任何机会越权访问资源之前，从容不迫地给这个新生进程注入额外的特殊 Mach 端口、登记崩溃异常捕获端口（Exception Ports）、通过 `memorystatus_control` 设定 Jetsam 内存硬限额，一切部署完毕后再调 **`task_resume()`** 或 **`pid_resume()`** 正式放行。

与启动冻结一脉相承的，是 iOS 非常省电的后台生命周期控制——**`pid_suspend(pid)` / `pid_resume(pid)`**。当你按 Home 或上滑把一个 iOS App 切到后台几秒钟后，`runningboardd` / `SpringBoard` 并不会像传统桌面系统那样放任它在后台偷偷跑线程耗电，也不会立刻杀掉它让你下次重新冷启动，而是调 `pid_suspend()` 把该进程的挂起计数加 1：内核立刻冻结该进程的全部线程，不再给它分一微秒 CPU 时间片，但完整保留它的全部内存页。等你几分钟后点回这个 App，系统调用 `pid_resume()` 把挂起计数减回 0，所有线程瞬间原地苏醒无缝续接；只有当物理内存确实见底时，XNU 的 **Jetsam（`memorystatus`）** 机制才会按各进程后台优先级把最老的挂起进程成批杀掉腾出 RAM。

此外，Darwin 内核**根本不存在 Linux 的 `/proc` 虚拟文件系统**。想在 iOS 上查 CPU 核数、内存总量、网络接口表，或者查某个进程的虚拟内存区域文件路径、打开的文件描述符（包括 `PROC_PIDFDSOCKETINFO` 里的 Darwin 专属 TCP 状态码 `TSI_S_*`）和 Mach 端口统计，全部走两套纯二进制系统调用接口：**`sysctl`**（按整型 MIB 树查询和修改内核参数，如 `CTL_HW`、`CTL_KERN`、`CTL_NET`；注意 `sysctl.name`/`oidfmt` 遵循 `SYSCTL_OUT` 分段写出语义——缓冲不够返 `ENOMEM` 时仍会写满能装下的部分并更新 `*oldlenp`，与 `name2oid` 不同）与 **`proc_info`**（如 `PROC_PIDREGIONPATHINFO2`、`PROC_PIDLISTFDS`、`PROC_PIDTASKALLINFO`）。

在进程治理、资源安全与信号投递上，Darwin/XNU 还内建了一整套 Linux 没有的系统级契约：
- **XNU 进程治理基础设施**：**OpenBSM 审计会话（Audit Sessions）**（`asid`/`auid`、`auditon`、`setaudit_addr`、`audit_session_self`/`port`/`join`）把 XPC 与钥匙串会话绑定到同一登录上下文；**Coalitions（进程联盟）**把相关进程编入资源与 Jetsam 联合账本；**Jetsam 脏状态追踪（`PROC_INFO_CALL_DIRTYCONTROL` / `PROC_DIRTY_ALLOWS_IDLE_EXIT`）**让 `libxpc` 事务明确告知 `runningboardd` 某个守护进程当前是否“干净可空闲退出”；**Work Intervals（`work_interval_ctl`）**为实时音频与渲染线程提供可跨线程加入的内核工作组端口（`os_workgroup`）；**Guarded File Descriptors（`guarded_open_np`/`guarded_close_np`/`change_fdguard_np`）**给关键 fd 贴上 64 位守卫令牌（`GUARD_CLOSE`/`GUARD_DUP`/`GUARD_SOCKET_IPC`），一旦别的库代码误调普通 `close()` 立刻触发 `EXC_GUARD` 强杀定位 bug；此外还有按线程/进程限速磁盘的 `iopolicysys`（`IOPOL_THROTTLE`/`UTILITY`/`IMPORTANT`）、查询 macOS 系统完整性保护状态的 `csrctl`、携带结构化命名空间与错误码的 **`terminate_with_payload` / `abort_with_payload`**、查询共享缓存基址的 `shared_region_check_np` 以及记录系统关键事件的 `record_system_event`（64 B 事件头 + 96 B 载荷）。
- **Darwin 用户态信号跳板 ABI（`_sigtramp`）与 `__DATA,__crash_info`**：与 Linux 靠内核 vDSO 注入 `__kernel_rt_sigreturn` 不同，Darwin 的 `sigaction()` 传入的是 24 字节的 **`struct __sigaction`**，里面显式携带用户态 `libsystem_platform` 提供的跳板指针 **`sa_tramp`（`_sigtramp`）**（而输出参数 `oldact` 只有 16 字节、不含 `sa_tramp`）。投递信号时，XNU 先从目标栈 `SP` 向下避开 128 字节红区，压入由 `siginfo_t`（104 B）+ `ucontext64_t`（56 B）+ `mcontext64_t`（816 B）组成的 `DarwinSigFrame`，把 `(handler, infostyle [UC_TRAD=1 / UC_FLAVOR=30], dsig, &si, &uc)` 装进 `x0–x4`、`orig_pc` 放进 `lr`，然后跳入 `_sigtramp`；用户处理器跑完后由 `_sigtramp` 调 `sigreturn(uc, infostyle)` 归还现场（另外调用 `sigreturn(0, UC_SET_ALT_STACK / UC_RESET_ALT_STACK)` 仅切换备用栈标志而不恢复寄存器）。而当苹果系统库主动中止进程时，会把可读崩溃原因写入 Mach-O 的 **`__DATA,__crash_info`**（`crashreporter_annotations_t`）段供崩溃日志采集器读取。

---

### 2.2 `kqueue`、72 字节 `kevent_qos_s`、Turnstile、`EVFILT_WORKLOOP` 与 GCD 引擎

在 [00a](/posts/2026/cpu-and-kernel/) 第 4.1 节我们看过 Linux 的 `epoll`——它天生只认文件描述符（fd），管不了信号、管不了进程退出、也管不了跨进程能力句柄（因此 Linux 后来不得不打了 `signalfd`、`timerfd`、`eventfd`、`pidfd` 一大堆补丁）。而 XNU 的 **`kqueue`** 从第一天起就被设计成覆盖整个操作系统全部异步事件源的大一统总线。

在现代 XNU 上，所有窄版 `kevent` / `kevent64` 最终都会归并到最宽、信息最全的 72 字节核心事件结构体——**`struct kevent_qos_s`**（通过系统调用 `kevent_qos` / `kevent_id` 交互）：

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

注意 **`EVFILT_MACHPORT`** 里的一项极高效率的合并优化：当你给 `kevent_qos()` 传入一块数据缓冲（`data_out` + `KEVENT_FLAG_STACK_DATA`）并在 `EVFILT_MACHPORT` 上带上 `MACH_RCV_MSG` 时，一旦端口来信，**XNU 会在同一次 `kevent_qos` 返回里直接把整封 Mach 消息体（连同 `audit_token_t`）从 `data_top` 往下拷进你的数据缓冲里**，顺手在 `ext[0]` 和 `ext[1]` 标明消息地址与长度！原本需要“先 `kevent` 醒来知道哪个端口可读，再单独调一次 `mach_msg` 收信”的两次系统调用，被压缩成了一次完成！

但苹果并没有止步于让开发者自己手写 `while (1) kevent(...)` 循环。如果你写过 iOS 代码，就会发现几乎没人直接调 `pthread_create()`，大家全把异步回调扔给 **GCD（Grand Central Dispatch，`libdispatch`）** 的队列或 **`dispatch_workloop_t`**。这里先做一次反事实推演：如果由用户态自己建固定数量的线程池去轮询 `kqueue`，会撞上两堵墙——第一，如果某几个工作线程在做磁盘 I/O 或同步等锁时阻塞了，固定池很快全部堵死，或者盲目开几百条线程把手机栈内存和上下文切换打爆；第二，用户态线程池根本看不见内核里正在等待它的高优先级调用者，一旦低优先级工作线程持有着一个串行 Workloop 锁、而高优先级 UI 线程正在等这个 Workloop，纯用户态调度根本无法跨线程/跨进程传递优先级继承！

苹果的解法是把线程池调度与优先级继承彻底下沉进 XNU 内核，构建了 **`EVFILT_WORKLOOP` + `XNU Turnstile` + `pthread workqueue`** 的铁三角闭环：

进程初始化时，`libpthread` 通过 **`bsdthread_register()`** 向 XNU 内核一次性登记线程启动入口、工作队列入口 `wqthread`、`pthread_t` 结构体大小以及 `dispatchqueue_offset`、`tsd_offset`、`mach_thread_self_offset` 等关键偏移量。此后用户态创建 `dispatch_workloop_t` 时，不再自己开常驻线程，而是通过 `kevent_id(..., KEVENT_FLAG_WORKQ | KEVENT_FLAG_WORKLOOP)` 在内核里建一个按 ID 索引的动态 Workloop `kqueue`，并把该服务的 `EVFILT_MACHPORT` 挂上去。具体调度交互走 `workq_kernreturn()` 的一组操作码（`WQOPS_QUEUE_REQTHREADS` / `REQTHREADS2` 按需请线程、`THREAD_RETURN` 归还线程、`KEVENT_RETURN` / `WORKLOOP_RETURN` 归还并同步提交新 kevent、`SHOULD_NARROW` 检测过载收窄）：内核严格区分**受限队列（Constrained，活跃线程数 `wq_thactive_count` 受物理核数上限约束，线程阻塞时立刻让出名额）**、**超额队列（Overcommit，不受核数限制）**、独占的**事件管理器线程（Event Manager）**，以及支撑现代 Swift `async/await` 任务的 **Swift Concurrency 协作线程池（`WQ_FLAG_THREAD_COOPERATIVE = 0x01000000`）**——如果内核在向 `wqthread` 传递标志位时漏掉了 `WQ_FLAG_THREAD_COOPERATIVE`，`libdispatch` 会把该线程误当成普通根队列线程，导致所有 Swift 异步任务永久饥饿！此外，内核把就绪事件数组排在 `pthread_t` 下方、把合并收进来的 Mach 消息体排在事件数组下方，且每次工作线程调用 `THREAD_RETURN` 归还回休眠池时，必须彻底清除本轮领养的 Mach Thread Voucher，绝不能把上一个请求的 QoS 或 Persona 污染到下一个任务。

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

正是这套由内核直接掌管的 `EVFILT_WORKLOOP` + `Turnstile` 优先级传递 + `pthread workqueue` 自动弹性伸缩引擎，让 iOS 上百个拆分极细的系统守护进程在空闲时几乎零线程占用，一旦有高优先级触摸或 XPC 涌入又能瞬间按正确 QoS 唤醒大核执行，彻底消除传统线程池的呆滞与优先级反转。

---

### 2.3 `/dev/fsevents` 与 Darwin 三层网络基础设施（NECP、`configd`/双轨 DNS、Skywalk）

在文件系统变更监听上，虽然 `kqueue` 提供了 `EVFILT_VNODE`，但它要求监听者必须为**每一个被盯住的目录或文件单独打开一个 `fd`**——如果想监控整个磁盘或成千上万个目录（比如 Spotlight 索引或备份服务），瞬间就会耗尽整个进程的 `RLIMIT_NOFILE` 文件描述符上限。因此 Darwin 在内核 VFS 层内置了一个全局字符设备 **`/dev/fsevents`**。它采用两阶段描述符模型：监听进程（如 `fseventsd`）先 `open("/dev/fsevents")` 拿到控制描述符，再立刻调用 **`ioctl(FSEVENTS_CLONE)`** 向内核克隆出一枚属于自己的私有事件队列描述符，同时传入自己关心的事件类型位图、需要屏蔽的设备列表、环形队列深度上限以及紧致/扩展输出格式标志，并可随时通过 `FSEVENTS_GET_CURRENT_ID` 查询最新单调事件时间戳 ID。此后全机任何进程在任何目录上执行创建、删除、改名、写关闭或改权限时，XNU 都会在 VFS 路径里顺手把一条携带路径与文件元信息（`FSE_ARG_FINFO`：inode、设备号、权限、UID、文档 ID）的轻量记录塞进各订阅者的环形队列。这里还有一条保证系统吞吐不被慢消费者拖垮的关键语义——**非阻塞丢弃与 `FSE_EVENTS_DROPPED` 哨兵**：全机文件写入绝不能因为某个监听者读得慢或已挂起而被内核阻塞；一旦某个订阅者的定长环（例如 1 MiB）写满，内核直接丢弃后续事件并置上溢出标志，等监听者再次来读时向其投递一条显式的 `FSE_EVENTS_DROPPED` 记录，通知上层“中间有事件漏掉，请自行扫描目录校准”，而不是静默丢失路径变更。

与此同时，Darwin 的 **VFS 文件系统接口**也远远超出了传统 POSIX `stat`/`open` 的范畴，苹果框架重度依赖七组专有系统调用与块设备设施：第一是位图驱动的批量属性查询 **`getattrlist` / `setattrlist` / `getattrlistbulk`**（通过 `struct attrlist` 勾选所需属性位，变长字符串用 `attrreference_t` 相对偏移打包，用来读取卷能力位 `ATTR_VOL_CAPABILITIES` / `VOL_CAP_FMT_CASE_SENSITIVE`、创建时间 `ATTR_CMN_CRTIME`、跨改名持久文档号 `ATTR_CMN_DOCUMENT_ID` + `UF_TRACKED` + `FSIOC_CAS_BSDFLAGS` 以及卷真实 ID `ATTR_CMNEXT_REALFSID`）；第二是按持久化文件 ID 直开文件的 **`openbyid_np(fsid_t, objid)`** 与反向查路径的 **`fsgetpath` / `fsgetpath_ext`**（支撑 `NSURL.fileReferenceURL` 的 volfs 格式 `.file/id=<vol>.<inode>` 与书签）；第三是禁止路径任意一级穿越符号链接的特殊前缀 **`/.nofollow/`**（内核 `CN_NOFOLLOW_ANY`）以及线程私有工作目录 **`__pthread_chdir` / `__pthread_fchdir`**；第四是 APFS 原生零拷贝克隆 **`clonefileat`**、支持原子交换两文件的 **`renameatx_np(RENAME_SWAP | RENAME_EXCL)`**、统计目录空间的 APFS `fsctl`（`'J'` / `DIR_STATS_OP`）、建文件时直接指定 Data Protection 安全等级的 **`open_dprotected_np`**，以及带 `kauth_filesec` 扩展 ACL 的 `*_extended` 调用家族（如 `fchmod_extended`）；第五是内核代码签名与隔离 `fcntl`（`F_ADDSIGS`、`F_CHECK_LV`、`F_ADDFILESIGS_FOR_DYLD_SIM`）；第六是块设备与 `.dmg` 挂载栈（带缓存块设备 `/dev/disk*` vs. 原始字符设备 `/dev/rdisk*`、`DKIOC*` 包括 `DKIOCUNMAP` 回收块、虚拟磁盘驱动 `IOHDIXController` / `AppleDiskImagesController` 配合 `diskarbitrationd` 与 `KernelEventAgent`）。

而在网络与系统通知层上，除了标准 BSD Socket 之外，苹果叠了四层彼此咬合的控制面与数据面基础设施：

第一层是 **NECP（Network Extension Control Protocol）**。与 Linux 靠 `netd` + `fwmark` 规则表决定流量走向不同，XNU 在内核里建了一套由**策略会话（`necp_session`）**与**客户端路径评估器（`necp_client`）**组成的前置策略引擎：`configd` 和 VPN 扩展（`NEPacketTunnelProvider` 配合 `utun` 虚拟隧道接口）通过 `necp_session_open()` 往内核下发全局策略规则（例如哪些 App 必须走某块接口、哪些流量禁止走蜂窝网）；而现代 iOS 的核心网络框架 **`Network.framework`**（WebKit/Safari、URLSession、App Store 和绝大部分系统守护进程底层全走它）在发送第一个 TCP SYN 或 UDP 包之前，必须先调 **`necp_open()`** 打开一个 NECP 控制描述符，再调 **`necp_client_action()`** 向内核注册一个 `necp_client` 并填入目标域名/IP/端口/协议参数，请内核套用上述策略评估路径（检查当前有没有活跃物理接口 `en0`？有没有有效默认路由？策略规则是不是要求流量改道 VPN 扩展？）。**只有内核的 NECP 状态机明确回复 `NECP_CLIENT_RESULT_NETAGENT` / `Satisfied`（路径已满足）并为其分配好流标识（Flow），`Network.framework` 才会真正调用 Darwin 专属的复合系统调用 `connectx()`（单次陷入合并源地址绑定、目标连接以及 TCP Fast Open 首发数据）建立连接！**（此外 Darwin 还提供多路径 TCP 协议族 `AF_MULTIPATH` 与批量收发包系统调用 `recvmsg_x`/`sendmsg_x`。）

NECP 还有两个很关键的高级语义：第一是**跨进程 client 移交**——例如无线屏幕镜像时，`airplayd` 先建好并评估完一个 NECP client，随后把它的 client UUID 移交给负责音视频流传输的 `avconferenced` 进程去接管继续操作；第二是**路径变更实时唤醒**——一旦底层宿主机从 Wi-Fi 切到 5G、或者本机源 IP 与默认路由发生变化，内核必须立刻把所有活跃 NECP 描述符置为可读（通过 `kqueue` 唤醒所有正在监听的 `Network.framework` 客户端重算路径）。此外，现代 Safari 访问网页时会优先尝试基于 UDP 443 的 **HTTP/3（QUIC）**，而 QUIC 强依赖完整的 NECP 多流路径迁移状态；如果内核尚未实现 QUIC 所需的全部 NECP 流细节，对 UDP 443 的 `connectx()` 明确返回 **`ENETUNREACH`**，WebKit 就会立刻按照 RFC 规范平滑降级回成熟的 TCP HTTPS，保证所有网页正常打开。

第二层是 **`configd`（`SCDynamicStore`）、双轨 DNS、Darwin `PF_ROUTE` / `PF_SYSTEM` 与 Apple80211 Wi-Fi 控制面**。在 iOS 上，静态网络配置保存在 `/Library/Preferences/SystemConfiguration/preferences.plist`（通过 `CurrentSet` → `Sets` → `NetworkServices` 与 `__LINK__` 引用组织服务排序），运行期全机接口 IP、默认网关、主活跃网络服务（`State:/Network/Global/IPv4`）、DNS 配置（`State:/Network/Global/DNS`）以及代理（`State:/Network/Global/Proxies`）由 **`configd`** 维护在 **`SCDynamicStore`** 动态键值库里；查询内核路由表走 `{CTL_NET, PF_ROUTE, 0, AF_INET, NET_RT_FLAGS, RTF_GATEWAY}` 返回紧致排列的 `struct rt_msghdr` 与 4 字节对齐的 `sockaddr`（按 `RTA_*` 掩码排列）。iOS 内部并存**两条独立的 DNS 解析通道**（走 `Network.framework` 的应用经 XPC 访问 `com.apple.dnssd.service`，而走 BSD `getaddrinfo()` 的 C/C++ 库依赖 `mDNSResponder`，均需遵循 RFC 1035 报文格式与 RFC 6761 `localhost` 解析规则；在纯 IPv6 蜂窝 464XLAT 缺少 IPv4 网关时，必须向 `configd` 额外发布匹配根域 `MatchDomains = [""]` 的补充解析器以防 `mDNSResponder` 判定断网）。

在接口事件与 Wi-Fi 控制面上，XNU 使用专属协议族 **`PF_SYSTEM`**：其中 **`SYSPROTO_CONTROL`** 通过 `CTLIOCGINFO` 把反向域名转换成内核控制 ID（例如系统流量统计服务 `com.apple.network.statistics` 即 **`ntstat`**），而 **`SYSPROTO_EVENT`** 广播 24 字节头 `KevHeader` 的内核网络与无线事件（如 `KEV_NETWORK_CLASS` 的 `KEV_DL_LINK_ON/OFF`，以及 `KEV_IEEE80211_CLASS` 的 `SCAN_DONE`/`ASSOC_DONE`/`LINK_CHANGED`）；iOS 的 `wifid` 与设置面板则通过 **`SIOCGA80211`（`0xc02869c9`）** / **`SIOCSA80211`（`0x802869c8`）** 传入 40 字节 `apple80211req` 请求（读取 SSID/BSSID/RSSI/噪声/信道/功率、发起 `SCAN_REQ` 并循环拉取 `SCAN_RESULT` 直到 `EIO` 结束），热点加密能力则直接解析原始 IEEE 802.11 信标里的 **Information Elements TLV**（类型 `0` 为 SSID、`1/50` 为速率、`48` 为 RSN 安全信息，内含 OUI `00:0f:ac` 的 CCMP 与 PSK/SAE/802.1X 认证套件）。

第三层是 **Skywalk 用户态零拷贝网络通道**。对于极低延迟或高频小包数据面，传统内核协议栈的 `mbuf` 分配与用户/内核态频繁切换成了瓶颈。现代 XNU 引入了 **Skywalk** 框架——通过专属系统调用 `__nexus_open()` / `__channel_open()` / `__channel_sync()` 在内核与用户态进程之间建立共享内存交换枢纽 **`nexus`**，其中面向进程间点对点通信的形态叫 **User Pipe（用户管道）**：内核在共享内存里划出成对的定长数据包环（Packet Ring）、槽位（Slot）与缓冲片（Buflet）数组，发送进程填好包并更新环索引后调 `__channel_sync`，接收进程直接从同一块共享内存读走（例如 iOS 27 上音频服务与 `bluetoothd` 间传输编码后的 A2DP 蓝牙音频帧走的就是按键值配对的 Skywalk 用户管道）。

第四层是跨全系统的轻量级事件与剪贴板基础设施——**`notifyd`（`<notify.h>`）**与 **`UIPasteboard`**。当不需要传复杂 XPC 字典、只需要通知几十个守护进程“定位变了”“网络切了”“闹钟改了”或共享一个 64 位整型状态字时，Darwin 全系统都走 `notifyd`（`notify_post` 广播命名事件、`notify_register_dispatch` 订阅回调、`notify_set_state`/`notify_get_state` 读写共享 64 位状态值，极低开销且跨进程零轮询）。而在剪贴板上，iOS 的 **`UIPasteboard.generalPasteboard`** 施加了严格的隐私前台门控——后台进程或无前台状态的扩展无法读取系统剪贴板，只有当前应用处于 `UIApplicationStateActive` 时才可访问（与 macOS Carbon `PasteboardCreate(kPasteboardClipboard)` 的宽松策略截然不同）。

---

## 第三章：固件打包、加密归档与存储格式（IPSW / OTA / Cryptex / AEA / LZFSE / APFS / `.dmg`）

内核与系统调用底座彻底看清之后，现在退后一步看磁盘与固件本身。和 Linux 发行版直接给你一个解开就能跑的 `.tar.gz` 根文件系统不同，苹果官方发布的固件层层包裹在多套专有容器、加密校验归档和现代 CoW 文件系统里。要把一套完整未修改的 iOS 固件无损展开成可运行的根目录，必须把这四层格式全部摸透。

### 3.1 IPSW、OTA 与 OS / App Cryptex 分离拓扑

苹果为 iPhone、iPad 和 Mac 发布的完整恢复固件包叫 **IPSW**，它的最外层其实是一个标准 ZIP 归档（支持 HTTP `Range` 分片请求读取末尾 Central Directory 索引并做 ZIP CRC32 校验，因此工具完全不必先把 8–10 GB 的整包全部下完落盘，就能直接按需只拉取构建根文件系统所需的那几个成员）；而 Apple TV（tvOS）并不发布完整 IPSW，必须通过全量 **OTA** 升级包提取系统镜像。

与 IPSW 直接内嵌整块 APFS 磁盘镜像不同，现代 OTA 升级包的载荷采用苹果专为增量与流式部署设计的 **Apple Archive（`AAR`）** 格式（外层同样包裹在 AEA 加密归档或分块压缩流里）。一条 Apple Archive 流由连续的条目（Entry）组成：每个条目以 4 字节魔数 **`"AA01"`** 或 **`"YAA1"`** 加小端 `u16` 头部长度开头，随后是一串“3 字节字段名 + 1 字节类型编码 + 字段值”的变长字段（例如 `TYP` 标明文件 `'F'`/目录 `'D'`/软链接 `'L'`、`PAT` 为路径、`LNK` 为链接目标、`MOD` 为权限位、`YOP = 'E'` 标明外层 OTA 归档里的内层分段）；大块二进制数据字段（类型 `A`/`B`/`C`）在头部只声明字节长度，实际数据块紧跟在条目头之后按字段顺序连续流式排列。OTA 传输层还把整条 Apple Archive 流切成固定大小的压缩块，封装在 **`"pbz"` + 算法字母** 魔数的分块容器里（头部给出大端 `u64` 块大小，随后每块各自记录解压后大小与存储大小，两者相等即表示该块未压缩原文存储），并在外层通过 `payload.000`、`payload.001` 分片以及 **`links.txt`** 硬链接清单还原整棵根文件系统树——这样无需先拼出一个十多 GB 的完整块设备镜像，就能流式并发解包落盘。

拆开现代 iOS（例如 iOS 27）的 IPSW，真正决定整套系统能否运行的核心载荷只有四个成员：
- **Device Tree（设备树，例如 `d27ap.dtree`）**：描述该机型全部硬件节点、屏幕参数、总线地址与芯片特性的二进制树，开机时交给 IOKit 组装硬件对象注册表；
- **System 卷镜像**：包含 `/sbin/launchd`、全部系统 App、系统框架资源文件、`/System/Library/xpc/launchd.plist` 总缓存与底层命令行工具；
- **OS Cryptex 镜像**：这是苹果从 iOS 16 开始推行的一项重要解耦架构。早年，高达数 GB 的全系统动态库总缓存 **`dyld_shared_cache`** 直接躺在只读加密密封的 System 卷里；哪怕只是修复一个 WebKit 浏览器的紧急安全漏洞，苹果也得重新编包、重新生成整卷哈希树、让全球用户下载好几个 GB 重刷整个系统分区。引入 **Cryptex（Cryptographically Signed Disk Image Extension）** 后，苹果把 `dyld_shared_cache` 单独剥离进一个可独立签名、独立热更新的 **OS Cryptex** 镜像，开机挂载到 **`/System/Cryptexes/OS`**！（不过必须留意跨设备差异：像 Apple Watch 的 watchOS 出于存储精简，至今**没有独立的 OS Cryptex**，它的共享缓存依然直接躺在 System 卷里；因此固件准备工具与加载器必须先查 `/System/Cryptexes/OS`，不存在时自动回退查 System 卷。）
- **App Cryptex 镜像**：体积小得多，专门承载 Safari 设置面板及相关独立升级组件，挂载到 **`/System/Cryptexes/App`**。

---

### 3.2 AEA 完整密码链（HPKE / HKDF / 链式 HMAC）与 LZFSE / LZRaven 高速压缩

从现代 IPSW 里解出来的 System 卷与 Cryptex 卷镜像，外层并不是裸磁盘镜像，而是封在 **AEA（Apple Encrypted Archive）** 格式里。很多人望文生义以为 AEA 不可解密，其实 AEA 协议支持多种加密配置（Profile）：用于苹果公开发布固件的 AEA 镜像属于“签名防篡改 + 公开解密密钥”的验证归档格式。

拆开一份 `AEA1` 文件，它的内部是一套逐级派生的严密现代密码链：文件头紧跟着一段受 HMAC 认证的明文元数据区（Auth Data），里面包含指向苹果公开密钥服务的 `com.apple.wkms.fcs-key-url` 以及一个经过 **HPKE（RFC 9180，`DHKEM(P-256) + HKDF-SHA256 + AES-256-GCM`）** 封装的密文块 `com.apple.wkms.fcs-response`。解密端先取回对应 PKCS#8 ECDSA P-256 私钥解开 HPKE 拿到基础密钥，再通过 **HKDF-SHA256** 逐层派生出整棵密钥树——主密钥 **`AEA_AMK`** → 根头加密密钥 **`AEA_RHEK`** 与按簇号派生的簇密钥 **`AEA_CK`** → 簇头加密密钥 **`AEA_CHEK`**、数据段加密密钥 **`AEA_SK`** 与填充密钥 **`AEA_PAK`**。完整性校验则采用**反向/前向链式 HMAC-SHA256**：根头 HMAC 链入第 0 簇头 HMAC，每个簇头又覆盖下一簇头以及本簇全部数据段的校验和（**MurmurHash2-64** 或 SHA-256）；每个数据段用独立派生密钥与 IV 做 **AES-256-CTR** 解密后，再交给段内压缩算法（`LZFSE`、`LZVN`、魔数 `0x094d425a` 的 `LZBITMAP`、`LZMA`/`XZ` 或 `zlib`）解压还原。

而在 AEA 内部、OTA 分块流以及 APFS 透明压缩中，苹果大面积淘汰了传统慢速的 zlib/DEFLATE，转而使用两套自研压缩算法：主打极高解压吞吐的 **LZFSE**（结合 LZ77 滑动窗口匹配与基于 ANS 非对称数字系统的有限状态熵编码 **FSE**，在 ARM64 上的解压速度可达 zlib 的 2 到 3 倍，同时压缩率持平甚至更优），以及在最新固件与 OTA 载荷（`pbzm` / 算法号 `0xD05`）中全面铺开的下一代算法 **LZRaven（`COMPRESSION_LZRAVEN`）**。LZRaven 按 **512 KiB** 切片并带 `0xecca002b` 块头，内部由三层协同加速：前端采用类 LZMA 的 **14 状态 LZ77**（维护 `rep0..rep3` 四个高频重复距离与上下文自适应概率表）；熵编码层则采用 **8 路交错的自适应 4-bit 半字节 rANS（range Asymmetric Numeral Systems）编码器**（概率刻度 `probScale = 1 << 14`，借助 SWAR 4×16-bit 向量在单条 64 位寄存器运算里完成 CDF 查表与自适应更新，并在末尾 8 个 rANS 终态里直接打包 32 字节尾字面量）；解码完成后，还要经过一层 **指令集分支目标反滤波（Branch Unfiltering）**——专门把压缩前为了提高匹配率而把相对偏移转成绝对 PC 的 **ARM64 `BL`/`ADRP`** 和 **x86 `CALL`/`JMP`** 指令逐条还原回原始相对跳转！

---

### 3.3 APFS 内部结构、SSV 加密哈希树、`decmpfs` 透明压缩与 HFS+/UDIF `.dmg`/稀疏镜像

把 AEA 剥开后，落到眼前的就是苹果现代闪存文件系统 **APFS（Apple File System）** 的完整磁盘镜像。而在安装旧版 macOS 商业软件、工具盘或系统镜像时，还会完整遇到苹果的整套历史与外围存储格式家族：
- **分区表层**：先识别 **GPT**（`EFI PART` 头与 APFS/HFS+ 分区类型 GUID）、传统 **Apple Partition Map（APM，`ER`/`PM`）** 或 **MBR（类型 `0xaf`）** 定位目标分区偏移；
- **HFS+ / HFSX（Apple TN1150）**：大端 1024 字节 Volume Header、以 **1904-01-01 UTC（`Unix - 2082844800`）** 为纪元的时间戳、由 Catalog / Extents-Overflow / Attributes 三棵 B-tree（带叶节点双向链表与末尾倒序记录偏移表）组织的文件系统；每个数据叉（`HFSPlusForkData`）内联 8 个物理区段、超出后溢出进 Extents B-tree；文件名采用 UTF-16BE 且把 `/` 与 `:` 互换转义；符号链接用类型 `slnkrhap`、文件硬链接用 `hlnkhfs+` 指向隐藏目录 `\0\0\0\0HFS+ Private Data/iNodeN`、目录硬链接用 `fdrpMACS` 指向 `.HFS+ Private Directory Data\r/dir_N`；特别注意 32 字节 `com.apple.FinderInfo` 里存在经典的 `fdLocation == {-1, -1}`（`hfs_zero_hidden_fields`）代码签名杂物问题；
- **UDIF `.dmg` 与稀疏镜像**：单文件磁盘镜像 **UDIF `.dmg`** 在文件末尾带 512 字节大端 **`koly`** 尾标（附整卷数据叉 CRC32），指向一段 XML `blkx` 表，里面每条分区映射封装在 204 字节 **`mish`** 头 + 40 字节分块条目里，支持 Zero、Raw、Ignore、早期苹果 **ADC（`0x80000004`）** LZ77、zlib、bzip2、LZFSE 与 LZMA/XZ 分块解压（加密镜像外层则包裹在 `encrcdsa`/`cdsaencr` 头部里）；而按需增长的稀疏镜像分两种——由目录、`Info.plist`、`bands/<hex>` 分片文件与 `token` 组成的 **Sparse Bundle（`UDSB`）**，以及以 4 KiB 大端 `sprs` v3 头加波段偏移表构成的单文件 **Sparse Image（`UDSP`）**。

回到 APFS，要把 APFS 镜像里的内容精准、无损地还原到宿主机目录并满足未修改固件的运行假设，必须吃透 APFS 的五块核心构造：

第一是 **APFS 容器的分层 B-tree 拓扑**。APFS 把物理磁盘组织成一个共享空间池——**NX 容器（Container）**，核心元数据结构是一套纯写时复制（CoW）的指针树：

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

第二是 **System 卷 SSV（Signed System Volume）加密密封与 Data 卷分离**。现代 iOS 和 macOS 在同一个 APFS 容器内划分了两个分工彻底隔离的逻辑卷：只读的 **System 卷** 在苹果出厂构建时，把整卷所有文件数据块和 File-System B-tree 元数据块一层层往上算出了一棵完整的 **Merkle 密码学哈希树（Seal）**（记录在 `integrity_meta_phys_t` 中；注意 iOS 27.2.1 的 SSV 完整性元数据已把 `im_hash_type` 从 SHA-256 `0x1` 升级为 **SHA3-256 `0x106`**！），根哈希由硬件安全启动链验签锁定——系统运行起来之后，**System 卷在物理与语义上绝对不可写**；一切运行时变更——用户照片、第三方 App 容器、系统偏好 plist、SQLite 数据库、缓存日志——全部落在挂载于 `/private/var`（macOS 挂载于 `/System/Volumes/Data`，通过 **`VolGroupUUID`**、合成节点 `/.resolve/33`、用户态文件系统框架 `com_apple_filesystems_lifs` 以及 `storagekitd` 依赖的 `AppleAPFSContainerScheme`/`AppleAPFSMedia` `disk1`/`disk2` 与 System 卷成对绑定）的可写 **Data 卷**里，并通过 APFS **Firmlink（硬性双向跨卷链接）**在根目录视觉上拼成一棵统一的文件树。另外有一个启动细节：iOS 首次开机初始化流程中，`fsck` 和部分存储服务会去检查块设备 `/dev/disk0s1` 上是否存在合法的 APFS 结构，因此在脱离苹果物理 NAND 闪存运行时，往往还需要调用固件自带的 `newfs_apfs` 格式化出一块轻量级稀疏 APFS 磁盘镜像应付 `fsck` 检查，而真正庞大的系统文件树则直接平铺在宿主文件系统的根目录里以获取原生 I/O 性能。

第三是 **大小写敏感度与 Casefold 差异**。iOS 的 APFS 卷默认是**区分大小写（Case-Sensitive）**的，这与 Linux ext4/f2fs 天然一致；但 macOS 传统上默认采用**保留大小写、查找时不区分大小写（Case-Insensitive / Casefold）**，且应用会通过 `pathconf(_PC_CASE_SENSITIVE / _PC_CASE_PRESERVING)` 与 `getattrlist(ATTR_VOL_CAPABILITIES)` 主动探测卷特性。许多 macOS 应用在代码里把 `Resources/Icon.png` 写成 `resources/icon.png` 照样能打开——一旦把它们搬到区分大小写的 Linux 目录里就会报 `ENOENT`，因此内核文件路径解析层必须针对 macOS 的用户/应用目录（如 `/Users/darwin/`）专门开启大小写折叠查找。

第四是 **`decmpfs` 透明文件压缩（容易踩空的“全空文件”陷阱与全类型编解码）**。为了把十几 GB 的系统塞进紧凑闪存，APFS 对海量系统脚本、plist、资源文件甚至部分二进制启用了透明压缩标志 `UF_COMPRESSED`：在 APFS 的正常文件数据区（`FILE_EXTENT`）里，**这些文件的大小赫然是 0 字节！** 它们真正的内容被压缩后，藏在了扩展属性 **`com.apple.decmpfs`**（小文件直接内联在 xattr 里）或者独立的资源叉 **`com.apple.ResourceFork`**（大文件按 **64 KiB** 切片、每片独立压缩，便于内核随机按页 `pread` 而不用从头解压整份文件）中。`com.apple.decmpfs` 的头部固定 16 字节：4 字节魔数 `0x636d7066`（小端 ASCII `"cmpf"`）、4 字节 `compression_type` 以及 8 字节小端原始解压后大小 `uncompressed_size`。全部压缩类型按奇偶成对区分“内联在 xattr 中”还是“存放在 64 KiB 分块资源叉中”：类型 `1/9`（内联）与 `10`（资源叉）为未压缩原文，类型 `3/4` 为 **zlib**，类型 `7/8` 为 **LZVN**，类型 `11/12` 为 **LZFSE**，而较新固件里还广泛出现了类型 `13/14` 的 **`LZBITMAP`**（针对位图与结构化数据的苹果轻量压缩）。不仅如此，如果某个 64 KiB 分块压完反而比原文大，编解码器会直接在原文前加一个算法专属的“未压缩标记字节”原样存盘（zlib 为低半字节 `0xf` 如 `0xff`、LZVN 为 `0x06`、LZFSE 为任意非 `'b'` 字节、LZBITMAP 为 `0xff`）；资源叉本身的索引表也分两套格式——历史最久的类型 `4` 采用经典 Mac Resource Fork 头加 `(offset, length)` 对表，而类型 `8/10/12/14` 则是干脆的 `n_chunks + 1` 个小端偏移量数组（末项指向资源叉末尾）。在真实 XNU 上，文件系统驱动在用户态 `read()` 时透明解压这些字节；但离线把 APFS 镜像解包到 Linux 宿主目录时，Linux 根本不认识 `com.apple.decmpfs`，**解包器必须当场识别 `UF_COMPRESSED`、完整支持这五类编解码与两套资源叉分块表并还原出真实明文文件**，否则解出来满屏都是 0 字节空壳，系统一步都跑不动！

第五是 **硬链接与 Clone 语义**。APFS 镜像里同一份物理 inode 往往被多个目录项硬链接共享（或者通过 CoW Clone 共享相同物理块）。离线解包器遍历 File-System B-tree 时，先一次性建齐所有目录树，再按 inode 去重——每个物理文件内容只解压并落盘一次，其余指向同一 inode 的路径直接创建硬链接（或按需复制），把解压时间和手机闪存磨损压到最低。

---

## 第四章：可执行文件、`dyld_shared_cache` Slide v5 与 `launchd` 多平台启动链

根文件系统在磁盘上铺平之后，XNU 内核怎么把磁盘上的第一份静态二进制唤醒成一整棵运行中的 iOS 进程树？这一章把 Mach-O 格式、`dyld_shared_cache` 的 64 位链式重定位位布局、内核启动栈 `KernelArgs` 以及 PID 1 `launchd` 的按需交权轨迹串成一条严丝合缝的因果链。

### 4.1 Mach-O 格式与“一核六系统”的多平台共源机制

与 Linux 世界统一的 ELF 对应，苹果全平台的可执行文件、动态库（`.dylib`）、驱动扩展包（`.bundle` / `.driver`）以及动态链接器 `/usr/lib/dyld` 本身，全部采用 **Mach-O** 格式。一个 Mach-O 文件在磁盘上既可以是单一架构的 **Thin** 二进制（以 32 位魔数 `0xfeedfacf` 开头），也可以是把多种架构切片（如 `arm64` 和 `arm64e`）拼在同一份文件里的 **Fat / Universal** 二进制（以大端魔数 `0xcafebabe` 开头，后接按 $2^{\text{align}}$ 字节对齐的 `fat_arch` 目录表——注意这和 Java `.class` 文件魔数相同，装载器通过核验大端切片数 `nfat_arch < 0x20` 加以区分）。

紧跟在 `mach_header_64` 后面的是一串紧密排列的 **Load Commands（加载命令）**，它们直接规定了内核与动态链接器的全部动作：
- **`LC_SEGMENT_64`**：定义每个内存段的虚拟地址、虚拟大小、文件偏移和初始/最大读写执行权限——包括永远映射在低 4 GiB 不可访问的空指针陷阱区 **`__PAGEZERO`**、只读代码段 **`__TEXT`**、重定位后改只读的 **`__DATA_CONST`**、可写数据段 **`__DATA`** 以及保存符号表与重定位信息的 **`__LINKEDIT`**；
- **`LC_LOAD_DYLINKER`**：指定用户态动态链接器路径（统一为 `/usr/lib/dyld`）；
- **`LC_MAIN` / `LC_UNIXTHREAD`**：给出程序入口相对偏移与默认主线程栈大小；
- **`LC_CODE_SIGNATURE`**：指向文件末尾内嵌的代码签名超级块（见第六章 6.2 节）；
- **`LC_ENCRYPTION_INFO_64`**：标记代码段是否被 App Store FairPlay DRM 加密（`cryptid == 1`）；
- **`LC_BUILD_VERSION`**：这是最能体现苹果生态“同核异壳”本质的加载命令——它里面的 **`platform`** 字段仅靠一个整数，就把苹果整个硬件家族全部统一在了同一套 Mach-O 与 XNU ABI 下：**`1 = macOS`、`2 = iOS`、`3 = tvOS`、`4 = watchOS`**（以及对应模拟器变体）。正因为底层 Mach 陷阱、BSD 系统调用、IOKit 模型和 Mach-O 装载逻辑高度同源，只要内核按固件设备树身份与 `LC_BUILD_VERSION` 适配少量平台差异，同一套内核核心就能把 iPhone、iPad、Mac、Apple Watch、Apple TV 和 HomeView 全部拉起来——甚至同一份 arm64e 图形驱动或守护进程二进制，只需原地改写 `LC_BUILD_VERSION` 的 `platform` 字段与 `Info.plist`，并重新计算 `CS_CodeDirectory` 里被触动的那一页 4 KiB 代码页哈希和 `Info.plist` 特殊槽位（slot `-1`）重签 ad-hoc，就能直接跨 iOS / tvOS / watchOS / HomeView 复用！

---

### 4.2 `dyld`、`dyld_shared_cache` 与 Slide Info v5 链式重定位精确位布局

在 [00b](/posts/2026/android-internals/) 第一章里，我们看到 Android 靠 `Zygote` + `fork()` 解决了托管应用冷启动慢和系统框架内存重复占用的问题；苹果原生生态以 Objective-C / Swift / C++ 为主，没有 Java 虚拟机，也从不靠 `Zygote` 克隆 App。它解决同一个物理矛盾的方案叫 **`dyld_shared_cache`（共享动态库缓存）**。

做一次反事实推演就能看清它的必然性：一个普通的 iOS App（哪怕只是“计算器”）启动时，直接或间接依赖的苹果系统框架（`UIKit`、`Foundation`、`CoreGraphics`、`QuartzCore`、`CoreFoundation`、`libSystem` 等）轻轻松松超过 **300 到 400 个动态库**！如果像传统桌面 Linux 那样把它们散落成 400 个独立 `.dylib` 文件存在 `/System/Library/Frameworks/` 里，每次启动 App 时 `dyld` 都要执行上千次 `open()`/`mmap()`、遍历几万条外部符号重定位项并把每个框架的 GOT/ObjC 类指针页写脏触发 CoW——不仅 App 冷启动慢到不可接受，全机并发跑 20 个 App 时被重定位写脏的重复物理页瞬间就能把手机 RAM 吃干抹净。

苹果的解法是在出厂编译固件时，就把这几百个系统框架提前全局合并、去重重复字符串与 Objective-C 选择器表、排定彼此固定的相对偏移，打包成一套高达数 GB 的预链接巨型镜像集合——主缓存 **`dyld_shared_cache_arm64e`** 连同几十个编号子缓存（Subcache，例如 `.01`、`.02` 存放只读代码与常量，少量 `.dylddata` 子缓存集中存放全系统真正可写的全局变量与数据页，以及供符号化用的 `.symbols` 文件），由内核映射到全机所有进程共享的固定高地址段（未随机化基址通常从 `0x180000000` 起步）。

把几百个库拼成一块巨型镜像后，马上会冒出一个安全与重定位难题：真实 iPhone 每次开机都会通过 KASLR / Shared Cache ASLR 随机挑选一个全局偏移量 **`slide`**，把整个共享缓存整体平移一段距离，防止攻击者猜中系统函数地址。这意味着共享缓存里几十万处内部绝对指针（虚函数表、ObjC 类指针、函数指针表）每次开机都必须统一加上这个 `slide`，而且在 `arm64e` 上还要用本机随机 PAC 密钥重新签上指针签名！如果额外存一张记录几十万个位置和 PAC 修饰符的重定位表，表本身就会白白吞掉上百兆闪存和内存。

苹果在现代 `arm64e` 共享缓存里设计了高度紧凑的 **Slide Info v5 链式重定位（Chained Fixups）**：它干脆不再另存位置表，而是把“下一个待修复指针距离当前槽位有多少个 8 字节步长（`next`）”直接编码进**每一个待修复 64 位指针槽位本身的高位空闲比特里**，把同一 16 KiB 页内所有待修复指针串成一条单向链表！

在 `dyld_cache_slide_info5` 头部（`version = 5`、`page_size = 16384`、`page_starts_count`、`value_add` 基准地址）之后，紧跟着一张仅每页占 2 字节的偏移数组 `uint16_t page_starts[]`（`0xFFFF` 表示整页没有任何待修复指针，直接跳过）。顺着每页起点读出的每一个 64 位编码字 `raw`，其精确比特位布局如下（与 `tools/fwprep/cache.go` 离线展开实现一一对应）：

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

理解了 Slide Info v5 的精确结构，就能立刻明白离线预处理共享缓存的威力：只要在固件准备阶段按 **`slide = 0`** 一次性把全部页面的链表离线展开还原成无签名裸指针（并同步完成把只读代码页里数以千万计的 `mrs xN, tpidrro_el0` 重写为 `mov xN, x18`、以及把约 3400 万条地址 PAC/AUT/RCpc 指令降级为兼容指令的工作），那么到了运行期：
- 所有只读和可执行（`RX`）子缓存映射在首次建立后，**跨所有 `fork()` / `posix_spawn()` 永久保持只读共享不动**，全机几十上百个 iOS 进程共享完全相同的物理代码页，零重定位、零 CoW 浪费；
- 只有极少数真正需要进程私有写入的数据子缓存（例如 iOS 27 上仅有的 3 个 `.dylddata` 文件），才在每个新进程诞生时按 `MAP_PRIVATE` 各自私有一份写时复制映射！

当内核把主可执行文件 Mach-O、共享缓存和 `/usr/lib/dyld` 全部映射到位，准备把 `PC` 拨向 `/usr/lib/dyld` 入口之前，内核必须在主线程初始栈顶按 XNU 的专属二进制契约压入 **`KernelArgs`**（与 [00b](/posts/2026/android-internals/) 第 2.2 节 Linux ELF 的 `auxv` 形成精准镜像对照）：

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
      ├─ "executable_cdhash=<40位十六进制>"    (主程序代码签名 20 字节 SHA-256 截断摘要)
      ├─ "arm64e_abi=os"                      (声明按系统级 arm64e ABI 语义运行)
      ├─ "th_port=0x..."                      (主线程自己的 Mach Port Name，libpthread 启动即用)
      └─ "stack_guard=0x..." & "malloc_entropy=0x...,0x..."
```

同时，`dyld_shared_cache` 绝不只是把一堆代码段物理拼在一起那么简单——它还把整个 Objective-C 运行时（`libobjc.A.dylib`）与现代 **`dyld4`** 启动加速所需的核心只读索引表全都在出厂构建时预先算死固化在里面：
- **Objective-C 预优化表（`objc_opt_t`）与相对方法列表**：iOS 上所有 UI 框架都运行在 Objective-C 动态派发之上，如果每个 App 启动时都要现场遍历 400 个框架去给几十万个选择器字符串（Selector）去重、合并类哈希表和协议表，冷启动依然会卡住好几百毫秒。共享缓存直接内嵌了只读的全局 Selector 完美哈希表与类名哈希表；更巧妙的是，现代 `arm64e` 的类方法列表（`method_list_t`）不再存放 64 位绝对函数指针，而是改存 32 位**相对偏移量（Relative Method Lists，距当前结构地址的有符号 32 位位移）**——因为相对偏移不受 ASLR `slide` 影响，整块方法元数据彻底摆脱重定位写脏，永久保持全机物理只读共享！
- **`dyld4` 预构建闭包（`PrebuiltLoader` / `LaunchClosure`）**：现代 `dyld4` 提前把系统二进制的依赖图、符号绑定结果和初始化顺序固化进共享缓存的预构建加载器里，进程启动时直接查预构建闭包完成绑定，跳过耗时的运行时前缀树（Export Trie）符号搜索；同时 `dyld` 在加载每个新镜像时，都会把它串进位于自己 `__DATA_DIRTY,__all_image_info` 段的全局已加载镜像链表里——这也是调试器、崩溃日志收集器和栈回溯符号化工具定位每个动态库基址的唯一权威账本。

在进程跳进 `dyld` 之前，XNU 内核除了在栈顶按 `exec_copyout_strings` 升序排列参数字符串并压好 `KernelArgs`，还会把另一页同等关键的只读页面钉在每个进程的固定高地址上——**Commpage（`0xFFFFFC000` 主只读页与 `0xFFFFF4000` 只读配置页）**。Linux 靠栈顶的 `auxv`（`AT_HWCAP`）和 `vDSO` 函数向用户态通报 CPU 特性与时钟；XNU 干脆把核心数、硬件能力位图 **`cpu_capabilities64`**（例如 FP16、LSE、LSE2、RCpc、JSCVT、PAuth；注意绝不能误报苹果私有 ABI 扩展如 `SME`/`AMX`/`TPRO`）、时间基准参数、逻辑核数与内存页大小全部写进固定物理地址的 Commpage 里，让 `libSystem` 和 `libdispatch` 用一条普通 `ldr` 零陷入直接读取。顺带交代三组在苹果固件二进制中零星出现、非苹果芯片上绝不能放任的专属底线约束：第一，**Apple 私有 EL0 系统寄存器**——`S3_6_C15_C1_5`（**SPRR / TPRO**，苹果用于给 `MAP_JIT` 与 `MAP_TPRO` 内存页做每线程纳秒级 W^X 权限翻转、免去 TLB Shootdown 的专有寄存器）、`S3_3_C13_C0_5`（ARMv9.2 SME 懒矩阵状态 `TPIDR2_EL0`）和 `S3_4_C15_C10_5/6`（苹果自研计数器 `ACNTPCT_EL0`），在非苹果硬件上执行它们都会触发 `SIGILL`；第二，**`libcorecrypto.dylib` 的 FIPS 140 开机自检（POST）**——每个进程启动时 `corecrypto` 会对自己的 `__TEXT` 代码段做一次完整的 HMAC-SHA256 完整性哈希校验，哪怕离线工具或运行时热打桩改动了它里面**哪怕 1 个字节的机器指令**，进程都会在初始化阶段当场中止，因此所有共享缓存补丁与热打桩都必须严格避开 `corecrypto` 的 `__TEXT`；第三，**macOS `libsystem_malloc` 的 xzone 40 位固定地址保留区**——macOS 堆分配器会硬编码尝试保留 `0x7180000000` 起的 24 GiB 高位虚拟地址（需 40 位用户虚拟地址空间），而许多 Android 手机内核只开了 39 位虚拟地址空间（上限 `0x8000000000` = 512 GiB 且高位被宿主占据），需要针对性补丁重定位。

这页 Commpage 里藏着一个在并发工程里构思极深、但一旦忽略就会让整机框架莫名卡死的字段：**偏移 `+0x180` 处的 `_COMM_PAGE_CPU_QUIESCENT_COUNTER`（全核静止计数器）**。为什么要造它？先想一想全 iOS 代码里调用频次最高的初始化原语——**`dispatch_once` / `os_once`**（每个单例、每个延迟初始化的全局表、每个 `NSString` 常量每次访问都要走它）。如果 `dispatch_once` 每次检查“这个单例是不是已经初始化完了”都像常规多线程代码那样执行一条带 `Acquire` 内存屏障的 `ldar`（回顾 [00a](/posts/2026/cpu-and-kernel/) 第 3.1 节的 ARM64 弱内存序！），成千上万次热路径读取都要被内存屏障拖慢。可如果不加 `Acquire` 屏障，线程 A 初始化完单例的字段、紧接着把 `token` 写成 `~0`（已完成），线程 B 在另一颗 CPU 核心上用普通无屏障 `ldr` 看到 `token == ~0` 后，ARM64 乱序执行引擎完全可能提前读到单例里还没对 B 可见的旧脏内存！

XNU 用一条基于全局时间静止点的数学构造，彻底省掉了热路径上的那条 `Acquire` 屏障：当线程 A 跑完初始化闭包后，它并**不立刻把 `token` 写成 `~0`**，而是先从 Commpage `+0x180` 读出当前的 `_COMM_PAGE_CPU_QUIESCENT_COUNTER` 值 $C_0$，把 $C_0$ 写进 `token`（此时 `token` 既不是“未开始 0”，也不是“对全核完全就绪 `~0`”，而是处于“已初始化但尚未跨过全局静止窗口”的中间态）。在真机 XNU 里，每当所有在线物理 CPU 核心至少经历过一次内核态上下文切换或时钟中断（这在硬件上隐式意味着每颗核都已执行过完整的指令/内存同步屏障），内核就把 `_COMM_PAGE_CPU_QUIESCENT_COUNTER` 加 1。此后每当再有线程调用 `dispatch_once` 发现 `token` 既非 `0` 也非 `~0` 时，它会用慢路径检查当前 Commpage 计数器是否已经比 `token` 里记下的 $C_0$ **前进了至少 4 步**（在最慢的 100 Hz 即 10 ms 调度节拍下，4 步对应至少 12 ms 以上，保证此前可能跑在任何一颗核心上、手里还攥着旧推测读取的线程都已经过内核同步）；一旦满足前进 4 步，才把 `token` 正式翻成 `~0`——从此以后，全机所有线程只需一条无屏障普通 `ldr` 看到 `~0` 即可放心直接用！反过来想，如果你映射了一页静态 Commpage 却忘了让 `+0x180` 往前推进（例如在 guest 陷入时以至少 4 ms 为步进间隔、最高 250 Hz 原子递增它），所有走完初始化的 `dispatch_once` 令牌就永远卡在中间值翻不成 `~0`，直接读令牌的底层代码会永远误判为“尚未初始化”而反复重入或死等。

只要内核交出的 `KernelArgs` 与 Commpage 分毫不差，完全未修改的苹果原生 `/usr/lib/dyld` 就能立刻跑通预构建闭包与初始化器链，稳稳跳进 `/sbin/launchd` 的 `main()`！

---

### 4.3 `launchd`（PID 1）、`launchd.plist` 总缓存、按需交权轨迹与多平台外壳

`/sbin/launchd` 是苹果全系列操作系统中绝对不可替代的 1 号进程（事实上，`dyld` 和 `libSystem` 内部多处直接写死了 `if (getpid() == 1)` 的分支来执行 PID 1 专属初始化，比如把 `stdin`/`stdout`/`stderr` 指向 `/dev/null` 并跳过向自己查询 Bootstrap Port）。

在十年前的老版本 macOS 上，`launchd` 开机时会扫描 `/System/Library/LaunchDaemons/*.plist` 里几百个零散的 XML 文件。但在现代 iOS 固件上，为了把开机耗时压到极致并配合只读 SSV 密封，**`launchd` 早已不再扫描 `LaunchDaemons` 目录——它只读取唯一一份在构建固件时预编译好的二进制总缓存 `/System/Library/xpc/launchd.plist`！** 任何往 `/System/Library/LaunchDaemons/` 里直接丢新 `.plist` 文件的尝试都会被 iOS 的 `launchd` 彻底视而不见；想在系统里新增自定义守护进程或关闭硬件不存在的服务，必须直接编译修改这份总缓存。

`launchd` 读完总缓存，拿到了全机两百多个系统服务的配置清单。如果此时一口气把两百个守护进程全 `posix_spawn` 出来，不仅手机开机慢如蜗牛，有限的内存也会瞬间被一堆平时根本用不上的后台进程吃空。这里，我们在第一章 1.1 节推导出的 **Mach `Receive Right` 跨进程原子移交能力** 终于迎来了它在整个操作系统里最精彩的舞台——**Mach Service 按需拉起（On-Demand Launch）**，完整执行轨迹如下：

开机初始化时，`launchd` 压根不启动那些非核心守护进程，而是自己遍历 `launchd.plist` 里所有声明了 `MachServices` 的条目，**亲自替它们把各自的 `ipc_port` 全建好，由 `launchd` 自己代持所有这些端口唯一的 `Receive Right`**，同时把它们全部挂进 `launchd` 自己的 `EVFILT_MACHPORT` 监听池里。此后，某个已经跑起来的进程（比如 `SpringBoard`）通过自己的 `TASK_BOOTSTRAP_PORT` 向 `launchd` 查询 `"com.apple.locationd"` 时，`launchd` 直接把对应端口的一份 `Send Right` 发给 `SpringBoard`——注意，此时 `locationd` 进程连影子都还没有！

等到真正有客户端往 `com.apple.locationd` 端口寄出第一封 XPC 请求消息时，消息落入端口的 FIFO 队列，瞬间触发 `launchd` 监听在该端口上的 `EVFILT_MACHPORT` 事件。`launchd` 醒来一看“有人找 `locationd` 干活了”，立刻调用 **`posix_spawn("/usr/libexec/locationd", ..., POSIX_SPAWN_START_SUSPENDED)`** 把 `locationd` 拉起并冻结在第一条指令前，配置好它的异常端口、Jetsam 限额与 Persona 后调用 `task_resume()` 放行。新生的 `locationd` 跑起来后，向 `launchd` 发起 **`bootstrap_check_in("com.apple.locationd")`** 报到——就在这一瞬间，`launchd` 在回复消息里用 **`MACH_MSG_TYPE_MOVE_RECEIVE`** 把自己代持的那枚 `Receive Right` 原子过继给了 `locationd`！根据第一章的权限代数不变量，刚才客户寄出、一直安安静静躺在端口 FIFO 队列里的那第一封 XPC 请求，连同端口接收权一并无缝移交到了 `locationd` 手里，零丢包、零客户端感知延迟、零重试！等 `locationd` 闲置足够长时间，它还可以反向把端口交还或有序退出，`launchd` 重新收回 `Receive Right` 等待下一次按需唤醒。

在多租户上下文上，iPhone 和 iPad 上的 `launchd` 会为系统守护进程和用户 App 划分独立的 **Persona**（由内核追踪并经由 Mach Voucher 跨进程透传，用于隔离容器和数据归属）；而 Apple Watch 的 watchOS 没有启用多 Persona，全部进程默认运行在系统 Persona 之内。最终，`launchd` 按照不同平台固件的总缓存，拉起苹果生态五种截然不同的图形外壳与平台服务子集：
- **iPhone / iPad（iOS / iPadOS）**：拉起负责硬件输入与图层合成的 **`backboardd`**，以及负责桌面图标、锁屏 Cover Sheet、灵动岛、控制中心和多任务切换的 **`SpringBoard`**（系统偏好叠加层里，`/Library/Managed Preferences/mobile/*.plist` 优先级高于用户默认配置，如 `SBDontLockEver` 可关闭锁屏；而特性开关 `os_feature_enabled()` 则读取 `/Library/Preferences/FeatureFlags/Domain/*.plist`）；
- **Apple Watch（watchOS）**：由 **`Carousel`** 取代 `SpringBoard` 承载表盘与蜂窝应用网格；表盘框架 **`NanoTimeKit`** 通过 `NTKFaceStyleIsAvailable`/`NTKGPUIsEnabled` 门控表盘渲染；配对与同步由 `com.apple.nanobuddy.plist`（`ForceNoBuddy`）与 **`com.apple.pairedsync.plist`（`PSYWatchSyncState`）** 管控——注意未完成同步标记时，`MTSystemStateListener`/`MTTimerServer` 会拒绝启动闹钟和计时器；秒表运行在 `NTSStopwatchModel` 上，而 `healthlited` 会严格断言系统 Mach 时间基准恰好等于 **24 MHz（`125/3`）**；
- **Apple TV（tvOS）与 HomeView（HomeAccessory）**：tvOS（仅发布 OTA、无 IPSW）由 **`PineBoard`** 担当桌面外壳，其显示协商读取 `tvDisplay`（`DisplayAttributes`/`ColorElements`/`TimingElements`），输入不是直接触控而是 **Siri Remote 间接触控板**驱动焦点引擎与视差滚动（需合并两颗 HID 服务给 `_GCAppleTVRemoteControllerManager`），音频除 HDMI 插孔控制外还加载基于 BNNS/AMX 的 `EnhanceDialogue`（`enhance_dialogue.dspg`）人声增强 DSP；而 **HomeView（`HomeAccessory17,1`）** 虽然 `LC_BUILD_VERSION` 标为 tvOS 平台，却采用类似 watchOS 的无 OS Cryptex IPSW 结构，在 1088×1088 方形直触屏上拉起专属外壳 **`BreadBoard`**；
- **Mac（macOS）**：拉起 **`WindowServer`**、`loginwindow` 与 **Aqua** 图形会话。macOS 在用户态与 iOS 存在一整套独立基础设施：本地账号与密码校验存储在 **OpenDirectory `dslocal`**（`/private/var/db/dslocal/nodes/Default/{users,groups}/*.plist`，管理员属 `admin` GID 80，密码哈希采用 `ShadowHashData` 里的 **RFC 2898 `SALTED-SHA512-PBKDF2`** 40,000 次迭代）；后台任务除系统级 `LaunchDaemons` 外，大量桌面组件（如 `MenuBarAgent`）按 `LimitLoadToSessionType = Aqua` 托管在用户会话 **`LaunchAgents`** 与 `SystemLibraryTreeState` XPC 域中；HiDPI 屏幕缩放由 `DisplayVendorID-610/DisplayProductID-a045` 显示覆盖 plist 里的 **12 字节大端 `scale-resolutions`** 与 `target-default-ppmm` 控制（配合 `IOMFBMaxSrcPixels`、`CAEnableIOSurfaceCompression`、`CAUseSWCursor`）；输入法、剪贴板、窗口枚举和跨进程通知分别走 Carbon **TIS（`TISCopyCurrentKeyboardInputSource`/`UnicodeHexInput`）**、`PasteboardCreate`、`CGWindowListCopyWindowInfo`、`CFNotificationCenterGetDistributedCenter`、AppKit 直接多点触控（`NSScreenTouchCapabilitiesMultiTouch`/`NSTouchTypeDirect`）与 `IconServices`（`store.index`）图标缓存。

---

### 4.4 Objective-C 运行时、消息派发、Method Swizzling 与 `DYLD_INSERT_LIBRARIES` 注入机制

把 `launchd`、`SpringBoard`、`MobileTimer`、`MapKit` 和 `AirDrop` 这些苹果闭源二进制全部拉起来之后，很快会遇到一类单靠修改内核系统调用解决不了的问题：比如 `SpringBoard` 的顶部状态栏布局类只认苹果自家几款 iPhone 的屏幕分辨率，遇到 Android 手机的非标宽高比（例如 `780×1688 @2x` 或 `1080×2400 @3x` 加上居中的打孔摄像头）时直接返回 `Nil`，导致状态栏时钟消失；或者 AirDrop 分享面板、MapKit 桌面小组件、时钟闹钟状态需要和宿主机联动。我们既不能重新编译苹果的闭源框架，也不想在磁盘上暴力硬改几十处编译后的汇编机器码——**为什么 iOS 生态里只要写几十行干净的 `.m` 动态库代码，就能在运行时无缝接管苹果私有类的单个方法？**

一切都源于苹果上层系统框架的根基——**Objective-C 运行时（`libobjc.A.dylib`）的完全动态消息派发模型**，以及 `dyld` 原生支持的进程内动态库注入机制。

先和 C++ 做一个本质对比。C++ 的虚函数调用在编译期就把方法名抹成了固定整数偏移量（例如“取虚表 `vtable[3]` 跳转”），程序一旦编译完成，类的成员布局与方法槽位就彻底焊死在机器码里；一旦基类增删一个虚函数，所有依赖它的外部动态库全得重编（经典的脆弱基类问题）。Objective-C 从 Smalltalk 继承了一套截然不同的设计：每个对象的头 8 个字节是一个指向其类对象的 **`isa` 指针**（现代 64 位 ARM64 上叫 **Non-pointer `isa`**，把类指针地址、内联引用计数 `extra_rc`、是否存在弱引用标志位和正在析构标志位全压缩塞进这 64 比特里）；顺着 `isa` 找到对应的 **`objc_class`** 结构体，里面存着父类指针 `superclass`、一张供热路径秒查的方法缓存哈希表 **`cache_t`**（由成对的 `(SEL, IMP)` 16 字节槽位构成），以及指向可读可写类元数据 `class_rw_t` 的指针（内部挂着从镜像只读区 `class_ro_t` 加载并可动态追加的 **`method_list_t`** 方法列表）。

当 Objective-C 代码写下 `[receiver doSomething:arg]` 时，编译器生成的并不是直接 `bl` 跳转，而是把方法名编译成一个全进程全局去重的 C 字符串指针——**选择器 `SEL`**（由 `sel_registerName("doSomething:")` 返回，所以比较两个方法名只需比较 64 位指针相等），然后把 `(receiver, SEL, arg)` 装进 `x0, x1, x2` 统一调用一段手写汇编热路径 **`objc_msgSend`**。`objc_msgSend` 的物理执行非常直接：通过掩码从 `x0` 的 `isa` 解出 `objc_class*`，按 `SEL` 算出哈希槽索引，用一条 16 字节原子的 `ldp` 指令同时读出该槽位里的 `(cached_sel, cached_imp)`（这里正好与 [00a](/posts/2026/cpu-and-kernel/) 第 1.4 节讨论的 **ARMv8.4 LSE2 128 位单拷贝原子 `ldp` 防撕裂** 严丝合缝地闭环！），命中则直接 `br cached_imp` 尾跳转进入真实 C 函数实现 **`IMP`**（函数签名固定为 `ReturnType (*IMP)(id self, SEL _cmd, ...)`）；若缓存未命中，才进入慢路径 `lookUpImpOrForward` 沿 `superclass` 继承链遍历 `method_list_t` 找到 `IMP` 并填回 `cache_t`。

看透了“`SEL`（名字）与 `IMP`（函数指针）在运行时才查表绑定、且 `class_rw_t` 位于进程可写内存”这一事实，Objective-C 最核心的动态扩展能力——**Method Swizzling（运行时方法交换）**——就成了顺理成章的推论。只要一段代码运行在目标进程的地址空间之内，它可以调用 `libobjc` 公开的运行时 API：用 `objc_getClass("私有类名")`（注意 Swift 暴露给 ObjC 的类往往带模块前缀如 `"AirDrop.AirDropNavigationController"`）拿到苹果未公开类的句柄，用 `class_getInstanceMethod(cls, sel)` 找到目标实例方法——**若要替换类方法（`+foo`），必须先用 `object_getClass(cls)` 取到它的元类（Metaclass）**——再用 `method_getTypeEncoding` 确认精确的 **`@encode` ABI 类型编码串**（例如 `"B56@0:8..."` 或结构体 `"{CGRect=...}"`，用 `class_addMethod`/`class_replaceMethod` 动态增补方法时类型编码错一位就会导致参数压栈错位），接着通过 `method_setImplementation`、`method_exchangeImplementations` 或 `imp_implementationWithBlock` 原子替换 `IMP` 并保存旧函数指针（`libobjc` 会在修改时自动清空受影响类的 `cache_t` 缓存），必要时还可以用 `objc_setAssociatedObject` 给未修改的苹果对象挂载额外状态，或手动成对调用 `willChangeValueForKey:` / `didChangeValueForKey:` 触发 KVO 属性观测。但有一类现代编译优化方法天生无法靠 `libobjc` Swizzling 拦截——标记了 **`__attribute__((objc_direct))`** 的方法会被 Clang 直接编译成普通 C 函数的静态 `bl` 跳转，压根不经过 `objc_msgSend` 也不在 `x1` 传 `SEL`，遇到这类方法只能退回离线二进制代码补丁。顺带记牢一条贯穿整个 CoreFoundation / Foundation（`CFAbsoluteTime` / `NSDate`）与时钟/闹钟守护进程的基准常量：苹果时间纪元不是 Unix 的 1970-01-01，而是 **2001-01-01 00:00:00 UTC**（即 $\text{CFAbsoluteTime} = \text{UnixTime} - \mathbf{978307200}$）。

最后一个问题：**我们自己编译的小动态库（`.dylib`），怎么在不篡改苹果签名后的系统主程序的前提下，合法进驻到 `SpringBoard`、`MobileTimer` 或 `MapKit` 进程里，并在主程序执行第一行逻辑前完成 Swizzling？**

答案正是 `dyld` 原生提供的环境变量 **`DYLD_INSERT_LIBRARIES`**（对应 Linux `ld.so` 的 `LD_PRELOAD`）。在 `launchd.plist` 中为特定目标进程配置 `EnvironmentVariables -> DYLD_INSERT_LIBRARIES = /usr/lib/libfoo.dylib` 后，当该进程启动进入 `dyld` 时，`dyld` 会在装载主程序及其依赖框架的同时，主动把列表里的 `.dylib` 也映射进同一地址空间、完成符号重定位，并在进入主程序 `main()` 之前，优先执行该 `.dylib` 里所有标记了 **`__attribute__((constructor))`** 的 C 构造器函数和 Objective-C 类的 **`+load`** 方法！当然，在真机 iOS 上，带有 `CS_RESTRICT` 标志或受强化运行时保护的系统二进制会让 `dyld` 忽略 `DYLD_INSERT_LIBRARIES`；但在内核可控、允许对受控系统服务放行注入环境变量的环境里，`DYLD_INSERT_LIBRARIES` + Objective-C Method Swizzling 构成了一条极干净的进程内适配总线——既保持磁盘上所有苹果固件原文件一比特不改，又能以几十行代码精准修补十余项跨平台界面、传感器、小组件、时钟与分享行为差异。

---

## 第五章：IOKit 硬件对象树、显示/图形/媒体与音频管线

`launchd` 与系统外壳站起来之后，它们立刻要寻找屏幕、背光、触摸屏、GPU、声卡、触觉马达和各种传感器。这一章把苹果从最底层的硬件树一直到 120 FPS 渲染、视频硬解与发声震动的整条链路彻底拆通。

### 5.1 Device Tree → IOKit Registry → 代数安全的 Matching/Termination → `IOUserClient`

Linux 习惯在 `/dev/` 下摆满各种设备字符文件，由上层靠五花八门、互不统一的 `ioctl` 魔数操作硬件；XNU 选择了彻底面向对象的驱动框架——**IOKit**（基于受限嵌入式 C++ 子集 `libkern`，核心基类是带引用计数的 `OSObject`、`OSDictionary`、`OSNumber`、`OSData`、`OSString` 与 `IOService`）。

开机时，Bootloader 把封装在 **IM4P ASN.1 DER 容器**（`SEQUENCE { IA5String "IM4P", type, desc, OCTET STRING payload }`，载荷常带 `bvx*` LZFSE 压缩）里的二进制 **扁平设备树（Flattened DeviceTree）** 递给 XNU。扁平设备树采用小端序递归节点布局：每个节点以 `{nprops, nchildren}` 两个 32 位整数字头起笔，紧跟 `nprops` 条“32 字节补零属性名 + 32 位长度 + 按 4 字节对齐的键值数据”——注意长度字段最高位 **`bit 31`** 是 iBoot 占位符标记，真机启动时由 iBoot 从板载非易失出厂配置区 **`syscfg`（`syscfg-v2-data` / macOS `'SCfg'` 头）** 填实；设备树还承载了整机若干决定框架分支的开关节点（例如 `ane` 决定 `HasAppleNeuralEngine`、`filesystems:e-apfs` 标明分卷、`backlight` 里的 16.16 定点 `EDRPotentialHeadroom`/`EDRReferenceHeadroom`，以及 `/chosen` 下的**降级熔丝状态**：当 `certificate-production-status = 1` 且 `effective-production-status-ap = 0` 时，`mobileactivationd` 会将设备视作工厂研发态而免于联网拉取苹果激活票据；同时 Data 卷里的 `/private/xarts/<UUID>.gl` gigalocker 与 `persona.kb` 负责配合 `usermanagerd` 持久化身份）。IOKit 照着设备树组装成全系统共享的 **`IOKit Registry`（硬件注册表树）**：从根节点 `IOPlatformExpertDevice` 往下分出 `arm-io` 总线，挂出 `disp0`、`backlight`、`hid`、`gpu`、`als`、`AppleSMC`（系统管理控制器，经 `libSMC` 暴露电源与温控键）和 `charger` 等上百个 `IOService` 节点。

用户态程序怎么与某颗硬件节点安全交互？整条链路严格分成三个阶段，全走第一章讲过的 Mach MIG 通道：

第一阶段是 **查找设备与代数安全的热插拔订阅**。用户态向全局唯一的 IOKit 主端口（`IOMasterPort` / `kIOMainPortDefault`）发送 MIG 请求并附上序列化好的 `OSDictionary` 匹配字典（例如查找 `IOProviderClass == "AppleHIDTransport"`），拿回代表目标 `IOService` 节点的 Mach Port 句柄（`io_service_t`）。对于蓝牙键盘、鼠标、游戏手柄、外接显示器或无线 CarPlay 屏幕这类随时会热插拔的设备，`backboardd` 等服务还会调用 `IOServiceAddMatchingNotification` 分别订阅 **`kIOMatchedNotification`（新设备上线）** 与 **`kIOTerminatedNotification`（设备拔出销毁）**（内核通过 `msgh_id = 53` 即 **`kOSNotificationMessageID`** 的 Mach 消息投递全部匹配与兴趣通知，且旧路径同时支持 XML 文本形式的 `OSSerialize`）。这里藏着一个极易出竞态的细节：如果一台外设刚拔掉半毫秒又重新插上，旧设备的延迟 Termination 回调绝对不能误伤新上线的设备实例！因此 IOKit 为每个通知注册和设备实例都绑上了严格单调递增的**对象代数 / Registry Entry ID**，确保回调精准对应到唯一一次生命周期。

第二阶段是 **建立专属客户端会话（`IOUserClient`）**。拿到 `io_service_t` 节点句柄只代表“看见了这颗硬件”，并不能直接发控制指令。客户端必须调用 `IOServiceOpen(service, mach_task_self(), type, &connect)`：驱动在内核侧为本次连接专门实例化一个独立的 **`IOUserClient`** 对象（记录该客户端的权限状态和私有上下文），把对应的 Mach Port（`io_connect_t`）返还给用户态。

第三阶段是 **统一方法派发、二进制对象序列化（`OSSerializeBinary`）与共享内存映射**。此后用户态对该硬件的一切查询与控制，全部收口为向 `connect` 端口发送统一的 MIG 调用——**`IOConnectCallMethod(connect, selector, scalarIn, scalarInCnt, structIn, structInSize, scalarOut, &scalarOutCnt, structOut, &structOutSize)`**（仅靠一个整型 `selector` 区分具体驱动方法，标量数组、定长结构体和大块 OOL 结构清晰分槽），而需要高频大带宽零拷贝交互的通道（比如 GPU 命令提交环、HID FastPath 传感器共享页、显示状态页），则通过 **`IOConnectMapMemory()`** 把内核驱动分配好的物理内存页直接映射到用户态地址空间。

在这个过程中，无论是向内核递交 `IOServiceAddMatchingNotification` 匹配字典、从 IOKit 注册表读取某个硬件节点的属性树，还是给后文要讲的 `IOSurface` 设置色彩空间附件（`IOSurfaceSetValues`），用户态与内核态之间都不能直接传 C++ 对象指针，必须把 `OSDictionary`/`OSArray`/`OSNumber`/`OSString`/`OSData` 对象图序列化成一段扁平字节流。早期 XNU 用的是冗长的 XML plist；现代 iOS/macOS 在所有高频 IOKit 路径上统一采用紧凑的 32 位字对齐二进制格式——**`OSSerializeBinary`**。它以 4 字节签名 `0x000000d3`（或 `0x000000d4`）开头，后面紧跟一串 32 位标签字 `key`：最高位 `bit 31`（`0x80000000`）标明“当前元素是所属字典或数组的最后一项”，`bits[30:24]` 编码对象类型（`0x01` 字典、`0x02` 数组、`0x03` 集合、`0x04` 数值、`0x08` 符号、`0x09` 字符串、`0x0A` 原始字节、`0x0B` 布尔值），低 24 位存长度或位宽，载荷按 4 字节对齐紧随其后。特别需要留意一个容易漏实现的类型——**类型 `12`（`0x0C`，对象引用 `kOSSerializeObject`）**：解析器每遇到一个新对象就顺次压入一张索引表 `objs_[]`，当同一个字符串键或数值在整棵属性树里重复出现时，流里不再重复写字节，而是发一条类型 `12` 标签，低 24 位直接填先前对象的表下标实现反向引用去重！任何只做朴素递归解析而忘了维护 `objs_[]` 反向引用表的实现，一碰到复杂 `IOSurface` 附件字典或深层注册表节点就会立刻解析失败。

---

### 5.2 直接决定系统能否稳定点亮的六组核心 IOKit 服务

在真机固件跑起来的过程中，有六组 IOKit 服务只要属性或行为差了一毫厘，系统就会黑屏、陷入无限看门狗重启，或导致电源、相机与视频管线失效：

首先是 **`IOMobileFramebuffer` 与 `AppleARMBacklight` / `libEDR` 的 100 秒背光看门狗链**。`backboardd` 启动时通过 `IOMobileFramebuffer` 打开主显示控制客户端，查清屏幕物理分辨率、缩放因子与 **32.32 定点** VSync 刷新率，每帧按 **`SwapBegin` → `SwapSetLayer` → `SwapEnd` → `FrameInfo`** 事务周期提交合成表面；每当 CoreBrightness 算出一组新的 Night Shift / True Tone 3×3 线性色彩矩阵时，以 **S31.32 有符号定点数**通过 **`selector 55`（`IOMobileFramebufferSetMatrix`）** 下发给显示管线。在灵动岛机型上还藏着一个显示硬件细节：真机静止状态下的黑色药丸区域是由 OLED 面板硬件 **Gain Map（显示增益图）** 物理遮黑的，根本不画进普通帧缓冲里；在非苹果面板上必须配置 `SBAlwaysRenderSystemApertureFillOnGPU` 迫使 GPU 把药丸画出来，同时由设备树 `product` 节点下的 `island-notch-location`、`artwork-device-subtype` 与 `display-corner-radius` 向 UIKit 与 MobileGestalt 宣告屏幕几何。而在 iPad（LCD 面板）固件上，还藏着一条非常隐蔽的跨服务依赖链：`backboardd` 里的 `BrightnessControl` 与 `CoreBrightness` 在初始化时，会去 IOKit 树里匹配 **`backlight-control`（即 `AppleARMBacklight` 节点及其校准曲线属性）**；只有成功匹配到这个节点，系统才会拉起负责高动态范围亮度映射的 **`libEDR`** 服务！如果设备树里漏配了 `AppleARMBacklight` 节点，`libEDR` 就永远不会启动——结果 CoreAnimation 每次处理屏幕亮灭或显示状态切换时都会无限期阻塞等待 `libEDR` 就绪，**恰好卡满 100 秒后触发 `SpringBoard` 的背光看门狗（Watchdog），强杀并循环重启 `SpringBoard`！**

其次是包罗万象的 **`IOHID` 家族（USB HID 1.11 报告描述符、`HIDServiceFilter`、`GameControllerIO`、`IOHIDResource`、FastPath 与 ALS）**。iOS 把所有人工输入和环境/运动感知统一按标准 **USB HID Usage Page 分类法** 抽象进 `IOHIDEventService`：`0x01` 通用桌面（键鼠/手柄）、`0x0B` 电话静音拨片、`0x0C` 消费控制（音量/电源/表冠）、`0x0D` 数字化仪（多点触控与 Apple Pencil）、`0x20` 传感器朝向，以及苹果私有的 `0xFF00`/`0xFF0C`（AOP/FastPath/ALS）。所有外设与虚拟设备的输入包格式均由 **USB HID 1.11 Report Descriptor（报告描述符）** 定义——它是一套由 Main（Input/Output/Collection）、Global（Usage Page、Logical Min/Max、Report Size、Report Count、Report ID）和 Local（Usage）短条目构成的紧凑位流语法，区分 Array（离散键码数组）与 Variable（位域坐标），其中多点触控遵循 Digitizer **分帧报告法则**（同一物理帧若手指超过单包槽位数，后续续包的 `Contact Count` 必须填 `0` 表明隶属同一帧，这对 CarPlay 虚拟多指触控注入至关重要）。在此之上，IOHID 支撑了六类关键外设与插件链路：
- 主屏幕多点触控、物理按键与 iPad 上的 **Apple Pencil**（上报压力、倾角、方位角、悬停与双击手势映射给 `UIPencilInteraction`）；
- 外接键盘、鼠标与游戏手柄（注意 iPhone 固件需检测到已接入鼠标 HID 服务且开启 AssistiveTouch 指针开关才画光标，而 iPad 原生显示光标）；并且游戏手柄的震动马达与灯条反馈在 iOS 侧采用 **`HIDServiceFilter` 插件包 ABI**——插件由 `backboardd`/`hidd` 通过 `IOHIDServiceFilterCreateWithClass` 加载进事件流，再经带特权选项 `0x1000` 的 **`NSXPCConnection`** 与 `gamecontrollerd`（`GCDriverServerInterface` / `GCDriverClientInterface`）双向通信，抹平 DualShock/Xbox 与 Switch 震动语义差异；
- 动态虚拟输入接口 **`IOHIDResource`**：允许用户态守护进程向内核动态注入一块自带完整 USB HID 报告描述符的虚拟 HID 设备！最典型的使用者是无线 CarPlay 的 **`airplayd`**——当车机连上来后，`airplayd` 通过 `IOHIDResource` 注入代表车载触控屏（支持最多 5 指触控布局）和方向盘/旋钮物理按键的虚拟 HID 设备，并打上专属 **`displayUUID`**，让车机屏幕触控与手机主屏完全隔离；
- 零陷入运动通道 **`IOHIDLib` FastPath**：通过 `IOConnectMapMemory` 映射共享内存环形页，让 `locationd` 零陷入读取 100 Hz 融合姿态与重力朝向驱动屏幕自动旋转；
- 彩色环境光传感器 **ALS**：挂在 IOKit 树里的 `als` 节点声明 `PrimaryUsagePage = 0xFF00`、`PrimaryUsage = 4` 以及 **`ALSSensorType = 9`**，接收 CIE XYZ 三刺激值环境光谱报告喂给 `CoreBrightness` 算出 True Tone 原彩矩阵。

第三组是 **触觉就绪门闩（`AHSFirmwareReadyNotifier`）**。iOS 的触觉服务端启动后会先去 IOKit 注册表里查找名为 `AHSFirmwareReadyNotifier` 的节点，确认 Taptic Engine 固件已加载完毕；缺了这颗节点，触觉服务就会一直按“硬件未就绪”静默拒绝对外提供震动。

第四组是 **`MobileGestalt` 硬件身份缓存陷阱**。上层 `UIKit` 和 `SpringBoard` 并不会在每次排版布局时都麻烦内核去查 IOKit——它们全去问系统库 **`MobileGestalt`**（查询 `ArtworkDeviceSubType`、`DeviceCornerRadius`、`DeviceSupportsDynamicIsland`、`region-info`、`regulatory-model-number` 等键值）。因为真机 iPhone 买回家一辈子不会换屏幕尺寸，苹果为了让开机更快，让 `MobileGestalt` 在首次查询完之后把全部答案永久持久化缓存到 **`systemgroup.com.apple.mobilegestaltcache/Library/Caches/com.apple.MobileGestalt.plist`**，直到系统升级 OS Build 版本号才失效重建！一旦底层物理屏幕分辨率、缩放比例或屏幕形态发生变化，必须主动删掉这份磁盘缓存强迫它重算，否则 `SpringBoard` 会一直按老分辨率排版。

第五组是 **电源与电池计量树（`AppleSmartBattery` / `IOPMPowerSource` / `IOPMrootDomain` → `powerd`）**。状态栏电池百分比、充电闪电图标、低电量模式切换以及系统电池健康页，全部由电源管理守护进程 **`powerd`** 驱动。`powerd` 启动后在 IOKit 注册表里找到继承自 `IOPMPowerSource` 的 **`AppleSmartBattery`** 节点，读取它的实时属性字典（当前电量百分比、满充容量、电压 mV、充放电电流 mA、摄氏 0.1 度单位的电池温度、循环次数、外接电源接入位与充电状态），并向该节点注册通用兴趣通知（`IOServiceAddInterestNotification`）。每当真实电量或插拔充电器状态变化时，内核把最新读数更新到全进程共享的电池状态区，并向 `powerd` 登记的通知端口寄出一条 **`kIOPMMessageBatteryStatusHasChanged`** 消息——`powerd` 收到后立刻重读属性并广播给全机应用和 `SpringBoard` 刷新状态栏，而不需要任何轮询。

第六组是 **硬件图像缩放与色彩空间转换加速器（`AppleM2ScalerCSCDriver` / `IOSurfaceAccelerator`）**。在相机实时预览、视频硬解后转 RGB 渲染、以及 VideoToolbox 像素传输（`VTPixelTransferSession`）和 CoreMedia 管线里，系统频繁需要向专用缩放驱动 **`AppleM2ScalerCSCDriver`** 的 selector 1 递交一份 `0x1b0` 字节的缩放请求（携带 16.16 定点源矩形和变换位掩码 `kMirrorX = 1`、`kMirrorY = 2`、`kTurn = 4`，例如 iPad 后置摄像头预览请求组合变换 `6`），把一块 `IOSurface` 缩放、镜像、旋转并转换色彩空间（必要时带预乘 Alpha Porter-Duff Source-Over 叠加 `over`）写进目标 `IOSurface`。在像素编码上需精确遵守 CoreVideo 规约：苹果 10 位双平面 YCbCr（`'x420'`/`'xf20'`）把 10 位有效码值**左对齐存放在 16 位字的高 10 位**（解码取 `word >> 6`）；视频有限范围（Video Range）把亮度 Y 映在 8 位 `[16..235]` / 10 位 `[64..940]`、色度 Cb/Cr 映在 8 位 `[16..240]`（中心 128/512）；当附件未显式声明色彩矩阵时，CoreVideo 按分辨率阈值自动选型——宽 $\ge 1280$ 或高 $\ge 720$ 选 **BT.709**，以下选 **BT.601**。

---

### 5.3 图形与媒体栈：`IOSurface` 16 KiB 状态页、`backboardd`、Metal/`IOGPU` 与 VideoToolbox

现在顺着“App 画图 → 显存交接 → 窗口合成 → GPU 翻译 → 视频编解码”四环，把苹果图形媒体栈的底层数据结构全部摊开。

第一环是苹果跨进程显存共享的绝对核心——**`IOSurface`**（与 [00b](/posts/2026/android-internals/) 第 4.2 节的 Android `AHardwareBuffer` 遥相呼应，但结构上自带了更丰富的跨进程共享状态页）。每当任何进程创建一个 `IOSurface`，内核不仅分配实际存放 BGRA / NV12 / P010 像素平面的内存（严格满足 `CoreVideo` 的行对齐约束），还会在像素内存正前方固定绑定一张 **16 KiB 大小的共享状态页（`kStatePage`）** 以及紧随其后的扩展时间/状态区，同时映射进所有使用该表面的进程地址空间，供 `IOSurface.framework` 按固定字节偏移无锁读写：

```text
IOSurface 跨进程共享内存精确布局 (由 IOKit IOSurfaceRootUserClient 映射给所有共享进程):
  +0x0000 ┌────────────────────────────────────────────────────────────────────┐
          │ kStatePage (16 KiB 共享状态页):                                     │
          │   +0x00 kStRegistryId   (全局唯一对象 ID)                           │
          │   +0x0C kStSeed         (像素脏版本号: 每次 Unlock 递增，合成器据此  │
          │                          判断像素是否真的更新，避免白白重画静止图层!) │
          │   +0x18 kStUseCount     (跨进程在用引用计数: 合成器扫屏前加 1、      │
          │                          扫完减 1，防止生产者在屏幕还在读时提前复用!) │
          │   +0x20 kStAttachSeed   (附加元数据版本号)                          │
          │   +0x28 kStAttachSize   (附加元数据大小)                            │
          │   +0x2D kStDisplayable  (是否允许直接送显标志)                       │
          │   +0x34 kStBulk         (跨进程共享附件键值对区: 色彩空间、HDR 信息) │
  +0x4000 ├────────────────────────────────────────────────────────────────────┤
          │ 像素平面内存区 (Plane 0 [Y / BGRA], Plane 1 [UV]...)                │
          └────────────────────────────────────────────────────────────────────┘
```

在跨进程传递方式上，`IOSurface` 支持两种寻址路径：早年允许通过全局整型 **Surface ID** 调用 `IOSurfaceLookup(id)` 直接查找；现代沙箱环境下则严禁猜数字越权偷窥别人画面，强制要求通过 **`IOSurfaceCreateMachPort(surface)`** 把它包装成一枚受控的 Mach `Send Right` 端口，塞进 XPC / Mach 消息安全移交给目标进程（例如 App 把画好的一帧递给 `backboardd`），接收方再调 `IOSurfaceLookupFromMachPort(port)` 映射进自己的地址空间。此外须留意两条 `IOSurface` 语义：`IOSurface` 映射默认**不随 `fork()` 继承给子进程**，且苹果 GPU 无损压缩像素格式的 fourcc 会在编码里带上 `'&'` 标记。

第二环是 **CoreAnimation、`backboardd` 与软硬件双合成器**。每个 iOS App 在自己进程里用 CoreAnimation（`QuartzCore`）维护图层树，把需要离屏栅格化的内容画进 `IOSurface`，再经由 Render Server 通道提交给全局窗口合成守护进程 **`backboardd`**（内部核心类是 **`CA::WindowServer`**）。有趣的是，`backboardd` 内部其实自带两套完整的合成引擎：默认情况下 `AccelServer::renderer()` 走 **Metal 硬件加速合成**；但苹果在固件里保留了一套完备的后备 **CPU 软件合成器 `Server::sw_renderer()`**！在没有 Metal 硬件设备时，把渲染器切到 `sw_renderer()` 就能把桌面画出来（不过要注意两个很深的固件细节：一是 iOS 27 的系统图片资源目录里，有超过四千张系统图标只保留了 Display P3 广色域版本，如果窗口服务器把显示器声明成 sRGB，应用加载图标直接拿到 `nil` 崩溃；二是一旦开启 P3，WebKit 和 UIKit 会默认分配 16-bit 半浮点 `RGBAh` 或 10-bit `RGBA10XR` 离屏缓冲，软件合成器逐像素做标量浮点解包会吃掉大量 CPU，所以软件合成模式下需要把高色深图层格式温和回退到 8-bit `ARGB8`/`XRGB8`，同时仍对外保留 P3 广色域声明以通过资源查表；而在硬件渲染模式下，若底层 Vulkan 驱动缺少 `VK_EXT_attachment_feedback_loop_layout`，可通过托管偏好关闭 **`CAEnableDeepFramebuffer`** 避免触发双平面 `RGB10A8_2P_XR10` 原地混合，并用 `CA_VIBRANT_CLAMP_LIMIT=1` 控制毛玻璃活力钳位；另需留意主屏幕实时时钟图标 `SBHClockApplicationIconImageView` 会靠 `CADisplayLink` 以约 10–11 Hz 持续重绘秒针）。

第三环是 **Metal、`IOGPU` 用户态驱动分层与 iOS OpenGL ES 兼容层**。很多初次接触跨系统图形工程的人都会问一个核心问题：“苹果芯片的私有 GPU（AGX）指令集和寄存器全部闭源保密，怎么可能把未修改 iOS App 里的 Metal 渲染丝滑翻译到 Android Vulkan 上跑？”

答案藏在苹果给 Metal 设计的**清晰用户态驱动插件边界**里——根本不需要去逆向模拟任何一颗苹果 GPU 硬件寄存器！整条加载与执行链路干净利落：
- 当任何 iOS App 或 `backboardd` 调用 **`MTLCreateSystemDefaultDevice()`** 时，系统自带的 `Metal.framework` 会去 IOKit 注册表里查找图形加速器节点（例如由内核暴露的虚拟加速器节点 **`RgfxAccelerator`**），读取节点属性里写明的用户态驱动包名称；
- 紧接着，`Metal.framework` 直接调用 `dlopen()` 加载位于 `/System/Library/Extensions/` 下的对应驱动包（例如 **`reims-graphics.bundle`**），并把上层几乎全部高层 Metal 对象调用——`MTLBuffer`、`MTLTexture`、着色器 AIR 中间码编译、`MTLRenderPipelineState`、`MTLCommandBuffer`、`MTLRenderCommandEncoder` 以及跨进程同步原语 **`MTLSharedEvent`**——统统委托给这个用户态驱动 bundle 去实现！
- 这个用户态驱动 bundle 只需链接苹果私有桩库 `IOGPU.framework`，把高层的 Metal 渲染命令序列化进通过 `IOConnectMapMemory` 映射好的共享命令环，再经由 `IOUserClient` 和宿主侧高速共享内存 RPC 直接交给 Android 侧的 **`gpu-host` / `metal2vulkan`**，实时编译成 SPIR-V 并录制进 Vulkan `VkCommandBuffer` 画到 `AHardwareBuffer` 里！

同时，iOS 上层框架还会依赖四组未公开的 Metal 私有驱动契约与 **OpenGL ES → Metal 兼容架构**：第一，`Metal.framework`（`initLimits`）和 `MetalPerformanceShaders` 会核验硬件是否属于苹果 GPU 家族（例如 A15 / Apple7），遇到非 Apple 家族会直接中止；第二，`SplashBoard` 的启动快照采用 **ImageIO ATX** 预分块 ASTC 格式（按驱动的 `MTLTextureLayout` 预先排布瓦片），由 CoreAnimation 经 `newTextureWithBytesNoCopy:length:descriptor:deallocator:` 零拷贝载入；第三，横屏模式下 CoreAnimation 会保持底层物理显示 `IOSurface` 仍为竖屏内存布局，而给它创建一张宽高互换并标上 `rotation = 3` 的旋转 Metal 纹理（渲染按横屏尺寸、采样仍见竖屏物理内存）；第四，iOS 上的 OpenGL ES 实际是通过系统内置的 **`AppleMetalGLRenderer`** 翻译到底层 Metal 的——它调用 `GPUCompiler.framework/.../libLLVM.dylib` 配合 `OpenGLES.framework/libGLVMPlugin<ver>.dylib`（`oglCodeGenServiceGenerateIR`，对应 macOS 的 `libGLDPlugin`）把 GL 着色器降级为 AIR，并直接调用多项未公开 Metal SPI：通过 **`setYInvert:`** 把 EAGL 渲染缓冲按自底向上存储、通过 **`setColorResolveTexture:...yInvert:atIndex:`** 执行通道中途延迟 MSAA 解析（含 RGBA→BGRA 跨格式）、用私有图元类型 **`6`** 提交保留末顶点激发规则的 `GL_TRIANGLE_FAN`、调用单参 `setPrimitiveRestartEnabled:` 和 `cameracaptured` 使用的 `setAlphaTestReferenceValue:`，并把 OpenGL ES 的 $[-w, w]$ 裁剪深度重映射到 Metal $[0, w]$。

第四环是 **CoreMedia (`CMBaseObject`)、VideoToolbox 编解码双端插件 SPI、H.264/HEVC 码流与 AirPlay 2 / CarPlay 链路**。苹果的音视频捕获与编解码生态统一构建在一套名为 **`CMBaseObject`** 的纯 C 面向对象虚表运行时（`CMDerivedObjectCreate`、`CMBaseObjectGetDerivedStorage`）之上：相机捕获框架 `CMCapture` 经由它加载 `/System/Library/MediaCapture/ISP.mediacapture`（按机型 `AVCaptureSession.plist` 与 `BWImageQueueSinkNode`、`Accelerate/vImage` 组建预览流），而 `VideoToolbox.framework` 则经由它分别支持**编码器插件**（`H264H7.videoencoder` 导出 `H264H7EncoderRegister` → `VTRegisterVideoEncoderWithInfo`，通过 `VTEncoderSessionSetPixelBufferAttributes` 与 `VTEncoderSessionEmitEncodedFrame` 承接 AirPlay HEVC 与 CarPlay `'ftvc'` H.264 编码）与**解码器插件**（`VTRegisterVideoDecoderWithInfo` 按 `VTRating` 优先级注册，在 iOS 上隔离运行在独立 XPC 服务 **`videocodecd`** 内、而在 macOS 上直接进程内调用 `VTDecompressionSessionCreateWithOptions`）。

在底层视频码流封装上，苹果 CoreMedia 与 Android `MediaCodec` 存在几处极易踩坑的格式分叉：iOS 的 `CMBlockBuffer` 采用 **4 字节长度前缀的 AVCC / HVCC** 格式，并把参数集打包在 `avcC` / `hvcC` / VP9 `vpcC` / AV1 `av1C` 附加盒子里（同时用 `kCMSampleAttachmentKey_DependsOnOthers` / `NotSync` 标明帧间依赖），而 Android `MediaCodec` 要求 **`00 00 00 01` 起始码的 Annex-B** 流；HEVC 码流还须正确处理开放 GOP 的 `CRA`/`RASL`/`RADL` 前导帧与 `nuh_temporal_id_plus1` 时域分层；H.264 参考帧号须遵守 H.264 §8.2.5.2 的 `PrevRefFrameNum` 连续性规则，而 AirPlay 镜像还会在 `NegotiationDetails` 里协商 `EncoderFirstMbInRecvSlices`。围绕 AirPlay 2 与无线 CarPlay，还有三处非常具体的原生系统约束：
- **AirPlay 2 音频时钟同步（802.1AS gPTP / `IOTimeSync` vs. NTP）**：AirPlay 2 向 HomePod 或多房间音箱串流音频时，默认要求使用 IEEE **802.1AS（gPTP）** 亚微秒级精密网络时钟，底层强依赖 XNU 内核的 **`IOTimeSync`** 驱动家族来初始化 `senderNetworkClock`；一旦宿主环境缺少硬件时间戳和 `IOTimeSync`，会话音频升级就会以 `-16060` 直接失败。苹果在 `AirPlaySender`（`endpoint_getPreferredNetworkClockType`）里原生保留了一条偏好开关——在 `com.apple.airplay.plist` 中写入 **`forceAirPlay2NTP = 1`**（并配合处理 `rtPTPClockServer` 路径），就能把同一条 AirPlay 2 会话平滑切换为纯软件 NTP 时钟同步；
- **无线 CarPlay 的蓝牙 iAP2 → Wi-Fi 切换**：无线 CarPlay 并不是一上来就扫 Wi-Fi 的，而是先通过经典蓝牙 RFCOMM 建立 **iAP2** 控制会话（链路帧以 `0xff 0x5a` 魔数同步，内嵌 `0x4040` 控制消息）。车机通过苹果原厂 iAP2 消息 **`0x5701`（`WiFiInformation`）** 和 **`0x5703`（`WiFiConfigurationInformation`）**，或直连盒子发出的 **`0x4301`（`CarPlayStartSession`）**，把车载 5 GHz Wi-Fi 热点 SSID、WPA 密钥、信道和连接端口通告给手机，手机侧完成 Wi-Fi 接入后再把高码率 H.264 画面和触控回传全切到 Wi-Fi 链路；
- **车载解码器对 H.264 SPS VUI 时钟信息的严格校验**：`ftvc` 编码器送往车机的 H.264 码流里，序列参数集（SPS）的 **VUI（Video Usability Information）`timing_info`** 字段（`num_units_in_tick`、`time_scale`、`fixed_frame_rate_flag`）必须精确匹配实际帧率——在码流中修补 SPS 时，还必须严格按比特级解包 **RBSP 防竞争字节（`00 00 03`）** 与 **指数哥伦布编码（Exp-Golomb `ue(v)`）** 才能无损改写 VUI 字段并重新封回合法 NAL 单元。

把前面四环串起来，沿着时间轴走完**一帧 iOS 画面从 App 到屏幕点亮的完整端到端轨迹**：前台 App 响应触摸后更新 CoreAnimation 图层树，向 Metal 驱动请求一块尚未被屏幕占用的 `IOSurface`（通过检查其 `kStatePage` 中的 `kStUseCount == 0` 确认无合成器正在读取），通过 `reims-graphics.bundle` 录制 `MTLCommandBuffer` 提交给后端 GPU 绘制，并绑定一枚跨进程单调计数器 **`MTLSharedEvent`**（记下本次绘制完成的目标信号值 `V`）；绘制命令提交后，CPU 无需等 GPU 画完，直接将 `IOSurface` 的 Mach Port 与 `MTLSharedEvent` 的目标值 `V` 经由 CoreAnimation Render Server 通道提交给 `backboardd`，同时递增 `IOSurface` 的 `kStSeed` 版本号；`backboardd` 在下一个显示 VSync 拍子到来时收集全屏所有可见 App 的 `IOSurface`，递增它们的 `kStUseCount` 锁住显存防止提前复用，向 GPU 下达合成命令（先在 GPU 侧等待各个 App 的 `MTLSharedEvent >= V`，再把所有图层合进主帧缓冲 `IOSurface`），最后通过 `IOMobileFramebuffer` 换页送显，并在下一帧替换掉旧图层时递减旧 `IOSurface` 的 `kStUseCount` 归还给 App 复用！

把这套 iOS 图形与同步链路与 [00b](/posts/2026/android-internals/) 第四章拆透的 Android `SurfaceFlinger` / `AHardwareBuffer` / Vulkan 体系并排对照，两者的同构面与精确破裂点立刻水落石出：

| 对比维度 | Android 显示与图形栈 | iOS 显示与图形栈 | 同构与同构破裂结论 |
| --- | --- | --- | --- |
| **跨进程显存句柄** | `AHardwareBuffer`（包裹 Linux DMA-BUF `fd` + `gralloc` UBWC/AFBC 修饰符） | `IOSurface`（像素平面 + 前置 **16 KiB `kStatePage`** 共享状态页，支持 ID 与 Mach Port 双寻址） | **核心功能同构，元数据布局破裂**：Android 跨进程不带统一共享状态页，而 iOS 客户端直接无锁读写 `kStSeed`/`kStUseCount`/`kStBulk` |
| **跨进程 GPU 同步原语** | Linux `sync_file` / `dma_fence`（一次性单调状态 `fd`：Acquire Fence + Release Fence） | `MTLSharedEvent`（64 位单调递增时间线计数器）+ `IOSurface` `kStUseCount` 引用计数 | **同构破裂点 1**：一次性二进制栅栏 fd 需与时间线计数器精确桥接（每到达特定信号值导出/等待对应 `sync_file`） |
| **窗口合成器** | `SurfaceFlinger` + HWC 硬件叠加通道（`DEVICE` vs RenderEngine `CLIENT`） | `backboardd` (`CA::WindowServer`)，支持 Metal `AccelServer` 与内置 CPU `sw_renderer()` | **架构同构**：均在独立系统进程内按 VSync 合成全机应用图层 |
| **图形 API 与驱动边界** | Vulkan（显式命令缓冲 + 系统 Loader `VK_ANDROID_native_buffer` + 厂商/Mesa ICD） | Metal（显式命令编码 + IOKit 节点指定用户态 `.bundle` + `IOGPU.framework`） | **高度结构同构**：两者同属现代显式低开销图形 API，使高层命令到 Vulkan 的实时翻译（`metal2vulkan`）无须模拟硬件寄存器 |

---

### 5.4 CoreAudio 音频与触觉插件栈（`AudioServerPlugIn`：`Speaker` + `Actuator`）

在声音和触觉震动上，苹果同样留了一套非常干净的标准插件接口。iOS 全机的音频路由、App 音频会话优先级（`AVAudioSession`，决定来电话或切歌时谁静音谁避让）、多应用混音、音量键对数曲线以及侧面静音拨片，全部运行在未修改的系统守护进程 **`coreaudiod`**（以及负责媒体策略的 **`audiomxd`**）内部。

`coreaudiod` 原生支持苹果公开文档化的第三方硬件声卡驱动接口——**`AudioServerPlugIn`**（以 `.driver` bundle 形式安装在系统音频插件目录，基于苹果的 **`CFPlugInCOM`** 虚表 ABI：通过 `Info.plist` 的 `CFPlugInFactories`/`CFPlugInTypes` 暴露 `IUnknown` 兼容接口 `QueryInterface`/`AddRef`/`Release` 与 `AudioServerPlugInDriverInterface`，并在内部维护 **`PlugIn → Device → Stream / Control`** 四层对象树）。实时硬件时钟对齐依赖插件实现的 **`GetZeroTimeStamp()`** 回调——周期性返回 `(sampleTime, hostTime, seed)` 零点时钟锚点，让 `coreaudiod` 精确锁定声卡速率不漂移；而各平台的音量控制架构也存在明显差异（iOS 由 `MediaExperience.framework` / `AVSystemController` 配合 `volumes` plist 统一管理，macOS 走 CoreAudio HAL 自身的 `kAudioVolumeControlClassID`/`kAudioMuteControlClassID`，iPad 采用 4 声道扬声器 DSP，tvOS 则需要 `kAudioJackControlClassID` HDMI 插孔控制）。只要插件向 `coreaudiod` 注册并同时暴露出两台虚拟音频设备，就能直接接管整套声音与震动管线：
- 第一台是命名为 **`Speaker`** 的 48 kHz 立体声输出设备（精确匹配固件内建扬声器的默认路由配置）：一旦音频启动，`coreaudiod` 内部的高优先级实时音频线程就会按固定硬件节拍周期回调插件的 `DoIOOperation(kAudioServerPlugInIOOperationWriteMix)`，把全机所有 App 已经混音完成、且按当前音量键缩放完毕的浮点 PCM 样本直接喂进插件缓冲；
- 第二台是 UID 命名为 **`Actuator`** 的虚拟音频输出设备——**这是 iOS 触觉架构里高度统一的一层抽象：iOS 驱动 Taptic Engine 线性马达的底层机制，本质上就是把点击、滚轮刻度、通知震动等触觉事件合成为特定频率和包络的连续音频波形，像播放声音一样送往名为 `Actuator` 的音频设备！**

因此，音频插件只需把 `Speaker` 周期回调吐出的 PCM 写进宿主音频通道交由 Android `AudioTrack` 播放，把 `Actuator` 周期回调吐出的触觉波形送往宿主触觉通道做瞬态敲击检测后交由 Android 线性马达执行，就能在完全不动 iOS 上层音频与 CoreHaptics 框架一比特代码的前提下，100% 复现整套音量、静音、混音和触觉体验！

---

## 第六章：安全基石、应用安装与核心系统守护进程生态

走到全篇最后一章，把支撑现代 iOS 安全运行、应用分发和日常高频体验的最后四块拼图彻底闭合：硬件安全隔区、代码签名与沙箱、应用容器与扩展，以及分工极细的系统守护进程生态。

### 6.1 SEP、AppleKeyStore (`aks`) 与 AppleCredentialManager (`acm`)

在真机 iPhone 上，苹果在 A 系列 SoC 内部塞进了一颗完全独立于主 CPU 的微型处理器——**SEP（Secure Enclave Processor，安全隔区）**，它跑着独立的 L4 微内核系统，握着出厂烧录在芯片熔丝里的硬件根密钥（UID Key），主 CPU 的 XNU 内核本身都读不到它的内存。整台 iOS 设备的文件级数据保护（Data Protection）、钥匙串（Keychain）加密以及锁屏认证全部扎根在 SEP 上。

用户态系统守护进程（如 `securityd`、`UserEventAgent`、`SpringBoard`）并不直接跟 SEP 硬件寄存器对话，而是经由两个标准的 IOKit 驱动客户端与它交互：
- **AppleKeyStore（`aks`）**：负责管理 Data Protection 的各安全等级类密钥（Class A 锁屏不可访问、Class C 首次解锁后可访问、Class D 随时可访问，以及仅限设密码本机可用的 **`key_class_akpu = 12`**）以及 Keychain 条目的密钥信封——其中 IOUserClient 的 **selector 10/11** 执行 [00a](/posts/2026/cpu-and-kernel/) 第 3.5 节讲过的 RFC 3394 / RFC 5649 AES Key Wrap/Unwrap，**selector 43** 负责 DER 引用密钥协议。这里有一条绝对不能违反的持久化不变量：**如果每次重启系统都随机生成一把全新的 AKS 主密钥，那么上次开机存进 Data 卷里的全部 Keychain 凭据、Wi-Fi 密码和应用加密偏好就会瞬间全部变成无法解密的乱码！** 因此跨系统运行时，必须在 rootfs 之外安全持久化保存一份 per-installation 的 AKS 主密钥，并在系统第一次 `fork` 派生任何子进程之前一次性加载进共享内核态，确保全机所有进程、跨越任意多次重启都看到完全一致的密钥环。
- **AppleCredentialManager（`acm`）**：负责管理锁屏密码验证、Face ID / Touch ID 生物识别上下文与系统授权令牌状态——底层走 **`'DRCS'`** 协议帧，解析并评估 `SecAccessControl` 携带的 DER 访问控制列表（ACL），支撑失窃设备保护（Stolen Device Protection / `SEPControl`）以及 macOS 的 `SecurityAgent` 与 `ctkd` 凭证链。

---

### 6.2 代码签名精确二进制结构（`CS_SuperBlob`/`CS_CodeDirectory`/CDHash/DER）与 Seatbelt 沙箱

iOS 对执行代码守着一条比 Android W^X 更彻底的安全底线：**全系统绝不允许映射执行任何一页未经代码签名校验的二进制机器码**（除非持有专门的动态代码签名豁免如 JIT 进程）。这条规则由用户态 `dyld` 和内核态分页/验证钩子共同把关，底层数据结构全部封装在每个 Mach-O 末尾的 **`LC_CODE_SIGNATURE`** 区域里。

打开 `LC_CODE_SIGNATURE` 指向的文件偏移，里面躺着一套采用 **大端序（Big-Endian）** 编码的嵌套容器——**`CS_SuperBlob`**（精确格式与 `kernel/codesign_parse.h` 解析逻辑完全一致）：

```text
Mach-O LC_CODE_SIGNATURE 内部精确二进制结构 (所有长度/魔数均为大端序 Big-Endian):
┌───────────────────────────────────────────────────────────────────────────────┐
│ CS_SuperBlob 头部 (12 字节 + 8 * count 字节索引表):                            │
│   magic = 0xfade0cc0 | total_length | count = N                               │
│   BlobIndex[0..N-1]: { uint32_t type; uint32_t offset; }                      │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 0 / 0x1000..0x1004] CS_CodeDirectory (magic = 0xfade0c02):            │
│   ├─ hashType = 2 (SHA-256), pageSize = 2^12 (4 KiB), codeLimit (覆盖代码末址) │
│   ├─ identifier (如 "com.apple.SpringBoard"), teamID, flags                   │
│   └─ Page Hash Slots[0 .. ceil(codeLimit/4096)-1]: 每 4 KiB 代码页的 SHA-256!  │
│      ★ 整块 CS_CodeDirectory 字节流做一次 SHA-256，截断前 20 字节即【CDHash】! │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 5] XML Entitlements Blob (magic = 0xfade7171): plist 文本权限清单      │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 7] DER Entitlements Blob (magic = 0xfade7172): ASN.1 DER 二进制权限表  │
│            (现代 XNU 内核与高权 XPC 服务优先直接零解析开销读取 DER 格式!)       │
├───────────────────────────────────────────────────────────────────────────────┤
│ [type = 0x10000] CMS Signature Blob (magic = 0xfade0b01): 苹果证书链加密签名   │
└───────────────────────────────────────────────────────────────────────────────┘
```

把这张二进制布局看透，整个 iOS 的现代细粒度鉴权模型就完全清楚了：
- **页级按需校验、负号特殊槽位与 `CDHash`**：现代 `CS_CodeDirectory`（版本 `0x20400`）除了记录 `execSegBase`/`execSegLimit`/`CS_EXECSEG_MAIN_BINARY` 和向后延伸的每 4 KiB 代码页 SHA-256 槽位，还在 `hashOffset` **之前**反向排列着**负号特殊槽位（Special Slots，`hashOffset - N * hashSize`）**：`-1` 校验 `Info.plist`、`-2` 校验 Requirements、`-5` 校验 XML Entitlements、`-7` 校验 DER Entitlements。内核在缺页换入代码页时按需校验页哈希，不符直接发 `SIGKILL (CS_KILL)`；整块 `CS_CodeDirectory` 的 SHA-256 截断前 20 字节即 **`CDHash`**（压进 `KernelArgs` 里的 `executable_cdhash`）。
- **基于 Entitlements 的零信任鉴权、精确 ASN.1 DER 编码、`csops` 长度协议与 AMFI XML → DER 动态转码**：某个守护进程能不能改 `configd` 的全局代理键、能不能调 `CLSimulationManager` 注入定位、或者应用能不能访问 Keychain（缺 `application-identifier`/`keychain-access-groups` 会让 `securityd` 返 `errSecMissingEntitlement`），全靠内核或目标 XPC 服务端拿着 `audit_token_t` 调用 **`csops` / `csops_audittoken()`** 查询签名里的 **DER Entitlements**（以及 `CS_OPS_STATUS` / `CS_OPS_VALIDATION_CATEGORY`）！注意两处协议细节：第一，`csops()` 查询变长块（如 `CS_OPS_DER_ENTITLEMENTS_BLOB`）时，若用户缓冲太小，内核返回 `ERANGE` 并在用户缓冲偏移 `+4` 处写入**大端序所需总长度**；第二，苹果 DER Entitlements 采用固定外层标签封装——`0x70`（`[APPLICATION 16]`）包裹版本号 `0x02 0x01 0x01` 与 `0xB0`（`[CONTEXT 16]`），其内是按键名字典序排列的 `0x30` SEQUENCE 键值对 `{0x0C UTF8String key, value}`。向后兼容方面，早期旧版工具签出来的第三方 App 往往只有 **XML Entitlements（`0xfade7171`）**而无 **DER（`0xfade7172`）**；而 iOS 27 的 `Security.framework` 只认 `CS_OPS_DER_ENTITLEMENTS_BLOB`，在真机 XNU 上由 **AMFI** 在装载签名时自动执行 **XML → 规范排序 ASN.1 DER 的动态转码（Transmutation）**，跳过这一步会让旧签名 App 权限表变空、触发 CloudKit 直接中止进程。
- **Ad-hoc 自签名门槛**：对于开发者自编译的本地工具或 guest 插件，即便没有苹果官方商业签名证书链（`CMS Signature` 为空），`dyld` 也坚决拒绝完全没有 `LC_CODE_SIGNATURE` 结构的裸 Mach-O——至少必须经过 **`codesign -s -`** 生成合法的 **Ad-hoc 自签名**（补全 `CS_SuperBlob`、`CS_CodeDirectory`、负号特殊槽位和 `CDHash`），才能被 `dyld` 合法装载执行。

与代码签名并肩作战的另一道防线，是苹果内核态的 **MACF 强制访问控制策略家族**——涵盖 **Seatbelt 沙箱（`sandbox.kext`）** 与 **macOS Quarantine 隔离策略**：
- **Seatbelt 规则字节码、沙箱扩展令牌与 Data Vaults**：与 Android SELinux 采用全局静态四元组标签表不同，Seatbelt 的策略源文件是用类似 Scheme 的 S 表达式写成的规则树，编译成紧凑字节码后经 `sandbox_init()` / `__mac_syscall("Sandbox", ...)` 绑定到进程，结合 App Sandbox 权限（如 `com.apple.security.temporary-exception.files.absolute-path.*`、`no-sandbox`）按路径前缀、Mach 服务、网络端口和 sysctl 逐项裁决。而当受限沙箱里的 App 需要合法读取外部文件（例如通过文件选择器选中的文档）时，高权系统服务会经 `sandbox_extension_issue` 签发一枚由 HMAC 认证的分号分隔能力串——**沙箱扩展令牌（Sandbox Extension Token，形如 `<64位十六进制MAC>;00;<type>;00000000;<target_pid>;<flags>;<class>;01;0;<subject>`）**，覆盖 `com.apple.sandbox.container`、`.read-write`、`.read-only`、`.execute` 等类别，由目标 App 经 `__mac_syscall("Sandbox", ...)` 消费放行；反过来，标记了 **`com.apple.rootless`** 扩展属性存储类的目录属于 **Apple Data Vault（数据保险库）**（外加 macOS SIP 对 `/Library/Apple`、`/private/var/protected/xprotect` 的数据卷保护），一旦进程进入沙箱，哪怕 UID 是 root 也无法打开 Data Vault。
- **macOS Quarantine MACF 策略（`com.apple.quarantine`）**：在 macOS 上，浏览器、DMG 解包器和 `NSURLQuarantinePropertiesKey` 通过 `libquarantine` 调用 **`__mac_syscall("Quarantine", 80/81)`** 并在下载落盘的 bundle 上打上 `com.apple.quarantine` 扩展属性（`<flags>;<hex_time>;<agent>;<uuid>`），由 Gatekeeper 与 LaunchServices 在首次启动时据此触发来源验签拦截。

---

### 6.3 应用容器（MCM）、`LaunchServices`、FairPlay DRM、App Extensions 与 Rootless 生态

在磁盘隔离上，iOS 绝不把第三方 App 散装进 `/Applications` 系统只读目录，而是由 **`MobileContainerManager`（`containermanagerd` / MCM）** 在可写 Data 卷 `/private/var/containers/` 下按类型管理独立 UUID 容器（`MCMAppContainer` 应用包、`MCMAppDataContainer` 应用数据、`MCMSharedDataContainer` 共享 App Group、`MCMPluginKitPluginDataContainer` 扩展数据）：每个容器目录内都放有一份 **`.com.apple.mobile_container_manager.metadata.plist`**（记录 `MCMMetadataIdentifier`、`MCMMetadataUUID`、`MCMMetadataContentClass`），而跨容器归属关系（如扩展与宿主 App、App Group 的引用）则持久化在 **`references.sqlite3`** 中。

安装一款 `.ipa` 的核心流转由 **`installd`** 与 **`LaunchServices`（`lsd`）** 协同完成：`installd` 校验签名与 Entitlements、创建双 UUID 容器并解压落盘（注意 `.ipa` 作为 ZIP 包时，解压器必须读取 **ZIP Central Directory 里的 Unix 外部文件属性模式位**才能正确识别包内 `S_IFLNK` 符号链接，并兼容部分工具如 TrollDecrypt 生成的 Data Descriptor 局部头 size=0 压缩项），随后通过 XPC 通知 LaunchServices 更新编译后的二进制注册表缓存 **`.csstore`**（可通过私有接口 `_LSPrivateRebuildApplicationDatabasesForSystemApps:internal:user:` 触发全量重建；苹果可卸载自带 App 则由 `/private/var/staged_system_apps` 配合 `/System/Library/AppPlaceholders` 安装登记）——只有 LaunchServices 完成登记并发出通知，桌面外壳 `SpringBoard` 才会把新 App 图标画到主屏幕。

这里也顺手回答一个常见疑问：**为什么直接从官方 App Store 下载提取出来的 `.ipa` 无法在未激活的独立环境里直接跑，而开发者编译包或未加密 `.ipa` 可以？** 原因就在前面 4.1 节提到的 **`LC_ENCRYPTION_INFO_64`** 加载命令：App Store 分发的所有商业二进制都被打上了 **`cryptid = 1`** 的 **FairPlay DRM** 加密壳，其 `__TEXT` 代码段在磁盘上是密文，只有在真机通过 Apple ID 激活拿到对应硬件解密密钥后，XNU 内核的加密分页器才会在缺页换入时实时解密；而未加密的 `.ipa` 里面躺着明文的 `Payload/*.app`，解压注册即可直接由 `dyld` 装载执行。

另外，由于 iOS 严格限制普通 App 在后台长期驻留或直接跨沙箱互读数据，苹果推出了一套以 `CFBundlePackageType = "XPC!"` 打包、由 `pluginkit`/`pkd` 按需拉起并通过 XPC 交互的轻量级隔离插槽架构——**App Extensions（应用扩展）**：
- **Share Extension（分享扩展，`com.apple.share-services`）**：挂入 iOS 全局分享表单，通过 `NSExtensionContext`、`NSItemProvider`、`UTType`（及 `UTImportedTypeDeclarations`）交换类型化载荷，并用 `startAccessingSecurityScopedResource` 临时解锁跨沙箱安全作用域 URL 权限，将选中的 `.ipa` 交给本地安装守护进程；
- **FileProvider Extension（文件提供者扩展，`com.apple.fileprovider-nonui`）**：向系统“文件（Files）”App 注册虚拟存储源，核心由三套协议协同——`NSFileProviderEnumerator` 枚举目录并用**增量同步锚点（Sync Anchor）**通知变更（锚点过期抛 `NSFileProviderErrorSyncAnchorExpired` 触发全量重扫）、通过 `writePlaceholderAtURL:` 写入 `.icloud` 风格占位文件按需物化，以及依赖强制声明的共享 App Group 容器（`NSExtensionFileProviderDocumentGroup` 配合 `container_set_code_signing_info_for_identifier`）在宿主与应用间安全传递文件。

顺着第三章 3.3 节讲过的 **SSV 只读密封 System 卷**，还能看懂现代 iOS 开放软件包生态的一次架构大迁徙——**Rootless（无根 `/private/var/jb`）体系**。在 iOS 15 引入 SSV 之前，传统越狱和软件包管理器（Cydia / `dpkg`）习惯把 `bash`、`apt`、动态库和工具直接安装到根目录 `/usr/bin`、`/Library`；SSV 彻底锁死 System 卷之后，一切改动只读根分区的方案全部失效。现代 iOS 包管理社区（以 **Procursus** 引导包和 **Sileo** 客户端为代表）于是全面转向 **Rootless 布局**：把整套 Unix 软件包前缀整体迁移到可写 Data 卷下的 **`/private/var/jb`**（工具落在 `/var/jb/usr/bin`，应用落在 `/var/jb/Applications`，插件过滤配置落在 `TweakInject` 的 `Filter`/`Executables` 中），完全不触碰只读 System 卷。安装包沿用标准 **Debian `.deb`** 格式——外层是带 `!<arch>\n` 魔数与 60 字节文件头的 Unix `ar` 归档，内含 `control.tar.*` 元数据与 `data.tar.*` 文件树，由 `/var/jb/Library/dpkg/status` 里的 RFC 822 条目维护安装态（如用 `Status: hold ok installed` 与高纪元号 `99:` 钉住系统适配包防止被上游覆盖）；而 Sileo 前端与 `apt`/`dpkg` 之间通过继承的 **fd 5 与 fd 6**（`APT::Status-Fd=5` 上报安装进度、`APT::Keep-Fds::=6` 与环境变量 `SILEO=6 1` / `CYDIA=6 1` 传回重启/重载动作指令）通信。在提权边界上，Sileo 本身以普通 `mobile` 用户身份运行，无权直接写系统包目录，也不能在禁用 `setuid` 的挂载点靠 `suid root` 升权——它的配套辅助程序 **`Sileo.app/giveMeRoot`**（以及 `/var/jb/usr/bin/{sbreload,ldrestart,launchctl}` 和 `/var/jb/sbin/reboot`）把请求转发给常驻 root 守护进程监听的 Unix 域套接字（`/private/var/idroid/pkgd.sock`），由后者调用 **`getsockopt(..., SOL_LOCAL, LOCAL_PEERPID)`** + **`proc_pidpath()`** 独立核验对端及其父进程路径确为 `Sileo.app/Sileo` 后，才代为以 root 执行 `dpkg` 或触发 `SpringBoard` 重载。

---

### 6.4 支撑整机日常体验的核心系统守护进程生态

走到全篇终点，我们把日常点开“设置”、连蓝牙耳机、开相机、看地图、刷状态栏时，在用户界面背后各司其职的几组核心 iOS 系统守护进程与框架接口串成完整图景：

- **蓝牙中枢 `bluetoothd` 与 H4 HCI 协议栈**：统一托管全机 BLE、Classic BR/EDR 扫描/配对与无线音频。在底层，`bluetoothd` 通过 `BT_HCI_TRANSPORT=VIRT:VIRT:...` 指向虚拟 **H4 HCI** 字节流通道与控制器通信：每帧开头是 1 字节包类型标识（**`0x01` HCI Command、`0x02` ACL Data（含分段重组 PB 标志位）、`0x04` HCI Event**），上层 L2CAP 使用固定通道 ID（**`0x0001` 经典信令、`0x0004` BLE ATT**），流量控制依靠控制器回送 **`Number_Of_Completed_Packets`** 归还信用槽，BLE 广播按长度-类型-值（AD TLV）拆包。在 iOS 27 上，点开“设置 → 蓝牙”时 `bluetoothd` 同时下发 BLE 扫描、Classic Inquiry 搜索与 Page Scan 指令；配对走标准 HCI Connection Request 与 SSP 状态机；A2DP 音频经 keyed Skywalk 用户管道发出（SBC 44.1/48 kHz）；无线 CarPlay 走经典蓝牙 RFCOMM 的 iAP2 控制通道。
- **定位中枢 `locationd`**：全机唯一直接持有定位硬件与融合定位源的服务，统一弹起授权框。其内部原装内置的 **`CLSimulationManager`** 通道允许持有对应私有 Entitlement 的本地守护进程持续喂入外部定位修复（并在外接物理 GPS 时自动让位），让全机未修改 App 按各自正常授权拿到精准定位。
- **相机捕获中枢 `cameracaptured`**：通过 `CMCapture` 插件 `/System/Library/MediaCapture/ISP.mediacapture` 对接图像帧源，负责多摄 3A、缩放与基于 Metal 的实时预览流。
- **状态栏、手表协同、AirDrop（AWDL）、CoreMotion、锁屏壁纸、拖拽、时钟与 MapKit 小组件**：
  - 顶部状态栏蜂窝信号格数、运营商名与 4G/5G 图标，由独立守护进程经 `SystemStatus` 框架的 **`STStatusBarOverridesStatusDomainPublisher`** 合法覆写；应用切换与前后台控制走 `SpringBoardServices`（`SBSCopyFrontmostApplicationDisplayIdentifier`/`SBSSuspendFrontmostApplication`）、`AXSpringBoardServer` 与 `CFUserNotificationDisplayNotice`；
  - iPhone 与 Apple Watch 的跨设备配对、通知同步与数据转发，由 **`wcd`（WatchConnectivity Daemon）** 通过 Mach Service 承担；
  - 分享表单里的 **AirDrop** 原生依赖苹果闭源点对点链路协议 **AWDL（Apple Wireless Direct Link，基于特定 Wi-Fi 芯片信道跳频，非苹果无线驱动无法接入）**，因此通过 `DYLD_INSERT_LIBRARIES` + Method Swizzling 接管 AirDrop 面板转交 Android Quick Share；
  - 设备姿态与步数等运动数据经 IOHID FastPath 汇总给 **`CoreMotion`**；
  - 锁屏壁纸、时钟字体与景深海报由 **`PosterBoard`** 管理，配置保存在 **`PRBPosterExtensionDataStore/<n>/Extensions/<provider>/configurations/<UUID>`**（含待机角色 `PRPosterRoleAmbient`）；跨 App 拖放由 **`druid`** 协调；系统闹钟、倒计时与秒表由 iOS **`MobileTimer`**（`MTAlarmManager`/`MTTimerManager`/`MTFuture`）与 watchOS **`NanoTimer`** 承载；
  - 主屏幕 **MapKit** 小组件通过进程内 Swizzling 调整 `MKMapSnapshotOptions`（`_useSnapshotService`/`_rendersInBackground`）切为进程内渲染，消除跨进程快照黑块。

---

## 本篇要点回顾

至此，本篇已系统梳理了 iDroid 项目中 iOS / macOS / tvOS / watchOS / HomeView 侧涉及的核心底层机制：
- Mach 微内核与高阶 VM（`ipc_space`、Port Rights 权限代数、`MACH_NOTIFY_PORT_DESTROYED`、四级 Task Port、`mach_msg`/`mach_msg2_trap`/MIG 8B `NDR_record_t`/Voucher/XPC；`EXC_*` 异常分发体系、`task_threads`/`thread_suspend`/`thread_get_state` 各类 flavor、`mk_timer`、Special Reply Port、Semaphore/Eventlink/Fileport；`mach_make_memory_entry_64`、`mach_vm_remap` Block→IMP、`mach_vm_purgable_control`、`MADV_ZERO` 与延迟回收环 Dekker 握手）；
- BSD/Darwin 层、VFS 与网络控制面（`posix_spawn`/`START_SUSPENDED`/`pid_suspend`/Jetsam 脏追踪/OpenBSM Audit Sessions/Coalitions/Work Intervals/Guarded FDs/`iopolicysys`/`csrctl`/`terminate_with_payload`/`sysctl` `SYSCTL_OUT`/`proc_info`；Darwin `_sigtramp` `DarwinSigFrame` 与 `__DATA,__crash_info`；`kqueue` 72B `kevent_qos_s`/`EVFILT_WORKLOOP`+Turnstile+`pthread workqueue` 与 Swift Concurrency `WQ_FLAG_THREAD_COOPERATIVE`；`/dev/fsevents` `FSEVENTS_CLONE`+`FSE_EVENTS_DROPPED`；Darwin VFS `getattrlist`/`openbyid_np`/`fsgetpath`/`/.nofollow/`/`__pthread_chdir`/`clonefileat`/`renameatx_np`/`open_dprotected_np`/`kauth_filesec`/`IOHDIXController`/`DKIOC*`；NECP/`connectx`/`AF_MULTIPATH`/`configd`+双轨 DNS/`PF_ROUTE`/`PF_SYSTEM` `ntstat`+`KevHeader`/Apple80211 `SIOCGA80211`+802.11 IE TLV/Skywalk `__nexus_*`+`__channel_*`/`notifyd`/`UIPasteboard`）；
- 固件容器、加密压缩与存储格式（IPSW / OTA `AAR` `AA01`+`pbz`+`links.txt` / Cryptex；AEA `AEA1` HPKE RFC 9180 + HKDF 密钥树 + 链式 HMAC + AES-256-CTR；LZFSE 与 LZRaven 8 路 rANS + 14 态 LZ77 + ARM64/x86 反滤波；APFS B-tree/SSV `SHA3-256` `0x106`/macOS `VolGroupUUID`+`/.resolve/33`/Casefold/全类型 `decmpfs` 含 `LZBITMAP`；HFS+/HFSX TN1150、UDIF `.dmg` `koly`/`mish`/ADC、UDSB/UDSP 与 GPT/APM/MBR）；
- 可执行文件、启动链、多平台与 Objective-C 运行时（Mach-O Thin/Fat、`LC_BUILD_VERSION` 跨平台重签名；`dyld_shared_cache` Slide v5、`KernelArgs`/`exec_copyout_strings`、Commpage `_COMM_PAGE_CPU_QUIESCENT_COUNTER`、`SPRR`/`TPRO`/`TPIDR2_EL0`/`ACNTPCT_EL0`、`libcorecrypto` FIPS `__TEXT` 自检、macOS `xzone` 40 位地址冲突；`launchd` 按需交权、iOS/iPadOS `SpringBoard`、watchOS `Carousel`/`PairedSync`/`NanoTimeKit`/`healthlited`、tvOS `PineBoard`/Siri Remote/`tvDisplay`、HomeView `BreadBoard`、macOS `WindowServer`/OpenDirectory `dslocal` PBKDF2/Aqua `LaunchAgents`/Display Overrides/Carbon TIS；ObjC `isa`/`objc_msgSend`/`objc_direct`/Metaclass Swizzling/`@encode`/`DYLD_INSERT_LIBRARIES`/`CFAbsoluteTime` 2001 纪元）；
- IOKit、图形、媒体与音频（`IM4P` / 扁平设备树 / `syscfg` / 降级熔丝 / `xART` / `OSSerializeBinary` / `kOSNotificationMessageID=53` / `AppleSMC`；`IOMobileFramebuffer` S31.32/`SwapBegin`–`SwapEnd`/灵动岛 Gain Map/`AppleARMBacklight` 100s 看门狗；USB HID 1.11 Report Descriptor/Usage Pages/`HIDServiceFilter`/`GameControllerIO`/`IOHIDResource`/FastPath/ALS、`MobileGestalt`、`AppleSmartBattery`→`powerd`、`AppleM2ScalerCSCDriver` 10-bit `x420`；`IOSurface` 16 KiB 状态页、`backboardd`、`Metal`/`IOGPU`/ATX `MTLTextureLayout`/横屏旋转/`AppleMetalGLRenderer`+`libGLVMPlugin` GLES 兼容层；`CMBaseObject`/VideoToolbox 编解码双端 SPI/AVCC-HVCC vs Annex-B/RBSP+Exp-Golomb VUI/AirPlay 2 gPTP vs `forceAirPlay2NTP`/CarPlay iAP2；`AudioServerPlugIn` `CFPlugInCOM`+`GetZeroTimeStamp`+多平台音量与 `Speaker`/`Actuator`）；
- 安全基石、应用安装与守护进程生态（SEP `aks` selector 10/11/43 & `akpu`、`acm` `'DRCS'`/DER ACL；CodeSign `CS_SuperBlob`/`CS_CodeDirectory` 负号特殊槽位/精确 DER 编码/`csops` 大端 `ERANGE`/AMFI XML→DER 转码；Seatbelt 沙箱扩展令牌/Data Vaults `com.apple.rootless`/macOS Quarantine MACF；MCM `references.sqlite3`/LaunchServices `.csstore`/IPA ZIP `S_IFLNK`/App Extensions `XPC!`/`FileProvider` Sync Anchor+Placeholder/Rootless `/private/var/jb` + `.deb` `ar` + APT fd 5/6 + `LOCAL_PEERPID`；`bluetoothd` H4 HCI+L2CAP 固定 CID、`locationd`、`cameracaptured`、`SystemStatus`、`wcd`、AirDrop AWDL、`PosterBoard`、`druid`、`MobileTimer`/`NanoTimer`、MapKit）。

至此，iDroid 项目涉及的硬件、双内核、Android 与 iOS/Darwin 三篇底层原理笔记已全部梳理完毕。
