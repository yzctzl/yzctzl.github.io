---
title: "iDroid 基石（一）：CPU、虚拟内存、并发与 Linux / XNU"
date: 2026-12-27T01:00:00Z
tags: ["ARM64", "Linux", "XNU", "GPU", "Kernel"]
featured: true
description: "基于 iDroid v0.15.2 系统整理该项目所涉及的最底层硬件与双内核原理：从状态空间与三条全局不变量出发，深入拆解 ARM64 特权级与系统调用物理轨迹、AAPCS64/Darwin ABI 分歧、多级页表与 4 KiB/16 KiB 虚拟内存、弱内存序与跨进程锁信号模型、Linux 与 XNU 内核分叉，以及移动 GPU TBDR 微架构与 Metal 到 Vulkan 翻译底座。"
---

> **背景说明**  
> 本文为个人笔记，与 iDroid 开发团队无关联，由 Gemini 协助梳理，基于 [**iDroid (v0.15.2)**](https://github.com/tiann/iDroid/tree/v0.15.2) 版本，系统整理该项目所涉及的最底层硬件与双内核原理。从 ARM64 处理器、虚拟内存、多核并发与同步、信号与文件描述出发，梳理 Linux 与 XNU 两套内核的本质分叉，以及移动 GPU 微架构与 Metal → Vulkan 翻译底座，为后续拆解 Android 与 iOS 两侧全栈机制打下共同的底层基础。

> 查寄存器和指令可以从 [Arm 系统寄存器索引](https://arm.jonpalmisc.com/latest_sysreg/) 和 [A64 指令索引](https://arm.jonpalmisc.com/latest_aarch64/index.html) 进去。下面拿 [Linux 6.12](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry.S)、[Android 15 的 Bionic](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/bionic/open.cpp) 和 [XNU 11215.81.4](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/arm64/sleh.c) 对照着读。碰到同一条指令在两边走法不同的地方，再回到 [iDroid 的分派代码](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L104-L228) 看它怎么接。

---

## 导言：把一台计算机还原为状态空间与三条不变量

先把手机当作一台只看架构状态的抽象机器。下面的三元组方便追踪一次指令执行前后谁改了什么，缓存、互连、正在路上的写请求和外界输入暂时不单列。

$$S(t) = \bigl(\, R(t),\; M(t),\; D(t) \,\bigr)$$

$R(t)$ 记各核可见的通用寄存器、向量寄存器、`PC`、[`SP`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)、标志和系统寄存器，$M(t)$ 记内存，$D(t)$ 记外设。哪怕没有操作系统，两次执行的结果也可能因中断、并发和设备输入不同而不同。后面讨论内存序时，还得专门区分“本核已经写了”和“别的核能读到”。

操作系统之所以必须存在，源于一个很现实的工程目标：我们要在这同一套有限的 $(R, M, D)$ 上**同时运行几十个彼此互不信任的程序** $P_1, P_2, \dots, P_N$。为了不让这群程序互相干扰或破坏，硬件与操作系统必须一起守住三条**全局不变量（Global Invariants）**：

- **内存隔离不变量**：未经显式授权共享，任意程序 $P_i$ 执行的任何访存指令，都无法读取或篡改 $P_j\;(j \neq i)$ 或操作系统自身占据的物理内存。
- **权限边界不变量**：任何程序 $P_i$ 都无法直接修改用来维持隔离的底层硬件状态（如页表基址、中断控制、外设寄存器）；想要跨越这道边界，只能从硬件焊死的唯一受控入口进入。
- **上下文完整性不变量**：当 CPU 被迫在 $P_i$、操作系统、$P_j$ 之间来回切换时，重新切回 $P_i$ 继续执行的那一刻，除了被本次调用显式改写的返回值或共享内存之外，$P_i$ 所观测到的全部寄存器状态 $R_i$ 必须与切走前按比特完全一致。

接下来四章里出现的每一个复杂机制——[特权级](https://developer.arm.com/documentation/ddi0487/latest)、异常向量表、寄存器调用约定、页表、[TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html)、[写时复制](https://man7.org/linux/man-pages/man2/mmap.2.html)、[弱内存序](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)、[`futex`](https://man7.org/linux/man-pages/man7/futex.7.html)、信号备用栈、[Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html)、[`seccomp-bpf`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html)——都不是孤立发明出来让人死记硬背的知识点，而是**为了在尽量不损失性能的前提下保证这三条不变量不被破坏，一步步推导出来的必然解法**。

---

## 第一章：ARM64 处理器执行模型、系统调用与指令集演进

### 1.1 为什么软件关不住软件：特权级 `EL0` / `EL1` 的诞生

我们先试着在没有任何硬件特权支持的前提下维持“内存隔离不变量”。假设操作系统把程序 $P_1$ 放在物理内存的前半段，把 $P_2$ 放在后半段，并告诫它们只准访问各自的地盘。这在工程上瞬间破产——只要 $P_1$ 写一条指向后半段的加载指令，或者直接改写操作系统的控制配置，软件层面的任何约定在同样拥有全套指令权限的另一段代码面前都形同虚设。

**处理器执行访存时检查当前特权级和映射权限。** 下文按 Android 上常见的 AArch64 [EL0](https://developer.arm.com/documentation/ddi0487/latest) 应用、[EL1](https://developer.arm.com/documentation/ddi0487/latest) Linux 内核来走一遍。运行在 VHE 配置下的宿主内核可以在 EL2 工作，那时异常路由和寄存器别名也要跟着看。

页表决定 EL0 可以访问哪些地址，包括驱动特意映射给它的设备内存。另一个约束在系统寄存器上。比如 EL0 可以读写 [`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html)，却不能随意改写 [`TTBR0_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-ttbr0_el1.html)、[`SCTLR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-sctlr_el1.html) 或 [`VBAR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-vbar_el1.html)。越权执行 [`MSR`](https://arm.jonpalmisc.com/latest_aarch64/msr_reg.html) 的结果由指令、访问条件和陷入配置共同决定。

那么，用户程序要打开一个文件时，怎么请内核替自己办事？

---

### 1.2 系统调用的完整物理过程：像芯片架构师一样一步步推导出整条链路

要回答“EL0 如何合法、安全、完整地请 EL1 办事”，不要去背教科书上的步骤表。最好的方式是**把自己代入设计这颗 ARM64 芯片和操作系统内核的工程师**，从 C 代码发出请求的瞬间出发，沿着时间轴往前走——每走一步，先看清面前绕不开的具体问题，再推导出硬件或内核为此造出的那一个部件。

#### 第一步：用户态出发之前，怎么把“要办什么事”和“带什么材料”放好？

假设你的 C 代码里写了这样一行最普通的调用：

```c
int fd = openat(AT_FDCWD, "/etc/hosts", O_RDONLY, 0);
```

先分清两份约定。AArch64 定义了 31 个通用整数寄存器 [`x0–x30`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)（低 32 位写作 `w0–w30`）、栈指针 [`SP`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)、零寄存器 `XZR` 以及 32 个 SIMD/浮点寄存器 [`v0–v31`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L886-L898)，访问其中的 128、64、32 位又可写作 `q0`、`d0`、`s0` 等。[`FPSR`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-fpsr.html) 和 [`FPCR`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-fpcr.html) 管浮点状态与控制，[`NZCV`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-nzcv.html) 对应 [`PSTATE`](https://developer.arm.com/documentation/ddi0487/latest) 的 N、Z、C、V 四个条件标志。至于函数怎样用这些寄存器传参数、保存现场，得看软件约定 [AAPCS64](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst)。

按所有权与生命周期看，这些寄存器被清晰地划成几块。前 8 个整数寄存器 [`x0–x7`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L856-L865) 传递函数的前 8 个参数，返回时结果放回 `x0`（双字返回连用 `x1`），全部属于调用者保存（Caller-saved），被调函数可任意改写；[`x8`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L149-L153) 在普通函数调用里用来传递“返回超大结构体时的隐藏写入地址”，同样不跨调用保留；`x9–x15` 是纯临时草稿寄存器。紧接着的 [`x16`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L852-L855) 和 [`x17`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L852-L855) 有一个特殊的名字——**IP0 / IP1（Intra-Procedure-call scratch，过程间暂存寄存器）**：连调用者都不能指望它们在函数跳转边界存活。为什么 ABI 要专门留出两块“谁都不准指望”的寄存器？因为 ARM64 的直接函数跳转指令 [`BL`](https://arm.jonpalmisc.com/latest_aarch64/bl.html) 只有 26 位有符号字偏移，跳转范围被锁死在 **±128 MiB** 以内；当目标函数距离超过 128 MiB、或者经过动态链接器 [PLT](https://github.com/ARM-software/abi-aa/blob/2025Q1/aaelf64/aaelf64.rst) 桩中转时，链接器自动插入的跳板（Veneer / Trampoline）需要两块绝对不会踩坏参数 `x0–x7` 的寄存器去拼出 64 位目标地址再 [`BR x16`](https://arm.jonpalmisc.com/latest_aarch64/br.html)。正因 `x16/x17` 在调用边界天生自由，后面你会看到 [XNU](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Architecture/Architecture.html) 直接选用 `x16` 传[系统调用](https://man7.org/linux/man-pages/man2/syscall.2.html)号，而用户态跳板也安全借用它们。

[`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869) 是平台寄存器，`x19–x28` 和 [`x29`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L843-L848) 的值则要由被调函数保证返回时不变。后者通常拿 `x29` 做帧指针 `FP`。注意 [`x30`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L843-L848) 是链接寄存器 `LR`，执行 `BL` 时就会被改写。非叶函数调用别的函数前一般得先保住自己的返回地址。常见的 [`stp x29, x30, [sp, #-16]!`](https://arm.jonpalmisc.com/latest_aarch64/stp_gen.html) 和 [`mov x29, sp`](https://arm.jonpalmisc.com/latest_aarch64/mov_orr_log_imm.html) 能串起一条帧链，但遇到省略帧指针、尾调用或缺失展开信息时，光追 `x29` 不保证还原全部调用。看一下 [iDroid 记录 guest 调用栈时的边界检查](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L26-L46)，就知道它为什么会提前停止。

普通函数调用还有个容易漏掉的细节。基础 PCS 下，`v0–v7` 可以传浮点参数，`v16–v31` 由调用者按需保存，`v8–v15` 也只要求被调者保持低 64 位。异步信号不同，可能打断任何一条指令，Linux 的 [`fpsimd_context`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/sigcontext.h#L75-L87) 留出了 32 个 128 位槽，另有 `FPSR`、`FPCR`。这是构造信号帧时的布局，不能据此推断每次硬件异常都要把 512 字节压栈。

为了全局把控，下面把刚刚推演出的 AAPCS64 与双系统寄存器分工浓缩为速查表：

| 寄存器组 | AAPCS64 角色 | 跨调用保存责任 | Linux / XNU 特殊用途 |
| --- | --- | --- | --- |
| `x0–x7` | 参数 1–8 / 返回值 `x0`(,`x1`) | Caller-saved | Linux 系统调用参数 [`x0–x5`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)；XNU BSD 参数 `x0–x7` |
| `x8` | 大结构体返回指针 | Caller-saved | **Linux syscall 号**（XNU 偶尔借作第 9 参数） |
| `x9–x15` | 临时寄存器 | Caller-saved | 通用临时值 |
| `x16, x17` | IP0 / IP1（跳板暂存） | 跳转边界不保证存活 | **XNU syscall/Mach trap 号 (`x16`)**；用户态 trampoline 暂存 |
| `x18` | 平台保留寄存器 | 平台决定 | **Android [Shadow Call Stack](https://clang.llvm.org/docs/ShadowCallStack.html)** vs **Apple 平台空留位** |
| `x19–x28` | 局部变量 | Callee-saved | 跨函数持久保留 |
| `x29` / `x30` | `FP` / `LR` | `x29` 由被调者保持，`BL` 会写 `x30` | 保存返回地址和保持寄存器原值是两件事 |
| `v0–v31` | 128 位 SIMD / 浮点 | 基础 PCS 要求保持 `d8–d15` | 信号帧另有 `fpsimd_context`，不属于 [`pt_regs`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/ptrace.h#L150-L181) |

回到 [`openat`](https://man7.org/linux/man-pages/man2/openat.2.html)。前三个参数是 [`AT_FDCWD`](https://man7.org/linux/man-pages/man2/open.2.html)（-100）、路径地址和 `O_RDONLY`（0）。咦，下面怎么还有个 `x3`？翻一下 [Bionic 的 openat()](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/bionic/open.cpp#75)，它先把 mode 设成 0，只有 flags 要求提供 mode 时才用 `va_arg` 取第四个参数。本例传给 [`__openat`](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/tools/gensyscalls.py#66) 的就是这个 0。开着 FORTIFY 时，前面还可能经过 `__openat_2`。

到 `__openat` 这层，四个实参已经排进 `x0–x3`。Linux arm64 的系统调用最多从 `x0–x5` 取六个参数，调用号单独放在 `w8`。这才是汇编桩无需逐个搬参数的原因。[Bionic 的系统调用清单](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/SYSCALLS.TXT#152)把内部符号 `__openat` 对应到内核的 `openat`。

对照 [Android 15 的 arm64 桩生成模板](https://android.googlesource.com/platform/bionic/+/android-15.0.0_r1/libc/tools/gensyscalls.py#66)，把宏展开、去掉入口修饰后，关键路径可以写成下面这样。特别留意错误分支前的 [`cneg`](https://arm.jonpalmisc.com/latest_aarch64/cneg_csneg.html)。

```asm
__openat:
    mov   x8, #56                // 把 __NR_openat (56) 放进 Linux 约定的调用号寄存器 x8
    svc   #0                     // 真正触发 EL0 -> EL1 跃迁的“敲门”指令
    cmn   x0, #4096              // 编码为加 1 左移 12 位，只改标志
    cneg  x0, x0, hi             // 若 C=1 且 Z=0，将 -errno 变成正数
    b.hi  __set_errno_internal   // cneg 不改 NZCV，沿用刚才的条件
    ret                          // 否则 x0 就是合法的文件描述符 fd，直接返回
```

为什么 Linux 保留的错误号只有 1 到 4095，桩里却加了 4096？拿两个边界值在 64 位寄存器里试一遍就清楚了。

`-4096 + 4096` 回绕成 0，有进位，`Z=1`，不满足 `HI`。`-4095 + 4096` 回绕成 1，`C=1, Z=0`，满足 `HI`。一直到 `-1` 都一样。等价的 C 判断是 `(uint64_t)x0 >= (uint64_t)-4095`，见 [MAX_ERRNO 和 IS_ERR_VALUE](https://github.com/torvalds/linux/blob/v6.12/include/linux/err.h#L16-L28)。如果把立即数换成 4095 还沿用 [`b.hi`](https://arm.jonpalmisc.com/latest_aarch64/b_cond.html)，就会漏掉 `-4095`。这是 Linux 的错误返回约定，没必要假定所有机器的虚拟地址宽度。

---

#### 第二步：执行 `svc #0`，异常入口拿到了什么？

[`svc #0`](https://arm.jonpalmisc.com/latest_aarch64/svc.html) 产生同步异常。下面列的是进入异常处理程序后软件能观察到的架构状态。具体芯片有没有把这些动作拆成若干拍、怎样处理流水线里的推测执行，单看指令手册推不出来。

接着按六个问题看入口和返回。

**问题 1：特权级升到 EL1 后，CPU 跳去哪执行？**  
绝对不能让用户态在 `svc` 指令里自己指定目标地址——否则恶意程序直接跳到内核 `openat` 权限检查之后的那一行，就把整道防线架空了。唯一安全的做法，是让内核在开机时把入口地址锁死在一个 EL0 碰都碰不到的特权寄存器里，这就是 **[`VBAR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-vbar_el1.html)**（Vector Base Address Register，异常向量基址寄存器）。\
但进入 EL1 的原因远不止 `svc` 一种：可能是访存缺页（Data Abort）、可能是不认识的非法指令（Undefined Instruction）、可能是硬件定时器发来的外部中断（IRQ），而且这些异常既可能发生在 EL0，也可能发生在内核自己跑在 EL1 的时候。如果全跳到同一个地址，内核还得费劲查自己是从哪来的。于是 ARM64 硬件把 `VBAR_EL1` 往后的 2 KiB 空间切成 4 组 × 4 类 = 16 个固定 128 字节的槽位（每槽刚好够放 32 条指令）：

```text
VBAR_EL1 + 0x000 .. 0x1FF : 来自当前特权级 (EL1), 使用 SP_EL0  [Sync / IRQ / FIQ / SError]
VBAR_EL1 + 0x200 .. 0x3FF : 来自当前特权级 (EL1), 使用 SP_EL1  [Sync / IRQ / FIQ / SError]
VBAR_EL1 + 0x400 .. 0x5FF : 来自更低特权级 (EL0, AArch64)      [Sync=+0x400 / IRQ=+0x480 / ...]
VBAR_EL1 + 0x600 .. 0x7FF : 来自更低特权级 (EL0, AArch32)      [Sync / IRQ / FIQ / SError]
```

我们此刻是从 64 位 EL0 经由同步指令 `svc` 上来的，所以电路硬接线算出唯一入口：**`VBAR_EL1 + 0x400`**（Linux 内核里的 [`el0t_64_sync`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry-common.c#L724-L742) 向量）。

**问题 2：`PC` 被覆盖成 `VBAR_EL1 + 0x400` 了，一会儿内核干完活怎么回家？**  
如果你直接覆盖了 `PC`，内核就彻底不知道该返回用户态哪条指令继续跑；同样，用户态此刻的处理器状态 `PSTATE`（条件标志 `NZCV`、当前处于 `EL0t` 等）也会在内核运行过程中被改得面目全非，违背“上下文完整性不变量”。于是硬件电路在改写 `PC` 和特权级之前，自动把返回地址锁进 **[`ELR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-elr_el1.html)**（Exception Link Register），把原 `PSTATE` 锁进 **[`SPSR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-spsr_el1.html)**（Saved Program Status Register）。将来内核干完活，只需执行唯一配对的异常返回指令 **[`eret`](https://arm.jonpalmisc.com/latest_aarch64/eret.html)**，硬件就会原子地把 `SPSR_EL1` 灌回 `PSTATE`（特权级瞬间降回 EL0）、把 `ELR_EL1` 灌回 `PC`。\
这里有一个必须死扣的逻辑分叉：**`ELR_EL1` 到底存当前指令 `PC`，还是下一条指令 `PC + 4`？** 这取决于异常的物理性质：如果是缺页故障（Data Abort），刚才那条 [`ldr`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html) 压根没读到数据，内核补好页表后必须重新执行它，所以硬件存 **`PC`**；但 `svc #0` 本身是一个主动请求服务的陷阱（Trap），敲门动作已经完成，如果回去再执行一次 `svc #0` 就会陷入无限死循环！因此针对 `svc`，硬件往 `ELR_EL1` 里存的是 **`PC + 4`**（恰好是 `openat` 桩里下一条 [`cmn x0, #4096`](https://arm.jonpalmisc.com/latest_aarch64/cmn_adds_addsub_imm.html) 的地址）。

**问题 3：来自 EL0 的 `svc`、缺页故障、非法指令全都会跳进同一个 `VBAR_EL1 + 0x400` 入口，内核醒来怎么知道这次到底是因为什么进来的？**  
看 [`ESR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-esr_el1.html)。这是一个 64 位系统寄存器，图中只画 AArch64 `SVC` 用到的低 32 位。其他异常类还可能用到高位的 `ISS2`。

```text
31      26 25 24               16 15                0
┌─────────┬──┬───────────────────┬───────────────────┐
│ EC=0x15 │IL│     RES0 (0)      │    imm16 (0x0)    │
└─────────┴──┴───────────────────┴───────────────────┘
```

高 6 位 `EC`（Exception Class）等于 `0b010101`（`0x15`），明确告知内核“这是 64 位模式下的 `SVC` 指令”；bit 25 `IL = 1` 表示指令长 32 位；低 16 位 `imm16` 原样抄录了 `svc` 指令里写的立即数（Linux 桩里是 `0x0`，XNU 桩里则是 `0x80`）。

**问题 4：内核入口马上要把用户的 `x0–x30` 压栈保存起来腾出寄存器干活——往哪个栈压？**  
如果直接沿着用户态当前的栈指针 `SP` 往下压，那系统一秒钟就会被攻破：恶意程序只要先执行 `mov sp, #0`（或者把 `SP` 指向只读代码页、甚至某个内核地址）再执行 `svc #0`，内核入口第一条压栈指令立刻就会触发崩溃或破坏内核内存！  
因此硬件电路在进入 EL1 的同一拍，自动把通用栈指针 `SP` 的指向从用户栈寄存器 **[`SP_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-sp_el0.html)** 切换到内核专属栈寄存器 **[`SP_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-sp_el1.html)**。每当内核调度器把 CPU 交给某个线程时，早就提前把该线程专属的一块 16 KiB 安全内核栈栈顶写进了 `SP_EL1`。用户态无论把 `SP_EL0` 折腾成什么样，EL1 入口脚下踩的永远是干干净净的内核栈。

**问题 5：现在内核正要在 `SP_EL1` 上一条条保存 `x0–x30`，刚存到 `x10`，外部定时器突然发来一个硬件中断 IRQ 怎么办？**  
如果此刻允许异步中断闯进来，中断入口又会再次冲进向量表，把还没存完的寄存器现场覆盖得一塌糊涂。所以硬件在切到 EL1 的同一拍，自动把 `PSTATE` 里的 **[`DAIF`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-daif.html)** 四个中断屏蔽位全部置 `1`（关掉 Debug、SError、IRQ、FIQ）。等内核把现场安安稳稳全压上 `SP_EL1` 之后，再由软件显式重新打开 IRQ。

**问题 6：内核代码自己住在[虚拟地址空间](https://docs.kernel.org/6.12/arch/arm64/memory.html)的高处，跳进 `VBAR_EL1 + 0x400` 时，页表能翻译出内核代码地址吗？**\
ARM64 硬件把整个 64 位虚拟地址空间切成了互不干扰的上下两半，并配了**两根独立的页表基址寄存器**：低半空间（`0x0000...`，用户程序）归 **[`TTBR0_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-ttbr0_el1.html)** 管，高半空间（`0xFFFF...`，内核）归 **[`TTBR1_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-ttbr1_el1.html)** 管。所以普通情况下进入 EL1 不需要切换页表就能直接执行内核代码。不过在防 Meltdown 硬件侧信道攻击的 **KPTI（Kernel Page Table Isolation）** 模式下，用户态跑在 EL0 时 `TTBR1_EL1` 只挂载了一张极小的“跳板页表”（仅仅映射了 `VBAR_EL1` 入口那几页代码，把绝大部分内核数据从页表里藏起来）；跳进 `VBAR_EL1 + 0x400` 的前几条汇编指令，就会立刻把 `TTBR1_EL1` 切换回完整的内核页表，并在 `eret` 回用户态前切回跳板页表。

你看，芯片硬件并不是凭空定了一堆零碎规矩——`VBAR_EL1`、`ELR_EL1`、`SPSR_EL1`、`ESR_EL1`、`SP_EL1`、`DAIF`、`TTBR0/1`，**每一个硬件部件都是顺着上面六个具体问题一步步推导出来的**。

---

#### 第三步：Linux 怎样保存现场、过滤调用和读取用户内存

在 [Linux 的向量表](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry.S#L520-L540) 找到来自 64 位 EL0 的同步入口，再看 [kernel_entry](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry.S#L198-L280)。汇编把通用寄存器以及用户栈指针、返回 PC 和状态写到内核栈。下面按小端 arm64 摘出字段偏移，完整定义见 [struct pt_regs](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/ptrace.h#L150-L181)。[`orig_x0`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L77-L85)、`syscallno` 是软件补记的，进入系统调用分支后才填上这次的参数和调用号。

```c
// ARM64 Linux arch/arm64/include/asm/ptrace.h 中的核心布局
struct pt_regs {
    uint64_t regs[31];    // 偏移 0x000..0x0F0: x0..x30（完整用户态通用寄存器）
    uint64_t sp;          // 偏移 0x0F8: 抄自 SP_EL0
    uint64_t pc;          // 偏移 0x100: 抄自 ELR_EL1（对 svc 为 svc_addr + 4）
    uint64_t pstate;      // 偏移 0x108: 抄自 SPSR_EL1（含 NZCV 与 EL0t）
    uint64_t orig_x0;     // 偏移 0x110: 备份初始 x0（供被信号打断后重启系统调用还原参数 1）
    int32_t  syscallno;   // 偏移 0x118: 记下本次 syscall 号（非 syscall 异常为 -1）
    // 后面还有 sdei_ttbr1、stackframe 及配置相关字段
};
```

**等等，那 32 个 128 位向量/浮点寄存器 `q0–q31`（足足 512 字节）压不压栈？**  
`pt_regs` 中没有这些向量槽。普通系统调用入口不必把它们一并压栈。需要换线程、内核借用 SIMD，或给用户信号帧导出现场时，再看 [fpsimd_thread_switch](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/fpsimd.c#L1558-L1570)、[保存信号帧中的 FPSIMD](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L245-L257) 等各自的路径。何时保存和何时恢复也可能不同。

对照 [el0t_64_sync_handler](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry-common.c#L724-L745)，先读 `ESR_EL1`，按 `EC == 0x15`（`SVC64`）分到 [el0_svc](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry-common.c#L706-L716)，处理好入口状态、恢复进程上下文的中断掩码后再调 `do_el0_svc()`。其他同步异常各有各的处理函数。

**这里藏着一个对跨系统兼容至关重要、却常被忽略的 Linux 内核事实**：`do_el0_svc()` 在分发系统调用时，**完全不理会 [`ESR_EL1[15:0]`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/arm64/locore.s#L502-L510) 里抄录的 16 位立即数 `imm16`**！无论用户态敲的是 `svc #0` 还是 `svc #0x80`，Linux 一概忽略立即数，径直去 `pt_regs->regs[8]` 里取系统调用号 `nr`。

在查系统调用表 [`sys_call_table[nr]`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L150-L158) 之前，内核会先过一道关键的安全关卡：**检查当前线程有没有挂载 [`seccomp-bpf`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 过滤器**（标志位 `_TIF_SECCOMP`）。如果有，内核会在栈上组装一个只读结构 [`struct seccomp_data`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L60-L72) 喂给内核里的 BPF 虚拟机：

```c
// include/uapi/linux/seccomp.h（64 字节，小端序 ARM64）
struct seccomp_data {
    int      nr;                   // 偏移 0x00: 来自 pt_regs->regs[8]
    uint32_t arch;                 // 偏移 0x04: AUDIT_ARCH_AARCH64 (0xC00000B7)
    uint64_t instruction_pointer;  // 偏移 0x08: 来自 pt_regs->pc (= svc_addr + 4)
                                   //   小端序下 +0x08 存低 32 位，+0x0C 存高 32 位！
    uint64_t args[6];              // 偏移 0x10..0x3F: 来自 pt_regs->regs[0..5]
};
```

注意 `+0x0C`（即 `offsetof(seccomp_data, instruction_pointer) + 4`）这个字节偏移——在第四章看那 7 条 BPF 指令时，你会亲眼看到它如何一步读出 64 位 PC 的高 32 位！内核运行完 BPF 过滤程序后：
- 如果过滤器返回 **[`SECCOMP_RET_ALLOW`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L45-L53)**，才放行进入下一步；
- 如果过滤器返回 **[`SECCOMP_RET_TRAP`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L40-L48)**，Linux 会**彻底跳过后面的系统调用表执行**，转而给当前线程挂上一个同步 **[`SIGSYS`](https://man7.org/linux/man-pages/man7/signal.7.html)** 信号（把 `nr` 和 `regs->pc` 塞进 [`siginfo_t`](https://man7.org/linux/man-pages/man2/sigaction.2.html)），直接走向返回路径把控制流改道交给用户态的 `SIGSYS` 处理函数（这部分完整投递过程将在 3.4 节拆透）。

通过过滤后，[invoke_syscall](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L31-L43) 检查系统调用号并用 [`array_index_nospec`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L47-L55) 约束索引。轮到 `openat` 时，`x1` 里的路径地址还是用户给的。万一这个地址根本没映射呢？

[PAN](https://arm.jonpalmisc.com/latest_sysreg/AArch64-pan.html) 限制 EL1 以特权方式访问 EL0 可访问的数据页。内核通过 [`uaccess`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/uaccess.h) 接口读用户数据，具体采用非特权访存还是切换访问状态取决于配置。路径名走 [`strncpy_from_user()`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/uaccess.h#L475-L483) 一类的拷贝逻辑。遇到缺页先看能否正常调页，无法处理时，受保护的指令可通过 `__ex_table` 找到恢复位置，向调用者报告 `-EFAULT`。这和所有内核野指针都能恢复是两回事。

iDroid 自己也在 EL0，没法直接借内核的异常表。它把可能出错的访问放进约定的汇编区间，收到 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html) 或 [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html) 时先查中断的 `pc`，命中才改到恢复入口。另一些读取路径用 [`process_vm_readv()`](https://man7.org/linux/man-pages/man2/process_vm_readv.2.html)，这时还要检查实际读到了多少字节，不能只看有没有返回 -1。

Linux 6.12 里继续跟 [openat 的系统调用定义](https://github.com/torvalds/linux/blob/v6.12/fs/open.c#L1441-L1448)，它调 [`do_sys_open()`](https://github.com/torvalds/linux/blob/v6.12/fs/open.c#L1426-L1434)，再走 [do_sys_openat2](https://github.com/torvalds/linux/blob/v6.12/fs/open.c#L1399-L1431)。取得路径、预留 fd、打开文件、[`fd_install()`](https://github.com/torvalds/linux/blob/v6.12/fs/file.c#L588-L617) 安装，哪一步失败都可能提前退出。假设 0、1、2 都已占用，3 正好空着，成功时就把 3 放回 `x0`。

返回用户态前还得处理重调度、待决信号等工作。没有其他事情时，[kernel_exit](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/entry.S#L335-L408) 恢复寄存器和返回状态，`eret` 后接着执行桩里的 `cmn`。本例 `x0 = 3`，`cneg` 不取负，`b.hi` 也不跳，最后 [`ret`](https://arm.jonpalmisc.com/latest_aarch64/ret.html) 把 fd 交给调用者。

---

#### 第四步：把同一套推导放到 iOS (XNU) 上，为什么两边会正面相撞？

看懂了 Linux 的完整物理过程，再把镜头挪到苹果 XNU。底层芯片同样是 ARM64，EL0→EL1 的硬件电路（`VBAR_EL1`、`ELR_EL1`、`SPSR_EL1`、`ESR_EL1`、`SP_EL1`、`DAIF`）**一模一样**，分叉全部发生在软件契约层面。先看 iOS 的 [`libsystem_kernel`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L1015-L1023) 里一个标准 BSD 系统调用桩：

```asm
_open:
    mov   x16, #5          // Darwin BSD 系统调用号 SYS_open = 5，放进 x16（不是 x8！）
    svc   #0x80            // 习惯性使用立即数 0x80
    b.cc  1f               // 检查 PSTATE.C (bit 29)：若进位位 C == 0 表示成功，直接跳去 ret
    b     _cerror          // 若 C == 1 表示失败，此时 x0 是正数 Darwin errno，跳去设置 errno 并返 -1
1:  ret
```

沿着 XNU 的异常入口 [`fleh_synchronous`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/arm64/locore.s#L512-L520) → `arm_syscall()` 往下看，为什么 XNU 要定出四条与 Linux 迥异的软件契约？每一条背后都有它的历史与架构成因：

XNU 把几种入口复用在 `x16` 上。先区分 ARM 平台调用 `0x80000000` 和时间陷阱 `w16 = -3 / -4`，再看普通 BSD 和 [Mach](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 调用。BSD 直接调用用正号，`x16 == 0` 时另从 `x0` 取间接调用号。Mach 这边拿负号的绝对值做表下标。翻到 [mach_trap_table 第 31 至 47 项](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/syscall_sw.c#L137-L154)，`-31` 是 `mach_msg_trap`，`-32` 是 `mach_msg_overwrite_trap`，`-47` 才是 `mach_msg2_trap`。对照 [iDroid 的分派次序](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L104-L157)，还有个容易看漏的细节，时间调用先按 32 位认，平台调用再用 `x3` 细分，值为 2 时更新 guest 的 TSD。

接下来假设要打开的文件不存在。Linux 返回 `-ENOENT`，Darwin 这边要同时看两个地方。普通 BSD 调用失败时，`x0` 里是正的错误号，[`PSTATE.C`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/ptrace.h#L50-L58)（第 29 位）置 1，成功时进位位清零。所以桩里可以用 `b.cc` 跳过报错分支。再往前翻到 Mach trap，像 `mach_msg2_trap` 就直接从 `x0` 取返回码，不能套用 BSD 这套判断。[iDroid 回填寄存器的代码](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L194-L228)正好把这个差别写了出来。

把 [trap.cpp 里写回现场的几行](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L194-L235) 单独拎出来看。下面省去了日志和 `EINTR` 的重启处理，`x` 指向 guest 保存下来的通用寄存器。

```cpp
constexpr uint64_t kCarry = 1ull << 29;
if (r.err != 0) {
    x[0] = static_cast<uint64_t>(r.err);
    uc->uc_mcontext.pstate |= kCarry;
} else {
    x[0] = r.v0;
    x[1] = r.v1;
    uc->uc_mcontext.pstate &= ~kCarry;
}
```

假如调试器停在 `b.cc` 前，看到 `x0 = 2`，你能判断文件打开成功了吗？如果 `C = 0`，进程刚好空出了 2 号 fd，这次拿到了它。如果 `C = 1`，这个 2 就是 `ENOENT`。前一次调用留下的进位也得清掉，所以成功分支的最后一行不能省。

错误号本身也要翻译。比如 [Linux 的 EAGAIN](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/errno-base.h#L13-L17) 是 11，[EINPROGRESS](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/errno.h#L96-L100) 是 115，在 [Darwin 的 errno.h](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/errno.h#L129-L134) 里，两个数分别是 35 和 36。

再看两条容易写错的 [Darwin ARM64 ABI 规则](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms)。前面 `openat` 的第四个参数是个很好的例子。给 C 的可变参数函数传匿名整数实参，在 Linux arm64 上还有空的参数寄存器就可以接着用，Darwin arm64 要去栈上找。另一个是 Red Zone。Darwin 允许函数临时使用 `SP` 下方 128 字节，异步打断它时要把这块地方留出来。函数自己再调别的函数，当然就不能指望对方替它保存这些临时值了。

还有个容易和 C 调用约定混在一起的细节。看 [XNU 的 pipe](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/sys_pipe.c#L404-L422)，两个文件描述符分别写进 `retval[0]` 和 `retval[1]`，从内核出来时要取 `x0` 和 `x1`。到了应用手里，[`pipe(fds)`](https://man7.org/linux/man-pages/man2/pipe.2.html) 还是把结果放在数组里。[fork 的父进程分支](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_fork.c#L573-L590)也用到了第二个返回槽，里面填 0，供用户态桩区分父子进程。

现在把这套差异放到真实的跨系统运行场景里：**如果把未修改的 iOS 二进制直接放到 Android 的 Linux 内核上执行，当它敲下 `svc #0x80` 时，物理上会发生什么？**

因为前面第三步我们已经证明过——**ARM64 Linux 内核完全无视 `svc` 的 16 位立即数 `#0x80`，也从不在 `seccomp_data` 里暴露它**——所以如果什么都不做，Linux 会把 `svc #0x80` 当成普通 Linux 系统调用，转头去读 `x8`；可 iOS 把调用号放在了 `x16`，此刻 `x8` 里躺着的是上一条 iOS 函数随便留下的随机残值，Linux 就会拿着这个随机数字去执行一个毫不相干的 Linux 系统调用！

iDroid 的选择是按 `seccomp_data.instruction_pointer` 过滤。`seccomp_data` 没有 `SVC` 立即数字段。看 [install_seccomp](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L3025-L3044)，先比较返回 PC 的高 32 位。macOS 如果预留了 4 GiB 以下的空间，还要看低 32 位。默认 iOS 配置下，落在 guest 范围内就返回 `SECCOMP_RET_TRAP`，其余返回 `SECCOMP_RET_ALLOW`。这依赖地址布局，而且仍受宿主已有过滤器约束。进入 `SIGSYS` 处理函数后再按 `x16` 分派，BSD 返回还得改 `pstate` 第 29 位。最后通过 [`rt_sigreturn`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L962-L974) 回到 guest。

这条路径来回要进内核两次，一次是原来的 `svc`，一次是信号返回。对于反复读时钟这样的短调用，光构造、恢复信号帧就可能比计算结果还费时。

所以 [loader 安装的跳板](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L1003-L1026) 会把能识别的热点调用点直接引到 `idroid_fast_svc_entry`。`x17` 用来定位 [`ThreadHost`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.h#L30-L55)，返回地址是 `site + 4`。看 [计时快路径](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L119-L183)，`w16 = -3` 或 `-4` 时还得检查挂起、子进程回收、待决信号等条件，通过后才直接返回时间。否则转到慢路径保存寄存器并调用 C++。省掉的是进入分派器的那次信号往返，后面真要打开宿主文件时照样得进 Linux。

---

### 1.3 线程局部存储（TLS / TSD）的硬件三方撞车

系统调用跑通后，紧接着遇到多线程程序的第一个高频刚需：同一个进程里有几十个线程同时跑在 [`malloc`](https://man7.org/linux/man-pages/man3/malloc.3.html)、[`objc_msgSend`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s#L574-L586)、[`libdispatch`](https://developer.apple.com/documentation/dispatch) 同一份只读代码上，每个线程几乎每隔几十条指令就需要问一句——**“我是哪个线程？我的线程私有数据（比如 [`errno`](https://man7.org/linux/man-pages/man3/errno.3.html)、线程私有堆缓存、当前调度队列指针）存在内存哪儿？”**

如果用朴素方案——每次都调一次系统调用 [`gettid()`](https://man7.org/linux/man-pages/man2/gettid.2.html)，再拿线程 ID 去锁住全局哈希表查找——哪怕走快路径也太慢了，而且全局表锁会把 8 个 CPU 核心卡成单核。唯一能把延迟压到 1 条指令的办法，是硬件专门给每个核配一根存放“当前线程控制块指针”的系统寄存器，每次内核切换线程时顺手把它换掉。这就是 **TLS（Thread-Local Storage，苹果体系常称 TSD）** 的物理本质。

ARM64 硬件为此提供了两根寄存器：**[`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html)**（EL0 可读可写）和 **[`TPIDRRO_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidrro_el0.html)**（EL0 只读，仅 EL1 可写）。问题在于，Android（Linux + Bionic）和 iOS（XNU + libSystem）不仅挑了不同的寄存器，还连带着把 1.2 节提到过的平台保留寄存器 **[`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869)** 卷进了同一场三方撞车：

在 Android arm64 上，Bionic 的线程指针放在 `TPIDR_EL0`。看 [Linux 的 tls_thread_switch](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/process.c#L437-L449)，原生 AArch64 和兼容线程对 `TPIDRRO_EL0` 的处理有区别。另一个要保住的是 `x18`。开启 [Shadow Call Stack](https://clang.llvm.org/docs/ShadowCallStack.html) 的代码可能用 [`str x30, [x18], #8`](https://arm.jonpalmisc.com/latest_aarch64/str_imm_gen.html) 另存返回地址，所以即使当前这段汇编没开 SCS，也不能把别人的影子栈指针给改坏。

iOS 的线程库会用 [`mrs xN, tpidrro_el0`](https://arm.jonpalmisc.com/latest_aarch64/mrs.html) 读线程数据。`TPIDRRO_EL0` 的“只读”指 EL0，内核可以更新。Apple 的 arm64 ABI 还保留了 `x18`，普通应用不应把它当通用临时寄存器。至于两根线程寄存器里具体放什么，得看系统版本和运行模式。

把这两个世界放进同一个 Linux 线程里，三根硬件寄存器就构成了一张严格互斥的**三方冲突矩阵**：

| 硬件寄存器 | Android / Linux (Bionic) 语义 | iOS / XNU (libSystem) 语义 | 双世界共存时的硬冲突 |
| --- | --- | --- | --- |
| **`TPIDR_EL0`** | Bionic TLS 基址（宿主机 `thread_local`、`errno`、Bionic 堆/锁命脉） | 存放当前 CPU 编号等低位信息 | 只要跑任何一行宿主 C++ 代码，`TPIDR_EL0` 必须是 Bionic TLS；切入 guest 后被借来暂存 [`ThreadHost*`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.h#L30-L55) |
| **`TPIDRRO_EL0`** | 原生 Linux arm64 线程通常读到 0，兼容态另有用途 | guest 期待读出自己的线程数据 | EL0 无法直接改写，iDroid 改写相关读取点 |
| **`x18`** | **Android Shadow Call Stack 指针**（函数序言 `str x30, [x18], #8`，尾声 [`ldr x30, [x18, #-8]!`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html)） | 苹果 ARM64 ABI 平台保留位（系统编译器不动它） | 挪来存 guest TSD 时，一旦切回宿主代码不还原 `x18`，宿主第一条 `str x30, [x18], #8` 立刻写爆 guest TSD！ |

看 [进入 guest 的汇编](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L36-L53) 和 [信号入口](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L291-L317)，需要配对切换的是两处状态。
- **切进 guest**。先看 [ThreadHost 里保存的宿主状态](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L1498-L1517)。`idroid_enter_guest_regs` 拿到这个结构的地址后，用 [`msr tpidr_el0, x0`](https://arm.jonpalmisc.com/latest_aarch64/msr_reg.html) 把它记下来，再从传入的寄存器数组里装入 guest 的 `x18`。
- **进信号处理函数**。第一条是 `mrs x10, tpidr_el0`，把被打断一侧的值先保存好。接下来用栈地址向下对齐到 256 KiB 边界，检查 [`TH_MAGIC`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L18-L26)，再取宿主的 `x18` 和 TLS。注意这里找 `ThreadHost` 靠的是栈地址。[fast-svc 的慢分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L191-L242)才是从 [`x17`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L852-L855) 指向的结构里取宿主状态。[两条计时调用的快分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L119-L169)连这一步都省了。

既然 `TPIDR_EL0` 里已经有 `ThreadHost*`，信号入口为什么还要拿 `sp` 算一遍？把上面两条路径放到一起看就清楚了。信号也可能打断宿主，此时读出来的可是 Bionic 的线程指针。下面节选自 `idroid_signal_entry`。

```asm
mrs x10, tpidr_el0
stp x29, x30, [sp, #-32]!
str x10, [sp, #16]
mov x29, sp
mov x9, sp
and x9, x9, #~(0x40000 - 1)
ldr x10, [x9, #TH_MAGIC]
```

注意两次用到的 `x10`。第一次读出来的值已经存进 `[sp, #16]`，留着返回时恢复。第二次读的是栈底的标记。比如这时 `sp = 0x1237ff80`，清掉低 18 位，`x9` 就是 `0x12340000`。后面核对过标记，才会从这个地址往后取宿主的 `x18` 和 `TPIDR_EL0`。

故事到这里还没真正闭环——**按我们眼里不揉沙子的习惯，还得再追问一个更细的边界情况：万一某个第三方 iOS 库自己不守规矩，把 `x18` 清零或踩坏了怎么办？**  
试想一个协程恢复之后 `x18` 变成了 0。原来的 `mrs xN, tpidrro_el0` 经 [fwprep 改写](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/cache.go#L35-L45) 变成 [`mov xN, x18`](https://arm.jonpalmisc.com/latest_aarch64/mov_orr_log_imm.html)，这次拿到的线程指针当然也是 0。直到下一条指令拿它当地址读数据，才会出错。单看报错的那条读指令，很可能找错地方。

可以顺着 [信号分派里的判断](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L2366-L2381) 跟到 [try_heal_zero_x18_tsd_fault](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L2116-L2159)。它会往前查，核对出错的基址寄存器和前面读 `x18` 的指令能不能对上，再决定是否恢复。这个分支只认特定的指令序列。

---

### 1.4 ARMv8.1–v8.5 指令集演进与苹果 `arm64e` 契约

把系统调用和线程寄存器都理顺后，我们还会遇到第三道硬件层面的摩擦：ARM64 并不是静止的，它从 ARMv8.0 一路演进到了 ARMv9。苹果因为全线自研芯片，从 A12（ARMv8.3）起就把整套 iOS 系统固件和共享缓存全面向高版本指令扩展编译（二进制架构标为 **`arm64e`**）；而 Android 手机芯片横跨各代 ARMv8 核。面对每一项可能缺失的硬件扩展，为什么有些能离线改写、有些能动态打桩、有些却在实用层面没法补救？答案完全取决于它们各自的物理本质。

<span id="为什么缺少-lse-原子指令在实用上没法补救而缺少-lse2-会让-objc_msgsend-莫名崩溃"></span>

#### 为什么 LSE 可以改写成一段循环，而缺少 LSE2 会让 `objc_msgSend` 莫名崩溃？

先看多线程最基础的原子操作（如引用计数加一、抢锁）。早期的 **ARMv8.0** 没有单指令原子修改内存的能力，用的是两段式 **LL/SC（Load-Link / Store-Conditional）** 循环：

```asm
// ARMv8.0 LL/SC 实现原子加 1:          // ARMv8.1 LSE 实现完全等价的原子加 1:
1: ldaxr  w1, [x0]   // 独占读+挂监控    mov    w1, #1
   add    w1, w1, #1                     ldaddal w1, w2, [x0] // 单条硬件原子指令！
   stlxr  w2, w1, [x0] // 尝试独占写回
   cbnz   w2, 1b     // 监控被打掉就重来
```

具备 [LSE](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html) 时，[`CAS`](https://arm.jonpalmisc.com/latest_aarch64/cas.html)、[`LDADD`](https://arm.jonpalmisc.com/latest_aarch64/ldadd.html)、[`SWP`](https://arm.jonpalmisc.com/latest_aarch64/swp.html) 等可以把常见的原子读改写交给一条指令。老核也能用独占访问循环表达同样的操作，但现成的二进制已经选好了指令。若每次遇到不支持的原子指令都靠 [`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 做软件模拟，锁和引用计数这些热路径就得反复进出内核。

那就把上面的循环提前写好。问题是原地只有 4 字节，怎么放得下？看 [fwprep 的改写规则](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/lse.go#L20-L41)，原位置只留一条跳转。后面用不到旧的 `x30`，就用 `BL` 调一段可以共用的循环，最后 `RET`。如果还要用到原来的返回地址，来回都用 `B`，单独留一段代码跳回原处。启动时，[map_lse_loops](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L651-L681) 再把这批文件映射到事先算好的地址。

这样能处理一批缺 LSE 的指令，离跑起整个系统还有距离。翻一下 [这版的设备要求](https://github.com/tiann/iDroid/blob/v0.15.2/KNOWN-ISSUES.md#L15-L23)，A53、A73 还缺 FP16，项目也没报告过在无 LSE 的手机上跑通 iOS。

那到了 **ARMv8.4**，为什么又冒出一个 **LSE2**？它解决的是一个很隐蔽的 128 位并发撕裂问题。ARMv8.0–v8.3 只保证对齐的 64 位单字读写是单拷贝原子的，**并不保证一条 128 位成对加载指令 [`ldp x17, x16, [x11]`](https://arm.jonpalmisc.com/latest_aarch64/ldp_gen.html) 在硬件上是不可拆分的**——CPU 完全可以把它拆成两次 64 位读！偏偏 [Objective-C](https://developer.apple.com/documentation/objectivec) 全系统最热的方法分派函数 [`objc_msgSend`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s#L574-L586)，在查询类的方法缓存槽（每个槽是一个 16 字节对 `{IMP 函数指针, SEL 方法名}`）时，就是靠一条无锁 `ldp` 一次性把 16 字节读出来的。看没有 LSE2 时的真实并发交错：

```text
Core 0 (objc_msgSend 无锁读):           Core 1 (并发更新同一缓存槽):
  [上半截 64-bit 读] 读出旧 IMP_A
                                          写新条目 {IMP_B, SEL_B}
  [下半截 64-bit 读] 读出新 SEL_B
  ──► 拿 SEL_B 匹配成功，却跳进了旧函数 IMP_A（参数签名全错，瞬间崩溃）！
```

上面这对 `ldp` / [`stp`](https://arm.jonpalmisc.com/latest_aarch64/stp_gen.html) 访问的是普通内存里按 16 字节对齐的两个 64 位字段。具备 [FEAT_LSE2](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html) 时，满足这些条件的访问有 16 字节单拷贝原子性保证。旧机器上读到半新半旧的一对怎么办？看 [fwprep 里的 emptySlotCheck](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/cache.go#L703-L729)，注释把可能读到哪一半、为什么要检查空槽都写了出来。[决定是否启用这段处理的地方](https://github.com/tiann/iDroid/blob/v0.15.2/tools/fwprep/cache.go#L1504-L1523)看的是 [`HWCAP_USCAT`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/hwcap.h#L44-L57)。

#### 指针认证（PAC / `FEAT_PAuth`）与 `PACGA` 为什么必须分开处理？

接着看 `arm64e` 最标志性的安全特性：**PAC（Pointer Authentication Code，ARMv8.3）**。黑客利用内存破坏漏洞最经典的手法，是覆盖栈上的返回地址或堆里的函数指针来劫持控制流。苹果注意到：在 48 位虚拟地址空间下，一个 64 位指针的高位其实留着大片闲置比特：

```text
63       56 55 54       48 47                                             0
┌──────────┬──┬───────────┬───────────────────────────────────────────────┐
│ TBI (8b) │VA│ PAC (7b+) │           有效 48-bit 虚拟地址                │
└──────────┴──┴───────────┴───────────────────────────────────────────────┘
  bit[63:56]: ARM64 硬件 TBI (Top Byte Ignore)，MMU 查页表时直接忽略
  bit[55]   : 区分低半空间用户地址 (0) 与高半空间内核地址 (1)
  bit[54:48]: 平时恒等于 bit[55]，PAC 启用后填入截断 MAC 签名（未开 TBI 时连同高位扩展）
```

硬件在芯片里藏了 5 把 128 位秘密密钥（指令密钥 `IA`/`IB`、数据密钥 `DA`/`DB`、通用密钥 `GA`），用轻量级分组密码（如 QARMA）将 `(原指针, 64位上下文修饰符 Modifier, 密钥)` 算出截断 MAC 填入高位闲置比特；跳转或解引用前再用硬件验签——如果指针被人篡改过，验签不会立刻发异常，而是**故意把高位写成一个非法中毒码**，紧接着的跳转或访存就会必然触发确定的页故障。

但在 Android 芯片上，PAC 必须按指令性质严格拆成两半处理：
- **第一半是地址签名与认证（`paca`：[`PACIBSP`](https://arm.jonpalmisc.com/latest_aarch64/pacib.html)、[`AUTIA`](https://arm.jonpalmisc.com/latest_aarch64/autia.html)、[`BRAA`](https://arm.jonpalmisc.com/latest_aarch64/bra.html)、[`BLRAA`](https://arm.jonpalmisc.com/latest_aarch64/blra.html)、[`LDRAA`](https://arm.jonpalmisc.com/latest_aarch64/ldra.html)、[`XPACI`](https://arm.jonpalmisc.com/latest_aarch64/xpac.html) 等）**。如果 Android 芯片支持 [`FEAT_PAuth`](https://docs.kernel.org/6.12/arch/arm64/pointer-authentication.html)，Linux 5.13+（及 Android 5.10 GKI 回移版本）提供了一个专用开关：**[`prctl(60 /* PR_PAC_SET_ENABLED_KEYS */, 0xf, 0, 0, 0)`](https://man7.org/linux/man-pages/man2/prctl.2.html)**（掩码 `0xf` 选中 `IA|IB|DA|DB` 四把地址密钥，启用位全置 `0`）。密钥一关，硬件电路依然合法执行这些指令，但把所有签名和验签变成了无害透传，指针高位保持干净！而如果芯片压根没有 `FEAT_PAuth`（旧核或部分不带 PAC 的芯片），像 `PACIBSP`（机器码 `0xD503237F`）恰好被 ARM 故意安排在 [HINT](https://arm.jonpalmisc.com/latest_aarch64/hint.html) 编码空间里，旧芯片天生当成 [`NOP`](https://arm.jonpalmisc.com/latest_aarch64/nop.html) 放过；只有不在 HINT 空间的 `XPACI`、`BRAA`、`BLRAA`、`LDRAA`/`LDRAB` 会触发 `SIGILL`，因此只需在离线准备共享缓存时把它们改写成普通等价指令（如 `BRAA xN, xM` → [`BR xN`](https://arm.jonpalmisc.com/latest_aarch64/br.html)、`LDRAA` → [`LDR`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html)/[`LDUR`](https://arm.jonpalmisc.com/latest_aarch64/ldur_gen.html)）。不过这里藏着一条容易写错的指令编码边界：`LDRAA`/`LDRAB` 的立即数是 **10 位带符号、按 8 字节缩放的偏移（覆盖 `[-4096, +4088]`）**，而普通 `LDR` 只接受无符号偏移 `[0, +32760]`、`LDUR` 只接受未缩放带符号偏移 `[-256, +255]`——落在 `[-4096, -264]` 和需要前变址更新的偏移无法用单条普通加载指令原地等价替换，必须留给信号仿真或跳板处理。
- **第二半是通用认证码指令（`pacg`：[`PACGA Xd, Xn, Xm|SP`](https://arm.jonpalmisc.com/latest_aarch64/pacga.html)）**。它不是往指针高位贴标签，而是把两个 64 位操作数和 `GA` 密钥算出的 32 位校验哈希放进 `Xd[63:32]`、同时清零 `Xd[31:0]`（注意一条细微的寄存器 31 非对称编码：`Xn = 31` 读的是零寄存器 [`XZR`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)，而 **`Xm = 31` 读的是栈指针 [`SP`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881)**），被苹果框架用来校验结构体完整性。它既不在 HINT 空间，也不能简单删成 `NOP`（校验值必须前后自洽），而且在真实 Android 手机上存在两类棘手分歧：一类是异构 SoC 上**大核与小核对 `PACGA` 支持不一致**；另一类是部分厂商内核（如麒麟 5.10.43）甚至会给**同核心上的不同线程或 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html) 子进程分配不同的 `APGAKey`**，导致同一校验值跨线程/跨进程根本对不上（需要在启动探针里通过同核双子进程亲和性探测识别出来）。要从根上消除硬件密钥分歧，离线准备共享缓存时必须把这类芯片上的 `PACGA Xd, Xn, Xm|SP` 统一改写成一条必然触发未定义指令异常的编码 [`UDF #(1<<15 | m<<10 | n<<5 | d)`](https://arm.jonpalmisc.com/latest_aarch64/udf_perm_undef.html)，把原本的三个寄存器编号无损藏进立即数里，确保线程无论跑在哪个核心上都走同一套软件密钥算法。紧接着的现实问题是性能：如果每次执行 `PACGA` 都陷入内核发一次 `SIGILL` 信号，热路径开销太高。因此最彻底的做法是“首次陷入、原地热打桩”：在共享缓存附近预先留出处于 ARM64 无条件分支 `B imm26` 可达范围（$\pm 128\text{ MiB}$）内的跳板区，区首放一份用普通整数算术实现的 **SipHash-2-4** 叶函数（从固定指针读 128 位进程密钥，只改动 `x2–x7`）；当某个 `PACGA`（或改写后的 `UDF`）第一次触发 `SIGILL` 时，信号处理函数不仅替这一次算出结果，还在跳板区分配一段不超过 72 字节的专属小桩——跳过 `SP` 下方 128 字节红区（[Red Zone](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms)）保存被破坏的几个临时寄存器与 [`x30`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L843-L848)，填入原 `Xn`/`Xm` 调用共享 SipHash 例程，把返回值写入目标 `Xd`、完整恢复其余所有寄存器与标志位后跳回 `site + 4`——最后把原位置的指令原地改写成一条指向该小桩的 `B stub`。

顺着“原地把一条 32 位机器指令改写成 `B stub`”，立刻会撞上 ARM64 与 x86 的一道根本硬件分歧：**ARM64 采用非一致的哈佛分离 L1 缓存（指令缓存 I-Cache 与数据缓存 D-Cache 彼此隔离，互不嗅探）**。在 x86 上，你用普通 [`str`](https://arm.jonpalmisc.com/latest_aarch64/str_imm_gen.html) 往内存里写完新机器码，硬件缓存一致性电路会自动把指令缓存刷新；但在 ARM64 上，CPU 用 `str` 把 `B stub` 写进数据缓存后，取指单元仍会从指令缓存里盲目读出旧的 `UDF` 机器码！因此在 ARM64 上执行任何运行时代码改写（热打桩、JIT 编译、[`mremap`](https://man7.org/linux/man-pages/man2/mremap.2.html) 动态补丁）之后，都必须严格执行五步缓存维护序列（编译器封装为 [`__builtin___clear_cache()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/loader.cpp#L752-L760)）：先用 **`DC CVAU`** 把新指令从 D-Cache 清理到统一汇聚点（PoU），再用 **[`DSB ISH`](https://arm.jonpalmisc.com/latest_aarch64/dsb.html)** 等全核清理完成，接着用 **`IC IVAU`** 作废对应地址的 I-Cache 行，再 **`DSB ISH`** 等作废广播到全部核心，最后用 **[`ISB`](https://arm.jonpalmisc.com/latest_aarch64/isb.html)** 清空本核取指流水线。更严格的是 **ARMv8 并发修改与执行指令（CMODX）规则**：当其他线程正同时路过同一地址并发取指时，ARM64 硬件**只允许把指令原地改写成极少数安全指令之一（包括 `B`、[`BL`](https://arm.jonpalmisc.com/latest_aarch64/bl.html)、`NOP`、[`SVC`](https://arm.jonpalmisc.com/latest_aarch64/svc.html)、[`BRK`](https://arm.jonpalmisc.com/latest_aarch64/brk.html)、[`HLT`](https://arm.jonpalmisc.com/latest_aarch64/hlt.html)）**，如果并发原地改写普通算术指令就会触发架构未定义故障——这正是热打桩只改写一条 `B imm26` 而不是原地塞多条指令的硬件法律依据。

#### 为什么缺少 RCpc (`LDAPR`) 时替换成 `LDAR` 安全，而缺 `FEAT_LRCPC2` / `LSE2` 会触发额外陷阱？

再看 **ARMv8.3 的 [`LDAPR`](https://arm.jonpalmisc.com/latest_aarch64/ldapr.html)（Load-Acquire RCpc）** 与 **ARMv8.4 的 [`FEAT_LRCPC2`](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html)（[`LDAPUR*`](https://arm.jonpalmisc.com/latest_aarch64/ldapur_gen.html)/[`STLUR*`](https://arm.jonpalmisc.com/latest_aarch64/stlur_gen.html)）**。写并发代码时，C++11 的 [`memory_order_acquire`](https://en.cppreference.com/w/cpp/atomic/memory_order.html) 只要求“它之后的读写不许提前跑到它前面”，并不要求它必须等**前面**的 `memory_order_release` 写指令完全刷完。但 ARMv8.0 的 [`LDAR`](https://arm.jonpalmisc.com/latest_aarch64/ldar.html) 指令其实比 C++11 更严格：ARMv8 硬件额外规定 [`STLR`](https://arm.jonpalmisc.com/latest_aarch64/stlr.html) 后紧跟 `LDAR` **禁止重排**（这在 3.1 节还会和 `SeqCst` 精确呼应），因此在微架构上偏慢。ARMv8.3 为此补出了更松、更快的 **`LDAPR`**，专门精准对应 C++ `acquire`。从偏序约束集合看，$\text{LDAR}$ 施加的顺序限制严格包含 $\text{LDAPR}$（$\text{约束}(\text{LDAR}) \supset \text{约束}(\text{LDAPR})$）。因此当宿主机 CPU 缺少 RCpc 时，把共享缓存里的 `LDAPR` 离线替换成 `LDAR`，**在正确性上是严格安全的超集替换**，仅付出极小的微架构性能代价。不过到了 ARMv8.4，苹果二进制还大量生成了带 9 位有符号未缩放偏移的 **`LDAPUR{B,H,W,X,SB,SH,SW}`** 与 **`STLUR{B,H,W,X}`**（`FEAT_LRCPC2`），且依赖 `FEAT_LSE2` 放宽了对 `LDAR`/`STLR` 的自然对齐强制要求——在缺少这两项扩展的老旧 ARMv8.0–8.2 手机核心上，`LDAPUR*`/`STLUR*` 会直接触发 `SIGILL`（[`ILL_ILLOPC`](https://man7.org/linux/man-pages/man2/sigaction.2.html)），而非对齐地址上的 `LDAR`/`STLR` 会触发 [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)（`BUS_ADRALN`），信号仿真器必须按 9 位符号偏移解码并降级成普通 `ldr + dmb ishld` 或 [`dmb ish + str`](https://arm.jonpalmisc.com/latest_aarch64/dmb.html) 补救（此外，如果在软件异常恢复或模拟中断打断了 LL/SC 独占对 [`ldaxr`](https://arm.jonpalmisc.com/latest_aarch64/ldaxr.html)/[`stlxr`](https://arm.jonpalmisc.com/latest_aarch64/stlxr.html)，退出前必须执行 **[`CLREX`](https://arm.jonpalmisc.com/latest_aarch64/clrex.html)** 清除本核独占监视器，防止陈旧独占状态误放行后续 `stlxr`）。

#### 苹果特有的浮点/加密零星扩展与计时器门控

除此之外，WebKit 的 JavaScriptCore JIT 和苹果密码库还会用到几条在部分 Android 芯片上缺失的指令，因为出现频次远低于 LSE，可以通过 `SIGILL` 信号处理函数（解析 [`rt_sigframe`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L39-L51) 里的 [`fpsimd_context`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/sigcontext.h#L75-L87)）精确软件仿真：
- **`FEAT_JSCVT`（`FJCVTZS Wd, Dn`）**：按 JavaScript [`ToInt32`](https://tc39.es/ecma262/multipage/abstract-operations.html) 规范，把 64 位 IEEE-754 双精度浮点（符号位 `bit 63`、阶码 `bits[62:52]` 偏置 1023、尾数 `bits[51:0]`）向零截断取 $\bmod 2^{32}$ 放进 `Wd`，同时用 **`PSTATE.Z`** 标志记录转换是否无损精确（`shift = exponent - 1023`，若超出有符号 32 位范围则置 [`FPSR.Invalid`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-fpsr.html)，若有小数丢弃或 `-0.0` 则置 `FPSR.Inexact` 且 `Z = 0`；此外还需尊重 [`FPCR`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-fpcr.html) 的非规格化刷新与陷阱使能位）；
- **[`FEAT_FRINTTS`](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html)（[`FRINT{32,64}{Z,X}`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/isa_compat.cpp#L587-L597)）**：把标量浮点按向零（`Z`）或 `FPCR` 舍入模式（`X`）取整到可容纳进 32/64 位整数的范围，NaN/无穷大或溢出时返回最小负数并置 `Invalid`（JavaScriptCore JIT 假定运行在 Apple 芯片上时会大量生成）；
- **`FEAT_SHA3` / `FEAT_SHA512` / `FEAT_DIT` / `FEAT_SB` 与 [`CNTKCTL_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntkctl_el1.html) 门控**：苹果的 `corecrypto` 密码库在每次执行哈希或加解密前后，都会在 `timingsafe_enable_if_supported` 里无条件执行 [`mrs/msr DIT`](https://arm.jonpalmisc.com/latest_aarch64/mrs.html)（Data Independent Timing，禁止处理器因操作数为 0 而提前结束乘法产生侧信道时序泄露）和 [`sb`](https://arm.jonpalmisc.com/latest_aarch64/sb.html)（推测执行屏障）；而在计数器读取上，ARM64 用 EL1 控制寄存器 **`CNTKCTL_EL1`** 里的两位 `EL0PCTEN`（物理计数器）和 `EL0VCTEN`（虚拟计数器）分别开关用户态访问权限，许多 Linux/Android 内核出于虚拟化隔离只放开 `EL0VCTEN`（允许 [`CNTVCT_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntvct_el0.html)）而关闭 `EL0PCTEN`（导致直接读 [`CNTPCT_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntpct_el0.html) 陷入 `SIGILL`），且为了防止乱序执行引擎把 `mrs cntvct_el0` 提前推测到被测代码块前面，精确计时前必须先插一条 **`ISB`** 同步流水线。

---

### 1.5 硬件时钟频率陷阱与异构大小核拓扑

刚才在 1.4 节末尾提到虚拟计数器 [`CNTVCT_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntvct_el0.html)。顺着它继续往下看，CPU 硬件层还有两个平时不太起眼、但直接决定系统会不会莫名超时或卡顿的物理事实：硬件时钟频率与时间域差异，以及异构多核拓扑。

`CNTVCT_EL0` 给的是虚拟计数值，[`CNTFRQ_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntfrq_el0.html) 报的是计数频率，跟处理器现在跑几 GHz 无关。下面采用 iDroid 为 guest 模拟的 24 MHz 举例。[`mach_timebase_info`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_time.h) 里分子、分母的意义从单位换算就能看出来。

$$\text{ns} = \text{ticks} \times \frac{10^9}{24 \times 10^6} = \text{ticks} \times \frac{125}{3}$$

那怎么知道宿主每秒跳多少次？[counter.cpp 的注释](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/counter.cpp#L37-L55) 里记了一台 Exynos 2100 的情况。`CNTVCT_EL0` 稳定地按 26 MHz 往前走，`CNTFRQ_EL0` 却读出过 0，甚至两次读出的非零值都不一样。于是代码用 [`CLOCK_MONOTONIC_RAW`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html) 夹着读计数器，间隔约 20 ms 取两组样本。实测和上报的误差在 0.2% 以内就保留上报值，否则把估算值取到最近的 100 kHz，见 [采样和舍入分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/counter.cpp#L54-L73)。

为什么中间还要看 `CLOCK_BOOTTIME` 和 [`CLOCK_MONOTONIC`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html) 的差？前者算休眠时间，后者不算。`CLOCK_MONOTONIC_RAW` 也不算休眠，而且不受 NTP 的调频影响。假如手机在采样中间休眠了，硬件计数器却还在走，这一轮算出来的频率就偏高了。另一个容易混淆的地方是 [iDroid 对两个时间陷阱的处理](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/trap.cpp#L110-L118)。这个版本把 guest 当作没有睡眠，两边都返回 [`commpage::absolute_time()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L2048-L2056)。

手动把手机时间拨快一小时呢？[calendar::watch](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/calendar.cpp#L58-L79) 给 `CLOCK_REALTIME` 挂了一个几乎等不到它到期的绝对定时器。这里要等的是 [`TFD_TIMER_CANCEL_ON_SET`](https://man7.org/linux/man-pages/man2/timerfd_create.2.html) 让 `read` 报 `ECANCELED`。[读线程](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/calendar.cpp#L23-L48) 先发 `kChange`，再比较前后两次「墙上时间减去开机时长」的差。变化达到 100 ms，才多发一次 `kSet`。这样就能把单纯睡了一觉和用户拨了钟分开。

再算一笔很容易踩坑的溢出账：如果你在 64 位整型里直接算 `ticks * 10^9 / freq`，开机才运行多长时间就会溢出 `UINT64_MAX`（$\approx 1.8447 \times 10^{19}$）？在 24 MHz 下：

$$\frac{2^{64}}{24 \times 10^6 \times 10^9} \approx 768.6\text{ 秒} \approx \mathbf{12.8\text{ 分钟}}$$

不到 13 分钟，乘法就先溢出了。换成先除再乘，连不足一秒的零头都丢了。那每次都做一次宽整数除法？看看 [make_scale 和 scale_ticks](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/commpage.h#L18-L31)，宿主和 guest 的频率比可以提前算好，分成整数部分和 64 位小数部分。下面的 $\Delta t$ 表示宿主经过的 tick 数。

$$\text{mul\_int} = \left\lfloor \frac{f_{\text{ios}}}{f_{\text{host}}} \right\rfloor, \qquad \text{mul\_frac} = \left\lfloor \frac{(f_{\text{ios}} \bmod f_{\text{host}}) \cdot 2^{64}}{f_{\text{host}}} \right\rfloor$$

$$\text{ticks}_{\text{ios}} = \Delta t \cdot \text{mul\_int} + \left\lfloor \frac{\Delta t \cdot \text{mul\_frac}}{2^{64}} \right\rfloor$$


拿 19.2 MHz 换到 24 MHz 试一下，比例正好是 1.25。宿主过了 400 个 tick，整数部分给 400，小数部分再给 100。翻到 [entry.S 的计时分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L164-L181)，寄存器里的两个乘数分别从 [`g_fast_time_mul_frac`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L168-L176) 和 [`g_fast_time_mul_int`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/entry.S#L171-L179) 读出来。省去装载指令之后，算增量的就剩这两行。

```asm
umulh x16, x0, x15    // 此时 x15 是小数部分，取无符号乘积的高 64 位
// 此处省略了把 g_fast_time_mul_int 载入 x15 的两条指令
madd  x0, x0, x15, x16 // 重新装载后 x15 是整数部分，乘完再加上 x16
```

[UMULH](https://arm.jonpalmisc.com/latest_aarch64/umulh.html) 算出 100，[MADD](https://arm.jonpalmisc.com/latest_aarch64/madd.html) 得到 500。这 500 是增量。接下来的 `movz` 和 `movk` 拼出 `0x016e3600`，也就是 24000000。对照 [absolute_time()](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/commpage.cpp#L108-L114)，返回值还要加上这一秒的起始偏移。

至于 `mach_wait_until`，[wait_until](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/commpage.cpp#L116-L124) 先算出还要等多少个 tick，再交给 [ticks_to_ns_saturating](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/commpage.h#L10-L17)。这里用 `__uint128_t` 算纳秒，结果超过 `UINT64_MAX` 就停在上限，免得一个很远的截止时间绕回来，变成马上超时。

第二是 **异构多核（big.LITTLE）拓扑发现、调度优先级与 [`rseq`](https://docs.kernel.org/userspace-api/rseq.html) 缺席**。现代手机 SoC 同时装着超大核（Prime）、大核（P-Core）和低功耗小核（E-Core）。iOS 调度器不让应用操心底层数值，而是用 6 级语义化的 **QoS（Quality of Service）**——从 `USER_INTERACTIVE`（触摸动画）到 `BACKGROUND`——由 XNU 自动把 UI/冷启动主线程推上大核、把后台任务压在小核；同时 XNU 还会把当前逻辑 CPU 编号与集群编号编进 [`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html)（低 12 位为 [`cpu_id`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/arm64/sleh.c#L519-L527)、高位为 `cluster_id`，与 Commpage 的 [`_COMM_PAGE_CPU_TO_CLUSTER`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/commpage.cpp#L186-L194) 对应），让 `libmalloc` 零陷入按 CPU 分片分配无锁堆杂志（Magazine）。在 Linux 上，若想在用户态实时获知“当前跑在哪颗核上”，标准内核设施是 **Restartable Sequences（`rseq`）**——可 Android 的 App [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 过滤器禁止了 `rseq` 系统调用，因此只能退化为按在线核心拓扑给每个线程做静态逻辑核心/集群分配。

而在调度接口上，Linux 暴露给用户态的是 **[`nice`](https://man7.org/linux/man-pages/man2/nice.2.html) 值**（`-20` 到 `+19`）以及 **[`sched_setaffinity()`](https://man7.org/linux/man-pages/man2/sched_setaffinity.2.html)** 亲和性掩码。假设后台线程把 nice 从 0 调到 10，切回前台还能调回来吗？先看 [`RLIMIT_NICE`](https://man7.org/linux/man-pages/man2/getrlimit.2.html)。软限制是 40，按 `20 - 40` 算，下界就是 −20。要是只有 10，下界就成了 10。[iDroid 初始化 QoS 时](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/threads.cpp#L97-L118) 会读取当前值和软限制，发现调不回原值，就不用这条路。即便下界允许，[上调优先级](https://man7.org/linux/man-pages/man2/setpriority.2.html)也得看实际调用有没有成功。

至于集群拓扑发现与绑核，Linux 通过 **`/sys/devices/system/cpu/cpufreq/policyN/{cpuinfo_max_freq, scaling_max_freq, related_cpus}`**，结合 `/sys/devices/system/cpu/online` 和进程允许集合来识别[大小核](https://docs.kernel.org/6.12/scheduler/sched-capacity.html)：这里优先用静态标称的 **[`cpuinfo_max_freq`](https://docs.kernel.org/6.12/admin-guide/pm/cpufreq.html)**，各组都能读到就不混用 **`scaling_max_freq`** 划分大中小核（因为温控降频时超大核的实时上限可能反而低于中核，发生“频率倒挂”）。如果拿不到完整数据，[项目会统一回退到 scaling_max_freq](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/cpu_topo.h#L222-L236)。单核策略下线时读 `cpuinfo_max_freq` 会返回 **`-EBUSY`**；同时 `/proc/self/status` 里的 `Cpus_allowed_list` 只反映线程组长（`tid == pid`）而非全部子线程（需跨 `/proc/self/task/*` 取 `sched_getaffinity` 并集），绑核掩码还会随 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html)/[`clone`](https://man7.org/linux/man-pages/man2/clone.2.html) 继承并与 cgroup [`cpuset`](https://man7.org/linux/man-pages/man7/cpuset.7.html) 静默求交。此外，少数存在微架构怪癖的核心（如三星 Exynos 990 的自研 Mongoose-M5 大核，可通过 `/proc/cpuinfo` 的 MIDR 字段 `CPU implementer 0x53` / `CPU part 0x004` 识别），需要在启动时显式绑离；顺带一提，Linux 内核把线程名长度 `TASK_COMM_LEN` 限制为 16 字节（含 `\0` 实际截断为 **15 字节**），做性能剖析和线程追踪命名时必须留神。

---

## 第二章：虚拟内存、页表物理机制与 4 KiB / 16 KiB 分歧

CPU 已经能在 EL0/EL1 之间受控穿梭了，现在要正面解决导言里的第一条全局不变量——**内存隔离**，以及紧随其后的物理难题：手机只有 6 GB 或 8 GB 物理内存（RAM），却要同时运行几十个进程，每个进程都希望自己看到一整片从 `0` 开始、连续而独立的超大地址空间，并且互不干扰。

### 2.1 从虚拟地址到物理页帧：多级页表、PTE 比特与 TLB Shootdown

把物理内存和虚拟地址空间都切成固定大小的块——**页（Page）**，比如每页 $2^{12} = 4096$ 字节（4 KiB）。那么一个 48 位的虚拟地址，高 36 位就是**虚拟页号（VPN）**，低 12 位就是**页内偏移（Offset）**。硬件里的 **MMU（内存管理单元）** 每次访存时，把 VPN 翻译成对应的**物理页帧号（[PFN](https://docs.kernel.org/6.12/mm/page_tables.html)）**，拼上不变的 12 位偏移，就得到了真实的物理内存地址。

**现在做反事实推演：这张 `VPN → PFN` 的翻译表怎么存？**  
如果用最直觉的一维数组，每个表项（PTE）占 8 字节，那么仅仅一个进程就需要 $2^{36} \times 8\text{ B} = 512\text{ GiB}$ 内存来存页表——比整台手机的物理内存大 60 倍！

而观察真实进程就会发现，它的虚拟地址空间是**极度稀疏**的：低地址映射了几十 MB 代码和堆，中间隔着几十 GiB 的彻底空洞，高地址映射着动态库和栈。在数学上，压缩稀疏大数组最经典的结构就是**前缀树（Radix Tree）**：把 36 位 VPN 平均切成 4 段，每段 9 位（$2^9 = 512$ 项，每项 8 字节，正好装满一张 $512 \times 8\text{ B} = 4\text{ KiB}$ 的物理页！），构成一棵 4 级页表树：

```text
48-bit 虚拟地址 (4 KiB 页):
┌─────────┬─────────┬─────────┬─────────┬──────────────┐
│ L0 (9b) │ L1 (9b) │ L2 (9b) │ L3 (9b) │ Offset (12b) │
│   PGD   │   PUD   │   PMD   │   PTE   │  页内偏移     │
└────┬────┴────┬────┴────┬────┴────┬────┴──────────────┘
     │         │         │         │
  TTBR0_EL1 ──► 逐级查 4 次物理内存 ──► 到达 L3 页表项 PTE
```

凡是空洞区域，上一级表项直接填 `0`（无效），底下的整棵子树一个字节都不用分配！于是单个进程的页表内存从 512 GiB 骤降到几百 KiB。

走到树的最底层，那 8 个字节（64 位）的 **L3 页表项 PTE**，正是硬件执行内存隔离的终极判决书：

```text
ARM64 L3 页描述符示意（4 KiB、48 位输出地址，不含 LPA2）
 63   55 54  53  52  48 47                    12 11  10 9  8 7  6 5  4   2 1 0
┌───────┬───┬───┬──────┬────────────────────────┬───┬──┬────┬────┬──┬─────┬─┬─┐
│扩展等 │UXN│PXN│扩展等│    输出地址 [47:12]     │nG │AF│ SH │ AP │NS│Attr │1│V│
└───────┴───┴───┴──────┴────────────────────────┴───┴──┴────┴────┴──┴─────┴─┴─┘
```

`V` 为 0 表示这条硬件描述符无效，软件仍可能用它编码换出等状态。`AttrIndx` 选 [`MAIR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-mair_el1.html) 的一项，`SH` 给出共享属性，`AF` 反映访问状态。[`AP[7:6]`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/pgtable-hwdef.h#L160-L172) 要合起来读。以普通一级地址翻译、不考虑硬件管理脏位为例，`01` 表示 EL0 可读写，`11` 表示 EL0 只读。`PXN` 和 `UXN` 分别禁止特权态和用户态取指。高位还有 `DBM`、连续映射提示等字段，实际掩码见 [Linux 的页描述符定义](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/pgtable-hwdef.h#L156-L168)。

**但 4 级页表立刻引入了一个惨痛的性能代价**：每次执行普通的 [`ldr x0, [x1]`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html)，如果 MMU 都要先读 4 次物理内存走完页表树，那内存延迟直接放大 5 倍！

硬件给出的解法是在 MMU 旁边塞一块超高速全相联缓存——**[TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html)（Translation Lookaside Buffer）**，把最近翻译过的 `(ASID, VPN) → (PFN, AP, UXN, Attr)` 记在芯片里。之所以在每条缓存上贴一个进程标签 **ASID（Address Space ID）**，是为了让操作系统切换进程改写 [`TTBR0_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-ttbr0_el1.html) 时不必清空整个 TLB，等一会儿切回原进程还能继续命中。

可缓存一旦存在，就必然引出**一致性问题**：只要内核修改了当前进程某页的 PTE 权限（比如 [`mprotect`](https://man7.org/linux/man-pages/man2/mprotect.2.html) 取消写权限、[`munmap`](https://man7.org/linux/man-pages/man2/munmap.2.html) 卸载内存，或 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html) 把页改成只读），TLB 里残存的旧条目就成了危险的脏缓存！内核必须立刻执行 **[`tlbi`](https://arm.jonpalmisc.com/latest_aarch64/tlbi_sys.html)（TLB Invalidate）** 指令把旧条目作废；而且在多核手机上，同进程的另一个线程可能正跑在 Core 3 上且 Core 3 的私有 TLB 还握着旧的可写权限，因此必须用广播域指令 **`tlbi vaae1is`**（Inner Shareable 硬件广播，或核间中断 IPI）强制全核同步冲刷——这就是内核里昂贵的 **TLB Shootdown**。

---

### 2.2 4 KiB vs. 16 KiB 页面尺寸：一道极易被忽略的深层裂谷

把页表树看透之后，我们立刻就能理解为什么苹果和谷歌在“一页到底多大”这件事上分道扬镳：
- 绝大多数存量 **Android ARM64 设备** 的 Linux 内核采用 **4 KiB 页（`0x1000`）**（直到 Android 15+ 才开始在新设备上逐步推广 [16 KiB 页](https://developer.android.com/guide/practices/page-sizes)）；
- 而 **iOS（Apple Silicon / XNU）** 早在多年前就全面统一为 **16 KiB 页（`0x4000`）**。

从上面的页表算术能一眼看出苹果选 16 KiB 的收益：每页面积变大 4 倍，同一份内存所需的 [PTE](https://docs.kernel.org/6.12/mm/page_tables.html) 数量减少 4 倍，有限容量的 [TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html) 覆盖的内存范围直接扩大 4 倍（TLB 缺失大幅下降）。更妙的是页表级数：16 KiB 页的低 14 位是页内偏移，每张 16 KiB 页表能放 $16\text{ KiB} / 8\text{ B} = 2048$ 项（11 位索引），因此 **3 级页表就能覆盖 $11 + 11 + 11 + 14 = 47$ 位虚拟地址空间（128 TiB）**——对远小于 128 TiB 的 iOS 用户态来说，直接比 4 KiB 页少查一次物理内存！（若要跑满完整 48 位虚拟地址，ARM64 的 16 KiB 页配置才会启用第 4 级 L0 页表，其中 L0 仅用 1 位索引共 2 项。）

**问题来了：当一个按 16 KiB 页编译和编写的 iOS 程序，运行在 4 KiB 页的 Android Linux 内核上时，会撞出哪些隐蔽而致命的边界裂谷？**

第一处差异看 [`mprotect`](https://man7.org/linux/man-pages/man2/mprotect.2.html)。在一块已经映射、起点按 16 KiB 对齐的内存里，往后挪 4 KiB 再改保护，4 KiB 页的 Linux 可以接受这个地址。但在 [iDroid 的 mprotect_range](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.h#L70-L79) 里，地址低 14 位得全是 0，长度则向上取整。[BSD 分派](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd.cpp#L5410-L5421)先用 guest 的规则检查一遍，才把算好的长度交给宿主。

第二处差异在文件末尾。一个 5 KiB 的文件，从偏移 0 开始用 [`MAP_PRIVATE`](https://man7.org/linux/man-pages/man2/mmap.2.html) 映射 16 KiB，读第 6 KiB 和读第 9 KiB 有什么区别？在 16 KiB 页的 guest 看来，两处都在文件最后一页的补零区。换成 4 KiB 页，前者还跟文件数据挤在一页，后者已经越过了文件覆盖的最后一页。

```text
一个 5 KiB 文件在 16 KiB Guest 页 vs 4 KiB Linux 宿主机页的逐字节冲突图:
0 KiB          4 KiB   5 KiB      8 KiB          12 KiB         16 KiB
├──────────────┼───────┼──────────┼──────────────┼──────────────┤
│  4K 页 0     │ 4K页1 │ 4K页1尾  │   4K 页 2    │   4K 页 3    │
│  [文件数据]  │ [文件]│ [Linux   │ ★ 超出 EOF!  │ ★ 超出 EOF!  │
│              │       │  填零]   │ Linux发SIGBUS│ Linux发SIGBUS│
└──────────────┴───────┴──────────┴──────────────┴──────────────┘
                                  ◄── 必须用 MAP_PRIVATE|MAP_ANONYMOUS|MAP_FIXED 匿名零页覆盖 ──►
```

直接照搬宿主的 [mmap 语义](https://man7.org/linux/man-pages/man2/mmap.2.html)，读第 9 KiB 就可能收到 [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)。看看 [private_file_tail](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.h#L89-L102)，它用的是从映射偏移开始算的剩余文件长度。这里把 5 KiB 分别向上取整到 8 KiB 和 16 KiB，[映射代码](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd.cpp#L1743-L1803)只给中间这 8 KiB 补匿名零页。为什么不把映射剩下的地方一起补完？如果映射长度是 32 KiB，读第二个 guest 页本来就该报错。

把 `private_file_tail` 里的边界计算改写成一个小函数，拿文件偏移不为 0 的例子再试一次。这里固定宿主页为 4 KiB，guest 页为 16 KiB，`length` 是按 guest 页取整后的映射长度。

```python
def zero_tail(file_size, offset, length):
    remaining = file_size - offset
    if remaining <= 0:
        return None
    lo = (remaining + 4095) & ~4095
    hi = min((remaining + 16383) & ~16383, length)
    return (lo, hi) if lo < hi else None

KiB = 1024
assert zero_tail(21 * KiB, 16 * KiB, 32 * KiB) == (8192, 16384)
assert zero_tail(29 * KiB, 16 * KiB, 32 * KiB) is None
```

第一行断言里，文件有 21 KiB，跳过前 16 KiB 又回到了图里的 5 KiB。第二行只把文件加长了 8 KiB，怎么连补零都不用做了？剩下的 13 KiB 已经碰到了第 4 个宿主页，最后那 3 KiB 由 Linux 自己补齐。函数返回的两个偏移都从映射起点算。

第三个裂谷是 **iOS 对虚拟地址空间几何布局的刚性假设**。真实 iOS 进程绝不是把内存随便塞进哪里都行，而且必须与宿主机自身代码段（Linux ELF/堆/动态库，位于高位地址）**完全不相交**（否则第 4 章的 5 指令 [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 按 PC 区间拦截就会失效）：

```text
iOS Guest 与 Android Linux Host 在同一 64-bit 虚拟地址空间中的几何划分:
0x0000_0000_0000  ┌────────────────────────────────────────────────────────┐
                  │ __PAGEZERO (0 .. 4 GiB): guest 留空，捕获 32 位截断 │
0x0001_0000_0000  ├════════════════════════════════════════════════════════┤ ◄── kGuestLo (4 GiB)
                  │ 默认映射区 (主可执行文件、栈、常规 mmap)                │
0x0001_8000_0000  │   ├─ dyld_shared_cache 固定基址 (6 GiB 起, 数 GB)       │
0x0003_1000_0000  │   └─ kAllocHint (缓存之上默认分配提示点)                │
0x0004_0000_0000  ├────────────────────────────────────────────────────────┤
0x0005_0000_0000  │ CONFIG_MAP_RANGES 专用堆区 (10 GiB: malloc/IOSurface)   │
0x0007_8000_0000  ├────────────────────────────────────────────────────────┤
                  │ 大型连续保留区 (供 WebKit Gigacage: iOS 32 GiB / Mac 128 GiB)
0x000F_FFFF_4000  │   ├─ kCommpageRo (只读系统信息页)                       │
0x000F_FFFF_C000  │   └─ kCommpage   (只读时间/配置页)                      │
0x0018_0000_0000  ├════════════════════════════════════════════════════════┤ ◄── guest_hi() (iOS 默认 96 GiB)
                  │                   ··· 隔离空洞 ···                      │
0x0055_xxxx_xxxx  ├────────────────────────────────────────────────────────┤
0x007F_xxxx_xxxx  │ 宿主机空间: ikernel 自身代码/栈/Bionic + 固定基址 memfd  │
                  │ (PC 落在此处 -> seccomp 直接放行给真 Linux 内核!)        │
                  └────────────────────────────────────────────────────────┘
```

启动初期必须先把 `[kGuestLo, guest_hi())` 整段以 [`PROT_NONE`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/mman-common.h#L10-L18) 向 Linux 占坑锁死（[`vm::reserve_all()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.cpp#L253-L276)），防止宿主机自己的 [`malloc()`](https://man7.org/linux/man-pages/man3/malloc.3.html) 或动态库加载器误把宿主机内存分配进 guest 区间。

---

### 2.3 内核的高层账本（Linux VMA vs. XNU `vm_map`）与延迟分配

照着图算一下，iOS 从 4 GiB 留到 96 GiB，一共 92 GiB。macOS 的情况稍微麻烦些。看 [上界定义](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.h#L11-L33) 和 [reserve_all()](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.cpp#L247-L270)，先试 320 GiB，放不下依次退到 256、192 GiB。主区间留好了，还会单独试一下 `[1 GiB, 4 GiB)`。假如这一步成功，`reserved_lo()` 就是 1 GiB。至于眼下这个程序能往多低的地址映射，还得看它的 `__PAGEZERO`。这也是第四章的过滤器要看PC 的高低两部分的原因。

一台只有 8 GB 内存的手机怎么能答应这么大的请求？还有，光看页表项，也看不出来这段地址背后是哪个文件、从文件的哪里开始映射。内核把这些信息记在哪儿了？

这就引出了操作系统在软件层面维护的**虚拟地址空间账本**：

- 在 **Linux** 里，每个进程有一个 **[`mm_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L788-L800)**，内部挂着一棵按虚拟地址排序的区间树（早期红黑树，现代内核改用更适合缓存和无锁读的 Maple Tree），每个节点是一个 **[`vm_area_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L665-L677)（VMA）**，记录着一段连续同属性区间的起止地址 `[vm_start, vm_end)`、权限与共享标志 [`vm_flags`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L568-L576)、以及背后绑定的 `struct file*` 和文件页偏移 [`vm_pgoff`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L572-L580)。
- 在 **XNU** 里，每个 Mach Task 对应一个 **[`vm_map`](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/vm/vm.html)**，内部由一串 **`vm_map_entry`** 组成，每个 entry 指向一个可共享、可堆叠形成影子链（Shadow Object Chain）的 **`vm_object`**，由它对接物理页和外部 Pager。

有了这套软件账本，两套内核都顺理成章地采用了一条核心优化——**按需分页（Demand Paging）**。当程序调用 `mmap()` 申请 100 MiB 内存（甚至 WebKit 申请 32 GiB Gigacage）时，内核其实**一个字节的物理 RAM 都没分配，硬件页表里也全是空的（`V=0`）**，仅仅是在 VMA 树里记了一笔账就立刻返回成功！直到程序真正第一次读写其中某个地址，硬件 MMU 撞上 `V=0` 触发 Data Abort 陷入 EL1；内核查 VMA 账本确认“地址合法、确实记过账”，才临时分配 1 张物理页（文件页就从磁盘读进 Page Cache，匿名页就给一页清零物理页），填好 [PTE](https://docs.kernel.org/6.12/mm/page_tables.html)，再 [`eret`](https://arm.jonpalmisc.com/latest_aarch64/eret.html) 让失败的那条访存指令重跑一次。

---

### 2.4 写时复制（CoW）完整物理轨迹、共享内存与预取/回收

理解了 [PTE](https://docs.kernel.org/6.12/mm/page_tables.html) 权限位 `AP[7]`、[VMA](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L665-L677) 账本和 Data Abort，我们就能把现代操作系统最核心的内存复用机制——**写时复制（Copy-on-Write, CoW）**——的完整物理执行轨迹一丝不苟地走一遍。

为什么要有 CoW？假设父进程已经占了 200 MiB 内存，现在调用 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 创建一个子进程，而且子进程大概率下一毫秒就要调用 `exec` 把自己整个地址空间扔掉重装。如果 `fork()` 傻乎乎地把 200 MiB 物理内存全拷一遍，不仅白白消耗几十毫秒，还会瞬间撑爆手机 RAM。

借助硬件 PTE 的只读位 `AP[7]`，Linux 把物理拷贝推迟到了真正不得不拷的那一纳秒。

在 `fork()` 发生的瞬间，内核为子进程新建 [`mm_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L788-L800) 和页表，把父进程所有 VMA 复制一份；接着遍历父进程所有 [`MAP_PRIVATE`](https://man7.org/linux/man-pages/man2/mmap.2.html) 可写页的 PTE，**不分配任何新物理页**，而是让父子两边的 PTE 指向完全相同的物理页帧 `PFN`，把对应物理页的 `struct page->_refcount` 加 1，并把父子两边 PTE 的 **`AP[7]` 统统置为 `1`（只读）**，最后立刻对父进程执行 [`tlbi`](https://arm.jonpalmisc.com/latest_aarch64/tlbi_sys.html) 刷掉旧的可写 [TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html) 条目。做一次反事实检验就能明白为什么最后这步 `tlbi` 不能省：如果忘了刷父进程的 TLB，父进程紧接着写入该页时命中旧 TLB 不会触发故障，就会直接把子进程看到的数据改脏！

此后只要父子进程都只执行 [`ldr`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html)，MMU 查到 `V=1, AP[6]=1` 直接放行，两家零拷贝共享全部物理内存。直到某一方——比如子进程——执行 [`str x0, [x1]`](https://arm.jonpalmisc.com/latest_aarch64/str_imm_gen.html) 试图写入该页，MMU 发现 `V=1` 但 `AP[7]=1`（禁止写入），立刻中止该指令并触发同步异常 Data Abort。与 1.2 节的 [`svc`](https://arm.jonpalmisc.com/latest_aarch64/svc.html) 形成鲜明对照：硬件把**出错指令本身的地址 `PC`**（而非 `PC + 4`）锁进 [`ELR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-elr_el1.html)，把被写入的虚拟地址 `x1` 锁进 **[`FAR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-far_el1.html)**（Fault Address Register），并在 **[`ESR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-esr_el1.html)** 中填上 `EC = 0x24`（来自 EL0 的 Data Abort）与 `ISS.WnR = 1`（Write-not-Read，标明是写操作引发），随后跳进 [`VBAR_EL1 + 0x400`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-vbar_el1.html)。

在 Linux 6.12 的 [`do_mem_abort`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/mm/fault.c#L873-L881) 之后，沿 VMA 权限检查、[`handle_mm_fault`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/mm/fault.c#L606-L614) 找到 [`do_wp_page`](https://github.com/torvalds/linux/blob/v6.12/mm/memory.c#L3654-L3662)。拿普通匿名私有页来说，内核能确认该页可以独占复用时，就恢复写权限。否则可走 [`wp_page_copy`](https://github.com/torvalds/linux/blob/v6.12/mm/memory.c#L3330-L3338)，分配新页、复制内容，再替换这一进程的 PTE。`struct page` 的引用还可能来自页表之外，不能把这个判断简化成只读一次 refcount。恢复执行时，原来的 `str` 会重试。

和 `MAP_PRIVATE` 相对的，是 **[`MAP_SHARED`](https://man7.org/linux/man-pages/man2/mmap.2.html)**：任何写入绝不触发 CoW，直接改在共享的物理页上，对所有映射了同一对象的进程立即可见。特别地，多个进程以只读方式映射同一个磁盘文件（比如几 GB 的系统共享库代码段）时，所有进程的 PTE 同样指向 Page Cache 里同一份物理页帧——100 个进程只占 1 份物理 RAM。如果想在纯内存中创建一块不落盘、无路径、又能像文件一样通过 `fd` 或 `fork` 跨进程 `MAP_SHARED` 共享的内存，Linux 提供了 **[`memfd_create()`](https://man7.org/linux/man-pages/man2/memfd_create.2.html)**（还支持用 `F_SEAL_*` 封印防止大小被篡改）。

在真实移动系统里，围绕页表、磁盘页缓存与内存回收，还有三项直接决定冷启动速度、后台切回流畅度与峰值内存占用的底层机制必须讲透。

第一项是**预读**。冷启动要读共享库和 `Assets.car`，很自然会想到先把接下来要用的几段文件读进来。Darwin 给了 [F_RDADVISE 和 F_RDAHEAD](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fcntl.h#L294-L295)，还有 [F_SPECULATIVE_READ](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fcntl.h#L410-L413)。在 guest 里看到 [`fcntl`](https://man7.org/linux/man-pages/man2/fcntl.2.html) 成功返回，能证明磁盘已经开始读了吗？

翻到 [iDroid 的这几个 case](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd.cpp#L2268-L2317) 就明白了。普通文件走到 `F_RDADVISE` 或 `F_SPECULATIVE_READ` 时，先把 guest 指定的范围读出来，按文件尾和[单次 16 MiB 的上限](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/readahead.h#L28-L35)截短，再分块交给 [`posix_fadvise`](https://man7.org/linux/man-pages/man2/posix_fadvise.2.html)。把[范围检查和分块](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/readahead.h#L83-L112)合在一起看，大致是这样，假定偏移和长度已经检查过。

```cpp
auto left = std::min({length, fileSize - offset, uint64_t(16) << 20});
while (left) {
    auto n = std::min(left, uint64_t(1) << 20);
    posix_fadvise(fd, offset, n, POSIX_FADV_WILLNEED);
    offset += n;
    left -= n;
}
```

比如从 8 MiB 处往后读 20 MiB，文件总共才 11 MiB，就只会给出三段各 1 MiB 的建议。`F_RDAHEAD` 走另一条路，开关对应 `NORMAL` 和 `RANDOM`。这里连 `posix_fadvise` 的返回值都没往回传，所以 guest 拿到成功，仍然不知道有多少数据进了页缓存。Linux 自己的 [madvise_willneed](https://github.com/torvalds/linux/blob/v6.12/mm/madvise.c#L261-L316) 则分匿名页、shmem 和普通文件几条路走。读文件提前了多少、主线程少等了多久，得另外测。

第二项是**切回前台时的换入**。先拿同一个文件映射里的两页来想。一页从没写过，丢掉后再去文件里读就行。另一页已经因为写时复制变成了私有匿名页，后来又被换出。重新预读原文件，怎么可能把进程改过的那份内容读回来？

先看 [`/proc/self/smaps`](https://man7.org/linux/man-pages/man5/proc_pid_smaps.5.html) 的 `Swap`，再查 [`/proc/self/pagemap`](https://docs.kernel.org/6.12/admin-guide/mm/pagemap.html)。[Linux 导出给用户空间的格式](https://github.com/torvalds/linux/blob/v6.12/fs/proc/task_mmu.c#L1629-L1641)里，第 63 位表示 present，第 62 位表示 swapped。这两个位号不能拿去直接解释硬件 PTE。把相邻的目标页合并后可以试 [`madvise(MADV_POPULATE_READ)`](https://man7.org/linux/man-pages/man2/madvise.2.html)，[内核会按读访问填充页表](https://github.com/torvalds/linux/blob/v6.12/mm/madvise.c#L934-L979)。这一步可能阻塞，出错时也可能只完成了部分范围。

再看稀疏 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html)。两个进程映射了同一个文件，甲的页表里没有对应项，乙也许刚写过那一页。要找文件里有数据的范围，可以先跟 [shmem_file_llseek](https://github.com/torvalds/linux/blob/v6.12/mm/shmem.c#L3354-L3383) 看 [`SEEK_DATA`](https://man7.org/linux/man-pages/man2/lseek.2.html) 和 `SEEK_HOLE` 怎么走到 [mapping_seek_hole_data](https://github.com/torvalds/linux/blob/v6.12/mm/filemap.c#L3024-L3080)。然后用 [`mincore()`](https://man7.org/linux/man-pages/man2/mincore.2.html) 看哪些页现在驻留。

这里有个容易踩的坑。[mincore_page](https://github.com/torvalds/linux/blob/v6.12/mm/mincore.c#L52-L91) 还会看页缓存和交换缓存，两次查询之间也可能发生回收、换入或打洞。用这种方法能挑出值得预热的范围，没法给每一页开一张“此刻就在 swap 里”的证明。

再比如，两个进程都映射了同一份共享缓存，能把它们的 RSS 加起来算占用吗？看 [task_vm_info 的取数过程](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/mig.cpp#L479-L541) 和 [字段换算](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/statusmem.h#L54-L72)。能拿到分项时，iDroid 用 `RssAnon` 估算 `internal`，用 `RssFile` 估算 `external`，`phys_footprint` 取 `RssAnon + VmSwap`。如果内核没给匿名页分项，最后这一项退回 RSS。共享库的同一页可以出现在两份 RSS 里，直接相加会算重。

第三项是**XNU 的一等共享对象、Linux [`mremap`](https://man7.org/linux/man-pages/man2/mremap.2.html) 零拷贝别名、私有页在线转共享与延迟回收环**。XNU 支持通过 `mach_make_memory_entry_64` 把一段虚拟地址打包成一个 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 句柄传给别的进程，对方调用 [`mach_vm_map`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_vm.defs) 或 `mach_vm_remap` 即可建立共享映射（例如 [`libobjc`](https://developer.apple.com/documentation/objectivec) 为 Block 跳板创建可执行别名页，以及跨进程共享 [IOSurface](https://developer.apple.com/documentation/iosurface) 与 GPU 显存）。在 Linux 上，对一块 `MAP_SHARED` VMA 实现无须重新拿 fd 的零拷贝虚拟地址别名，依赖的是 Linux 专属扩展 **`mremap(src, /*old_size=*/0, len, MREMAP_MAYMOVE | MREMAP_FIXED, dst)`**——当 `old_size` 传 `0` 且源区域是 `MAP_SHARED` 时，内核不解除原映射，而是在 `dst` 建立一份指向同一批底层物理页的第二张页表视图。但如果原本那块内存是 `MAP_PRIVATE | MAP_ANONYMOUS`（普通堆页），现在突然要把它变成跨进程共享或别名映射怎么办？Linux 不支持直接给私密匿名页建别名，必须在不停进程的前提下完成“在线升格”：先把原区间 [`mprotect(PROT_READ)`](https://man7.org/linux/man-pages/man2/mprotect.2.html) 冻结写入（期间如有其他线程写入触发 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html)，在信号处理函数里靠 futex 短暂挂起等待升格完成），读 `/proc/self/pagemap` 只把已分配/已换出的实页拷进新建的 `memfd`（若是文件后备则先 `fallocate` 预占块防日后磁盘满触发 [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)），再用 `mmap(MAP_SHARED | MAP_FIXED)` 原子替换原虚拟区间，最后唤醒等待写者！

稀疏的 `memfd` 映射还有几个实用的操作。`madvise(MADV_DONTDUMP)` 可以让 core dump 跳过这段范围。对支持打洞的共享可写映射，`madvise(MADV_REMOVE)` 能释放背后的存储，再读时得到零，原有 VMA 还在。Linux 6.11 起还可以在 [`/proc/self/maps`](https://man7.org/linux/man-pages/man5/proc_pid_maps.5.html) 上用 [`PROCMAP_QUERY`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/fs.h#L402-L425) 查某个地址所在的 VMA，旧内核或策略不允许时再读文本。

假设两个进程把同一页分别映射到了 $VA_1$ 和 $VA_2$。在物理索引、物理标记（PIPT）的缓存里，两边访问的是同一物理地址。至于清理到一致性点（PoC）以后，GPU 什么时候能用这批数据，第五章还要接着看 [Vulkan 的内存依赖](https://docs.vulkan.org/spec/latest/chapters/synchronization.html)。

最后，在高频小对象释放场景里，如果内存分配器 `libmalloc` 每次归还几页空闲堆内存都立刻陷入内核执行 `madvise(MADV_FREE)`，系统调用和 [`vm_map`](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/vm/vm.html) 锁竞争开销会非常可观；如果干脆攥着不还，整机内存一紧张又会触发 Jetsam 强杀。现代 XNU 为此引入了 **`mach_vm_deferred_reclamation_buffer_*`**（包含 `allocate`、`flush`、`resize`、`query` 四个 [MIG](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs) 接口）：进程向内核申请一块用户态与内核态共享的环形缓冲区，平时 `libmalloc` 释放大块空闲内存时根本不陷入内核，只在环里用无锁原子操作登记 `(起始地址, 长度)`；只要系统物理内存还充裕，这些页随时可以低开销原地复用；一旦整机内存吃紧，内核回收线程直接扫过各进程的延迟回收环，在内核态一次性把环里登记的空闲区间批量收回，把“频繁小次陷入”消解成了“零陷入记账 + 按需批量回收”。

---

### 2.5 跨进程共享内存的指针失效与“固定基址继承”不变量

第二章的结尾，我们推导出一条将直接支撑起整个无特权用户态微内核的数学不变量。

普通情况下，如果进程 A 创建了一块 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) 并 `mmap(NULL, ..., MAP_SHARED)`，由于地址空间布局随机化（ASLR），Linux 把它映射到了 A 的 `0x7000_1000_0000`；进程 B 拿到同一个 `fd` 去 [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html)，Linux 把它映射到了 B 的 `0x7200_4000_0000`。后果很直接：进程 A 绝不能在这块共享内存里存任何绝对 C/C++ 指针（比如链表 `node->next`），因为 B 解引用同一个地址值会直接落进 B 自己风马牛不相及的内存区触发 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html)！传统共享内存只能通篇手写相对偏移量，繁琐且易错。

现在换一个前提：设想整套多进程系统由同一个初始祖先进程 $P_0$ 经由 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 派生形成一棵进程树 $\text{Tree}(P_0)$。如果 $P_0$ 在**第一次 `fork()` 之前**就先把这块 `memfd` arena 通过 `mmap(MAP_SHARED)` 映射到虚拟基址 $B_0$，并且后续所有子进程在模拟 `exec` 装载新 guest 程序时，**不调用 Linux 的 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 摧毁整个宿主机地址空间，而是在用户态保留宿主机映射与 arena、仅重置 guest 虚拟区间 `[4 GiB, 96 GiB)`**——

那么，因为 `fork()` 精确复制父进程的 [VMA](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L665-L677) 地址布局且对 [`MAP_SHARED`](https://man7.org/linux/man-pages/man2/mmap.2.html) 保持同一底层物理页，我们自动获得了一条稳定的**跨进程地址同构不变量**：

$$\forall P_i \in \text{Tree}(P_0),\quad \text{VA}_{P_i}(\text{arena}) \equiv B_0$$

这里能直接共享的，是指向这块 arena 内、生命周期仍然有效的对象的指针。另一个进程里同数值的栈地址、私有堆指针、文件描述符或指向私有分配器的 C++ 容器，并不会随之变成共享对象。

---

## 第三章：并发、弱内存序、跨进程锁与信号模型

有了跨进程共享同一基址的 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) 内存区之后，真正棘手的并发与容错问题马上就来了：几十个独立进程、上百个线程，此刻正同时跑在 8 颗物理 CPU 核心上读写同一片共享内存；而且随时可能有外部信号打断某个线程，或者某个进程正改数据结构改到一半突然遭到 [`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 强杀。

在这种高并发、随时可能被中断或强杀的环境里，怎么保证共享内存里的数据不被写坏？我们依然不背 API，从硅片物理现象一路推到操作系统同步原语。

### 3.1 多核硅片的“时间错觉”：ARM64 弱内存序与 Happens-Before

在单核单线程的世界里，你写下 `a = 1; b = 2;`，你默认“先写 `a` 再写 `b`”。哪怕编译器或 CPU 为了提速偷偷把两条指令换了顺序，只要单线程程序自己看不出区别（as-if 规则），就不会出事。可一旦把两段代码放到两颗真实的 ARM64 物理核心上并发执行，这个直觉会彻底失效。

先看一段最简单的双核“发布—订阅”代码（初始 `data = 0, ready = 0`）：

```text
Core 0 (发布者):              Core 1 (消费者):
  data = 42;                    while (ready == 0) {}
  ready = 1;                    assert(data == 42);  // 在无屏障的 ARM64 上真的会失败！
```
上面只画操作次序。若直接翻成 C++，先把两个位置都声明为原子量并用 [`memory_order_relaxed`](https://en.cppreference.com/w/cpp/atomic/memory_order.html) 表示这个测试。两个线程并发读写普通变量而没有同步会构成数据竞争，C++ 层面已经是未定义行为，不能再把输出归咎于某一颗 CPU。

哪怕编译器老老实实按源码顺序生成了 [`str data`](https://arm.jonpalmisc.com/latest_aarch64/str_imm_gen.html) 和 `str ready` 两条机器码，**`assert(data == 42)` 在 ARM64 芯片上依然会真实失败**。为什么？必须下钻到多核缓存一致性（MESI 协议）的硬件微架构：

为了不让高速 CPU 每次写内存都傻等慢速主存，每颗核心内部都挂着一块私有 L1 缓存和一条**写缓冲（Store Buffer）**。当 Core 0 执行 `str data = 42` 时，如果 `data` 所在的 64 字节缓存行此刻不在 Core 0 的 L1 里（或者处于只读的 Shared 状态），Core 0 必须先向互连总线发一条 `Read-For-Ownership (RFO)` 消息向其他核讨要独占修改权，这要白白等几十上百个时钟周期。CPU 绝不会干等——它顺手把 `data = 42` 丢进自己的 **Store Buffer** 就立刻继续执行下一条 `str ready = 1`！偏偏 `ready` 所在的缓存行此刻早已在 Core 0 的 L1 里处于独占 Modified 状态，于是 `ready = 1` **立刻生效并对总线广播出去**，被 Core 1 一眼看见；而 `data = 42` 此时还躺在 Core 0 的 Store Buffer 里没刷出去！

而且就算 Core 0 真的按顺序把两条写都刷进了共享缓存，反过来 Core 1 自己也会搞乱顺序：一方面 Core 1 收到总线的缓存行作废消息时，可能先塞进本地的**失效队列（Invalidation Queue）** 来不及处理，导致还从旧缓存行里读出 `data = 0`；另一方面 Core 1 的乱序执行引擎在 `while (ready == 0)` 的分支预测还没最终确认前，就已经提前推测执行了后面的 [`ldr data`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html) 读进了旧值 `0`！

也就是说，在[弱内存序](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)（Weakly Ordered）的 ARM64 芯片上，**“物理时间上的先后”根本不足以保证多核间观测到因果顺序**。要重建可证明的正确性，必须靠特殊的硬件内存序指令在两个核心之间建立数学意义上的**因果偏序关系（Happens-Before）**。

最基础的同步由 **`Release` 写（[`STLR`](https://arm.jonpalmisc.com/latest_aarch64/stlr.html)）** 与 **`Acquire` 读（[`LDAR`](https://arm.jonpalmisc.com/latest_aarch64/ldar.html) 或 ARMv8.3 [`LDAPR`](https://arm.jonpalmisc.com/latest_aarch64/ldapr.html)）** 配对构成。Core 0 用 `STLR`（Store-Release）写 `ready = 1` 时，硬件强制保证它之前的所有读写（`data = 42`）必须先刷出 Store Buffer 对全局可见，绝不允许越界滑到 `STLR` 后面；配对地，Core 1 用 `LDAR`/`LDAPR`（Load-Acquire）读 `ready` 一旦读到 `1`，硬件强制保证它之后的所有读写（`ldr data`）绝不允许提前推测跑到它前面执行。两者一配对，就闭合出一条严格的因果链：`data = 42` $\xrightarrow{\text{po}}$ `ready.store(1, Release)` $\xrightarrow{\text{sw}}$ `ready.load(Acquire)==1` $\xrightarrow{\text{po}}$ [`read(data)==42`](https://man7.org/linux/man-pages/man2/read.2.html)。

**可光有 Release/Acquire 就足够了吗？做一个反例立刻打破幻想——经典的 Dekker 双向标志检查（Store-Load 重排）**。假设初始 `x = 0, y = 0`：

```text
Core 0:                              Core 1:
  x.store(1, memory_order_release);    y.store(1, memory_order_release);
  r1 = y.load(memory_order_acquire);   r2 = x.load(memory_order_acquire);
  // 问：有没有可能最后同时观测到 r1 == 0 && r2 == 0 ？
```

**答案是：仅用 Release 和 Acquire，真的可能出现 `r1 == 0 && r2 == 0`！** 因为 `Release` 只禁止**前面**的指令滑到它后面，不禁止**后面**的 `load` 滑到它前面；而 `Acquire` 只禁止**后面**的指令滑到它前面，不禁止它自己越过**前面**的 `store` 提前执行！于是 Core 0 的 `load(y)` 可以越过 `store(x)` 提前读到 `0`，Core 1 的 `load(x)` 也可以越过 `store(y)` 提前读到 `0`——两家都以为对方没进来，双双闯进临界区！

这就是 **`SeqCst`（Sequential Consistency，顺序一致性）** 存在的数学必要性：它额外要求全系统所有核心对全部 `SeqCst` 操作观测到同一个全局全序，强行封死“Store 后跟 Load”的重排。回想 1.4 节埋下的伏笔：**ARMv8 硬件架构明确规定，`STLR` 后面紧跟 `LDAR` 禁止重排**，这恰好天然满足 `SeqCst` 的 Store-Load 屏障语义——而这正是 ARMv8.3 为了给不需要 Store-Load 屏障的普通 `Acquire` 松绑、单独新增 `LDAPR`（允许 `STLR → LDAPR` 重排）的根本物理原因！

把上述五种 C++20 原子内存序与 ARM64 硬件原语的精确对应浓缩如下：

| C++20 内存序 | 数学偏序约束 | ARM64 对应硬件指令 | 典型用途 |
| --- | --- | --- | --- |
| **`Relaxed`** | 仅保证单变量不可撕裂及单变量修改全序，无跨变量约束 | 普通 `ldr` / `str` | 纯统计计数器、无依赖状态探测 |
| **`Release`** | 禁止**之前**任意读写越过它向后重排 | **`STLR`** | 发布共享对象、[`unlock()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.h#L38-L46) |
| **`Acquire`** | 禁止**之后**任意读写越过它向前重排 | **`LDAR`** / ARMv8.3 **`LDAPR`** | 读取就绪标志、`lock()` |
| **`AcqRel`** | 同时具备 Acquire 与 Release（用于读-改-写） | [`casal`](https://arm.jonpalmisc.com/latest_aarch64/cas.html) / [`ldaddal`](https://arm.jonpalmisc.com/latest_aarch64/ldadd.html) / [`swpal`](https://arm.jonpalmisc.com/latest_aarch64/swp.html) | 原子状态机跃迁 |
| **`SeqCst`** | 全系统单一全局全序（额外禁止 Store-Load 重排） | **`STLR` + `LDAR`**（禁用 `LDAPR`） | Dekker 双向标志检查、唤醒/休眠双检 |

看清这一层，互斥锁也就彻底去魅了：一把互斥锁的本质，无非是把“进入临界区（`Acquire`）”和“离开临界区（`Release`）”配对起来，保证上一任持锁者在临界区里对共享内存做的一切修改，经由 Happens-Before 偏序完整移交给下一任持锁者。

---

### 3.2 从自旋锁到 `futex`：怎么从数学上彻底消灭“丢失唤醒”？

知道需要 [`Acquire`](https://en.cppreference.com/w/cpp/atomic/memory_order.html)/`Release` 之后，试着亲手造一把真正能在多核手机上跑的互斥锁。

最朴素的想法是**纯自旋锁**：用 [`cas(state, 0 → 1)`](https://arm.jonpalmisc.com/latest_aarch64/cas.html) 抢锁，抢不到就在循环里死等。它立刻在两个场景下撞墙：第一，如果持锁线程刚进临界区就被内核时间片抢占挂起了，等锁的线程会在 CPU 上白转一整个时间片，把手机烧热耗光电；第二，如果低优先级线程持锁，高优先级线程死旋占满核心不放，甚至直接酿成优先级反转活锁。

那干脆走另一端，**每次加锁解锁都调系统调用让内核排队**行不行？也不行——真实程序里 95% 以上的锁在加锁瞬间根本没有竞争，为了无竞争路径白付两次 EL0↔EL1 切换代价，性能当场腰斩。

把两条路的优点拼在一起，就必然推导出 Linux 的 **[`futex`](https://man7.org/linux/man-pages/man7/futex.7.html)（Fast Userspace Mutex）两阶段协议**：
- **无竞争快路径（纯 EL0，零系统调用）**：锁本身只是内存里一个 4 字节对齐的普通 32 位原子整数 `word`。没人抢时，加锁是一条用户态 `CAS(0 → 1)`，解锁是一条 [`exchange(1 → 0)`](https://en.cppreference.com/w/cpp/atomic/atomic.html)，连内核的边都碰不到；
- **有竞争慢路径（借内核排队睡觉）**：只有抢锁失败、或者条件未满足需要等待时，线程才调 `syscall(SYS_futex, &word, FUTEX_WAIT, expected, timeout)` 拜托 Linux 内核把自己挂进等待队列休眠；解锁者或生产者写完数据后，调 [`FUTEX_WAKE`](https://man7.org/linux/man-pages/man2/FUTEX_WAKE.2const.html) 把睡着的人叫醒。

**可就在把线程送进内核睡觉的这一步，藏着并发编程里最经典的竞态——丢失唤醒（Lost Wakeup）！**  
想象一个跨进程消息队列：消费者先检查队列版本号 `seq == 10`（确认队列为空），于是决定调用 `sleep()` 去睡觉；就在消费者“查完 `seq == 10`”之后、“真正进内核挂上等待队列”之前的 10 纳秒间隙里，另一颗核上的生产者往队列塞了新消息，把 `seq` 改成 `11`，并调用 `wake()` 唤醒等待者——此时消费者还没进等待队列，`wake()` 扑了个空；下一纳秒消费者一头扎进 `sleep()`，**从此永远睡死过去，再也没人叫醒它！**

怎么彻底根除这个 10 纳秒的竞态窗口？答案藏在 [`FUTEX_WAIT(&seq, expected)`](https://man7.org/linux/man-pages/man2/FUTEX_WAIT.2const.html) 多出来的那个参数 `expected` 里。Linux 内核为全系统的 `futex` 维护了一张全局哈希表，每个桶配了一把内核自旋锁 `hb->lock`。把消费者和生产者的并发轨迹并排画出来，你立刻就能做一个穷尽式的两分支证明：

```text
消费者 (Waiter):                              生产者 (Waker):
  1. 读 seq == 10 (队列空)                      A. 写入消息到共享队列
  2. syscall(FUTEX_WAIT, &seq, 10)              B. seq.store(11, Release)
     ├─ [进入内核] lock(hb->lock)               C. syscall(FUTEX_WAKE, &seq, 1)
     ├─ 在桶锁内重读 *(&seq) 对比 10                ├─ [进入内核] lock(hb->lock)
     ├─ 若 != 10: unlock, 立即返 -EAGAIN            ├─ 遍历该桶等待队列唤醒消费者
     └─ 若 == 10: 将自己入队, unlock, 休眠          └─ unlock(hb->lock)
```

因为两个内核操作抢的是**同一把自旋锁 `hb->lock`**，它们之间存在严格全序，全局只可能发生两种情况：
- **分支一：消费者先拿到 `hb->lock`**。消费者把自己放进等待队列后释放 `hb->lock`；紧接着生产者拿到 `hb->lock` 遍历队列，**必然**能看见消费者并把它唤醒，不可能丢失。
- **分支二：生产者先拿到 `hb->lock`**。因为生产者在进入步骤 C 前已经以 `Release` 语义写下了 `seq = 11`，当消费者随后拿到 `hb->lock` 时，`hb->lock` 自身的 Release→Acquire 同步保证消费者在桶锁内重读 `*(&seq)` **必然**看到 `11 != 10`！于是内核拒绝让消费者睡眠，直接返回 `-EAGAIN`，把消费者赶回用户态重新检查队列。

两种情况穷尽了全部宇宙可能，Lost Wakeup 被从逻辑上彻底清零。

顺带必须扣死一个跨进程细节：`futex` 有 **`FUTEX_WAIT_PRIVATE`** 和不带 `PRIVATE` 的**共享 `FUTEX_WAIT`** 两种模式。`PRIVATE` 告诉内核“所有等待者都在同一个进程里”，内核直接拿 `(mm_struct*, 虚拟地址)` 算哈希桶，省一次查表；但**凡是放在跨进程 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) 共享内存里的锁和条件变量，绝对禁止加 `PRIVATE`**！只有不带 `PRIVATE` 的共享 futex，Linux 内核才会把不同进程的虚拟地址翻译成统一的底层对象键 `(inode/共享对象, 页内偏移)`，确保进程 A 和进程 B 落进同一个哈希桶里互相唤醒。

---

### 3.3 跨进程锁的两个棘手问题：持锁进程遭 `SIGKILL` 与多线程 `fork` 死锁

把共享 [`futex`](https://man7.org/linux/man-pages/man7/futex.7.html) 放进几十个独立进程共用的 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) arena 里，立刻就会碰上两个**单进程编程里根本遇不到、但在跨进程用户态微内核里天天发生**的棘手问题。

#### 问题一：持锁进程在临界区里突然被 `SIGKILL` 杀死了怎么办？

在单进程程序里，如果某个线程持锁时进程被杀了，所有线程一起退出，锁也就跟着消失了。但在 50 个进程共享一块微内核 arena 的系统里，假设进程 A 的某个线程刚拿了全局 IPC 锁 `ipc_lock` 准备改端口表，就在这一微秒，进程 A 被 [`launchd`](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) 发了无法捕获的 **[`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html)** 强杀！进程 A 退出了，剩下 49 个进程全都活着，可共享内存里的 `ipc_lock` 永远停在了“已被锁定”状态——**整台 iOS 系统瞬间全局死锁！**

Linux 官方其实早就想到了这个问题，提供了一个机制叫 **[Robust Futex](https://docs.kernel.org/6.12/locking/robust-futexes.html)（[`set_robust_list`](https://man7.org/linux/man-pages/man2/set_robust_list.2.html)）**：每个线程在用户态维护一条当前持有的锁链表，通过 `set_robust_list()` 把链表头登记给内核；万一该线程突然被杀，Linux 内核在 `do_exit()` 清理它时，会自动扫描链表把所有它持有的锁标上 [`FUTEX_OWNER_DIED`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/futex.h#L159-L167) 并唤醒下一个等待者接管修复。

iDroid 在 [共享锁的实现说明](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.h#L23-L51) 里记下了它遇到的 Android 限制，应用过滤器拒绝 `set_robust_list`。这是这个项目不能依赖该接口的原因。换内核、ABI 或应用策略时，得重新查对应的 syscall 列表和拒绝动作。

拿个例子。线程 5000 拿了锁，等我醒来，`/proc/5000` 还在。这能证明拿锁的线程还活着吗？Linux 可能已经把这个号分给别人了。

对照 [锁字的声明](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.h#L30-L43) 和 [几个掩码](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L74-L90)，现在 `s_` 有 64 位。低 30 位存 TID，往上两位记状态，高 32 位存[线程读取自己 TID 时的开机时刻](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L118-L132)，单位是 10 ms。它和线程出生的时刻可以差很远。

```text
63                  32 31       30         29             0
+---------------------+--------+----------+----------------+
| t_seen              | WAITERS| StopOwed | owner TID      |
+---------------------+--------+----------+----------------+
```

在小端 ARM64 上，[futex_word](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L211-L218) 取起始地址上的低 32 位给 [`FUTEX_WAIT`](https://man7.org/linux/man-pages/man2/FUTEX_WAIT.2const.html)。等到超时，[thread_alive](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L225-L251) 再读 [`stat` 的第 22 项](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)。假设锁里记着 1200，现在这个 5000 号线程到 1400 才出生，那它肯定不是拿锁的那位。反过来，两个时间落在同一刻度里，靠这一步就分不出来。

把[超时分支](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L460-L483)里的日志省掉看，最后接管要比较整个 64 位的锁字。

```cpp
bool stopped = false;
if (!thread_alive(v & kTid, v >> 32, &stopped)) {
    if (s_.compare_exchange_strong(v, self | kWaiters,
                                   std::memory_order_acquire))
        return;
} else if (stopped) {
    continue_owner(s_, v & kTid);
}
```

我查 `/proc` 的工夫，如果 6000 已经接管，CAS 就会失败。还有一种情况，5000 还活着，状态却是 `T`，整个进程被停住了。这时抢走锁，等它恢复就有两个人在改同一份数据。[continue_owner](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L374-L418) 会尝试让原进程继续跑，记下 `kStopOwed`，等它[退出临界区](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L485-L517)再处理欠下的停止。至于原持有者确实已经死了，接管锁也不会自动修好它写了一半的数据。

另一个问题是 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 后的 TID 缓存。子进程继承了调用线程的 `thread_local` 数据，自己的 TID 却变了。看 [cached_tid](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L106-L177) 和 [协调页的初始化](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L665-L692)，项目在私有页上尝试 [`MADV_WIPEONFORK`](https://man7.org/linux/man-pages/man2/madvise.2.html)，让子进程能察觉继承来的状态需要重建。这个属性不加在各进程共享的锁页上。

锁忙时要不要立刻睡？看 [自旋和等待](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L422-L471)，本次加锁先给约 4 微秒的短自旋机会，再设等待位，用 100 毫秒的超时做共享 futex 等待。超时是为了回头查持有者，和短自旋用的时间不是一个量级。

#### 问题二：多线程进程里调用 `fork()` 或 `_exit()` 导致的隐形死锁与“唤醒接力”竞态

这是 POSIX 世界里最容易踩的架构坑。假设进程 P 里有 10 个线程 $T_1 \dots T_{10}$ 正在并发运行，此刻 $T_1$ 调用了 `fork()`。POSIX 明确规定：**诞生出的子进程 C 里，只有调用 `fork()` 的那一个线程 $T_1$ 活了下来，其余 9 个兄弟线程 $T_2 \dots T_{10}$ 直接消失，连析构函数都不会跑！** 但子进程完整拷贝了那一瞬间的内存快照。

要分开看两种锁。私有堆锁的状态随地址空间一起复制，子进程里却没有原先负责解锁的兄弟线程。[`MAP_SHARED`](https://man7.org/linux/man-pages/man2/mmap.2.html) 上的 [`shm::Lock`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L422-L489) 仍由父子共同看见，父进程的线程能继续运行，也能解锁。这里真正危险的是整个持锁进程突然退出，临界区可能只做了一半。

[quiesce_others](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L519-L560) 处理主动退出时的进程内协调。`quiesce` 高位 [`kStopping`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L99-L107) 阻止新的外层临界区，低位记活跃数，[`t_lock_depth`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L456-L465) 区分嵌套。它给兄弟线程留的等待时间有上限（50 ms），当然也拦不住 `SIGKILL`。子进程重置协调状态另走 [`reset_after_fork()`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.h#L66-L76)。
- [try_enter_lock](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L172-L192) 先看嵌套深度。已经在临界区里的线程只增加自己的深度。第一次进来才给 `quiesce` 加 1，发现 `kStopping` 已置位、自己又不是发起退出的线程，就得撤销计数，准备停下来。
- [leave_outer_lock](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L196-L216) 在离开最外层时减掉这 1。若正在退出，减之前的活跃数不超过 2，就用 [`FUTEX_WAKE_PRIVATE`](https://man7.org/linux/man-pages/man2/FUTEX_WAKE.2const.html) 提醒等待方再查一次。因为发起退出的线程自己也可能占着一份计数。
- **还有个很容易漏的唤醒。** 线程 A 等另一个进程持有的锁时，[睡眠前暂时退出计数，醒来再加入](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L454-L471)。假如对方用 `FUTEX_WAKE` 只叫醒了 A，A 醒来却发现本进程要退出了，其他等锁的线程怎么办？回头看 [`try_enter_lock`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/shm.cpp#L172-L190) 的 `relay_word` 分支。它先在原来的共享锁上再叫醒一个等待者，才撤销自己的计数。这里要唤醒的可能是另一个进程，不能用上一条的私有唤醒。

最后，把视角从 Linux `futex` 切到 XNU 侧，就会发现 Darwin 并不直接把 `futex` 暴露给用户态，而是为不同同步抽象设计了两套专用内核原语——**[`ulock`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/sys_ulock.c#L495-L527)** 与 **[`psynch`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L453-L462)**。苹果轻量锁 `os_unfair_lock`、Swift 锁和 [`libdispatch`](https://developer.apple.com/documentation/dispatch) 底层走的是 **`ulock`（`ulock_wait` / `ulock_wait2` / `ulock_wake`）**：它把操作码与标志位打包传进内核，既支持 `UL_COMPARE_AND_WAIT` / `UL_COMPARE_AND_WAIT64` 这样的通用值比较等待，也支持带持有者线程 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 编码以驱动优先级继承的 `UL_UNFAIR_LOCK`，且带上 `ULF_NO_ERRNO` 标志时直接用返回值传回 [`-errno`](https://github.com/torvalds/linux/blob/v6.12/include/linux/err.h#L16-L28) 而跳过常规 BSD 的 [`PSTATE.C`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/ptrace.h#L50-L58) 报错约定。而传统的 `pthread_mutex`、`pthread_cond` 与 `pthread_rwlock` 底层走的是另一套更复杂的 **`psynch` 家族（`psynch_mutexwait`/`mutexdrop`、`psynch_cvwait`/`cvsignal`/`cvbroad`、`psynch_rw_rdlock`/`wrlock`/`unlock`）**：`libsystem_pthread` 在用户态锁结构体里维护三枚按步长 `PTHRW_INC = 0x100` 递增的 32 位序列字（`L` 锁字、`S` 同步字、`U` 解锁字，低 8 位塞满 `KBIT`/`MBIT`/`WBIT`/`EBIT` 状态位），释放锁的线程在发生竞争时调用 `psynch_mutexdrop` 由内核计算并交回下一个序列字完成原子交棒（handoff），条件变量则用 `prepost` 与 `overlap` 序列算术在唤醒先于等待发生时依然不丢信号。

在高频跨进程共享内存工程里，除了上面两套阻塞原语，还有五种无锁或低开销协作技巧反复出现：读多写极少且要求异步信号安全的元数据区采用 **Seqlock（偶/奇序列计数器）**，写者进出临界区各把序号加 1，读者先后两次检查序号为同一偶数即确认未撕裂；被多核高频原子改写的相邻变量必须按 **`alignas(64)`** 独占一条 L1 缓存行，消除无谓的 MESI 伪共享（False Sharing）弹跳；流式套接字监听对端半关闭或静默崩溃时靠 **`POLLRDHUP`** 无需先 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html) 即可立刻感知；跨进程显存撤销安全栅栏可以用一条匿名管道的读端经 [`SCM_RIGHTS`](https://man7.org/linux/man-pages/man7/unix.7.html) 交给对端，写端监听 `poll()`——只要对端关闭句柄或意外崩溃，内核自动触发 **`POLLERR`** 证明对端已彻底失去访问能力；需要单向保留消息边界时可用 Linux **[`pipe2(O_DIRECT)`](https://man7.org/linux/man-pages/man2/pipe2.2.html)** 数据报管道模式，而在共享 Unix 套接字上需要校验发送方真实 PID（防 `fork` 继承 fd 的子进程误写）时则开启 **`SO_PASSCRED`** 读取内核填充的 `SCM_CREDENTIALS`（`struct ucred`）。

---

### 3.4 POSIX 信号的物理投递帧、备用信号栈与隐藏陷阱

讲完同步锁，回到 1.2 节留下的另一半闭环：内核什么时候会强行打断一个正常运行的线程，把它拐进信号处理函数（比如 [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 触发的 [`SIGSYS`](https://man7.org/linux/man-pages/man7/signal.7.html)、非法指令 [`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html)、页故障 [`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html)/[`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)，或者子进程退出的 [`SIGCHLD`](https://man7.org/linux/man-pages/man7/signal.7.html)）？

沿着时间轴走完一次信号投递的完整物理过程：当线程从任意异常或中断准备执行 `ret_to_user` 返回 EL0 时，内核检查 `_TIF_SIGPENDING`，发现有未在当前线程 `sigmask` 里被屏蔽的待决信号，便调用 [`do_signal()`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L1394-L1402) → [`setup_rt_frame()`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L1306-L1318) 强行改道。

**内核面临的第一个问题是：把被中断线程的完整现场暂存在哪？**  
如果放在内核栈上，一旦用户态信号处理器里又触发了嵌套信号或者不按套路 `longjmp` 跳走，内核栈就会无限泄漏甚至溢出。所以 Unix 几十年来的标准设计，是**把完整现场压在用户态栈上**！内核在用户栈上按 16 字节对齐开辟一块约 4.5 KiB 的 **[`struct rt_sigframe`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L39-L51)**：

```text
低地址 (handler 入口 SP)
┌───────────────────────────────────────────────────────────┐
│ siginfo_t  (si_signo, si_code, si_addr / si_syscall ...)  │
├───────────────────────────────────────────────────────────┤
│ ucontext_t:                                               │
│   uc_flags / uc_link / uc_stack (原栈描述)                 │
│   uc_sigmask  ◄── 被中断前的信号掩码（rt_sigreturn会还原它!）│
│   uc_mcontext (mcontext_t):                               │
│     fault_address (来自 FAR_EL1)                          │
│     regs[0..30], sp (原 SP_EL0), pc (原 ELR_EL1), pstate   │
│     __reserved[4096]:  可扩展记录链表（按 _aarch64_ctx 头） │
│       ├─ {magic=FPSIMD_MAGIC, size=528} -> fpsr,fpcr,v0..31│
│       ├─ {magic=ESR_MAGIC,    size=16}  -> 原始 ESR_EL1    │
│       └─ {magic=0,            size=0}   -> 结束哨兵        │
└───────────────────────────────────────────────────────────┘
高地址
```

注意这里和 1.2 节普通系统调用的一个重要区别：普通系统调用懒得保存 [`q0–q31`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L886-L898)，但一旦进入信号投递，内核**必须**把整整 512 字节的 [`fpsimd_context`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/sigcontext.h#L75-L87) 写进 `rt_sigframe`——因为信号处理函数本身是普通 C 代码，可能随时使用 NEON 指令。

**紧接着第二个问题：既然把现场压在了用户栈上，万一这个信号本身就是因为“用户栈溢出撞上了 Guard Page”而触发的 `SIGSEGV`，或者当前跑着的是异构 guest 栈（比如 iOS 线程极小的栈，压进 4.5 KiB Linux 信号帧直接踩爆）怎么办？**  
如果不另辟蹊径，内核往已经不可写的 [`SP`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L828-L881) 上压 `rt_sigframe` 时会再次缺页，内核别无选择只能当场强杀进程！这就是为什么 POSIX 必须提供**备用信号栈（[`sigaltstack`](https://man7.org/linux/man-pages/man2/sigaltstack.2.html) + [`SA_ONSTACK`](https://man7.org/linux/man-pages/man2/sigaction.2.html)）**：为每个线程提前分配一块独立的栈内存登记给内核，只要信号到来时当前不在备用栈上，内核自动把 `SP` 切到备用栈顶来构造 `rt_sigframe`。更巧妙的是，如果把每条线程的备用信号栈整块对齐分配在 **256 KiB（`0x40000`）边界**、把 [`ThreadHost`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.h#L30-L55) 元数据块压在最底端（并在其上留出安全间隔后再把栈体登记给 [`ss_sp`](https://github.com/torvalds/linux/blob/v6.12/kernel/signal.c#L4260-L4268)），那么信号汇编入口在连宿主机 [`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html) 和 [`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869) 都还没来得及恢复的那一纳秒，仅凭两条位掩码指令 **`sp & ~(0x40000 - 1)`** 就能瞬间算出 `ThreadHost*`，实现两个世界栈空间的彻底物理隔离。

**第三个问题：信号处理函数作为普通 C 函数跑完执行 [`ret`](https://arm.jonpalmisc.com/latest_aarch64/ret.html) 时，怎么回到最初被中断的地方？**\
内核在改写 [`pt_regs`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/asm/ptrace.h#L150-L181) 把 `PC` 指向你的 `sa_sigaction`、把 `x0/x1/x2` 填成 `(sig, &siginfo, &ucontext)` 的同时，偷偷把返回地址寄存器 **`x30 (LR)`** 改指向了内核映射到每个进程里的一页只读代码 **vDSO** 中的 **`__kernel_rt_sigreturn`** 跳板！你的 handler 一执行 `ret`，CPU 自动跳进跳板执行两条指令：[`mov x8, #139 (__NR_rt_sigreturn); svc #0`](https://arm.jonpalmisc.com/latest_aarch64/mov_orr_log_imm.html)！重新进 EL1 后，内核的 `sys_rt_sigreturn()` 把用户栈上 `ucontext_t` 里保存的全部寄存器（**包括 handler 刚刚可能故意修改过的 `regs[0]`、`pc`、`pstate`！**）以及 [`uc_sigmask`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L915-L923) 原封不动读回内核，再 [`eret`](https://arm.jonpalmisc.com/latest_aarch64/eret.html) 恢复执行。

把这条信号投递与返回的完整物理回路看通之后，五条在跨系统工程中直接决定正确性的推论会立刻浮出水面。

第一是**用户态拦截系统调用与无硬件单步软件断点（[`BRK #imm16`](https://arm.jonpalmisc.com/latest_aarch64/brk.html)）的闭环原理**：当 `seccomp` 拦截 guest 的 [`svc #0x80`](https://arm.jonpalmisc.com/latest_aarch64/svc.html) 发送 `SIGSYS` 时，`ucontext` 里的 `pc` 已经指向 `svc + 4`。拦截器在 handler 里按 [`x16`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L852-L855) 模拟完 XNU 调用，直接改写 `ucontext->uc_mcontext.regs[0]` 和 `pstate` 的 bit 29，然后 `ret`——[`rt_sigreturn`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L962-L974) 就会把改写好的寄存器现场无缝交回 guest。同样的机制也支撑起用户态无特权动态探针：把 guest 某条指令原地替换成 ARM64 断点指令 **`BRK #imm16`**（编码 `0xD4200000 | (imm16 << 5)`）并刷 I-Cache；触发 `SIGTRAP` 后记录现场、把原指令填回并（对非分支指令）在 `pc + 4` 埋下第二枚重装断点，无需内核硬件单步寄存器 [`MDSCR_EL1.SS`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-mdscr_el1.html) 就能连续多次捕获热点函数调用。

第二是 **`SIGSEGV` 与 `SIGBUS` 在内存保护故障上的双内核分歧（及 Android 4.19 推测缺页怪癖）**：访问根本未映射的非法虚拟地址时，Linux 和 XNU 都会投递 `SIGSEGV`；可一旦访问的是**已经映射分配、但权限不允许的页面**（例如往 [`PROT_READ`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/mman-common.h#L10-L18) 只读页写数据，或触碰已分配的 [`PROT_NONE`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/mman-common.h#L10-L18) 保护页），Linux 投递 **`SIGSEGV`（[`si_code = SEGV_ACCERR`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L1505-L1513)）**，而 XNU 因为 Mach 底层返回 [`KERN_PROTECTION_FAILURE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/kern_return.h#L72-L85)，投递的却是 **`SIGBUS`（`si_code = BUS_ADRERR`）**！虚拟机 JIT、垃圾回收写屏障和崩溃收集器会严格区分这两种信号，翻译层必须按 guest 页表账本精准重映射。此外，在启用 **`CONFIG_SPECULATIVE_PAGE_FAULT`** 的 Android 4.19 内核上，多线程并发触发写保护故障时，Linux 甚至会把本该是 [`SEGV_ACCERR`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/siginfo.h#L227-L235) 的错误偶发错报成 **[`SEGV_MAPERR`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/asm-generic/siginfo.h#L227-L235)**，因此写时复制与权限故障处理绝不能单凭 `si_code == SEGV_ACCERR` 做判断，必须核查自己维护的虚拟地址分配账本。

只知道出错的地址，能分出是读坏了还是写坏了吗？翻回上面那张信号帧的图。[find_esr](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L436-L448) 在 `__reserved` 里按每条记录的长度往后走，找到 `ESR_MAGIC` 才取出异常综合寄存器的值。[组装 guest 信号帧](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L519-L528)时，出错地址填进 `far`，异常原因填进 `esr`。对有相应信息的数据访问异常，读写方向可以看 [`ESR_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-esr_el1.html) 里的 `WnR`。如果整条记录都没找到，函数也返回 0，别据此断定那一定是一次读。

第三是 **`rt_sigreturn` 静默覆盖 `sigmask` 的隐蔽陷阱**：因为 `sys_rt_sigreturn()` 返回时会无条件拿 `uc->uc_sigmask` 覆盖当前线程的内核信号掩码，所以如果 guest 在 `SIGSYS` 里调用了 [`sigprocmask()`](https://man7.org/linux/man-pages/man2/sigprocmask.2.html) 修改屏蔽字，哪怕你在 handler 里调用了 Linux [`rt_sigprocmask()`](https://github.com/torvalds/linux/blob/v6.12/kernel/signal.c#L3201-L3209)，**只要忘了把新掩码同步写进 `uc->uc_sigmask`，退出 handler 那一刹那修改就会被 `rt_sigreturn` 抹得一干二净**。

第四是 **[`EINTR`](https://man7.org/linux/man-pages/man3/errno.3.html) 重启与 `SIGCHLD` 自动回收（Auto-reap）的饥饿问题**：当线程正阻塞在 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html)/`accept()`/`wait4()` 等慢速调用里收到信号时，Linux 会提前打断返回 `-EINTR`，是否自动重启取决于 `SA_RESTART`（且像 `mach_wait_until` 这类定时等待在 XNU 规定绝不重启、必须返回 `KERN_ABORTED`）。而子进程退出后会变成僵尸（Zombie）等待父进程 `wait4` 收尸；若父进程把 `SIGCHLD` 设为 `SIG_IGN` 或 `SA_NOCLDWAIT`，POSIX 要求内核自动回收子进程。这就意味着，任何绕过完整信号路径的用户态超快路径（如 1.2 节的 [`mach_absolute_time`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_time.h)），在返回前都必须检查是否有待投递信号、线程挂起或自动回收标志，否则一个死循环读时钟的线程会让信号投递和子进程回收一直得不到执行。

第五是 **“先屏蔽、再同步摘取”的阻塞信号队列模式（[`sigpending`](https://man7.org/linux/man-pages/man2/sigpending.2.html) 与 [`sigwait`](https://man7.org/linux/man-pages/man3/sigwait.3.html) / `__sigwait`）**。为什么多线程代码不喜欢异步信号处理函数？因为在异步回调里几乎什么锁都不能拿、连 [`malloc`](https://man7.org/linux/man-pages/man3/malloc.3.html) 都不是异步信号安全的（Async-Signal-Safe）。POSIX 提供的标准解法是：在所有工作线程里用 `sigprocmask` 把要监听的信号集全部屏蔽，于是这些信号到达时不会打断任何线程，而是乖乖停留在内核的待决信号队列里（分**线程私有待决集**与**进程全局共享待决集**两份，调用 `sigpending()` 查到的正是两者并集与当前线程阻塞掩码的交集）；与此同时，专门派一条线程调用 `sigwait()`（在 XNU 里对应 `__sigwait` / `__sigwait_nocancel`，在 Linux 上对应 [`sigtimedwait()`](https://man7.org/linux/man-pages/man2/sigtimedwait.2.html)），原子地从待决集合里摘走一个信号并返回其编号，然后就能在普通线程上下文里从容拿锁、发消息、写日志——既不运行信号处理函数，也不触发默认动作。

但这套同步等待机制里有三条细微但决定正确性的规则，在跨系统翻译时尤其容易出错。第一，[`SIGKILL`](https://man7.org/linux/man-pages/man7/signal.7.html)（9）和 `SIGSTOP`（17）永远不能被阻塞也不能被等待，XNU 会先从等待集合里把它们剔除，如果剔除后集合为空就直接返回 `EINVAL`。第二，XNU 在投递信号时（`psignal_internal`）会先查 `p_sigignore`——凡是显式设为 `SIG_IGN`、或者动作是 `SIG_DFL` 且默认行为本来就是静默丢弃的信号（`SIGURG`、`SIGCHLD`、`SIGIO`、`SIGWINCH`、`SIGINFO`，唯独 **`SIGCONT` 例外**，即便默认动作不终止进程也绝不进 `p_sigignore`），在产生那一刻就被内核直接丢掉了，绝不会唤醒 `sigwait`。第三，当多个信号同时待决时，XNU 要求**按 Darwin 信号编号从小到大优先摘取**；而 Linux 和 Darwin 的信号编号并不一致（例如 [`SIGUSR1`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L82-L90) 在 Linux 是 10、低于 [`SIGTERM`](https://man7.org/linux/man-pages/man7/signal.7.html) 的 15，在 Darwin 却是 30、高于 `SIGTERM` 的 15）！如果直接拿整套等待集去调 Linux `sigtimedwait()`，Linux 会按 Linux 的编号顺序把 `SIGUSR1` 抢在 `SIGTERM` 前面交出来。更微妙的是，如果拦截器里还存在“线程正在模拟系统调用期间被暂存在用户态软位图里的待决信号”，那么在进入 `sigwait` 之前，必须先在宿主机屏蔽掉整套可映射信号（堵死“刚查完软位图和 `sigpending()`、还没睡进 `sigtimedwait()` 之间又冲进一条信号”的丢失窗口），再按 Darwin 编号升序依次检索线程软位图、进程软位图与宿主 `sigpending` 集合——命中宿主待决信号时，只针对那一个具体信号以零超时调用 `sigtimedwait()` 精确摘取，只有在全部为空时才阻塞睡眠等待新信号到来。

---

### 3.5 文件描述符传递、POSIX 记录锁 vs. OFD 锁、AIO、SysV 与 `rlimit`

前面几节我们把共享内存、并发锁和异步信号都理顺了。但进程之间协作时，除了共享内存和发信号，还经常需要把“已经打开的文件”或者传统的跨进程同步对象交给另一个进程——一碰到文件描述符跨进程传递和文件锁，Unix 里有几个很反直觉的历史遗留规则容易踩坑。

先看**跨进程传递“打开的文件”**。在 Unix 里，文件描述符并不是直接指向磁盘文件，而是三层间接结构：`进程私有的整数 fd` → `内核全局的打开文件描述（Open File Description，保存当前读写偏移量 offset 和打开标志 O_RDONLY/O_NONBLOCK）` → `底层文件 inode`。因此把整数 `5` 发给另一个进程毫无意义。传统 Unix 依靠 Unix 域套接字（[`AF_UNIX`](https://man7.org/linux/man-pages/man7/unix.7.html)）的辅助控制消息 **`SCM_RIGHTS`** 传递文件——内核在接收方进程表里新建一个 fd，指向发送方同一个 Open File Description，两人从此共享同一个读写偏移量。这里有两条实战里必须防住的内核限制：第一，Linux 为防环形引用 fd 耗尽内存，把每个发送者滞留在套接字接收队列里尚未被读走的在途 fd 总数计入 `unix_inflight` 并受 [`RLIMIT_NOFILE`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) 限制，一旦对端消费慢导致堆积超限，[`sendmsg()`](https://man7.org/linux/man-pages/man2/sendmsg.2.html) 会直接返回 **`ETOOMANYREFS`**（高频显存/栅栏中继遇到此错误时，必须在本地先轮询完成栅栏再降级发送无 fd 帧以解堵）；第二，接收方 [`recvmsg()`](https://man7.org/linux/man-pages/man2/recvmsg.2.html) 必须检查 **`MSG_CTRUNC`** 截断标志并在异常时主动关闭已安装出来的局部 fd 防止泄漏。Linux 5.6+ 又引入了 **[`pidfd_open()`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html) + [`pidfd_getfd()`](https://man7.org/linux/man-pages/man2/pidfd_getfd.2.html)**：同 UID 下可以直接拿着目标进程的 `pidfd` 和 fd 编号，由内核把对方的打开文件描述直接复制一份到自己进程表里，省去双向套接字中继（但老 Android 内核可能不支持或受限，因此实际工程必须具备在 `pidfd_getfd` 不可用时无缝回退到 `SCM_RIGHTS` 中继的能力）。

把文件句柄传来传去的时候，就会撞上 Unix 历史上一个**很反直觉的 POSIX 记录锁规则**。Unix 原本有两套文件锁：BSD 的 **[`flock()`](https://man7.org/linux/man-pages/man2/flock.2.html)** 把锁绑在 **Open File Description** 上，语义干净，只有指向该描述的最后一个 fd 关闭时锁才释放，但它只能锁住整份文件，无法只锁文件里的某个字节区间；而 [SQLite](https://www.sqlite.org/atomiccommit.html) 等数据库重度依赖的 POSIX 字节范围记录锁 **[`fcntl(F_SETLK / F_SETLKW / F_GETLK)`](https://man7.org/linux/man-pages/man2/fcntl.2.html)** 虽然支持精确的 `(start, len)` 字节区间读写锁，却按历史遗留规定把锁绑在了 **`(进程 PID, inode)` 二元组**上！它的直接后果是：**哪怕进程 P 只是在另一个库函数里临时打开了同一个文件的完全无关的副本 fd，随后随手把它 [`close()`](https://man7.org/linux/man-pages/man2/close.2.html) 了，内核会立刻把进程 P 原本在别的 fd 上合法持有的该文件的全部 [`F_SETLK`](https://man7.org/linux/man-pages/man2/F_SETLK.2const.html) 字节锁统统销毁！** 设想一个进程把已打开并加了锁的文件打包成 XNU 的 Mach [Fileport](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h) 跨进程共享——如果你为了中继而在原进程里随意打开/关闭同一个文件的副本 fd，就会不知不觉把数据库锁废掉！因此把 Fileport 对应的 fd 保存在 `SCM_RIGHTS` 中继队列里、每次只读不破坏性关闭、直到最后一个发送权消失才释放，是一条必须守住的不变量。同时还要区分 Linux 特有的 **[`O_PATH`](https://man7.org/linux/man-pages/man2/open.2.html)** 与 Darwin 特有的打开标志：Linux `O_PATH` 只打开一个不带读写权限的路径引用（关闭 `O_PATH` fd **不会**误删同进程该 inode 上的 `fcntl` 记录锁，常用于安全钉住路径，但 Linux 禁止对 `O_PATH` fd 调用 `fgetxattr`/`fremovexattr`/`getdents64`）；而 Darwin 则提供打开符号链接本身的 `O_SYMLINK`、只监听事件不阻挡卸载的 [`O_EVTONLY`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L2857-L2865)、原子加锁的 `O_EXLOCK`/`O_SHLOCK`，以及跨 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html) 自动关闭的 `FD_CLOFORK`/[`O_CLOFORK`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L2993-L3001)、按 OFD 抑制管道 [`SIGPIPE`](https://man7.org/linux/man-pages/man7/signal.7.html) 的 [`F_SETNOSIGPIPE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L2934-L2942)（Linux 的 [`MSG_NOSIGNAL`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L636-L644) 仅支持套接字）和按块对齐打洞的 [`F_PUNCHHOLE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L3332-L3340)（对比 Linux 会在非对齐尾部自动写零的 `FALLOC_FL_PUNCH_HOLE`）。

正是因为传统 `F_SETLK` 的“同进程关任意副本 fd 即丢全部锁”缺陷在多线程程序里防不胜防，Linux（3.15+）和现代 Darwin/XNU 先后引入了第三套文件锁——**打开文件描述锁（OFD Locks：`F_OFD_SETLK`、`F_OFD_SETLKW`、`F_OFD_GETLK`）**，XNU 还额外提供了带超时的 [`F_SETLKWTIMEOUT`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L3030-L3038) 与 `F_OFD_SETLKWTIMEOUT`。OFD 锁把 `flock()` 的所有权模型与 `F_SETLK` 的字节范围能力合二为一：它支持任意字节区间的共享读锁与独占写锁，但锁的归属权绑定在**Open File Description**而不是进程 PID 上。于是同一个进程里分别 `open()` 两次得到的两个独立 Open File Description 之间可以互相互斥加锁，关闭其中一个绝不会误杀另一个上的锁；而经由 [`dup()`](https://man7.org/linux/man-pages/man2/dup.2.html)、`fork()` 或 `SCM_RIGHTS` 继承了同一个 Open File Description 的句柄则共享锁所有权，直到最后一个指向该描述的 fd 关闭才释放锁。

除了文件句柄与文件锁，还有六组在跨内核（Linux ↔ Darwin）和底层宿主工程里反复撞上的 POSIX、文件系统、输入设备与密码学底座需要一次交代透彻。

第一组是 **POSIX AIO、System V IPC 与 `rlimit` 差异**。同步 [`read()`](https://man7.org/linux/man-pages/man2/read.2.html)/[`write()`](https://man7.org/linux/man-pages/man2/write.2.html) 会阻塞当前线程直到内核页缓存或磁盘操作完成；**POSIX AIO**（[`aio_read`](https://man7.org/linux/man-pages/man3/aio_read.3.html) / [`aio_write`](https://github.com/torvalds/linux/blob/v6.12/fs/aio.c#L1606-L1614) / `lio_listio` / `aio_suspend` / `aio_return`）允许进程提交一个或多个 `struct aiocb` 控制块给异步队列，调用线程立刻返回，完成后通过 `sigevent` 发信号或唤醒 `aio_suspend()`（Android Bionic 未实现，需在用户态线程池重建）。**System V IPC** 中，[`sysv_sem`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/sysv_sem.cpp#L14-L22)（`semop`）支持对一组信号量向量做不可分割的原子批量增减与进程崩溃自动回滚的 **`SEM_UNDO`**，`sysv_shm`（[`shmget`](https://man7.org/linux/man-pages/man2/shmget.2.html)/`shmat`/`shmctl`）按全局 `key_t` 持久存活直到 `IPC_RMID` 且最后映射者脱离（Android 内核普遍裁剪，需在共享 arena 重建）。**`getrlimit`/`setrlimit`** 的资源编号在两套系统间错位（`RLIMIT_NOFILE` Linux 为 7、Darwin 为 8），且 XNU 允许传入 `RLIM_INFINITY` 并自动钳位至 **`OPEN_MAX`（10240）**，而在 Linux 上非特权进程设 `RLIM_INFINITY` 会被拒返 [`EPERM`](https://man7.org/linux/man-pages/man3/errno.3.html)。

第二组是 **Linux 与 Darwin 在网络套接字语义、进程生命周期与二进制结构体 ABI 上的系统性分歧**。在网络语义上，当对端队列写满时，Linux 的 [`AF_UNIX SOCK_DGRAM`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L386-L394) 默认**阻塞发送者**，而 Darwin 直接丢包返回 **`ENOBUFS`**（如果把阻塞语义漏透给 `launchd` 写 [`logd`](https://android.googlesource.com/platform/system/logging/+/android-15.0.0_r1/logd/main.cpp)，会导致整个启动进程死锁）；Linux 内部会把 [`SO_SNDBUF`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L159-L167) 翻倍计入 `sk_buff` 元数据开销，且 [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html) 对每个 `(epfd, fd)` 只允许注册一次、对未连接套接字回报 [`EPOLLHUP|EPOLLOUT`](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html)；网卡与路由查询在 Linux 走 **`NETLINK_ROUTE`**（`RTM_GETLINK`/`RTM_GETADDR`/`RTM_GETROUTE`），在 BSD/Darwin 走 **[`PF_ROUTE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L521-L529)** 与 [`sysctl(NET_RT_IFLIST/NET_RT_DUMP)`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/sysctl.h)；Linux 非特权 `SOCK_DGRAM IPPROTO_ICMP/ICMPV6` ping 套接字则经由 [`IP_RECVERR`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_net.cpp#L850-L858) + `recvmsg(..., MSG_ERRQUEUE)` 返回差错报文。在进程与描述符边界上，Linux **[`prctl(PR_SET_PDEATHSIG, sig)`](https://man7.org/linux/man-pages/man2/prctl.2.html)** 绑定的是**调用该系统调用的那一条 OS 线程**而非整个进程（在 Go 等 M:N 协程运行时里必须先 `LockOSThread()`），且只对注册之后才发生的父进程死亡生效，注册完必须立刻检查 `getppid() != expected` 堵死竞态窗口；多线程进程调用 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html) 必须原子终结全部兄弟线程（包括阻塞在锁上或挂起的线程）使 `task_threads == 1`；`waitid()` 与 [`waitpid()`](https://man7.org/linux/man-pages/man2/waitpid.2.html) 的关键差别在于保留完整 32 位 `si_status`、支持无损窥视 `WNOWAIT`，且传入非法 [`siginfo_t*`](https://man7.org/linux/man-pages/man2/sigaction.2.html) 返回 `EFAULT` 时绝不可顺手收走僵尸子进程；顺序执行多条 `posix_spawn_file_actions_adddup2` 时，若前面目标 fd 覆盖了后面还没搬走的源 fd，必须先用 `fcntl(fd, F_DUPFD_CLOEXEC, maxTarget + 1)` 挪到安全高位；打开命名管道 FIFO 时若只用 `O_RDONLY`，最后一个写者关闭后会立刻疯狂返回 `EOF`，用 **`O_RDWR`** 保留一个哑写端即可避免空转（且单次写入不超过 [`PIPE_BUF = 4096`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L5697-L5705) 字节保证原子不交错）；而 POSIX 三凭据模型（`ruid`/`euid`/`suid`、`issetugid`）与 XNU 的 `setreuid(-1, -1)` 语义也需精确对齐。最容易引发内存越界或静默乱码的，则是**同名 POSIX 结构体在 Darwin 与 Linux 之间完全不同的二进制布局**：

| 结构体 / 常量 | Linux ARM64 布局或语义 | Darwin ARM64 布局或语义 |
| --- | --- | --- |
| `struct timeval` | 64 位 `tv_sec` + **64 位 `tv_usec`**（16 B） | 64 位 `tv_sec` + **32 位 `tv_usec`** + 4 B 填充（16 B） |
| `struct rusage` | `ru_maxrss` 单位为 **KiB** | `ru_maxrss` 单位为 **字节（Bytes）** |
| `dev_t` / `struct flock` | `dev_t` 12:20 拆分编码；`F_RDLCK=0 / F_WRLCK=1 / F_UNLCK=2` | `dev_t` 8:24 编码；`F_RDLCK=1 / F_UNLCK=2 / F_WRLCK=3` |
| 目录项与终端 | `getdents64` (`linux_dirent64`)；`TCGETS` + `/dev/pts/N` | `getdirentries64`（带 `basep` 偏移指针）；72 B `TIOCGETA` + `TIOCPTYGRANT/UNLK/GNAME` `/dev/ttysNNN` |
| `sockaddr` / `cmsghdr` | 2 B [`sa_family`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L448-L456)（[`AF_INET6=10`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L421-L429)）；64 位 [`cmsg_len`](https://github.com/torvalds/linux/blob/v6.12/net/core/scm.c#L73-L81) 按 8 B 对齐（[`SOL_SOCKET=1`](https://github.com/torvalds/linux/blob/v6.12/net/core/scm.c#L160-L168)） | **1 B [`sa_len`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/socket.h#L447-L455) + 1 B `sa_family`**（`AF_INET6=30`）；32 位 `cmsg_len` 按 4 B 对齐（`SOL_SOCKET=0xffff`） |
| `siginfo_t` / 信号号 / SysV | 128 B；`SIGUSR1=10, SIGCHLD=17, SIGCONT=18, SIGSTOP=19` | 104 B；`SIGSTOP=17, SIGCONT=19, SIGCHLD=20, SIGUSR1=30`；SysV `semid_ds`(72 B)/`shmid_ds`(76 B) 按 `#pragma pack(4)` 对齐 |

第三组是 **文件系统原子持久化、崩溃全零盘区风险、SQLite WAL 恢复与 VFS/xattr 差异**。在 ext4、F2FS 和 [APFS](https://developer.apple.com/support/downloads/Apple-File-System-Reference.pdf) 这类延迟分配（Delayed Allocation）文件系统上，如果只写了临时文件就立刻 [`rename()`](https://man7.org/linux/man-pages/man2/rename.2.html) 覆盖目标文件而漏掉持久化屏障，突然断电重启后目录项已经指向新文件、`st_size` 也显示非零，但文件对应的磁盘块还没落盘，读出来全是 **`0x00`（崩溃全零盘区 / Zero-Fill Extent）**！真正抗掉电的原子落盘必须走完完整六步：`mkstemp` → `fchmod` → `write` → **[`fsync(file_fd)`](https://man7.org/linux/man-pages/man2/fsync.2.html)** → `rename` → **`fsync(parent_dir_fd)`**（缺少父目录 `fsync` 仍可能在日志回放后丢失目录项）。这一物理风险直接影响 SQLite 数据库恢复：SQLite 在 WAL 模式下由主库 `.sqlite3` 配合 `-wal`（预写日志）与 `-shm`（共享索引，或回滚模式 `-journal`）共同构成持久态；若断电把主库第 1 页写成了全零（报错 `SQLITE_NOTADB` / 错误码 26），只要 `-wal` 或 `-journal` 非空，已提交事务可能仍躺在日志里，工具必须按 fail-closed 原则报错中止，绝不能粗暴删库重建。在安全路径遍历与扩展属性上，防符号链接 TOCTOU 竞态要靠 [`openat(O_DIRECTORY | O_NOFOLLOW)`](https://man7.org/linux/man-pages/man2/openat.2.html) 逐级锚定目录，防覆盖原子重命名在 Linux 用 `renameat2(RENAME_NOREPLACE)`、在 Darwin 用 [`renameatx_np(RENAME_EXCL)`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/bsd_fs.cpp#L3557-L3573)；Linux 非特权扩展属性必须带 **`user.` 前缀**（缺少属性返回 `ENODATA` 而 Darwin 返回 `ENOATTR`），禁止贴在符号链接/FIFO/套接字/设备节点上，且受单块大小限制（[`E2BIG`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_descrip.c#L4015-L4023)/`ENOSPC`/`ERANGE`），不像 macOS 的 `com.apple.ResourceFork` 几乎无大小限制；此外，解析 Linux `/proc/<pid>/stat` 时，进程名 `comm` 允许包含任意空格和右括号，因此必须用 **[`strrchr(buf, ')')`](https://man7.org/linux/man-pages/man3/strrchr.3.html)** 找到**最后一个 `')'`** 再往后切字段。

第四组是 **Linux [`evdev`](https://docs.kernel.org/input/event-codes.html) 原生输入设备协议深层机制**。当高权限模块直接通过 `/dev/input/event*` 独占读取物理键盘或手柄时，内核遵循 `evdev` 协议的四条关键规约：默认事件时间戳走 [`CLOCK_REALTIME`](https://man7.org/linux/man-pages/man3/clock_gettime.3.html)（会随 NTP 跳变），打开设备后必须立刻 [`ioctl(EVIOCSCLOCKID, CLOCK_MONOTONIC)`](https://man7.org/linux/man-pages/man2/ioctl.2.html) 切到单调时钟；当内核事件环因消费者来不及读而溢出时，驱动会插发一枚 **`EV_SYN / SYN_DROPPED`** 标记，读取方必须丢弃直到下一枚 `SYN_REPORT` 之前的残缺事件，并立刻调用 **`ioctl(EVIOCGKEY)`** 重新拉取整张硬件当前按住的键位图防止按键卡死；过滤虚拟软件注入设备靠 `ioctl(EVIOCGID)` 检查 `bustype != BUS_VIRTUAL`；且热插拔时 `ueventd` 先以 `root:root 0600` 创建设备节点、几毫秒后再 `chown`/`chmod` 改属组为 `input`，因此 [`inotify`](https://man7.org/linux/man-pages/man7/inotify.7.html) 监控 `/dev/input` 时必须同时监听 **`IN_CREATE | IN_ATTRIB`**。

第五组是 **贯穿密钥库、沙箱令牌与代码签名的基础对称与编码密码原语**。脱离真机安全协处理器运行时，内核与工具链直接依赖五项标准密码构造：**RFC 3394 AES Key Wrap** 与 **RFC 5649 AES Key Wrap with Padding（KWP）**（用 256 位密钥包装 8 字节对齐的子密钥时恰好固定增加 8 字节完整性校验头，与苹果 [SEP](https://support.apple.com/guide/security/the-secure-enclave-sec59b0b31ff/web) 密文长度严丝合缝）；**RFC 8439 ChaCha20-Poly1305 AEAD**（同时提供机密性与附加关联数据 AAD 完整性绑定）；**RFC 2104 [HMAC-SHA256](https://www.rfc-editor.org/rfc/rfc2104)**（按域分离盐值签发与验签沙箱扩展令牌）；**常量时间字节比较**（用 `volatile` 累加异或全部字节后再判零，并用 `volatile` 写入清零密钥内存，防止编译器优化掉清零或暴露时序侧信道）；以及 **规范 ASN.1 DER 编码规则**（最短长度编码、最短带符号补码整数、集合元素按字典序严格排序——同时须注意苹果早期代码签名 DER 实现里存在将布尔值 `TRUE` 编成 `0x01` 而非严格 DER `0xFF` 的历史兼容细节）。

---

## 第四章：双内核架构对比——Linux 宏内核 vs. XNU 混合三层内核

走完 CPU、虚拟内存与并发同步这三章，我们已经把底层最关键的部件都讲清了。现在站到最高处，把 **Linux** 和 **XNU** 两套内核的全局对象空间并排摆在一起。你会很清楚地看到：**它们不是“同一套东西换了个名字”，而是从两组不同的设计前提演进出的两套不同结构。**

### 4.1 Linux 宏内核：大一统对象图、`epoll` 与 5 指令 `seccomp-bpf`

Linux 的第一性哲学是**大一统的单内核抽象**：进程调度、虚拟内存、VFS 文件系统、网络协议栈、设备驱动同住在一个 EL1 地址空间里，全部围绕一个中心结构体 **[`task_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/sched.h#L776-L788)** 辐射展开：

```text
Linux 进程/线程统一对象图 (线程本质上就是共享 mm 与 files 的轻量级 task_struct):

                  ┌──────────────────┐
                  │   task_struct    │ (每个调度实体一个，含 PID / TGID)
                  └──┬───┬───┬───┬───┘
        ┌────────────┘   │   │   └────────────┐
        ▼                ▼   ▼                ▼
  ┌───────────┐   ┌──────────┐  ┌─────────┐  ┌──────────────┐
  │ mm_struct │   │files_struct│ │  cred   │  │ seccomp_prog │
  │ (VMA 树 + │   │ fd[0..N] │  │(UID/GID │  │ (BPF 过滤链)  │
  │  页表PGD) │   │ -> file* │  │ SELinux)│  └──────────────┘
  └───────────┘   └──────────┘  └─────────┘
```

这种大一统直接带来了三个核心结构特征。

首先，**进程与线程同源（[`clone()`](https://man7.org/linux/man-pages/man2/clone.2.html)）**：Linux 内核里不存在“重量级进程对象”和“轻量级线程对象”的二元割裂，一切都通过 `clone()` 的共享标志位派生——不共享 [`mm_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L788-L800) 和 [`files_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/fdtable.h#L38-L70) 就是 [`fork()`](https://man7.org/linux/man-pages/man2/fork.2.html) 新进程；带上 `CLONE_VM | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD` 就是 [`pthread_create()`](https://man7.org/linux/man-pages/man3/pthread_create.3.html) 新线程。

其次，**一切尽量收口为整数 `fd`，并用 [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html) 做到 $O(K)$ 事件驱动**：磁盘文件、Socket、管道、[`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html)、定时器（`timerfd`）、信号（[`signalfd`](https://man7.org/linux/man-pages/man2/signalfd.2.html)）、进程句柄（`pidfd`）、事件计数器（[`eventfd`](https://man7.org/linux/man-pages/man2/eventfd.2.html)）、目录变化监控（[`inotify`](https://man7.org/linux/man-pages/man7/inotify.7.html)）全都是整数 `fd`。早期 Unix 的 `select`/`poll` 每次等待都要把监控集合从用户态整块拷进内核，让内核 $O(N)$ 逐个轮询所有 fd；Linux 的 **`epoll`** 则在内核里把“注册监控”和“等待就绪”彻底拆开：

```text
Linux 内核 struct eventpoll (由 epoll_create1 返回的 epfd 指向):
  ├─ rbr (红黑树): 存放所有 epoll_ctl(ADD) 注册进来的 struct epitem (O(log N) 增删查)
  │    └─ 每个 epitem 在 ADD 时把回调 ep_poll_callback 挂到目标 socket/pipe 的 wait_queue_head 上
  └─ rdllist (双向就绪链表):
       当网卡软中断 / 管道写操作触发目标 wait_queue_head 时:
         ep_poll_callback() 以 O(1) 把对应 epitem 链入 rdllist 并唤醒睡眠在 epoll_wait 的线程
       ──► epoll_wait() 醒来只需扫 rdllist 拷出真正就绪的 K 个事件，复杂度从 O(N) 降至 O(K)！
```

给进程追加 [`seccomp-bpf`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 过滤器时，非特权调用者要先设 [`PR_SET_NO_NEW_PRIVS`](https://docs.kernel.org/6.12/userspace-api/no_new_privs.html)。另一种允许安装的情况是调用者在自己的用户命名空间有 [`CAP_SYS_ADMIN`](https://man7.org/linux/man-pages/man7/capabilities.7.html)。iDroid 还使用 [`SECCOMP_FILTER_FLAG_TSYNC`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L20-L28) 尝试同步线程组，安装失败会报错退出。

为什么这里要管 [`execve()`](https://man7.org/linux/man-pages/man2/execve.2.html)？过滤器会随程序映像切换而保留，甚至能改变新程序看到的系统调用结果。设了 `NO_NEW_PRIVS` 以后，新程序不能再靠 set-user-ID、set-group-ID 或文件能力在执行时获得额外权限。已有权限不会因为设了这个位自动消失。

拿一个地址试试。返回 PC 是 2 GiB，默认 iOS 配置应该放行，macOS 若成功预留了低地址区，就该拦下来。两种情况下 PC 的高 32 位都是 0。再看 [install_seccomp](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L3025-L3044) 的 7 条指令，把相对跳数换成目标行号就好读多了。

```text
[0] A = PC >> 32
[1] A >= 1 ? goto 4 : (reserved_lo == 4 GiB ? goto 6 : goto 2)
[2] A = uint32_t(PC)
[3] A >= uint32_t(reserved_lo) ? goto 5 : goto 6
[4] A >= (guest_hi >> 32) ? goto 6 : goto 5
[5] return SECCOMP_RET_TRAP
[6] return SECCOMP_RET_ALLOW
```

上界刚好都是 4 GiB 的整数倍，所以第 4 行只看高位就够了。把 PC 换成 96 GiB，默认 iOS 走 `0 → 1 → 4 → 6`。上界本身不在预留区里。过滤器会随 `fork` 和 `exec` 保留，所以这里用整个预留区的下界，不能跟着某个可执行文件的 `__PAGEZERO` 改。

---

### 4.2 XNU 混合内核：Mach + BSD + IOKit 三层耦合的历史与结构

把视野转向苹果的 **XNU（X is Not Unix）**，你会看到一幅截然不同的对象图。XNU 源于 NeXTSTEP 把卡内基梅隆大学的 **Mach 微内核** 与 **BSD Unix** 拼在同一个内核地址空间的产物，后来苹果又在旁边接入了面向对象的硬件驱动层 **[IOKit](https://developer.apple.com/documentation/iokit)**：

```text
XNU 三层混合对象图:

  ┌────────────────────┐      1 : 1 绑定      ┌──────────────────────┐
  │    BSD proc        │◄────────────────────►│      Mach task       │
  │  pid / pgrp / uid  │                      │  vm_map / threads[]  │
  │  fdtable (fileproc)│                      │  ipc_space (ports[]) │
  │  kqueue / rlimit   │                      │  special_ports[]     │
  └─────────┬──────────┘                      └──────────┬───────────┘
            │ 正数 svc #0x80                             │ 负数 svc #0x80 (mach_msg)
            ▼                                            ▼
     VFS / Socket / NECP                    Mach Port 队列 / MIG 内核对象
                                                         │
                                                         ▼
                                            IOKit Registry (硬件对象树)
                                            IOService ──► IOUserClient
```

这套三层结构，直接引出了 XNU 四个无法靠 Linux 简单透传的核心设计差异（具体内部机理会在基石篇三 `00c-ios-internals.md` 彻底拆透）。

首先是**双轨句柄空间**：一个 iOS 进程同时拥有两套互不相通的句柄表——BSD 的 **`fd` 表**（`0, 1, 2, ...`）和 Mach 的 **[`ipc_space`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/ipc/ipc_space.h#L121-L133) 端口名表**（形如 `0x103`, `0x203` 带代数位的 32 位名称）。进程间通过 Mach Message 不仅能传数据，还能原子传递端口收发权限（`Receive`/`Send`/`Send-Once`）、大块 OOL 虚拟内存页、以及包装成 [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) 的文件描述（[`fileport`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h)）。沿着这个思路，XNU 把几乎所有**一等内核对象都“端口化”了（[MIG](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs)）**：任务、线程、时钟、信号量、内存对象（`memory_entry`）、IOKit 设备节点全都是 Mach Port 背后的内核对象，用户态操作它们就是往对应端口发结构化的 MIG 消息，而不是各种零散的 [`ioctl`](https://man7.org/linux/man-pages/man2/ioctl.2.html)。

既然进程同时要等文件、Socket、定时器和 Mach Port 来信，XNU 干脆造了一套**统一事件引擎并与内核线程池直接联动（[`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) / `workloop` / `pthread workqueue`）**：用 `kqueue`（及其带锁与优先级继承的增强版 `kevent_id` Workloop）把所有异步事件全部收口，事件一到直接驱动内核内置的 `pthread workqueue` 按 QoS 优先级拉起工作线程——这正是整个 iOS 异步框架 [GCD](https://developer.apple.com/documentation/dispatch)（`libdispatch`）的底层引擎。最后，针对读时钟、查核心数这类极高频只读查询，XNU 还单独划出了 **Commpage 零陷入信息页**，固定映射在每个进程的只读地址 `0xFFFFF4000` / `0xFFFFFC000`，让用户态直接用普通 [`ldr`](https://arm.jonpalmisc.com/latest_aarch64/ldr_imm_gen.html) 读内存而免去系统调用。

---

### 4.3 严格的结构同构与同构破裂点总表

行文至此，我们已经用第一性原理把两套内核最底层的全部部件逐一推导闭合。最后按规范 4 的要求，把 Linux 与 XNU 在本篇涵盖的 8 个底层维度严格拆成 **“结构同构部分”** 与 **“同构破裂点”**——记住，真正决定跨系统缝合工程成败与代码体量的，永远不是同构部分，而是右边那一列**同构破裂点**：

| 底层维度 | Linux 机制 | XNU 机制 | 结构同构部分（可直接等价映射） | 同构破裂点（无法透传，必须单独重建或修补） |
| --- | --- | --- | --- | --- |
| **执行流与进程** | [`task_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/sched.h#L776-L788) ([`fork`](https://man7.org/linux/man-pages/man2/fork.2.html)/[`clone`](https://man7.org/linux/man-pages/man2/clone.2.html)) | BSD [`proc`](https://man7.org/linux/man-pages/man5/proc.5.html) + Mach `task` + `thread` | 1 个 iOS 进程 ↔ 1 个 Linux 进程；1 个 iOS 线程 ↔ 1 个 Linux `pthread` | 1) Linux 无原生 [`POSIX_SPAWN_START_SUSPENDED`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/kern_exec.c#L2105-L2130)；2) Linux 无进程级挂起计数 [`pid_suspend`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/task.h#L435-L443)/`task_suspend`；3) XNU 线程绑有 Mach thread port 与 Voucher/Persona。 |
| **系统调用 ABI** | [`svc #0`](https://arm.jonpalmisc.com/latest_aarch64/svc.html), [`x8`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/syscall.c#L149-L153), `[-4095,-1]` [`-errno`](https://github.com/torvalds/linux/blob/v6.12/include/linux/err.h#L16-L28) | `svc #0x80`, [`x16`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L852-L855) 正负双号段, BSD 靠 [`PSTATE.C`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/include/uapi/asm/ptrace.h#L50-L58) 报错 | 均在 EL0 经 `svc` 同步陷入 EL1，均由寄存器传参 | 1) Linux 忽略 `svc` 的 `imm16` 且不在 [`seccomp_data`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L60-L72) 暴露，必须按 [`instruction_pointer`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/seccomp.h#L64-L72) 区间拦截；2) 调用号寄存器、错误标志 `PSTATE.C`（bit 29）、[`errno`](https://man7.org/linux/man-pages/man3/errno.3.html) 编号全不兼容；3) [`SIGSYS`](https://man7.org/linux/man-pages/man7/signal.7.html)+[`rt_sigreturn`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L962-L974) 需两次 EL0↔EL1 切换与 4.5 KiB 帧拷贝，高频调用必须改写为用户态 Fast-SVC 跳板。 |
| **TLS 与指令集** | [`TPIDR_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidr_el0.html) + [`x18`](https://github.com/ARM-software/abi-aa/blob/2025Q1/aapcs64/aapcs64.rst?plain=1#L850-L869) ([SCS](https://clang.llvm.org/docs/ShadowCallStack.html)); ARMv8.0 基准 | [`TPIDRRO_EL0`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-tpidrro_el0.html) + `x18` 平台位; `arm64e` (LSE/LSE2/PAC/RCpc/JSCVT) | 同为 ARM64 通用算术/访存/分支指令 | 1) `TPIDRRO_EL0` 在 Linux EL0 恒为 0 不可写；2) 借用 `x18` 与 Android SCS 冲突，双世界切换必须成对保存恢复，且需防第三方协程清零 `x18`；3) 缺 [LSE](https://docs.kernel.org/6.12/arch/arm64/elf_hwcaps.html) 时可提前展开为 LL/SC 循环，缺 LSE2 需防 [`objc_msgSend`](https://github.com/apple-oss-distributions/objc4/blob/objc4-928.3/runtime/Messengers.subproj/objc-msg-arm64.s#L574-L586) 128 位 [`ldp`](https://arm.jonpalmisc.com/latest_aarch64/ldp_gen.html) 撕裂读，缺 `pacg`/异构核不一致需热打桩，缺 `JSCVT`/`FRINTTS` 需 [`SIGILL`](https://man7.org/linux/man-pages/man7/signal.7.html) 精确仿真。 |
| **虚拟内存与页表** | 4 KiB 页, [`mm_struct`](https://github.com/torvalds/linux/blob/v6.12/include/linux/mm_types.h#L788-L800)/VMA, [`mmap`](https://man7.org/linux/man-pages/man2/mmap.2.html) | [16 KiB 页](https://developer.android.com/guide/practices/page-sizes), [`vm_map`](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/vm/vm.html)/`vm_object`, `mach_vm_*`, Commpage | 共享硬件[多级页表](https://docs.kernel.org/6.12/mm/page_tables.html)、[TLB](https://docs.kernel.org/6.12/core-api/cachetlb.html)、CoW、[`MAP_SHARED`](https://man7.org/linux/man-pages/man2/mmap.2.html)/[`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) | 1) 4 KiB 宿主机映射私有文件时，16 KiB 末页超出 EOF 的 4 KiB 子页会触发 Linux [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)，需匿名零页精确覆盖；2) iOS 强依赖固定高地址几何（4 GiB [`__PAGEZERO`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/vm.h#L11-L32)、Commpage、32–128 GiB Gigacage、`CONFIG_MAP_RANGES` 堆区）；3) `vm_memory_entry` 与延迟回收环需单独维护。 |
| **跨进程通信** | `fd`, Unix Socket, [`futex`](https://man7.org/linux/man-pages/man7/futex.7.html), `memfd`, Binder | [Mach Port](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/KernelProgramming/Mach/Mach.html) + Rights 代数 + [`mach_msg`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/message.h#L590-L604) + [MIG](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_port.defs) + [Fileport](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fileport.h) + [XPC](https://developer.apple.com/documentation/xpc) | 底层都可落到共享内存 + 共享 futex 等待队列 + [`SCM_RIGHTS`](https://man7.org/linux/man-pages/man7/unix.7.html)/[`pidfd_getfd`](https://man7.org/linux/man-pages/man2/pidfd_getfd.2.html) | **最大同构破裂区**：Linux 无 Mach Port、无 [`Receive Right`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/port.h#L269-L281) 唯一转移、无 `Dead-Name`/`No-Senders` 通知、无 MIG 对象路由；必须依靠“首次 `fork` 前映射固定基址 `memfd` arena”的不变量在用户态完整重建。 |
| **并发锁与信号** | 共享 `futex`、[`set_robust_list`](https://man7.org/linux/man-pages/man2/set_robust_list.2.html)、POSIX 信号 | [`ulock`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/sys_ulock.c#L495-L527)、[Mach Semaphore](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/kern/sync_sema.c) / [Eventlink](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/osfmk/mach/mach_eventlink.defs)、BSD Signal 与 Exception Port | 可以借共享 futex 等待状态变化 | `v0.15.2` 用 64 位锁字记录 TID、状态和时间，futex 只等低 32 位。退出协调有超时，信号返回还会恢复 [`uc_sigmask`](https://github.com/tiann/iDroid/blob/v0.15.2/kernel/signals.cpp#L333-L341)。 |
| **事件与调度** | [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html) + [`inotify`](https://man7.org/linux/man-pages/man7/inotify.7.html) + [`eventfd`](https://man7.org/linux/man-pages/man2/eventfd.2.html) + [`nice`](https://man7.org/linux/man-pages/man2/nice.2.html)/[`RLIMIT_NICE`](https://man7.org/linux/man-pages/man2/getrlimit.2.html)/cpuset | [`kqueue`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html) + `kevent_id` (Workloop) + `pthread workqueue` + QoS | 均解决高并发异步事件等待与多核调度 | `epoll` 无法原生监听 Mach Port 消息、vnode 变更与内置线程池派发；恢复优先级得先查 `RLIMIT_NICE`；能否用 [`rseq`](https://docs.kernel.org/userspace-api/rseq.html) 读核号要看宿主支持，[大小核](https://docs.kernel.org/6.12/scheduler/sched-capacity.html)绑定须应对 [`cpufreq`](https://docs.kernel.org/6.12/admin-guide/pm/cpufreq.html) 温控倒挂与 CPU Hotplug。 |
| **硬件抽象与跨底座** | `/dev/*` + [`ioctl`](https://man7.org/linux/man-pages/man2/ioctl.2.html) + sysfs（及微虚拟机 `9p`/`vsock`） | [Device Tree](https://devicetree-specification.readthedocs.io/en/stable/devicetree-basics.html) → IOKit 对象树 + [`IOUserClient`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/iokit/Kernel/IOUserClient.cpp) | 均是内核向用户态暴露硬件能力的代理层 | 抽象模型彻底异构：必须将设备树编译为静态 IOKit 注册表，在高层接口经由私有 Unix Socket 桥接宿主机；若运行在无 Android 的 Linux 微虚拟机（如 `libkrun`）底座上，还需绕开 Linux `9p` 不支持共享可写 `mmap`（`EINVAL`）、`vsock` 无法传 `SCM_RIGHTS` fd（需改用 VMM 共享大页 + [`/proc/self/pagemap`](https://docs.kernel.org/6.12/admin-guide/mm/pagemap.html) PFN 转 GPA）以及 [`openat2`](https://man7.org/linux/man-pages/man2/openat2.2.html) 在 Android [`seccomp`](https://docs.kernel.org/6.12/userspace-api/seccomp_filter.html) 下触发强杀等底座差异。 |
| **移动 GPU 渲染模型** | [Vulkan](https://docs.vulkan.org/spec/latest/index.html)（显式 [RenderPass](https://docs.vulkan.org/spec/latest/chapters/renderpass.html)、Subpass、Barrier、[SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html)、[BDA](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_buffer_device_address.html)） | Apple [Metal](https://developer.apple.com/documentation/metal)（[TBDR](https://developer.apple.com/documentation/metal/tailor-your-apps-for-apple-gpus-and-tile-based-deferred-rendering) 芯片内 Tile Memory、[`memoryless`](https://developer.apple.com/documentation/metal/mtlstoragemode)、[Framebuffer Fetch](https://developer.apple.com/metal/Metal-Shading-Language-Specification.pdf)、Raster Order Groups、AIR） | 同为现代显式命令缓冲区 + 管线状态对象（PSO）架构，且移动芯片物理上普遍采用 TBDR | 1) Metal 允许片元着色器随时原地读取片上 Tile Memory 并靠 Raster Order Groups 保证像素顺序；缺少 [`VK_EXT_rasterization_order_attachment_access`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_rasterization_order_attachment_access.html) 的 Vulkan 驱动必须做 RenderPass 切分与屏障重排；2) Apple 双平面广色域 [`BGRA10_XR`](https://developer.apple.com/documentation/metal/mtlpixelformat)（`RGB10A8_2P`）、`memoryless` 抛弃写回、PVRTC、统一内存非一致性导入（Mali AFBC/Shared Heap）及 GLES 降级均需逐项补齐。 |

---

## 第五章：移动 GPU 的 TBDR 微架构与 Metal → Vulkan 语义翻译底座

前面四章把 CPU、内存、并发与双内核的底座彻底夯实了。但手机上还有一块算力与功耗都不亚于 CPU、且在 iOS 与 Android 之间构成第二大工程主战场的硅片——**移动 GPU**。为什么桌面端大家熟知的 OpenGL/Direct3D 直觉搬到手机上几乎处处撞墙？为什么把 Apple Metal 的命令流翻译成 Android Vulkan 会衍生出近百个针对“片上内存”“原地附件读取”“渲染通道切分”的精细补丁？如果不从移动芯片最底层的带宽与功耗物理约束出发，看那些 GPU 补丁只会觉得满屏都是晦涩的 Vulkan 扩展名。这一章我们用同样的第一性原理，把移动 GPU 的硬件渲染架构与 Metal → Vulkan 语义翻译底座彻底讲清。

### 5.1 为什么移动 GPU 放弃立即模式（IMR），全面转向分块延迟渲染（TBDR）？

一切的起点是一道很直白的物理算术题：**片外内存（LPDDR）的带宽与能耗墙**。在桌面独立显卡（NVIDIA/AMD）上，GPU 旁焊着 384-bit 位宽、功耗高达上百瓦的 GDDR6X/HBM 显存，带宽轻松突破 1 TB/s。于是桌面 GPU 普遍采用**立即模式渲染（Immediate-Mode Rendering, IMR）**：每收到一个三角形，立刻跑完顶点着色、光栅化、深度测试、片元着色，然后直接把每个像素的颜色、深度（Depth）和模板（Stencil）读出、混合、再写回显存里的帧缓冲（Framebuffer）。如果画面上同一块屏幕区域被 UI 窗口、高斯模糊、半透明卡片和 3D 物体层层叠叠盖了 5 层（Overdraw = 5），再加上 4 倍多重采样抗锯齿（4× MSAA），一个 1179×2556 的手机屏幕仅一帧就需要在 GPU 核心和外部显存之间来回搬运超过 1 GiB 的中间像素数据！在总散热包络只有 3～5 瓦、靠电池供电且与 CPU 共享窄位宽 LPDDR 内存的智能手机上，LPDDR 每次访存的能耗是芯片内部 SRAM 的几十到上百倍——IMR 架构放到手机上，还没跑几帧就会被带宽堵死、把电池烤烫。

为了把片外 LPDDR 读写量压低一个数量级，几乎所有现代移动 GPU——包括苹果自研的 [Apple GPU](https://developer.apple.com/metal/Metal-Feature-Set-Tables.pdf)（AGX）、高通 Adreno、ARM Mali 以及 Imagination PowerVR——都在硅片级全面转向了 **[分块延迟渲染](https://developer.apple.com/documentation/metal/tailor-your-apps-for-apple-gpus-and-tile-based-deferred-rendering)（Tile-Based Deferred Rendering, TBDR）**。它的核心思想非常朴素：**既然片外内存贵、片内高速 SRAM 便宜，那就干脆把整块屏幕切成许多个互不重叠的小瓷砖（Tile，典型尺寸如 $16 \times 16$ 或 $32 \times 32$ 像素），每次只把一块小瓷砖完整装进 GPU 核心紧贴着的片上 Tile Memory（SRAM）里，把落在这块瓷砖上的所有绘制命令一口气全算完，最后只把这一块瓷砖最终定型的颜色写回一次 LPDDR！**

```text
IMR（桌面 GPU）vs. TBDR（移动 GPU：Apple AGX / Adreno / Mali / PowerVR）物理数据流：

  [IMR 立即模式]
    每个 Draw Call 的每个三角形 ──► 反复读写片外 DRAM（颜色 + 深度 + 4×MSAA 样本，带宽爆炸）

  [TBDR 分块延迟模式]
    阶段 1：几何分块（Binning / Tiling Pass）
      运行全 Pass 所有顶点着色器 ──► 把变换后的图元索引按屏幕坐标分桶写入各 Tile 列表
    阶段 2：逐块片元渲染（Tile Rendering Pass，每个 32×32 Tile 独立执行）
      ① LoadAction : Clear/DontCare 则零 DRAM 读取；仅 Load 时才从 DRAM 载入本块旧数据
      ② 片上运算   : 深度测试、模板测试、Alpha 混合、4×MSAA、片上自读全部在 SRAM 完成（零 DRAM 流量！）
      ③ StoreAction: Resolve 仅把降采样后的单样本结果写回一次 DRAM；
                     DontCare / memoryless 附件（如深度、MSAA 临时缓冲）直接原地丢弃，全程零字节写回！
```

看懂这张两阶段物理数据流，Metal 和 Vulkan 里一整批看起来繁琐的“渲染通道生命周期声明”就全部水落石出，不再需要死记硬背。

首先是 **`loadAction` 与 `storeAction` 的物理意义**。在一个 [RenderPass](https://docs.vulkan.org/spec/latest/chapters/renderpass.html) 开始前，API 强制应用声明每个附件（颜色、深度、模板）的加载动作：如果声明 `DontCare` 或 `Clear`，GPU 在切入每块 Tile 时直接在片上 SRAM 清零寄存器，**一字节 LPDDR 都不读**；只有声明 `Load` 时，GPU 才不得不先从 LPDDR 把上一轮画好的旧像素搬进 SRAM。RenderPass 结束时同理：如果深度缓冲或 4× MSAA 多重采样缓冲只是这一趟渲染里的中间草稿，下一趟根本不再需要，声明 `storeAction = DontCare`（或 `MultisampleResolve` 只写回解析后的单样本颜色），GPU 算完这一块 Tile 后直接把 SRAM 里的草稿扔掉，**一字节 LPDDR 都不写回**。

更进一步，苹果在 Metal 里顺着 TBDR 的物理特性推演出了 **[`MTLStorageModeMemoryless`](https://developer.apple.com/documentation/metal/mtlstoragemode)（无内存纹理）**——既然 4× MSAA 颜色附件和深度缓冲在整个渲染通道前后既不需要 `Load` 也不需要 `Store`，那连在 LPDDR 里给它们预留那几十兆字节的物理内存都是纯浪费！声明为 `memoryless` 的纹理只存在于片上 Tile Memory 中，系统压根不给它分配任何片外 DRAM 页。把它翻译到 Android Vulkan 时，对应的是 [`VK_IMAGE_USAGE_TRANSIENT_ATTACHMENT_BIT`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L2659-L2667) 加 [`VK_MEMORY_PROPERTY_LAZILY_ALLOCATED_BIT`](https://docs.vulkan.org/spec/latest/chapters/memory.html)，并且翻译层在动态渲染（Dynamic Rendering）和传统 RenderPass 里必须严格保证：所有 `memoryless` 附件的最终存储操作必须是 [`VK_ATTACHMENT_STORE_OP_DONT_CARE`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L830-L838)，绝不能把被清零或已解析的临时草稿写回片外内存——一旦写回，不仅会白白浪费带宽，在懒分配内存上甚至会强制内核把几十兆物理页实打实分配出来导致显存暴涨。为了在录制动态渲染命令时做到“如果整趟通道中途没被打断就抛弃写回，一旦中途被强拆才回退保存”，翻译层常借助 **Vulkan 次级命令缓冲（Secondary Command Buffer，[`VkCommandBufferInheritanceRenderingInfo`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L7619-L7627)）** 先录好绘制体，等整个通道闭合时再由主命令缓冲（Primary CB）决定填入 `STORE_OP_DONT_CARE` 还是 `STORE_OP_STORE`。

与此同时，TBDR 硬件还把**几何分块单元（Vertex + Tiler）** 与**片元着色单元（Fragment）** 做成了两条可并发流水线的独立硬件管线。如果每两个 RenderPass 之间都偷懒插一道粗粒度的 `ALL_COMMANDS → ALL_COMMANDS` 全管线屏障，Pass $N+1$ 的顶点着色和分块工作就会白白干等 Pass $N$ 的最后一块片元画完才能启动；把屏障精准收窄为只阻塞片元/颜色附件阶段（同时正确跟踪 [`MTLHeap`](https://developer.apple.com/documentation/metal/mtlheap) 堆别名放置纹理的跨通道写读依赖），就能让下一趟的几何分块与上一趟的片元着色在硅片上并行重叠（在 Mali-G925 上可直降约 24% GPU 周期）。同理，在单条 [`VkQueue`](https://docs.vulkan.org/spec/latest/chapters/synchronization.html) 上按顺序提交的工作（配合 GPU [内存屏障](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)）天然满足 FIFO 执行序，呈现提交只需等到前面所有写入者的 [`vkQueueSubmit2`](https://docs.vulkan.org/refpages/latest/refpages/source/vkQueueSubmit2.html) 落入队列即可下发，完全不必让 CPU 傻等前一帧 `CB_COMPLETE` 往返。再加上**渲染区域（`renderArea`）裁剪**——如果本趟 RenderPass 的剪刀矩形（Scissor）只覆盖局部区域，把 Vulkan `renderArea` 按 Tile 粒度（例如对齐到至少 $64 \times 32$）收窄，GPU 就能跳过其余全部 Tile 的加载与写回。

### 5.2 Apple Silicon Metal 的片上特权原语 vs. Vulkan 的显式同步边界

虽然 [Apple GPU](https://developer.apple.com/metal/Metal-Feature-Set-Tables.pdf) 和 Android 的 Adreno/Mali/PowerVR 在物理上都是 [TBDR](https://developer.apple.com/documentation/metal/tailor-your-apps-for-apple-gpus-and-tile-based-deferred-rendering)，但苹果同时掌控了芯片微架构、内核驱动和 Metal API 三层，因此直接把许多“只有自家 TBDR 芯片保证成立”的片上特权原语暴露给了 iOS UIKit、[CoreAnimation](https://developer.apple.com/documentation/quartzcore) 和 PencilKit；而 Vulkan 是一套必须同时兼容桌面 IMR 显卡和几十种不同移动驱动的跨厂商标准，默认对读写同一块附件采取非常保守的隔离态度。把 Metal 翻译到 Vulkan 时，真正棘手的语义冲突就集中爆发在下面这五组特性上。

#### 第一组冲突：Framebuffer Fetch、Raster Order Groups、Adreno FlexRender 与 Render Pass 兼容性

在 iOS 界面渲染（尤其是毛玻璃、CoreAnimation 混合模式、PencilKit 笔刷叠加以及广色域合成）中，经常出现一种操作：片元着色器在计算当前像素的新颜色时，需要**先直接读出同一个 `(x, y)` 位置上、刚才上一个图元已经画进颜色附件里的旧颜色**，在着色器里用自定义公式算完后再写回同一个颜色附件。在 Apple Metal 里，这叫 **[Framebuffer Fetch](https://developer.apple.com/metal/Metal-Shading-Language-Specification.pdf)**（着色器形参标上 `[[color(n)]]`），而且因为数据此时正稳稳躺在当前 Tile 的片上 SRAM 里，硬件执行它几乎零开销。更进一步，如果同一个 Draw Call 里的多个三角形（比如 PencilKit 的连续笔触条带 `TRIANGLE_STRIP` 或多实例绘制）在同一个像素上发生重叠，Metal 还允许着色器把读写放进一个 **Raster Order Group（`[[raster_order_group(k)]]`)** 里，由硬件保证同一像素上的片元严格按提交光栅顺序串行执行，后一个片元看到的必然是前一个片元刚刚写完的新颜色，绝不发生竞态。

Vulkan 里可以把附件声明成输入附件，用 [`subpassLoad`](https://docs.vulkan.org/spec/latest/chapters/renderpass.html) 读当前像素。可要是两个重叠的图元在同一次绘制里先后改这个像素，后一个能不能读到前一个刚写的值？要看 [光栅顺序附件访问](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_rasterization_order_attachment_access.html) 等能力和具体用法。[`VK_EXT_attachment_feedback_loop_layout`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_attachment_feedback_loop_layout.html) 解决的是反馈环路采用什么布局，单靠布局不能让两个片元排好队。[iDroid 选择读取路径的补丁](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/patches/metal2vulkan/Prefer-ordered-input-attachments-over-bare-feedback-.patch#L4-L22)正好讨论了为什么有支持时优先用前一种。

先看 v0.12.0 留下的两个真机例子。[Adreno 840 上的记录](https://github.com/tiann/iDroid/blob/v0.12.0/gpu/patches/metal2vulkan/Own-inputs-a-single-sample-pass-of-several-colours-l.patch#L4-L13)里，清屏和写入走了直接渲染，`subpassLoad` 却从没有初始化的片上存储读。项目在绘制前加一个引用相同附件的空 subpass，用 [`VK_DEPENDENCY_BY_REGION_BIT`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L3095-L3103) 建立依赖。后来在 [Adreno 830 上](https://github.com/tiann/iDroid/blob/v0.12.0/gpu/patches/metal2vulkan/Own-inputs-use-two-subpasses-for-single-colour-passe.patch#L4-L17)，连只有一个颜色附件的局部更新也遇到了这个问题。

多出来一个 subpass 会影响什么？翻一下 [Vulkan 的 Render Pass 兼容性规则](https://docs.vulkan.org/spec/latest/chapters/renderpass.html#renderpass-compatibility)，两个通道都只有一个 subpass 时，可以忽略 resolve 附件引用等兼容性要求。加到两个以后，这个例外就不适用了。再看 [后续的性能修正](https://github.com/tiann/iDroid/blob/v0.12.0/gpu/patches/metal2vulkan/Runtime-defer-Adreno-two-subpass-own_inputs-until-an.patch#L10-L28)，有些通道从头到尾都没读自己的颜色附件，没必要一开始就让它们也承担这笔开销。

到了 v0.15.2，又能在 [Turnip 的 A6xx 补丁](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/patches/mesa/tu-order-rasterization-order-reads-in-GMEM-on-a6xx.patch#L4-L16) 里看到相似的花屏，原因却落在驱动里。前一笔普通绘制刚写完，下一笔要求按光栅顺序读。即便两笔都在 GMEM 路径上，后面仍可能命中 UCHE 里的旧值。这里给没有 subpass fence 的 A6xx 补上了 `FD_CACHE_INVALIDATE` 和 `WFI`。[复测记录](https://github.com/tiann/iDroid/blob/v0.15.2/KNOWN-ISSUES.md#L40-L53)写的是骁龙 870，865 和 888 还没测。

#### 第二组冲突：Apple AIR → SPIR-V 编译、Vulkan 版本降级重写、BDA 与广色域 `XR10`

Metal 着色器并不是以明文源码形式塞进 iOS App 的，Xcode 在编译期就先把 Metal Shading Language 编译成了苹果基于 LLVM Bitcode 改造的中间表示——**AIR（Apple Intermediate Representation）**，打包进 [`.metallib`](https://developer.apple.com/documentation/metal/mtllibrary) 文件（或在运行期由 Metal 编译器生成）。因此 Metal → Vulkan 翻译栈的核心前端，是一套完整的 **AIR → [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html) 编译器**：把 AIR 里的类型、静态内联采样器（`constexpr sampler`）、纹理指令、线程组共享内存（Threadgroup Memory，注意部分计算内核依赖 Metal 保证线程组内存初始清零，Vulkan 并不自动清零，必须在着色器入口补清零指令）逐条降级为合法的 Vulkan SPIR-V 字节码。

与此同时，手机上大量中老端 Android 设备只暴露 Vulkan 1.1 或 1.2，或者只实现了部分 KHR/EXT 扩展，这就要求翻译层同时掌握 **Vulkan [`sType`](https://docs.vulkan.org/spec/latest/chapters/fundamentals.html)/`pNext` 扩展链降级** 与 **SPIR-V 二进制流运行时重写** 两项硬核基本功。在 API 侧，Vulkan 所有新特性都通过结构体头部的 `sType` 与链表指针 `pNext` 挂载并随版本晋升进核心规范：面对老驱动，适配层可以把 [`VK_KHR_synchronization2`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_synchronization2.html) 的 64 位阶段/访问掩码及统一 `ATTACHMENT_OPTIMAL` 布局降级回传统按 Aspect 区分的布局，把 [`VK_KHR_dynamic_rendering`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_dynamic_rendering.html) 翻译成带缓存的 `VkRenderPass2` + `VkFramebuffer`，把 [`VK_EXT_extended_dynamic_state{1,2}`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L17280-L17288) 降级为按状态懒编译的管线变体缓存，并把 [`VK_ARM_rasterization_order_attachment_access`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2633-L2641) 别名映射为 `VK_EXT_` 版本。在着色器字节码侧，**SPIR-V 是一条严格按小端 32 位词排列的线性流**——前 5 个词是定长头（魔数 `0x07230203`、版本号、生成器、ID 上界、Schema），后续每条指令以 `(word_count << 16) | opcode` 编码，且全模块必须严格遵守 Capability → Extension → MemoryModel → EntryPoint → Decoration → Types → Functions 的段序。借由这套规整结构，运行时可以直接做二进制级 SPIR-V 降级：把 SPIR-V 1.5/1.6 降成 1.4（将 `OpTerminateInvocation` 替换为 `OpKill`、显式补注从核心退出的 `SPV_*` 扩展、把 Workgroup 变量静态初始化改写成入口处 [`LocalInvocationIndex == 0`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L1702-L1710) 保护下的 `OpStore` + `OpControlBarrier` 并同步修正 `OpPhi` 的前驱基本块标签）；剥离不支持动态索引芯片的 `*ArrayDynamicIndexing` 能力；把部分芯片会编译崩溃的 `NoPerspective` [`InterpolateAtOffset`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L240-L248) 改写成屏幕空间偏导数公式 $v + \frac{\partial v}{\partial x}\cdot o_x + \frac{\partial v}{\partial y}\cdot o_y$（`dFdx`/`dFdy`）；在缺少 [`storageBuffer8BitAccess`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2553-L2561)/`16Bit` 的旧 Adreno 6xx 上，把 8/16 位缓冲写降级成对所在 32 位字执行**原子 `AND` + `OR`**（防止相邻线程踩坏同一 32 位字里的邻字节）；而在缺少 [`nullDescriptor`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L13717-L13725) 需要着色器手动保护未绑定纹理描述符时，还得注意片元隐式导数与 `textureQueryLod` 是按 **2×2 像素 Quad** 协同计算的，保护分支必须维持 Quad 一致性！

v0.12.0 还记过一次 AirPlay 投屏整张发绿的问题。看 [Adreno 750 的复现记录](https://github.com/tiann/iDroid/blob/v0.12.0/gpu/patches/metal2vulkan/Own-kernels-work-the-YCbCr-store-in-32-bits-where-it.patch#L7-L25)，这台手机的驱动版本是 `0x802fa001`。把问题缩到一道乘法，`-19380 × 2048` 的结果是 `-39690240`，用 64 位补码表示，高 32 位应该全是 1，读成有符号数就是 `-1`。实际读到的却是 `-2049`。再看 YCbCr 的转换系数，色度行恰好要乘负数。补丁把范围放得下的计算改用 32 位，仍需 64 位的全范围亮度行保留下来。

还有一例是 PencilKit 偶尔断笔。[Adreno 830 上的记录](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/patches/metal2vulkan/Adreno-drain-queue-after-compute-buffer-writes-so-BD.patch#L7-L15)里，计算着色器刚写完缓冲区，顶点着色器紧跟着通过设备地址读。项目给涉及缓冲区写入的那部分工作加了 [`vkQueueWaitIdle`](https://docs.vulkan.org/refpages/latest/refpages/source/vkQueueWaitIdle.html)，纯纹理计算仍能继续并行。把整个队列等空的代价不小，读这个补丁时值得留意它特意排除了哪些情况。

在具体特性翻译上，还有三项高频硬骨头：第一是 **GPU 虚拟地址指针（Argument Buffers / [`VkDeviceAddress`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_buffer_device_address.html) / BDA）**——跨进程虚拟化 GPU 时，guest 视角拿到的金属缓冲区地址与宿主机 Vulkan 分配出的真实 `VkDeviceAddress` 不同，翻译层必须在命令解码和参数缓冲重写时把未钉住地址重映射为宿主 `VkDeviceAddress`，且在 Adreno 上计算着色器写入后若紧跟图形着色器经 BDA 读取，普通管线屏障有时不足以刷净缓存，需显式排空队列。第二是 **苹果 10 位扩展范围广色域格式 [`BGRA10_XR`](https://developer.apple.com/documentation/metal/mtlpixelformat) / `RGB10A8_2P`**——它的 10 位通道采用**偏置 `384` 的线性编码**：

$$\text{float} = \frac{\text{code} - 384}{510.0} \in [-0.7529,\; 1.2509]$$

特别注意：**Metal 浮点零值 `0.0` 对应的原始码值是 `384`，而原始码值 `0` 代表 `-0.7529`！** 所以清空一个 `DontCare` 的 XR10 附件为 Metal 零色时，必须写入码值 `384` 而非 `0`。同时因为绝大多数 Android 固定功能混合单元既不懂偏置编码也无法跨双平面（平面 0 存 RGB 10-bit、平面 1 存 Alpha 8-bit）混合，翻译层必须在片元着色器末尾注入可编程混合代码（通过片上读取解码、混合再重新编码写回）。第三是 **双平面 YCbCr 渲染目标、线性纹理行对齐与 PVRTC**——Vulkan 不能直接把 2 平面 4:2:0 YCbCr（`420v`/`420f`/`x420`）当作颜色附件渲染，必须先画进一张 `RGBA16Float` 替身图像，再用 BT.601/BT.709 存储计算核对 2×2 色度块求平均写出；同时 GPU [`VK_IMAGE_TILING_LINEAR`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L2059-L2067) 图像要求硬件行距对齐（[`vkGetImageSubresourceLayout`](https://docs.vulkan.org/refpages/latest/refpages/source/vkGetImageSubresourceLayout.html)，常为 **256 字节**），比 [IOSurface](https://developer.apple.com/documentation/iosurface) 常见的 16/64 字节更严（例如 1170 像素宽的 Safari 瓦片行距 4736 B）；而老旧 iOS 里的 PowerVR **PVRTC** 纹理则在采样前软解码为 `RGBA8`。

#### 第三组冲突：一块内存两边都能访问，GPU 就能读到 CPU 刚写的数据吗？

Metal 的 [`MTLStorageModeShared`](https://developer.apple.com/documentation/metal/mtlstoragemode) 允许 CPU 和 GPU 访问同一份存储。CPU 要改写上一帧还在用的顶点，照样得等 GPU 读完。到了 Vulkan 这边，用 [`VK_EXT_external_memory_host`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_EXT_external_memory_host.html) 导入一段宿主内存，先看导入后选中的内存类型有没有 [`HOST_COHERENT`](https://docs.vulkan.org/spec/latest/chapters/memory.html) 这一位。

举个例子，假定 `nonCoherentAtomSize` 是 64，整块分配都映射了。CPU 改了偏移 60 到 67 的 8 个字节，横跨两个 atom。提交给 GPU 读之前，用 [`vkFlushMappedMemoryRanges`](https://docs.vulkan.org/refpages/latest/refpages/source/vkFlushMappedMemoryRanges.html) 覆盖 `[0, 128)`。反过来要读 GPU 写出的结果，先建立到主机读的内存依赖，等 GPU 工作完成，再对非一致内存做 [`vkInvalidateMappedMemoryRanges`](https://docs.vulkan.org/refpages/latest/refpages/source/vkInvalidateMappedMemoryRanges.html)。相邻的数据也落在同一个 atom 里时，读写顺序要一起安排。仅凭 PIPT 推不出这些步骤可以省。

实际写代码时还有个边界。假如整块 `VkDeviceMemory` 只有 100 字节，刚才那 8 个字节依然放得下，向上取整到 128 却越界了。按 [VkMappedMemoryRange 对范围的要求](https://docs.vulkan.org/refpages/latest/refpages/source/VkMappedMemoryRange.html)，尾端可以正好停在分配末尾。下面假设整块已映射，输入区间非空且在分配内，`offset` 从这次分配的起点算。

```cpp
VkDeviceSize first = offset - offset % atom;
VkDeviceSize end = offset + bytes;
VkDeviceSize pad = (atom - end % atom) % atom;
VkDeviceSize last = end + std::min(pad, allocationSize - end);

VkMappedMemoryRange range{VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE};
range.memory = memory;
range.offset = first;
range.size = last - first;
```

代入 `offset = 60`、`bytes = 8`、`atom = 64`，分配有 256 字节时得到 `[0, 128)`，只有 100 字节时得到 `[0, 100)`。如果你只映射了其中一小段，先检查扩出来的范围还在不在映射里。

再看一个真机上的例子。[iDroid 这份 Mali 补丁](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/patches/metal2vulkan/Runtime-scope-Mali-r49p1-AFBC-and-Shared-heap-workar.patch#L4-L25)记了三台设备的情况。明明 [`driverVersion`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2226-L2234) 都报 `0x0c401000`，其中两个 MediaTek 构建却没复现同样的 [AFBC](https://docs.kernel.org/6.12/gpu/afbc.html) 黑块和滚动闪烁。因此还要比对 [`driverInfo`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2408-L2416)。看到一台机器花屏就把所有 Mali 的压缩都关掉，其他机器也得白白多耗带宽。

那驱动只能导入 DMA-BUF，不能导出合适的共享内存怎么办？[Shared 内存池的新分支](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/patches/metal2vulkan/Runtime-import-Android-dma-heap-for-Shared-pool.patch#L4-L8) 反过来从 `/dev/dma_heap/system` 分配，让 Vulkan 导入。能导入还得再试一遍，CPU 通过另一份 `mmap` 写进去，GPU 能不能读到，反过来又行不行。只有确认 `HOST_COHERENT`，才可以省掉相应的缓存维护。

#### 第四组冲突：OpenGL ES 兼容层降级与 Linux `SYNC_FD`（`VK_KHR_external_fence_fd`）零轮询同步

尽管苹果早已把 OpenGL ES 标记为废弃，仍有大量历史 iOS 应用与游戏引擎在调用 OpenGL ES——真机 iOS 自己其实也是靠一套内部兼容层（详见 `00c` 第 5.3 节）把 OpenGL ES 翻译到底层 Metal 上。这条二级翻译链把三个历史遗留差异带进了 Metal 命令流里：一是 OpenGL ES 支持 **`GL_TRIANGLE_FAN`** 图元拓扑（扇形三角形），而 Metal 和部分 Vulkan 路径不原生支持，必须在命令提交前把顶点展开成普通三角形索引列表；二是 OpenGL ES 的帧缓冲坐标系是**左下角为原点（Y 轴向上）**，与 Metal/Vulkan 的左上角原点正好上下颠倒，必须翻转视口或按自底向上布局存储 Y 翻转颜色附件；三是 OpenGL ES 的裁剪空间深度范围是 **$[-1, 1]$**，而 Metal 与 Vulkan 是 **$[0, 1]$**，必须在顶点着色器末尾做深度重映射。

最后看 CPU 与 GPU 之间的**等待同步**。每一帧命令缓冲区提交给宿主机 Vulkan 队列执行后，guest 线程或呈现线程需要知道“GPU 什么时候算完了”。用朴素的 [`vkGetFenceStatus`](https://github.com/KhronosGroup/Vulkan-Headers/blob/v1.4.321/include/vulkan/vulkan_core.h#L4644-L4652) 轮询会白白烧干整颗 CPU 核心；而即使用现代 Vulkan 1.2 的 **[`VK_KHR_timeline_semaphore`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_timeline_semaphore.html)** 调用 [`vkWaitSemaphores(VK_SEMAPHORE_WAIT_ANY_BIT)`](https://github.com/tiann/iDroid/blob/v0.15.2/gpu/host/vulkan_adapt.c#L2733-L2741)，在部分开源驱动上（例如 Mesa Turnip 的 KGSL 后端由于缺少内核多等待支持 `wait_many == NULL`）底层依然会退化成**每秒上万次唤醒的用户态忙等自旋**！现代 Linux/Android Vulkan 驱动提供的标准零自旋出口是 **[`VK_KHR_external_fence_fd`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_external_fence_fd.html)**（注意与只支持二值信号量的 [`VK_KHR_external_semaphore_fd`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_external_semaphore_fd.html) 区分）：通过 [`vkGetFenceFdKHR`](https://docs.vulkan.org/refpages/latest/refpages/source/vkGetFenceFdKHR.html) 把该次提交绑定的 **[`VkFence`](https://docs.vulkan.org/spec/latest/chapters/synchronization.html)** 导出为一个普通的 Linux **Sync File 文件描述符（[`SYNC_FD`](https://docs.kernel.org/6.12/driver-api/sync_file.html)）**。这个 `sync_fd` 本质上是 Linux 内核 [`dma_fence`](https://github.com/torvalds/linux/blob/v6.12/include/linux/dma-fence.h#L66-L110) 暴露给用户态的句柄，可直接与唤醒用 [`eventfd`](https://man7.org/linux/man-pages/man2/eventfd.2.html) 一起放进 `poll()`/[`epoll_wait()`](https://man7.org/linux/man-pages/man2/epoll_wait.2.html) 统一休眠——GPU 硬件中断一回来，内核自动唤醒 [`epoll`](https://man7.org/linux/man-pages/man7/epoll.7.html)，彻底消灭忙等自旋；而对于 `vkWaitSemaphores` 本身就能在内核干净休眠的驱动，则应跳过每帧 `SYNC_FD` 导出，省下每次提交创建 fd 与 [SELinux](https://source.android.com/docs/security/features/selinux) 校验的系统调用开销。

---

## 本篇要点回顾

至此，本篇已系统梳理了 iDroid 项目所涉及的底层硬件与双内核核心机制：ARM64 EL0/EL1 与异常向量表、AAPCS64 和 Darwin 的可变参、128 B [Red Zone](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms) 与 BSD 系统调用返回槽、用户态异常恢复表与 [`process_vm_readv`](https://man7.org/linux/man-pages/man2/process_vm_readv.2.html)、Linux 与 XNU 系统调用完整物理轨迹与碰撞分析、TLS/TSD/SCS 三方冲突与协程清零修复、LSE/LSE2/非对齐 [`LDAR`](https://arm.jonpalmisc.com/latest_aarch64/ldar.html)/[`CLREX`](https://arm.jonpalmisc.com/latest_aarch64/clrex.html)/PAC/[`LDRAA`](https://arm.jonpalmisc.com/latest_aarch64/ldra.html) 偏移边界/[`PACGA`](https://arm.jonpalmisc.com/latest_aarch64/pacga.html) 异构核与同核异线程 `APGA` 分歧及热打桩/ARM64 哈佛 I/D-Cache 一致性与 CMODX/RCpc/`LRCPC2`/JSCVT/FRINTTS/[`DIT`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-dit.html)/[`SB`](https://arm.jonpalmisc.com/latest_aarch64/sb.html)/[`CNTKCTL_EL1`](https://arm.jonpalmisc.com/latest_sysreg/AArch64-cntkctl_el1.html)、24 MHz vs 19.2 MHz 与三大单调时钟域（`MONOTONIC`/`_RAW`/`BOOTTIME`）、[`RLIMIT_NICE`](https://man7.org/linux/man-pages/man2/getrlimit.2.html) 与异构 [`cpufreq`](https://docs.kernel.org/6.12/admin-guide/pm/cpufreq.html)/[`cpuset`](https://man7.org/linux/man-pages/man7/cpuset.7.html)/[`rseq`](https://docs.kernel.org/userspace-api/rseq.html)/15 字节 `comm`、多级页表/PTE/TLB [Shootdown](https://docs.kernel.org/6.12/core-api/cachetlb.html)、4 KiB vs 16 KiB 文件尾 [`SIGBUS`](https://man7.org/linux/man-pages/man7/signal.7.html)、CoW、[`mremap(0)`](https://man7.org/linux/man-pages/man2/mremap.2.html) 共享别名与私有页在线转共享、[`MADV_DONTDUMP`](https://man7.org/linux/man-pages/man2/madvise.2.html)/[`MADV_REMOVE`](https://man7.org/linux/man-pages/man2/madvise.2.html)/[`PROCMAP_QUERY`](https://github.com/torvalds/linux/blob/v6.12/include/uapi/linux/fs.h#L402-L425)、物理别名与 PoC、[`F_RDADVISE`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/sys/fcntl.h#L294-L295) 提示的处理、前台 `smaps`/[`pagemap`](https://docs.kernel.org/6.12/admin-guide/mm/pagemap.html) 与稀疏 [`memfd`](https://man7.org/linux/man-pages/man2/memfd_create.2.html) [`SEEK_DATA`](https://man7.org/linux/man-pages/man2/lseek.2.html)/`SEEK_HOLE` $\cap$ [`mincore`](https://man7.org/linux/man-pages/man2/mincore.2.html) 换入预热、XNU 延迟回收环、固定基址 `memfd` 继承不变量、ARM64 [弱内存序](https://docs.kernel.org/6.12/core-api/wrappers/memory-barriers.html)、[`futex`](https://man7.org/linux/man-pages/man7/futex.7.html) 无 Lost Wakeup 证明、抗崩溃锁与 [`MADV_WIPEONFORK`](https://man7.org/linux/man-pages/man2/madvise.2.html)、多线程 [`fork`](https://man7.org/linux/man-pages/man2/fork.2.html)/[`_exit`](https://man7.org/linux/man-pages/man2/_exit.2.html) 静止与 [`__cxa_guard_acquire`](https://itanium-cxx-abi.github.io/cxx-abi/abi.html) 死锁、线程组长退出变僵尸 `Z`、XNU [`ulock`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/sys_ulock.c#L495-L527)/[`psynch`](https://github.com/apple-oss-distributions/xnu/blob/xnu-11215.81.4/bsd/kern/syscalls.master#L453-L462)、Seqlock/`alignas(64)`/`POLLRDHUP`/管道撤销栅栏/`O_DIRECT`/[`SO_PASSCRED`](https://man7.org/linux/man-pages/man7/unix.7.html)、256 KiB 对齐 [`sigaltstack`](https://man7.org/linux/man-pages/man2/sigaltstack.2.html)/[`BRK`](https://arm.jonpalmisc.com/latest_aarch64/brk.html) 单步重装/[`SIGSEGV`](https://man7.org/linux/man-pages/man7/signal.7.html) vs `SIGBUS` 与 4.19 `CONFIG_SPECULATIVE_PAGE_FAULT`/[`rt_sigreturn`](https://github.com/torvalds/linux/blob/v6.12/arch/arm64/kernel/signal.c#L962-L974) 掩码陷阱/[`sigpending`](https://man7.org/linux/man-pages/man2/sigpending.2.html)/`__sigwait`、`SCM_RIGHTS` `ETOOMANYREFS`/传统记录锁 vs [OFD](https://man7.org/linux/man-pages/man2/F_SETLK.2const.html) 锁/[`O_PATH`](https://man7.org/linux/man-pages/man2/open.2.html)/POSIX-Darwin 二进制结构体 ABI/`PR_SET_PDEATHSIG`/`waitid`/多线程 [`execve`](https://man7.org/linux/man-pages/man2/execve.2.html)/文件系统崩溃全零盘区与 [SQLite](https://www.sqlite.org/atomiccommit.html) WAL/[`evdev`](https://docs.kernel.org/input/event-codes.html) 协议/RFC 3394+5649+8439+2104 密码原语与规范 DER、Linux vs XNU 同构破裂表与跨微虚拟机底座，以及移动 GPU [TBDR](https://developer.apple.com/documentation/metal/tailor-your-apps-for-apple-gpus-and-tile-based-deferred-rendering) 微架构、Adreno FlexRender 与 Render Pass 兼容性、Adreno 编译器缺陷、TBDR 分裂屏障与次级 CB、Vulkan [`pNext`](https://docs.vulkan.org/spec/latest/chapters/fundamentals.html) 降级与 [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html) 二进制流重写、`XR10` `384` 偏置与 YCbCr 替身、非一致内存的可见性与同步和 [`VK_KHR_external_fence_fd`](https://docs.vulkan.org/refpages/latest/refpages/source/VK_KHR_external_fence_fd.html) ([`SYNC_FD`](https://docs.kernel.org/6.12/driver-api/sync_file.html)) 同步。

底层硬件（CPU + 内存 + GPU）与双内核骨架已经彻底闭合。下一篇 [**iDroid 基石（二）：Zygote/ART、沙箱、Binder 与图形外设**](/posts/2026/android-internals/) 将从 Linux 往上攀升，完整拆解 Android 全栈内部原理。
