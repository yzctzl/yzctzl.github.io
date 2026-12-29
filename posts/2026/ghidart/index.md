---
title: "Ghi-Dart：Ghidra 上的 Dart AOT 逆向插件架构与实现"
date: 2026-10-26
featured: true
tags: ["Dart", "Flutter", "Ghidra", "Reverse", "AOT"]
description: "不依赖 Dart SDK 编译环境，直接在 Ghidra 内部把语言模型、快照与机器码元数据、缺失控制流、物理 ABI 和 SSA 数据流打通，让 Ghidra 原生反编译器自己输出接近 Dart 源码逻辑的 C 伪代码。本文按从加载到反编译输出的实际链路，拆解 ghidart 的设计取舍与模块架构。"
---

平时逆向普通 Android `so`，套路大家都很熟：搜字符串、看交叉引用、进函数按 F5，顺着参数和结构体偏移一路往下看就行。但拿到 Flutter 的 `libapp.so`，这套经验基本全废——字符串在文件里能搜到，交叉引用却是空的；好不容易摸到业务函数，反汇编里根本没出现那个字符串地址；切到反编译窗口更没法看，原本一个参数的函数冒出七八个 `param`，栈读写全是莫名其妙的指针加减，读字段清一色是 `*(uint *)(x0 + 7)`，动态调用缩成一句既没对象也没参数的 `(*GDT[...])()`。

拿一行最简单的 Dart 代码看一眼，就能明白 Dart AOT 跟普通 C/C++ 编译产物差在哪：

```dart
@pragma('vm:never-inline')
String greet(bool flag) => flag ? '你好 Dart' : 'Hello Dart';
```

Dart 3.13.7 编出来的 ARM64 AOT 机器码一共就 5 条指令（下文地址均用相对映像基址的 RVA）：

```asm
11705c  tbnz  w1, #4, 0x117068
117060  ldr   x0, [x27, #0x5838]
117064  b     0x11706c
117068  ldr   x0, [x27, #0x5840]
11706c  ret
```

文件里 `'你好 Dart'` 从 `0x15ad6` 开始，`'Hello Dart'` 从 `0x164c1` 开始，中间差了 `0x9eb` 字节；指令里的偏移却只差 `8` 字节（`0x5838` 和 `0x5840`）。因为 Dart VM 专门拿 `x27` 存全局对象池基址（`PP`，ObjectPool，x64 上用的是带 `+1` 标签的 `R15`），那两个偏移读的是运行时反序列化出来的两个指针槽，不是静态文件里的字符串本体。App 启动时，VM 会把 `libapp.so` 里打包好的序列化堆镜像（Snapshot，快照）还原成运行时对象和常量池，业务代码全通过 `PP` 间接取值。静态文件里压根不存在运行时 `PP` 指向的那块内存，常规工具自然建不出交叉引用。

至于反编译里满屏的 `*(uint *)(x0 + 7)`，则是 Dart 的指针打标规则：为了在 GC 和动态类型里快速区分小整数和堆对象，Dart 把所有值的最低位拿来做标记——最低位为 `0` 是小整数（`Smi`，实际数值左移了 1 位，所以源码里判断 `length != 1`，汇编里常见 `!= 2`）；最低位为 `1` 才是堆对象指针。所以 `x0` 比真实对象首地址大 `1`，指令里的 `[x0, #7]` 是在抵消掉 `+1`，实际读的是对象偏移 `8` 的字段。开启指针压缩的 64 位程序里，字段里只存 32 位低地址，读出来还要拿压缩堆基址寄存器 `HBS`（ARM64 的 `x28`）左移 32 位加回去，才能拼回完整 64 位地址。

圈里大家常用的 Blutter 解决这个问题的思路很直接：按快照里的 `snapshot_hash` 拉取对应 commit 的 Dart SDK C++ 源码自己编译，直接借用 VM 自己的反序列化器和头文件把对象池、类布局、函数名导出来，再做汇编模式匹配，吐出文本伪 IL 注释和 IDA/Frida 脚本。碰上标准官方 SDK、没混淆的 App，Blutter 确实好用，连 VM 线程结构体里 `stack_limit` 这种精确字段名都能直接带出来。

但它在实际逆向里有两个绕不过去的限制。第一，强依赖对应版本的 C++ SDK 编译环境，遇到刚发的新版本、冷门小版本或者 Shorebird 这种魔改 Flutter 引擎，编不出匹配 SDK 就卡住了；第二，**那些伪 IL 注释只是贴在反汇编旁边的纯文本，进不了反编译器的 SSA 数据流**。样本一旦开了混淆抹掉函数名，F5 还是按 C ABI 瞎猜栈和参数，大函数里追跨函数返回值和字段偏移依然很折磨。

我写 [ghidart](https://github.com/yzctzl/ghidart) 走的是另一条路：**不依赖 Dart SDK 编译环境，直接在 Ghidra 内部把语言模型、快照与机器码元数据、缺失控制流、物理 ABI 和 SSA 数据流打通，让 Ghidra 原生反编译器自己输出接近 Dart 源码逻辑的 C 伪代码。** 快照解不开时能逐级降级继续干活；手里有 `b4a.json` 时也可以直接导入，叠加到同一批 Ghidra 函数和对象上补全线程字段名和 Listing 注释，不建第二套平行符号。

之所以选 Ghidra 而不是大家更常用的 IDA Pro，纯粹是被底层改造成本决定的。Dart AOT 偏离标准 C/C++ ABI 太远：ARM64 托管代码不用硬件 `sp`，而是拿 `x15` 当托管栈指针（`VMSP`，硬件 `sp` 留给 C++ 运行时和信号处理），还常驻了五六个 VM 全局寄存器——`x21 (GDT)` 存全局虚方法分发表、`x22 (NULL)` 存 `null` 单例地址、`x26 (THR)` 存当前 Dart 线程状态结构体（类似 TLS）、`x27 (PP)` 存对象池、`x28 (HBS)` 存压缩堆基址；x64 上也是类似格局（`R14` 存 `THR`、`R15` 存 `PP`、`R10` 存参数描述符、`R12` 存当前代码对象）。

熟悉 IDA 的朋友都知道，想把 Hex-Rays 默认的 `sp` 栈模型全换掉，再去长期维护四五套非标准调用约定和动态常量折叠，只能在 Microcode 层到处插补丁，而且非常依赖黑盒优化器的未公开细节。而在 Ghidra 里，处理器指令怎么解码并翻译成中间代码（**P-code**，可以类比 Hex-Rays 的 Microcode），是通过一套叫 **SLEIGH**（`.slaspec`/`.sinc`）的文本规则定义的；默认寄存器与分析器开关写在 `.pspec` 里；栈指针、全局寄存器和调用约定写在 `.cspec` 里；加载器按什么条件自动匹配语言写在 `.opinion` 里。不用重写指令解码器，直接 `@include` 官方 AArch64 和 x86-64 的 SLEIGH 源码就能派生出 `AARCH64:LE:64:dart` 和 `x86:LE:64:dart`。

更关键的是，Ghidra 的反编译器完全开源，还留了两个很顺手的原生扩展口子：一个是 **`PcodeInjectLibrary`**，允许插件在反编译阶段针对特定指令地址动态替换或插入一段 P-code（类似 Microcode hook，分针对单条自定义操作的 `callotherfixup` 和针对函数调用的 `callfixup`）；另一个是原生 **`ConstantPool`**（`CPOOLREF` 机制，本来是 Ghidra 给 Java/Dalvik/CLR 这类托管语言准备的常量池接口），只要在 P-code 里吐出 `CPOOLREF`，反编译器就会回调插件查表，直接把池读取折叠成带类型的 C 字符串或常量字面量。再加上 Ghidra 自带命令行无头模式 **`analyzeHeadless`**，可以直接在 Gradle 里拉起真实反编译器，拿几十个版本的真实样本跑端到端自动化回归，以后 Dart SDK 升级改格式，改完代码跑一遍测试心里有底。

下面顺着一份 Dart AOT 文件从加载到输出原生伪代码的实际链路，把每个关键环节是怎么做的、为什么常规办法会翻车讲清楚，最后再单独用一个完整架构图把整套系统的模块组织方式彻底摊开。

---

## 进反编译器之前：加载、语言模型和分析器隔离

写 Ghidra 反编译插件有个很实在的教训：必须在 Ghidra 默认分析器动手之前，把底层的运行环境定死。要是等 Ghidra 先按 C/C++ 的直觉把函数切碎、把参数猜歪甚至直接卡死，后面再想修补就非常别扭。

加载 ELF 时，插件没有自己重造 ELF 解析器，而是直接继承 Ghidra 官方的 `ElfLoader`，段映射、节区和重定位全交给官方，只在识别阶段检查符号表是否命中 Dart AOT 的三种合法布局：分离布局（VM 和 Isolate 各自一对 Data/Instructions，共 4 个符号）、合并布局（`_kDartSnapshotText`/`_kDartSnapshotData` 2 个符号），以及按需加载的延迟单元（仅 Isolate 2 个符号）。光看符号名还不够，必须顺着 ELF 的 `PT_LOAD` 把虚拟地址换算成文件偏移，现场读 Data 起点 4 字节校验快照魔数 `0xf5 0xf5 0xdc 0xdc`，全过才通过 `.opinion` 自动挂载 Dart 语言（Mach-O 直接用 Ghidra 原生加载器手动选架构切片和 Dart 语言）。

这里踩过一个挺低级的坑：早期做原生 C 调用恢复时，顺手用 `getExecutableFormat().contains("PE")` 判断是不是 Win64 ABI，复查代码才反应过来——**Windows 桌面版 Flutter 的 AOT 主二进制 `data/app.so` 本身就是 ELF 格式，不是 PE！** 拿容器格式猜 OS，结果把 Windows 样本全按 Linux SysV ABI 拆错了参数。所以后来彻底把文件格式、CPU 架构、目标 OS 和原生 ABI 拆开判断，绝不靠文件头猜 ABI。

进了语言和编译器规格层（`.slaspec`/`.pspec`/`.cspec`），核心就是把 Dart VM 的物理约定告诉 Ghidra。ARM64 上在 `.cspec` 里把 `<stackpointer>` 切到 `x15 (VMSP)`（同时保留物理别名 `x15`，连调试器不冲突），把 `PP`/`THR`/`GDT`/`NULL`/`HBS` 放进 `<global>`，反编译器就不会再把它们当成函数形参列出来；顺手在 `.slaspec` 里给 `x22 (NULL)` 高 32 位叠个 `NULL_HI` 别名，免得反编译器做 32 位比较后冒出 `uRegister000040b4` 这种原始寄存器偏移名。像 Dart 2.13 时代短暂用 `x23` 当堆基址的历史变体，以及 x64 上不同寄存器的写屏障模型，都由 Gradle 构建脚本从单一源模板自动生成，省得手工维护多份 `.cspec` 改漏了。

调用约定也按 Dart 实际存在的调用形态在 `.cspec` 里拆开：普通托管调用走 `__dart`，把 Dart 16 字节双值返回（`kPairOfTagged`，比如 Record 返回）映射到 Ghidra 的拼接寄存器空间（`join` space），把 `x4`（参数描述符）、`x0`（闭包对象）、`x8`（类型测试）和写屏障槽寄存器列为隐含输入，按活跃度恢复而不是硬算成位置形参；Dart 做 `is`/`as` 类型检查调的专用桩（`TypeTestingStub`）走 `__dart_type_test`，只标出成功时保留的寄存器；托管代码切回 Dart VM C++ 运行时的 `RuntimeEntry` 走 `__dart_runtime_entry`，配上 `<datatype name="struct" minsize="17"/><convert_to_ptr/>` 还原 AAPCS64 对 32 字节 `NativeArguments` 结构体的间接传址；包装原生调用的 `NativeCallInstr` 走 `__dart_native_entry`，直接拿当前托管栈顶当返回位置，不虚构 CPU 返回寄存器。

SLEIGH 指令特化这块必须特别小心，因为语言层改一行，全程序所有同编码指令都会受影响。我们的底线很死：**只改两类——要么比特级语义和硬件完全等价，要么没命中证明条件时退化成原样不变。** 实战里下面这几处收益最大：

一个是 x64 的 `MOVAPS` 和 `XORPS`。之前测开源项目 LocalSend 的 `FileTransferNotifier.getProgress`，明明已经把返回值正确恢复成了 `double`，ARM64 上干干净净，Linux x64 上最后一行却死活吐出 `return (double)CONCAT44(uVar7, uVar6);`。扒原始 P-code 才看明白：Dart x64 编译器习惯用 `MOVAPS` 搬运 64 位 `double`、用 `XORPS` 异或自己造 `0.0`，但 Ghidra 官方 `ia.sinc` 是按 SSE 单精度向量写的，把这两条 128 位指令拆成了**四个 32 位通道**分别操作。反编译器顺着四个 32 位子寄存器一路做切片，哪怕上游是完整的 64 位 `double`，过一遍 `MOVAPS` 就被劈成高低两半，最后只好用 `CONCAT44` 拼回去。在 `x64dart.slaspec` 里把 `MOVAPS` 和 `XORPS` 改写成完全等价的**两个 64 位通道**，硬件语义一比特没变，整个 x64 语料库里的 `double CONCAT44` 直接归零。

另一个是 Ghidra 反编译器特有的栈追踪毛病。x64 Dart 函数开头常用 `CMP RSP, [THR + stack_limit]; JBE slow` 检查栈溢出，直接拿裸 `RSP` 比较会让 Ghidra 误以为代码取了当前栈帧的地址（生成 `&Stack[-frameSize]`），一旦 Ghidra 把栈变量标成“被取过地址”（内部叫 `addrTied`），优化器就不敢再把它们合并成普通局部变量或寄存器，伪代码瞬间多出一堆乱七八糟的栈读写。同样，Dart 原地调一个不触发 GC 的 C 函数（inline C-leaf 调用，代码生成叫 `EnterCFrame..LeaveCFrame`）时，会先压 `FP` 再做 `sp & ~15` 对齐；Ghidra 一看动态按位与对齐栈指针，跨过 C 调用后就会在保存的 `FP` 栈槽上插一道 `INDIRECT` 屏障（意思是“这个调用可能把栈内存改脏了，前后关系断开”），直接把 `FP` 跟丢，整个函数的参数全没了。

我们的解法利用了 SLEIGH 的自定义占位操作（`define pcodeop`，即 `CALLOTHER` userop）：给这几条指令套上 `dart_stack_ptr` 和 `dart_cframe_save_fp`/`align`/`restore`。在未经证明的普通位置，它们原样按硬件语义执行，绝不影响反汇编和其他指令；只有在分析期明确证明属于栈检查或完整 C-frame 配对、且对齐后的 `SP` 绝不被任何栈传参或取址观察到时，`PcodeInjectLibrary` 才通过 `callotherfixup` 在反编译期把它们替换成线性栈操作，稳稳保住 `FP` 和参数。

除此之外，ARM64 上把旧版 Dart 常用的 `b.al` 改为无条件 `goto`（避免官方生成 `CBRANCH true` 多出假 fallthrough 边把相邻块串坏），把 Smi 解包 `sbfx xD, xN, #1, #31` 展开成显式低位符号扩展再算术右移；x64 上在证实的 5 指令 GC 写屏障（`StoreBarrier`）里暴露掩码 `<= 0x3f` 消掉 `extraout_R11`；所有 64 位 `PP` 读取指令后面挂一个恒等占位 `dart_pool_value`，原始 `LOAD` 原样保留，在仿真和普通分析里它什么都不干，只有进反编译器时才由 `callotherfixup` 决定要不要换成 `CPOOLREF` 折成常量。

最后还得把几个不适合 Dart 的 Ghidra 官方默认分析器挡在外面。大型 Flutter App 一导入，官方的 `Stack` 和 `Basic Constant Reference Analyzer` 碰到几千行的 Dart 函数极容易卡死甚至耗尽符号地址空间；`Call Convention ID` 会把 Dart 方法误认成 C++ 的 `__thiscall`；`Non-Returning Functions` 会误判异步函数截断调用者。我们在 `.pspec` 里关掉它们的默认全库扫描，换上带边界过滤的包装分析器（`DartNativeStackAnalyzer` / `DartNativeReferencesAnalyzer`），根据已发布的 Dart 函数边界把托管代码区过滤出去，只放行真正的原生 C/C++ 函数。

---

## 不编译 SDK，怎么把快照解开并落库

底层配好后，马上遇到的现实问题是体量：一个正常 Flutter App 动辄两三万个函数，导入期不可能全量拉起反编译器。所以导入期只跑程序级静态恢复，全程不反编译，先把函数边界、类布局、对象图、全局 `PP`/`THR` 索引和字符串交叉引用铺平。

不熟悉 Dart VM 的话，可以把 Snapshot 理解成一份编译期提前序列化好的静态堆镜像，里面存着程序全部的类、函数、代码段描述、字符串、常量对象、全局对象池和虚方法分发表。因为对象间存在循环引用（比如函数指着代码、代码又指回函数），快照流分三段：**Alloc** 按类分组（cluster）把空壳一个个建出来并顺次分配 `refId`（类本身的编号叫 `CID`），顺带读出整数等纯值；**Fill** 按同顺序填入字段引用、标量和字符串正文；**Roots** 按固定顺序写出全局 `ObjectPool`、VM 内置桩、静态字段表和分发表，末尾对齐后通常紧跟只读数据区。解码全过程有四套坐标绝不能混：文件/流偏移、相对映像基址的 RVA、只在当前快照作用域内有效的 `refId`，以及 `PP`/`THR` 字节偏移（别忘了 x64 `R15` 上带着 `+1` 标签）。

拿开头 `greet` 的两个字符串往前多看一字节，就能看出快照里字符串的存法：

```text
00015ad5   8f  60 4f 7d 59 20 00 44 00 61 00 72 00 74 00
000164c0   94  48 65 6c 6c 6f 20 44 61 72 74
```

`8f` 和 `94` 是无符号变长整数（每次读 7 位、最高位为 1 结束），去掉最高位得 `0x0f` 和 `0x14`。在这一代内联格式里，最低位标示字符宽度（1 双字节、0 单字节），右移一位才是长度：`0x0f` 是 7 个 UTF-16LE 码元（`"你好 Dart"`），`0x14` 是 10 个 Latin-1 字节（`"Hello Dart"`）。按 C 字符串遇 `\0` 截断，第一行到空格就断了，第二行则会吞掉下一个对象。所以解析器严格区分长度前缀和正文位置，只把正文定义成显式长度的 `dart_chars8` / `dart_chars16le`。

用纯 Java 写一套横跨 Dart 2.10 到 3.14.5 的解析器，真写起来才发现：**最坑的不是解不开报错，而是挑错了版本格式却刚好读到 EOF，把几万个对象和字段偏移静默解析错了。**

为了不编译 25 个 Dart SDK 还能吃下未知 `snapshot_hash`，我们把 2.10–3.14.5 之间演化过的格式差异（三代 cluster 标签编码、头部计数字段数、Fill 引用编码、CID 表、三种 Code 封装和对象布局）收敛成声明式的 `DartVersionProfile`，并定了一条硬规则：**`snapshot_hash` 只用来把匹配的 Profile 排到候选首位加速，绝不当作合法性证明。** 每个候选必须过完一整套结构校验：分离布局下 Isolate 的基础对象数等于 VM 对象总数、Alloc 分配总数精确等于头部声明、Fill 期间冗余长度字段互校、Roots 读完后剩余字节正好归零且 `global_object_pool` 的 CID 确为 `ObjectPool`、指令表所有 PC 对齐并落在已映射可执行内存。面对未知 hash（或 hash 提示失败）时，解析器绝不在第一个跑到 EOF 的候选上停手，而是跑完所有兼容候选，把每个成功候选解出来的全部对象、指令表、代码范围及算出的类/字段布局拼在一起算 SHA-256 语义摘要。多个候选语义摘要完全一致才放行；哪怕只有两个候选都能读到 EOF 但解出了不同字段布局，直接报歧义拒绝发布。

这套靠结构锚点不靠 hash 死绑的做法，在测真实 **Shorebird**（热更新魔改 Flutter 引擎）的 `libapp.so` 时直接立功了。当时跑分离布局和 Dart 3.13.7 合并布局的 Shorebird 样本，Alloc 和 Fill 全绿，偏偏全挂在最后的 Roots，不是报 `global_object_pool` 类型不对，就是报末尾多出 1 字节 `0x80`。扒开流一看，Shorebird 在 Roots 里增删了 VM 内置桩和预定义符号，分发表末尾还多写了个变长编码的 `0`（`0x80`），按固定下标读必然全错位。

我们没有去硬编码 Shorebird 版本号，而是抓流里不变的物理锚点：Dart 预定义符号区末尾固定跟着 ASCII `0x00..0xFF` 的 256 个单字符对象，沿字符串引用读到第一个非字符串停下、倒数 256 项逐个验值就能锁死终点；合并快照的内置桩表紧挨着 `true`/`false`/`null` 三个 API 句柄，而对应的三个常量对象前面早就读出来了，沿 Code 引用扫到连续这三个值就能准确切出桩表边界，保住后面的对象池和分发表。更保险的是，就算桩总数碰巧跟官方一致，也必须拿 Fill 阶段独立记进 Code 的 `LazyCompile` 和 `UnknownDartCode` 两个 `refId` 复核顺序；确认变了之后，才按 `snapshotHash` 精确配对同目录同架构的 `libflutter.so`（Windows 上是 `flutter_windows.dll`），直接读引擎里的 `StubNames` 表校准名字。至于按需加载的延迟加载单元（`*.part.so`），则沿父文件链重建父引用表，再解码延迟代码与全局池补丁。

万一真撞上还没适配的新 cluster 或损坏流，L2 坚决不盲跳——不知道长度跳过只会让后面几万个 `refId` 全乱套。此时按三级退路兜底：分离布局先保留完好的 VM 快照；再绕过损坏的对象流，直接从头部偏移去读只读区里独立的指令表（`InstructionsTable`）恢复函数区间（靠首个 PC 严格等于代码段起点，反向确定是 16 字节还是 32 字节对齐，否则最后一段代码上界都会算错）；实在连指令表都没有，最后交给零快照依赖的 L1 机器码发现器，按入口优先级追踪函数体、识别 FFI 回调表、处理共享返回尾段，同时记下哪些是 L1 自动建的边界，以后 L2/L3 补齐时可安全替换，却绝不动用户手工改过的函数。

数据落进 Ghidra 数据库同样有几处针对 Ghidra 特性的关键设计。同一个 Dart 函数载荷常挂着好几个入口（正常入口 `normal`、跳过参数类型检查的 `unchecked`、单态入口、异常入口），建函数时只在主入口建函数体、其余入口打标签，防止把函数切碎导致反编译丢掉前序准备。

另一个坑是交叉引用污染：快照里有几十万条对象间引用（比如“实例引用字符串”、“池引用类”），如果直接建成 Ghidra 原生 XREF，在字符串上查交叉引用就会被满屏的 `OTHER:...` 淹没，真正读它的汇编指令全找不着。好在 Ghidra 允许在**非加载地址空间（`OTHER` 空间和覆盖内存块）**里建虚拟段，既不跟真实 RAM 地址冲突，也不污染调试器模块映射。于是我们把所有快照对象身份全部放进非加载的 `DartObjects_vm`/`DartObjects_isolate` 块里，对象间关系存进独立双向属性索引给浏览器分页查，原生 XREF 里只留干净的代码引用。

类布局按目标压缩词宽（4 或 8 字节）在 `/Dart/L2` 下发布成 Ghidra 原生 `StructureDataType`。Tagged 字段槽故意用 `DartTagged32`/`DartTagged64` 整数 typedef 而非裸指针，避免带 `+1` 标签或 Smi 的槽骗过反编译器；而且字段布局只沿 `extends` 继承链共享，绝不顺着 `implements` 接口传偏移——Dart 的 `implements` 只保证方法签名，内存布局完全可以不同。最后，在不反编译全程序的前提下，对确认不改写 `PP` 的代码区做直线基本块级轻量 P-code 扫描，识别跨指令拼出来的大偏移 `PP` 访问（比如 `add x16, x27, #hi; ldr x0, [x16, #lo]`），在真实文件字节处定义显式长度字符串并建一条从指令直指字符串的 DATA XREF；同时在非加载覆盖空间建未初始化的 `DartSlots_PP`/`DartSlots_THR` 偏移锚点（原位显示 `??`，绝不伪造文件字节），方便双向查找读写同一偏移的所有代码。

---

## 跑参数识别之前，先把缺失的控制流和物理 ABI 补齐

导入建图跑完后，搜字符串、看函数和交叉引用都可用了。真正要把伪代码修到能对照源码读，是在目标函数上运行 **Dart → Analyze Functions…**。为了不顺着调用图拖垮整个程序，这里限定了一个有界调用邻域（`localCallGraph`）：从选中的函数出发，沿调用图往下最多扩 2 层、上限 128 个函数、总预算 30 秒，按依赖自底向上准备被调用函数，最后回到目标函数做完整恢复。

Ghidra 内置了一个基于反编译器的参数自动恢复命令 `DecompilerParameterIdCmd`（能沿调用图自底向上推形参和返回值），但如果直接把它往 Dart 函数上糊，十有八九会翻车：一是 Dart 有几类控制流反编译器压根看不见，CFG 本身是残缺的；二是函数里插着一堆非标准运行时辅助调用，不先把它们的栈和寄存器副作用交代清楚，参数推断立刻就跑偏。

先看反编译器看不见的三类控制流。第一类是 **Dart 的 `Int32 TypedData` Switch 跳表**。在 LocalSend 的 `AppLocaleExt.getLocaleName()` 里，源码是个 59 分支的枚举 `switch`，返回 59 种语言名。原版 Ghidra 反编译出来只剩一句：

```c
/* WARNING: Could not recover jumptable */
/* WARNING: Treating indirect jump as call */
(*(code *)((long)*(int *)(TypedData_59x4B_pp_26ea8 + lVar1 * 2 + 0x17) + 0x49aa50))();
return;
```

59 个分支全没了。看 Dart SDK 的 `IndirectGotoInstr::EmitNativeCode`（ARM64 和 x64 原理一致）：Dart 不生成常规 C 跳表，而是把每个分支相对当前 `Code` 入口的有符号 32 位偏移塞进一个 `Int32 TypedData` 数组放进对象池，运行时拿 Smi 索引取偏移、加 `Code` 基址再间接跳转。我们手里本来就有快照里的 `TypedData` 和 `Code` 范围，核对好 `TypedData` 的精确 CID（防止把 `Float32`/`Uint32` 数组误认成跳表）、确认算出的目标全落在当前代码载荷内，就能把这 59 个目标交给 Ghidra 做跳表恢复；更新函数体时还要合并保留 L2 补进来的异常块，别被 `setBody()` 一把冲掉。不过第一次跑完还有个小坑：59 个分支全出来了，里面却全是裸的 `*(undefined8 *)(PP + 0x26eb0)`，一个字符串都没解出来。原因很简单——导入期跑全局 `PP` 扫描时，这 59 个分支还没并进函数体，缺池槽引用。把新发现的基本块重新喂给 `PP` 扫描并接回常量池后，ARM64 和 x64 两边都完整吐出了 59 个语言字符串：

```c
case 0x40:
    DVar2 = "English";
    break;
...
case 0x2e0:
    DVar2 = "简体中文";
    break;
case 0x2ec:
    DVar2 = "繁體中文 (香港)";
    break;
```

第二类看不见的控制流是 **`try`/`catch` 异常边**。Dart AOT 抛异常不走显式跳转指令，而是类似 C++ 异常表，运行时由 VM 查快照里的 `PcDescriptors` 和 `ExceptionHandlers` 直接把 PC 切到 catch 入口。以前看 LocalSend 的 `createMessagePreview`（`try { return utf8.decode(bytes); } on FormatException { return null; }`），整个异常路径直接消失。现在把校验过的受保护调用点接入 `PcodeInjectLibrary`（光 LocalSend macOS ARM64 一个样本就校验出 2,095 条有效边），在调用后注入条件分支 `dart_exception_thrown()` 跳到 handler 并提供异常与堆栈对象，伪代码里就能清楚看到 `decode`、类型判断和重新抛出。不过得把边界说透：Dart VM 进 catch 块前还会执行一张局部变量搬运表（`CatchEntryMoves`），把外层局部变量从寄存器、栈槽或常量池搬到 catch 入口期望的位置。这部分数据迁移目前还没回放，也就是说 `catch` 块里如果用了 `try` 外面的局部变量，现在保证了控制流存在，还不能保证那个变量的值跟源码一致。所以诊断信息里把“定位 handler”、“接入控制流”和“回放 `CatchEntryMoves`”拆开显示，绝不拿第一步当成全做完了。

第三类是 **Async 函数的伪 `noReturn` 截断**。LocalSend 里有个 `Future<Never> exitApp() async { await releaseRenderCheck(); exit(0); }`。因为末尾调了 `exit(0)`，Ghidra 直接把它标成了不返回，导致调用者 `onWindowClose` 后面的 `await exitApp()` 被整个删掉。实际上 Dart 的 `async` 函数在第一次 `await` 挂起时，就会通过挂起桩（`SuspendStub`）把 `Future` 返回给调用者，它必然会返回。识别出 `SuspendStub`（x64 上结合其 `kResumePcDistance == 5` 的两流特征）并纠正错误的 `noReturn` 标记后，调用者里的 `uVar3 = exitApp(); Runtime::isolate::Stub_Await(uVar3);` 就完整接上了。

控制流补齐后，按顺序恢复三类非标准物理契约，把参数识别前的干扰清理干净。第一类是靠 L2 元数据识别的内置桩：不看符号名，只看对象图里证实的根角色和类型归属，把栈检查、越界报错、静态字段初始化等标上精确原型——比如 `InitStaticField` 老 SDK 用 `x0` 传 Field、新 SDK 改成了 `x2`，我们不靠 snapshot hash 猜版本，直接看目标桩开头几条指令确认实际入参寄存器。

第二类是零快照依赖的机器码 Helper 识别：除了写屏障和对象分配桩，最麻烦的是那些会直接改写调用方 `FP` 下某个栈槽的 helper。我们通过 `PcodeInjectLibrary` 的 `callfixup` 给它们挂上 `dart_caller_frame_effect`，反编译时保留原 `CALL`，紧接着发射一次往 `FP + slot` 写入 `dart_frame_slot_after_call` 的操作，精准地只让那一个被改写的栈槽失效，既不编造假值，也不破坏其他局部变量的活跃度。

第三类是原生层过渡和动态调用契约。对于调进 C++ 运行时的 `RuntimeEntry`，我们不手写容易随 SDK 版本过时的微码，而是直接利用 `callfixup` 把已验证直线 `RuntimeStub` 自己解码出来的官方 P-code（去掉最后一条 `RET`）搬过来，把里面的 `unique` 临时变量重映射到私有偏移段（防止跟调用者自己的临时变量冲突）内联进调用点，这样不管变参有几个，反编译器都能原样看见真实的栈效应。对于 inline C-leaf 调用，结合 x64 调用帧里的 32 字节 shadow space 和 Win64 `kArgumentIntRegXorFpuReg`（整数和浮点参数共享槽位编号）区分 Windows ELF 和 Linux SysV ABI。而对于 Dart 里找不到确定类型的动态调用（`SwitchableCall`，比如 `json.decode(...).cast<String, Object>()`），编译器在 `PP` 里配对放了一个 `UnlinkedCall` 对象，里面记录着方法名和参数个数描述（`ArgumentsDescriptor`）；把这套快照信息和机器码实参串起来，就能把匿名间接调用还原成带 `/* SwitchableCall: dyn:cast */`、接收者和泛型参数 `TypeArgs` 的调用。

这些全部打理完，才放行 Ghidra 原生 `DecompilerParameterIdCmd` 自底向上恢复形参，再叠一层统一的返回值恢复：综合被调用者所有正常出口的寄存器定义、Dart `late` 延迟初始化变量的占位符（`Sentinel`）检查（LocalSend 三个 `ReduxAction.reduce` 返回前都要拿 `x0` 跟 Sentinel 比较，之前常被误判成 `void`），以及调用者对返回寄存器的实际消费（比如 `FileTransferNotifier.getProgress` 两条路径都写了 `d0`，调用方紧接着拿 `d0` 做 `fmul`），把普通对象、浮点、`kPairOfTagged` 双值和异步返回一并收拢。用同组兄弟方法辅助推断返回值时，必须校验所有有效候选是否一致，只要有冲突或达到扫描上限就直接放弃，杜绝顺序依赖的“撞见第一个就采信”。

---

## 沿着 SSA 打通对象、GDT 动态分派和常量池

前面跑完之后，Ghidra 反编译器终于能产出 CFG 完整、形参和返回值靠谱的高层 SSA 表示（`HighFunction`）。接下来要啃的是 Dart 逆向最硬的一块：把连环动态分派串起来。我自己一直拿仓库测试集里的这一行当验收标准：

```dart
Object chained(bool choose, bool flag) {
  final factory = choose ? const First() : const Second();
  return factory.create().fetch(flag).text;
}
```

实际 App 里到处都是这种写法，比如 LocalSend 的 `isMessageRequestOf(Iterable<FileDto> files)`：

```dart
bool isMessageRequestOf(Iterable<FileDto> files) {
  if (files.length != 1) return false;
  final file = files.first;
  return file.fileType == FileType.text && file.preview != null;
}
```

没处理之前，Ghidra 出来的伪代码基本没法读：

```c
uVar1 = (*GDT[...])();
if (uVar1 != 2) return NULL + 0x30;
uVar1 = (*GDT[...])();
if (*(DartConstRef *)(uVar1 + 0x1f) == const_FileType_text) {
    lVar2 = NULL + 0x20;
    if (*(long *)(uVar1 + 0x2f) == NULL) lVar2 = NULL + 0x30;
}
```

两次间接调用完全看不出是谁调的，返回值跟后面的 `+ 0x1f`、`+ 0x2f` 也连不起来。要把这条数据流打通，后半段围绕 SSA 求值、跨函数摘要、对象传播、GDT 分派解析和常量池回写做了很严格的证明约束。

最底下是一个不改程序、不读文件内存的轻量 SSA 符号求值器，把寄存器和栈槽往回追到 `PP`、带作用域的 `GDT` 槽位（按 ARM64 `kOriginElement = 4096` 等基准换算，并先查调用方属于哪个快照加载单元，避免不同加载单元同号槽位串掉）、两级 `THR` 表、形参和局部栈槽；多分支汇合最多保留 8 个候选，超过直接放弃，防组合爆炸。往上一层，值分析先给邻域里被调到的函数算轻量返回摘要，并记下当时的物理原型指纹 `contract`，调用方只有在原型契约没变的情况下，才允许把实参表达式代进去继续跨函数传播。

对象传播的起点卡得很死，只认三种可证来源：稳定池槽里的常量实例、类分配桩返回值，以及严格核验过的方法接收者（`this`）。对 `this` 这么较真，是被测试样例里的 `Frozen.readSelf()` 坑过：同名入口里汇编读的是 `[x0, #0x1f]`，可整个 `Frozen` 实例才 `0xc` 字节。跟进去才发现那是个包装入口，它调的本体函数上竟然挂了 8 个不同类的简单 getter（编译器把相同逻辑的 getter 合并成了一段机器码）。从那以后就不再按符号名猜 `this`，必须要求共享 Code 归属无歧义、剔除隐含 `ARGS` 寄存器后物理位置形参数量精确匹配，且寄存器传参必须是完整的 64 位寄存器——x64 活跃度分析里更严格区分 `AL`/`AX` 部分子寄存器写入和 `EAX`/`RAX` 完整定义，防止半个寄存器残值被当成完整参数。

种子在 SSA 里只沿副本、常量偏移、全分支一致汇合及同基本块内的写读转发传播，碰到 4 字节压缩指针在没看到 `HBS << 32` 解压前老老实实保持整数。最终把单一、全宽、带 `+1` 标记的对象包装成 Ghidra 原生的偏移指针（**shifted pointer**，`PointerTypedef` 带 `-1` 偏移抵消 `+1` 堆对象标签，效果类似 IDA 的 `__shifted` 指针）写回原型，反编译器刷新后自己就会吐出 `ADJ(object_Frozen)->text_8` 这种带字段名的结构体访问。

再往上是从 GDT 间接调用里恢复方法名。跟 C++ 每个类带独立虚表不同，Dart AOT 把所有类的虚方法打包进一张全局分发表（GDT），而且 `DispatchTableGenerator` 为了省空间，会把接收者类不重叠的多个完全无关的方法塞进**同一个** GDT 槽位。如果按直觉遍历索引里的类、看这个槽位命中的方法是不是全叫同一个名字，这里藏着一个特别容易踩空的坑：像 `_OneByteString`、`_Uint8List`、`_List` 这些 VM 内置类在快照里没有普通的 Dart 字段布局，如果建索引时觉得它们没字段就跳过了，它们在 GDT 里照样占着槽位！漏掉以后，剩下可见类里的目标可能刚好全叫 `fetch`，插件就会把一个实际调用 `String.length` 的地方错标成 `/* GDT: fetch */`。所以我们强制对象索引把快照里的**所有类**（不管有没有字段布局）全都收进来再做全量验证，有接收者类型证据时再按类子树收窄。收窄完如果还有两个实现可达（比如 `chained` 里的 `One.fetch` 和 `Two.fetch`），就老老实实保留歧义，只标出共同方法名，绝不为了伪代码好看强行改成单目标直接调用。

最后一块是把稳定池常量送进反编译器的 `CPOOLREF`。前面挂在 SLEIGH 里的 `dart_pool_value` 在反编译期回调 `DartConstantPool`，但要变成字面量必须连过四关：指令只对应唯一池槽、快照属性证实不是运行时会被 VM 改写的 `patchable` 槽（比如动态调用缓存槽就不能当常量折掉）、指向唯一已加载且初始化的真实文件字节，且内容通过安全编码检查——字符串不能有内嵌 `\0`，也不能有转不成合法 UTF-8 的孤立 UTF-16 代理码元。这个检查真在 macOS 3.11.5 样本上拦住过问题：Ghidra 的 `CPOOL` 统一按 NUL 结尾 UTF-8 显示，孤立代理码元会被替换字符静默吃掉原字节；拦住后 Listing 依然保留指向原字节的精确 XREF 供人工核对，反编译器则保留原加载。

Bool 常量提升上也踩过一次很典型的坑。ARM64 上 Dart 的 `Bool::True` 和 `Bool::False` 是紧挨着 `NULL` 放的两个单例对象，地址分别是 `NULL + 0x20` 和 `NULL + 0x30`。早期直接抬成了 C 的 `true` 和 `false`，结果在 LocalSend 的 `createMessagePreview` 异常路径里变成了这样：

```c
if (...) {
    uVar2 = (uint)false;
} else {
    uVar2 = (uint)true;
}
if ((uVar2 >> 4 & 1) != 0) {
    re_throw_stub(...);
}
```

按 C 语义，`(uint)true` 是 1、`(uint)false` 是 0，右移 4 位永远是 0，读伪代码的人直接就会以为下面那个 `re_throw_stub` 永远不会执行，跟真实汇编完全反了。因为 Dart 正是靠地址的第 4 位区分这两个对象（`0x20` 第 4 位为 0，`0x30` 第 4 位为 1）。只改生产者没改消费者，伪代码反而误导人。发现后我们马上收口成不透明对象引用 `DartTrue` / `DartFalse`（类型 `DartBoolRef`），在把所有 Bool 消费者完整折叠掉之前，绝不拿 C 的 `true`/`false` 凑数。

---

## 整体架构：这堆模块怎么组织才不散架

前面按执行顺序把各个关键环节拆开讲完了，最后单独把整套项目的架构摊开看看。写大型逆向插件最容易踩的坑，就是功能越加越多，最后变成一堆互相踩脚的脚本——A 模块改了函数签名，B 模块把 A 的注释删了，重跑一遍结果还跟上次不一样。把 ghidart 全部模块画成一张全景图，就能看清各块之间是怎么严格咬合的：

```mermaid
flowchart TD
    subgraph S0["底层基础：加载、语言模型与分析器隔离"]
        L0["DartElfLoader（继承官方 ElfLoader，验符号布局 + PT_LOAD 魔数） / 原生 Mach-O 加载器"]
        L1["AARCH64:LE:64:dart (+ dart-r23) / x86:LE:64:dart (.slaspec / .pspec / .cspec / .ldefs)<br/>· 托管栈 VMSP(x15) 与 VM 全局寄存器 (PP / THR / GDT / NULL / HBS / ARGS / CODE_REG)<br/>· 4 套调用约定 (__dart / __dart_type_test / __dart_runtime_entry / __dart_native_entry)<br/>· SLEIGH 特化（64 位 MOVAPS/XORPS、b.al、sbfx、写屏障掩码、C-Frame/栈检查与 dart_pool_value 占位）<br/>· DartNativeStackAnalyzer / DartNativeReferencesAnalyzer（隔离 Dart 区，只放行原生 C 函数）"]
        L0 --> L1
    end

    subgraph S1["阶段一：程序级静态恢复（DartStartupAnalyzer · 导入期，全程不反编译）"]
        P_L2["L2 启发式快照解析（主力）<br/>DartSnapshotAnalyzer<br/>· 25 Profile + 硬校验<br/>· 未知 Hash 语义 SHA-256 裁决<br/>· Shorebird 锚点 + 引擎对齐<br/>· 延迟加载单元 (*.part)"]
        P_L3["L3 b4a.json 融合（可选）<br/>B4aImportAnalyzer<br/>· SHA-256 + RVA 字节校验<br/>· 仅补名称 / 布局 / THR / 注释<br/>· 绝不反向改写 P-code"]
        P_L1["缺口兜底与三级退路<br/>· 分离布局保留完好 VM 快照<br/>· 直读独立 InstructionsTable<br/>· L1 DartFunctionAnalyzer（零快照机器码发现）"]
        DB["共享 Ghidra 数据库事实层（结构化落库，合流到同一批实体）<br/>· DartBoundaries.applyBoundaries：合并多入口 Code，替换未改 L1，永久保护用户修改<br/>· DartObjectGraph（非加载 OTHER）：逻辑对象图隔离，双向属性索引，消除 XREF 污染<br/>· DartSnapshotTypes (/Dart/L2)：DartTagged32/64 结构体，仅沿 extends 共享布局<br/>· DartPoolReferences + SlotViews：全局轻量 P-code 扫 PP/THR → 显式长度串 XREF + 槽锚点"]
        P_L2 --> DB
        P_L3 --> DB
        P_L1 --> DB
    end

    subgraph S2["阶段二：函数级语义恢复（DartAnalysisTasks · 按需触发，2 层 / 128 函数 / 30s 邻域）"]
        F1["1. 补全不可见控制流（进 Decompiler 之前修复 CFG）<br/>· DartSwitchTables：Int32 TypedData 跳表恢复 + 保留异常块 + 新增块二次 PP 扫描<br/>· Try/Catch CFG：PcDescriptors / ExceptionHandlers → PcodeInjectLibrary 注入条件边<br/>· Async noReturn：SuspendStub / x64 kResumePcDistance==5 纠正伪不返回截断"]
        F2["2. 恢复非标准物理 ABI 契约（在 DecompilerParameterIdCmd 之前清障）<br/>· DartStubContracts（L2 根角色 / 指令验参）+ DartArm64/X64Helpers（含 CallerFrame 单槽失效）<br/>· DartRuntimeCalls（搬运官方解码 P-code 内联 RuntimeStub）<br/>· DartLeafCalls（inline C-leaf，Win64 ELF shadow space + 共享槽位 vs SysV）<br/>· SwitchableCall（PP 配对 UnlinkedCall + ArgumentsDescriptor + 实参还原）"]
        F3["3. 原生参数与统一返回值恢复<br/>· 官方 DecompilerParameterIdCmd（沿调用图自底向上恢复形参）<br/>· DartAbiAnalyzer 统一返回恢复（普通 / 浮点 / Pair / Sentinel / 调用者消费 / 兄弟一致校验）"]
        F4["4. SSA 值流、对象传播与 GDT 动态分派<br/>· DartSsaValues（PP / 作用域 GDT / 二级 THR / 上限 8 候选）+ 契约指纹返回摘要<br/>· DartObjectUses（稳定池 / 分配桩 / 严验 this / x64 完整寄存器 / HBS 压缩指针）<br/>· DartObjectIndex + DartDispatchCalls（全类含内置 VM 类校验，真歧义保留不硬改直调）"]
        F4A["DartTypeContracts → 原生 shifted pointer (PointerTypedef) → ADJ(obj)->field"]
        F4B["DartConstantPool → 四关核验 + DartTrue/DartFalse → SLEIGH CPOOLREF 折叠字面量"]
        F1 --> F2 --> F3 --> F4
        F4 --> F4A
        F4 --> F4B
    end

    subgraph S3["横切治理机制 & 统一呈现与外部查询出口（同一份数据库真相）"]
        G1["· DartOwnedFacts：PRE 注释 / 调用目标覆盖 / 临时类型统一指纹登记，创建者自撤，护用户手改<br/>· 升级一致性：PublishStep + needsUpgrade + .ldefs 次版本，保证新导入与旧库升级等价<br/>· 呈现与查询分离：原生 Decompiler（清爽伪代码） / Listing 专属 Dart Analysis 列（不污染 F5）<br/>  Dart Explorer（只读分页浏览） / DartProgramFacts（脚本与 MCP 同源查询）"]
    end

    L1 --> P_L2
    L1 --> P_L3
    L1 --> P_L1
    DB --> F1
    F4A --> G1
    F4B --> G1
```

对照这张图回头看前面讲的所有细节，整套架构的逻辑其实非常清楚：

首先是**两阶段解耦，把导入吞吐和函数深度拆开**。阶段一（`DartStartupAnalyzer`）全程不拉起反编译器，把几万个函数的静态骨架、对象图和全局 `PP`/`THR` 索引一次性建好，保证打开大 App 不卡死、搜字符串马上能看到干净的 XREF；真正昂贵的控制流恢复、物理 ABI 和 SSA 值流全部放在阶段二（`DartAnalysisTasks`），点哪个函数再按有界调用邻域自底向上跑，既能吃透跨函数返回链，又不会把整库拖进反编译。

其次是**三层数据来源合流、整条管线单向依赖并形成闭环回馈**。L2 快照、L3 `b4a.json` 和 L1 机器码全往同一批 Ghidra 函数和对象里写，L3 绝不碰 P-code，L1 保证断粮时也能独立跑。再看纵向链路：没有底层 SLEIGH/CSPEC 把 `VMSP`、全局寄存器、64 位 `MOVAPS` 和 `CFRAME_FP` 定死，阶段二拿到的 `HighFunction` 从根上就是歪的；没有导入期把多入口合并、对象图隔离和 `/Dart/L2` 结构体落稳，后面就没有可信的种子和类型往里灌；没有先补齐 Switch、异常、Async 和各种运行时桩的物理契约就直接跑 `DecompilerParameterIdCmd`，形参和返回值立刻崩盘；最后 SSA 证明出的对象类型和常量池证据，又通过 Ghidra 原生的 `PointerTypedef` 和 `CPOOLREF` 回写到最底层埋好的 `dart_pool_value` 钩子里，让原生反编译器自己刷出干净的 C 代码。哪一层出问题就在哪一层修根因，绝不在最后靠字符串替换掩盖前面错掉的 P-code 或 ABI。

最后是**结构化事实、单一所有权与升级一致性**这三道工程护栏。插件内部绝不反过来解析 EOL 注释、名字前缀或伪代码文本做决策，所有跨阶段数据全走结构化的数据库属性（`DartObjectFacts` / `DartProgramFacts`）；所有自动写的 PRE 注释、调用目标覆盖和临时类型统一归 `DartOwnedFacts` 记指纹，只有创建者自己有权撤销，创建和撤销共用同一套证据校验，绝不接管其他分析器的结果，也绝不动用户手工改过的名字、类型和注释。针对双架构维护，我们也做了务实取舍：ARM64 和 x64 的指令识别器各自保持清晰独立，不硬抽一套臃肿框架，真正复用的只有证据评估、冲突拒绝和落库持久化。凡是改动了发布步骤顺序、快照事实或 SLEIGH 语义，都会同步推进 `PublishStep`、相同管线版本下的自动升级检查和 `.ldefs` 次版本，保证新导入和旧库升级得到完全一致的结果。呈现层同样克制：`PP` 详情和 `b4a` 文本 IL 单独放进 Listing 的 **Dart Analysis** 列不污染 F5；**Dart Explorer** 只读库分页浏览不偷跑反编译；脚本和 AI/MCP 通过 `DartProgramFacts` 查到的也是同一份库记录。

---

## 目前实测范围、短板和上手

实测到哪就说到哪：目前 ghidart 支持 **ARM64 和 x64 的 ELF / Mach-O**（包括 Android `libapp.so`、iOS/macOS，以及 Windows ELF 格式的 `data/app.so` 和同目录 `flutter_windows.dll` 引擎对齐），发布基线是 **Dart 3.14.5**（x64 ELF 实测 3.14.5，ARM64 ELF 实测 Flutter 3.50.4 / Dart 3.14.4，覆盖普通、混淆、未知 hash 和完整语义套件），历史回归测过 21 个选定 Dart 版本的 42 份 ELF 样本和 2 份历史 Mach-O 样本，也在 LocalSend v1.19.1 双架构样本上做过逐函数源码对照。运行环境需要 **Ghidra 12.2 PUBLIC**（从源码编译需要 Java 25）。

还没做完的地方同样明确：`try`/`catch` 只恢复了控制流，`CatchEntryMoves` 的异常入口局部变量迁移还没回放；Dart `Bool` 先用 `DartTrue`/`DartFalse` 避免了误导，消费端完整的布尔表达式折叠还在做；Switch 的 59 个分支和字符串都恢复出来了，`case` 标签目前还是相对跳表偏移，还没变成枚举名；Async/Await 修掉了 `noReturn` 截断和挂起返回，完整状态机的数据流还没做；x64 上进入原生运行时的调用和 FFI 回调规则目前不如 ARM64 全；Shorebird 的 `.vmcode` 热更补丁包本身也还没解析。

项目地址：<https://github.com/yzctzl/ghidart>

想试用的话直接去 Releases 下对应 Ghidra 版本的 ZIP，在 **File → Install Extensions** 安装重启就行。ELF 导入选 **Dart AOT ELF**，Mach-O 用原生加载器选对应切片再手选 `AARCH64:LE:64:dart` 或 `x86:LE:64:dart`（编译器选 `dart`），导入时保持 **Dart Program Analysis** 勾选，找到想看的函数点 **Dart → Analyze Functions…** 即可。

做这个项目下来最大的感受其实就一句话：**反编译里“不知道”没关系，最怕的是推出来一个看着挺顺眼、其实错了的结论，顺着 SSA 一路把整条调用链全带偏。** 如果大家实战里碰到解不开的新版本快照、魔改引擎，或者发现伪代码和汇编对不上的情况，欢迎带着样本信息和复现步骤来提 Issue，一起慢慢把边界补齐。
