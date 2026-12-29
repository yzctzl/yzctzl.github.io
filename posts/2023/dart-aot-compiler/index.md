---
title: "Dart VM AOT 编译管线源码阅读：从 Kernel 快照到机器码"
date: 2023-11-23
updated: 2024-06-17
featured: true
tags: ["Dart", "VM", "AOT", "SourceCode"]
description: "基于 Dart SDK 3.2.3 的 CodeTour 源码精读笔记，按原始阅读与调用顺序串联 gen_snapshot 完整 AOT 编译链路：涵盖编译调试环境搭建、Kernel 快照加载与 IsolateGroup 引导、AST 转 VM Object、Precompiler 预编译与全局派发表（GDT）构建、FlowGraph/SSA 优化及机器码生成。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [dart-lang/sdk v3.2.3 (`7beebdd`)](https://github.com/dart-lang/sdk/tree/7beebdd410282beccfd3a75ae13fd0d288b14a5e)。笔记聚焦 `gen_snapshot`（不含 CFE，起点为 `.dill` Kernel 快照），按原始阅读顺序与调用链路组织。运行时加载与快照解析见姊妹篇 [Dart AOT Runtime 与 Snapshot 解析源码阅读](/posts/2023/dart-aot-runtime/)。

**阅读脉络**：[`gen_aot_snapshot`](#gen_aot_snapshotaot-快照生成总流程) → [`create_IG_from_kernel`](#create_ig_from_kernel从-kernel-引导-isolategroup) → [`load_lib_from_kernel`](#load_lib_from_kernelkernel-ast-转-vm-object) → [`dart_precompile`](#dart_precompileaot-预编译主控流程) → [`dispatch_table_init`](#dispatch_table_init全局派发表gdt构建) → [`precompiler_iterate`](#precompiler_iterate可达函数迭代编译) → [`build_flow_graph`](#build_flow_graphkernel-到-il-与控制流图构建) → [`generate_code`](#generate_codeflowgraph-编译为本地机器码)

## 开发与调试环境
开发环境推荐：vscode + remote + clangd。下面以 [Kali](https://hub.docker.com/r/kalilinux/kali-rolling) 为例。

### fetch code
在按照 [dart-sdk wiki](https://github.com/dart-lang/sdk/wiki/Building) 中的流程获取代码之前，首先需要配置代理，我在 vps 用 [go-shadowsocks2](https://github.com/shadowsocks/go-shadowsocks2) + [pproxy](https://github.com/moreati/pproxy)，http 代理端口：7891。

安装依赖：
```sh
apt-get install git python3 curl xz-utils
```

使用 depot 来同步源码：
```sh
git config --global http.proxy "http://127.0.0.1:7891"
git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git
```

获取 dart-sdk 源码及其依赖：
```sh
tmux new -s dart_sdk
export PATH="$PATH:/path/to/depot_tools"
# 设置代理，gclient 会用到
export http_proxy="http://127.0.0.1:7891"
export https_proxy="http://127.0.0.1:7891"
# 获取源码及依赖，需要 20G+ 空间
mkdir dart-sdk && cd $_
fetch dart
git checkout 3.2.3
# 每次 checkout 之后要同步依赖
gclient sync
# 退出当前 session
C-b, d
```

### build sdk
需要 `compile_commands.json` 喂给 clangd，dart-sdk 中提供了该参数：
```sh
tools/build.py --no-goma -m product --export-compile-commands create_sdk

tools/build.py --no-goma -a arm64 -m release --export-compile-commands analyze_snapshot

tools/build.py --no-goma -a arm64 -m debug --os android --ide --export-compile-commands runtime
```
编译目标可以在 `BUILD.gn` 中找到，编译任一平台的任一版本的 sdk 在我的 4c4g vps 上需要 30-45min。

### work with clangd
将 `compile_commands.json` 复制到项目目录中，但其中可能包含了许多个项目，它们的 `.o` 文件是以项目名开头的，比如：`options.cc` 在 `analyze_snapshot` 项目中使用 `analyze_snapshot.options.o` 命名。

使用 `find out/Product* -type f -name "*product.ninja"` 可以找出所有的 `.ninja` 文件，打开需要的，对 `.o` 做筛选，一行一个放到 `extracted.txt` 文件：
```python
import json

arch = "aarch64"
extracted = "dart_precompiled.txt"

cc = json.load(open(f'{arch}/compile_commands.json', 'r'))
mm = open(f"{arch}/{extracted}", 'r')
rr = []

line = mm.readline().strip()
while line:
    for c in cc:
        if line in c['command']:
            rr.append(c)
    line = mm.readline().strip()

json.dump(rr, open(f"{arch}/{extracted}.json", 'w'))
```
这样就能够提取需要的编译命令。此外，还可以在 `.clangd` 文件中添加附加的宏。

`clangd` 会在 `/tmp` 下生成非常多 `preamble-*` 文件，直到占满所有空间，定时删掉或者使用 `--pch-storage=memory` 这样会占用更多内存。

### 范围说明
这些 codetour 文件包含三个项目：gen_snapshot, dartaotruntime, analyze_snapshot，并没有 CFE。所以起点并非 dart 源文件，而是 kernel 快照。

### 调试与常用命令
安装 [Codelldb](https://github.com/vadimcn/codelldb) 来调试，注意：调试的是 `out/*/` 子目录中的文件，而非 `out/*/dart-sdk/` 中的版本，因为它们不含符号。

#### command line
调试过程中可能需要各种快照，这里也记录一下：

```sh
# 从 dart 文件到 kernel 快照
dart pkg/vm/bin/gen_kernel.dart --target-os linux --aot --platform out/ProductX64/vm_platform_strong.dill -o out/temp/hw.dill out/temp/hw.dart
# 从 kernel 快照到 aot 快照
gen_snapshot --snapshot_kind=app-aot-elf --elf=out/temp/hw.aot out/temp/hw.dill
# 运行 aot 快照 
dartaotruntime out/temp/hw.aot
```
无法生成快照时，检查 kernel 文件是否使用正确的命令生成。

#### flutter
flutter 构建时可以传入 `dart vm flag`，参数为：`flutter build apk --extra-gen-snapshot-options=foo=bar`

## gen_aot_snapshot：AOT 快照生成总流程

> 函数路径：`main` → `CreateIsolateAndSnapshot` → `CreateAndWritePrecompiledSnapshot`

### 入口、参数解析与 Dart VM 初始化

#### 1. gen_snapshot main 入口

源码：[`runtime/bin/gen_snapshot.cc#L847`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L847) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:847-855" {1}
int main(int argc, char** argv) {
#if !defined(DART_HOST_OS_WINDOWS)
  // Very early so any crashes during startup can also be symbolized.
  EXEUtils::LoadDartProfilerSymbols(argv[0]);
#endif

  const int EXTRA_VM_ARGUMENTS = 7;
  CommandLineOptions vm_options(argc + EXTRA_VM_ARGUMENTS);
  CommandLineOptions inputs(argc);
```

gen_snapshot 是 dart_sdk/utils 中的工具，用于将 kernel 文件（.dill）转为 aot/jit snapshot。

gen_snapshot 中 aot 快照的生成的执行流程大致为：`load kernel => kernel to il => il(SSA) optimization => generate code`。

#### 2. 解析命令行参数

源码：[`runtime/bin/gen_snapshot.cc#L869`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L869) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:862-876" {8}
} else {
  vm_options.AddArgument("--new_gen_semi_max_size=32");
}
vm_options.AddArgument("--new_gen_growth_factor=4");
vm_options.AddArgument("--deterministic");

// Parse command line arguments.
if (ParseArguments(argc, argv, &vm_options, &inputs) < 0) {
  PrintUsage();
  return kErrorExitCode;
}
DartUtils::SetEnvironment(environment);

if (!Platform::Initialize()) {
  Syslog::PrintErr("Initialization failed\n");
```

对命令行参数根据类型以`-`开头的参数视作 vm 参数放入 vm_options，并生成对应的 Flag，其值或为 bool 或为 `=` 后面的内容。

其他参数都放入 inputs，视作 kernel(.dill) 文件。

#### 3. 平台初始化

源码：[`runtime/bin/gen_snapshot.cc#L875`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L875) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:871-883" {5}
  return kErrorExitCode;
}
DartUtils::SetEnvironment(environment);

if (!Platform::Initialize()) {
  Syslog::PrintErr("Initialization failed\n");
  return kErrorExitCode;
}
Console::SaveConfig();
Loader::InitOnce();
DartUtils::SetOriginalWorkingDirectory();
// Start event handler.
TimerUtils::InitOnce();
```

主要是对一些信号做了处理，在部分信号触发时不会立即退出

#### 4. 事件处理

源码：[`runtime/bin/gen_snapshot.cc#L884`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L884) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:880-891" {5}
Loader::InitOnce();
DartUtils::SetOriginalWorkingDirectory();
// Start event handler.
TimerUtils::InitOnce();
EventHandler::Start();

if (IsSnapshottingForPrecompilation()) {
  vm_options.AddArgument("--precompilation");
  // AOT snapshot can be deployed to another machine,
  // so generated code should not depend on the CPU features
  // of the system where snapshot was generated.
  vm_options.AddArgument("--target_unknown_cpu");
```

添加事件处理，监听事件

#### 5. --precompilation

源码：[`runtime/bin/gen_snapshot.cc#L887`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L887) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:884-896" {4}
EventHandler::Start();

if (IsSnapshottingForPrecompilation()) {
  vm_options.AddArgument("--precompilation");
  // AOT snapshot can be deployed to another machine,
  // so generated code should not depend on the CPU features
  // of the system where snapshot was generated.
  vm_options.AddArgument("--target_unknown_cpu");
} else if ((snapshot_kind == kCoreJIT) || (snapshot_kind == kAppJIT)) {
  // Core-jit and app-jit snapshot can be deployed to another machine,
  // so generated code should not depend on the CPU features
  // of the system where snapshot was generated.
  vm_options.AddArgument("--target_unknown_cpu");
```

对于 AOT 快照需要添加 --precompilation 参数到 vm_options，这是因为 AOT 中包含所有可达函数的汇编代码，需要预编译。

#### 6. Dart_SetVMFlags

源码：[`runtime/bin/gen_snapshot.cc#L898`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L898) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:894-907" {5}
    // so generated code should not depend on the CPU features
    // of the system where snapshot was generated.
    vm_options.AddArgument("--target_unknown_cpu");
#if !defined(TARGET_ARCH_IA32)
    vm_options.AddArgument("--link_natives_lazily");
#endif
  }

  char* error = Dart_SetVMFlags(vm_options.count(), vm_options.arguments());
  if (error != nullptr) {
    Syslog::PrintErr("Setting VM flags failed: %s\n", error);
    free(error);
    return kErrorExitCode;
  }
```

在 Dart VM 初始化之前需要设置 flag，这些 flag 会存放到 flags_ 中，Flag 的值或为 `=` 之后的内容或 bool 值。

#### 7. 初始化 VM

源码：[`runtime/bin/gen_snapshot.cc#L943`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L943) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:936-951" {8}
if (load_isolate_snapshot_data_filename != nullptr) {
  mapped_isolate_snapshot_data =
      MapFile(load_isolate_snapshot_data_filename, File::kReadOnly,
              &isolate_snapshot_data);
}
if (load_isolate_snapshot_instructions_filename != nullptr) {
  mapped_isolate_snapshot_instructions =
      MapFile(load_isolate_snapshot_instructions_filename, File::kReadExecute,
              &isolate_snapshot_instructions);
}

error = Dart_Initialize(&init_params);
if (error != nullptr) {
  Syslog::PrintErr("VM initialization failed: %s\n", error);
  free(error);
  return kErrorExitCode;
```

Dart_initializeParams 是用来表示 Dart VM 初始化的信息的结构体，包含了：基本的 IO 操作，原始 Snapshot vm/isolate 的数据和指令信息（因为这里是生成快照，所以默认为 nullptr）等。

初始化 VM 是初始化 VM 中的许多类，包括：OSThread, Random, Zone, IsolateGroup, Isolate, PortMap, UserTags, Service, FreeListElement, Api, Page 等等许多内容。其内容还是非常复杂非常丰富的。这些初始化后的内容后面在 VM 都非常重要，会常用到，比如 Thread 几乎随处可见，其中保存了 thread 操作的对应的 IsolateGroup。

### 读取 Kernel 与构建 IsolateGroup

#### 8. 创建 Isolate 以及 Snapshot

源码：[`runtime/bin/gen_snapshot.cc#L950`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L950) · `main()`

```cpp title="runtime/bin/gen_snapshot.cc:947-960" {4}
error = Dart_Initialize(&init_params);
if (error != nullptr) {
  Syslog::PrintErr("VM initialization failed: %s\n", error);
  free(error);
  return kErrorExitCode;
}

int result = CreateIsolateAndSnapshot(inputs);
if (result != 0) {
  return result;
}

error = Dart_Cleanup();
if (error != nullptr) {
```

在这里真正的创建快照

#### 9. 读取 kernel 文件

源码：[`runtime/bin/gen_snapshot.cc#L737`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L737) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:734-743" {4}
static int CreateIsolateAndSnapshot(const CommandLineOptions& inputs) {
  uint8_t* kernel_buffer = nullptr;
  intptr_t kernel_buffer_size = 0;
  ReadFile(inputs.GetArgument(0), &kernel_buffer, &kernel_buffer_size);

  Dart_IsolateFlags isolate_flags;
  Dart_IsolateFlagsInitialize(&isolate_flags);
  isolate_flags.null_safety =
      Dart_DetectNullSafety(nullptr, nullptr, nullptr, nullptr, nullptr,
                            kernel_buffer, kernel_buffer_size);
```

#### 10. 初始化 Isolate Flag

源码：[`runtime/bin/gen_snapshot.cc#L740`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L740) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:737-743" {4}
ReadFile(inputs.GetArgument(0), &kernel_buffer, &kernel_buffer_size);

Dart_IsolateFlags isolate_flags;
Dart_IsolateFlagsInitialize(&isolate_flags);
isolate_flags.null_safety =
    Dart_DetectNullSafety(nullptr, nullptr, nullptr, nullptr, nullptr,
                          kernel_buffer, kernel_buffer_size);
```

赋予其默认值

#### 11. 检测 Null Safety

源码：[`runtime/bin/gen_snapshot.cc#L742`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L742) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:740-751" {3}
Dart_IsolateFlagsInitialize(&isolate_flags);
isolate_flags.null_safety =
    Dart_DetectNullSafety(nullptr, nullptr, nullptr, nullptr, nullptr,
                          kernel_buffer, kernel_buffer_size);
if (IsSnapshottingForPrecompilation()) {
  isolate_flags.obfuscate = obfuscate;
}

auto isolate_group_data = std::unique_ptr<IsolateGroupData>(
    new IsolateGroupData(nullptr, nullptr, nullptr, false));
Dart_Isolate isolate;
char* error = nullptr;
```

读取 kernel 中的 program，通过其中 compatible_mode_ 来判断。

#### 12. create_IG_from_kernel

源码：[`runtime/bin/gen_snapshot.cc#L758`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L758) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:751-768" {8}
char* error = nullptr;

bool loading_kernel_failed = false;
if (isolate_snapshot_data == nullptr) {
  // We need to capture the vmservice library in the core snapshot, so load it
  // in the main isolate as well.
  isolate_flags.load_vmservice_library = true;
  isolate = Dart_CreateIsolateGroupFromKernel(
      nullptr, nullptr, kernel_buffer, kernel_buffer_size, &isolate_flags,
      isolate_group_data.get(), /*isolate_data=*/nullptr, &error);
  loading_kernel_failed = (isolate == nullptr);
} else {
  isolate = Dart_CreateIsolateGroup(nullptr, nullptr, isolate_snapshot_data,
                                    isolate_snapshot_instructions,
                                    &isolate_flags, isolate_group_data.get(),
                                    /*isolate_data=*/nullptr, &error);
}
if (isolate == nullptr) {
```

使用 Kernel 文件创建 IsolateGroup，流程大致为：
1. 如果 flags 未初始化，先初始化
2. 创建 IsolateGroupSource
3. 使用 IsolateGroupSource 创建 IsolateGroup，其中包括：object_store_, class_table_, thread_pool_, isolates_, heap 等等。
4. 在 IsolateGroup 上创建 Dart_Isolate：会在其中初始化 IsolateGroup 和 Isolate，然后新 Isolate 作为 当前 Isolate。

### 加载 Root Library 与触发预编译

#### 13. 进入新的 scope

源码：[`runtime/bin/gen_snapshot.cc#L785`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L785) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:778-788" {8}
  //
  // The Dart API doesn't allow us to distinguish the different error cases,
  // so we'll use [kCompilationErrorExitCode] for failed kernel loading, since
  // a compile-time error is the most probable cause.
  return loading_kernel_failed ? kCompilationErrorExitCode : kErrorExitCode;
}

Dart_EnterScope();
Dart_Handle result =
    Dart_SetEnvironmentCallback(DartUtils::EnvironmentCallback);
CHECK_RESULT(result);
```

会在当前 scope 创建新的本地的 handlers ，仅在当前 scope 可用的函数会被返回 scope allocated。

scope 是 ApiLocalScope：Structure used for the implementation of local scopes used in dart_api. These local scopes manage handles and memory allocated in the scope.

#### 14. 设置 root library

源码：[`runtime/bin/gen_snapshot.cc#L804`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L804) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:797-806" {8}
//
// If the input dill file does not have a root library, then
// Dart_LoadScript will error.
//
// TODO(kernel): Dart_CreateIsolateGroupFromKernel should respect the root
// library in the kernel file, though this requires auditing the other
// loading paths in the embedders that had to work around this.
result = Dart_SetRootLibrary(
    Dart_LoadLibraryFromKernel(kernel_buffer, kernel_buffer_size));
CHECK_RESULT(result);
```

生成 AOT 需要 root library，如果 kernel 中包含 root library 就会忽略虚拟的 uri，而是使用 kernel 中的。

#### 15. kernel ast to vm object

源码：[`runtime/bin/gen_snapshot.cc#L805`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L805) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:803-808" {3}
// loading paths in the embedders that had to work around this.
result = Dart_SetRootLibrary(
    Dart_LoadLibraryFromKernel(kernel_buffer, kernel_buffer_size));
CHECK_RESULT(result);

MaybeLoadExtraInputs(inputs);
```

这个函数是 kernel 加载到 dart vm 中的入口，负责将 kernel 中的 library 转为 vm 中的对应的 il，然后在对 il 做进一步处理：优化，生成代码等等。

[`load_lib_from_kernel`](#load_lib_from_kernelkernel-ast-转-vm-object)：它的处理逻辑是解析 kernel 文件，然后根据解析到的内容创建：Program, Library, Class, field/procedure 等等。

#### 16. 或许要加载更多

源码：[`runtime/bin/gen_snapshot.cc#L808-L810`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L808-L810) · `CreateIsolateAndSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:805-820" {4-6}
    Dart_LoadLibraryFromKernel(kernel_buffer, kernel_buffer_size));
CHECK_RESULT(result);

MaybeLoadExtraInputs(inputs);

MaybeLoadCode();

switch (snapshot_kind) {
  case kCore:
    CreateAndWriteCoreSnapshot();
    break;
  case kCoreJIT:
    CreateAndWriteCoreJITSnapshot();
    break;
  case kApp:
    CreateAndWriteAppSnapshot();
```

存在多个输入文件时，他们也会被当作 library 而调用 Dart_LoadLibrary，加载它们。

如果需要 compile_all 或者是 CoreJIT/AppJIT 就 Dart_CompileAll() 全部编译。这里讨论 AOT，不在这里处理，在后面 precompiler 中编译。

#### 17. 创建快照

源码：[`runtime/bin/gen_snapshot.cc#L647`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L647) · `CreateAndWritePrecompiledSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:647-653" {1}
static void CreateAndWritePrecompiledSnapshot() {
  ASSERT(IsSnapshottingForPrecompilation());
  Dart_Handle result;

  // Precompile with specified embedder entry points
  result = Dart_Precompile();
  CHECK_RESULT(result);
```

创建快照的第一步是执行预编译，其中包括：kernel to il, il optimization, code generation 等。

然后执行会根据传入一众参数，根据参数的指定的方式，使用不同的流程创建快照。这里创建 AOT 并且只是指定 kernel 快照和写出的 elf 文件名，没有其他参数 `gen_snapshot --snapshot_kind=app-aot-elf --elf=out/temp/hw.aot out/temp/hw.dill`。

#### 18. dart_precompile

源码：[`runtime/bin/gen_snapshot.cc#L652`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/gen_snapshot.cc#L652) · `CreateAndWritePrecompiledSnapshot()`

```cpp title="runtime/bin/gen_snapshot.cc:648-662" {5}
ASSERT(IsSnapshottingForPrecompilation());
Dart_Handle result;

// Precompile with specified embedder entry points
result = Dart_Precompile();
CHECK_RESULT(result);

// Create a precompiled snapshot.
if (snapshot_kind == kAppAOTAssembly) {
  if (strip && (debugging_info_filename == nullptr)) {
    Syslog::PrintErr(
        "Warning: Generating assembly code without DWARF debugging"
        " information.\n");
  }
  if (loading_unit_manifest_filename == nullptr) {
```

在序列化到 binary 之前做预编译，主要是：构造 il(SSA) 的流程图，然后做 SSA 优化，以及生成汇编代码。

## create_IG_from_kernel：从 Kernel 引导 IsolateGroup

> 函数路径：`Dart_CreateIsolateGroupFromKernel` → `CreateIsolate` → `Dart::InitializeIsolateGroup` → `Dart::InitIsolateGroupFromSnapshot` → `Object::Init` → `Bootstrap::DoBootstrapping` → `BootstrapFromKernel` → `Program::ReadFrom` → `KernelLoader::InitializeFields` → `Obfuscator::Obfuscator` → `BootstrapFromKernel` → `KernelLoader::LoadProgram`

### 构建 IsolateGroup、Heap 与主 Isolate

#### 1. Init Flags

源码：[`runtime/vm/dart_api_impl.cc#L1395-L1399`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1395-L1399) · `Dart_CreateIsolateGroupFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:1384-1404" {12-16}
DART_EXPORT Dart_Isolate
Dart_CreateIsolateGroupFromKernel(const char* script_uri,
                                  const char* name,
                                  const uint8_t* kernel_buffer,
                                  intptr_t kernel_buffer_size,
                                  Dart_IsolateFlags* flags,
                                  void* isolate_group_data,
                                  void* isolate_data,
                                  char** error) {
  API_TIMELINE_DURATION(Thread::Current());

  Dart_IsolateFlags api_flags;
  if (flags == nullptr) {
    Isolate::FlagsInitialize(&api_flags);
    flags = &api_flags;
  }

  const char* non_null_name = name == nullptr ? "isolate" : name;
  std::shared_ptr<IsolateGroupSource> source(
      new IsolateGroupSource(script_uri, non_null_name, nullptr, nullptr,
                             kernel_buffer, kernel_buffer_size, *flags));
```

CreateIsolateGroupFromKernel 与 [`dart_precompiled_runtime #12`](/posts/2023/dart-aot-runtime/#12-create-ig) 中的 CreateIG 类似。不同之处在于这里使用 Kernel 快照中的数据 bootstrap.

此时 flags 大概率已经初始化了，如果还未初始化，那先初始化。

#### 2. IG Source

源码：[`runtime/vm/dart_api_impl.cc#L1402-L1404`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1402-L1404) · `Dart_CreateIsolateGroupFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:1401-1407" {2-4}
const char* non_null_name = name == nullptr ? "isolate" : name;
std::shared_ptr<IsolateGroupSource> source(
    new IsolateGroupSource(script_uri, non_null_name, nullptr, nullptr,
                           kernel_buffer, kernel_buffer_size, *flags));
auto group = new IsolateGroup(source, isolate_group_data, *flags);
IsolateGroup::RegisterIsolateGroup(group);
group->CreateHeap(
```

Represents the information used for spawning the first isolate within an isolate group. All isolates within a group will refer to this IsolateGroupSource.

#### 3. New IG & Heap

源码：[`runtime/vm/dart_api_impl.cc#L1405-L1408`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1405-L1408) · `Dart_CreateIsolateGroupFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:1403-1418" {3-6}
      new IsolateGroupSource(script_uri, non_null_name, nullptr, nullptr,
                             kernel_buffer, kernel_buffer_size, *flags));
  auto group = new IsolateGroup(source, isolate_group_data, *flags);
  IsolateGroup::RegisterIsolateGroup(group);
  group->CreateHeap(
      /*is_vm_isolate=*/false, IsServiceOrKernelIsolateName(non_null_name));
  Dart_Isolate isolate = CreateIsolate(group, /*is_new_group=*/true,
                                       non_null_name, isolate_data, error);
  if (isolate != nullptr) {
    group->set_initial_spawn_successful();
  }
  return isolate;
}

DART_EXPORT Dart_Isolate
Dart_CreateIsolateInGroup(Dart_Isolate group_member,
```

与 [`dart_precompiled_runtime #14`](/posts/2023/dart-aot-runtime/#14-thread_pool) 中相同，新建了 IG 和 Heap。

#### 4. New Isolate

源码：[`runtime/vm/dart_api_impl.cc#L1249`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1249) · `CreateIsolate()`

```cpp title="runtime/vm/dart_api_impl.cc:1241-1259" {9}
static Dart_Isolate CreateIsolate(IsolateGroup* group,
                                  bool is_new_group,
                                  const char* name,
                                  void* isolate_data,
                                  char** error) {
  CHECK_NO_ISOLATE(Isolate::Current());

  auto source = group->source();
  Isolate* I = Dart::CreateIsolate(name, source->flags, group);
  if (I == nullptr) {
    if (error != nullptr) {
      *error = Utils::StrDup("Isolate creation failed");
    }
    return static_cast<Dart_Isolate>(nullptr);
  }

  Thread* T = Thread::Current();
  bool success = false;
  {
```

主要包括：新建 isolate，然后初始化，BuildName, IsolateMessageHandler, object_store Init, set_main_port.

#### 5. Init IG from Kernel

源码：[`runtime/vm/dart.cc#L928-L930`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L928-L930) · `Dart::InitializeIsolateGroup()`

```cpp title="runtime/vm/dart.cc:923-941" {6-8}
ErrorPtr Dart::InitializeIsolateGroup(Thread* T,
                                      const uint8_t* snapshot_data,
                                      const uint8_t* snapshot_instructions,
                                      const uint8_t* kernel_buffer,
                                      intptr_t kernel_buffer_size) {
  auto& error = Error::Handle(
      InitIsolateGroupFromSnapshot(T, snapshot_data, snapshot_instructions,
                                   kernel_buffer, kernel_buffer_size));
  if (!error.IsNull()) {
    return error.ptr();
  }

  Object::VerifyBuiltinVtables();

  auto IG = T->isolate_group();
  DEBUG_ONLY(IG->heap()->Verify("InitializeIsolate", kForbidMarked));

#if defined(DART_PRECOMPILED_RUNTIME)
  const bool kIsAotRuntime = true;
```

使用 kernel buffer 初始化 IG

#### 6. Obj Init from Kernel

源码：[`runtime/vm/dart.cc#L827`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L827) · `Dart::InitIsolateGroupFromSnapshot()`

```cpp title="runtime/vm/dart.cc:819-837" {9}
ErrorPtr Dart::InitIsolateGroupFromSnapshot(
    Thread* T,
    const uint8_t* snapshot_data,
    const uint8_t* snapshot_instructions,
    const uint8_t* kernel_buffer,
    intptr_t kernel_buffer_size) {
  auto IG = T->isolate_group();
  Error& error = Error::Handle(T->zone());
  error = Object::Init(IG, kernel_buffer, kernel_buffer_size);
  if (!error.IsNull()) {
    return error.ptr();
  }
  if (snapshot_data != nullptr && kernel_buffer == nullptr) {
    // Read the snapshot and setup the initial state.
#if defined(SUPPORT_TIMELINE)
    TimelineBeginEndScope tbes(T, Timeline::GetIsolateStream(),
                               "ReadProgramSnapshot");
#endif  // defined(SUPPORT_TIMELINE)
    const Snapshot* snapshot = Snapshot::SetupFromBuffer(snapshot_data);
```

### Bootstrap 引导核心库与混淆器初始化

#### 7. if bootstrapping

源码：[`runtime/vm/object.cc#L1736`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/object.cc#L1736) · `Object::Init()`

```cpp title="runtime/vm/object.cc:1729-1746" {8}
  const bool bootstrapping = false;
#else
  const bool is_kernel = (kernel_buffer != nullptr);
  const bool bootstrapping =
      (Dart::vm_snapshot_kind() == Snapshot::kNone) || is_kernel;
#endif  // defined(DART_PRECOMPILED_RUNTIME).

  if (bootstrapping) {
#if !defined(DART_PRECOMPILED_RUNTIME)
    // Object::Init version when we are bootstrapping from source or from a
    // Kernel binary.
    // This will initialize isolate group object_store, shared by all isolates
    // running in the isolate group.
    ObjectStore* object_store = isolate_group->object_store();
    SafepointWriteRwLocker ml(thread, isolate_group->program_lock());

    Class& cls = Class::Handle(zone);
    Type& type = Type::Handle(zone);
```

但运行 kernel 文件时，将会引导这个 kernel 文件。下面这部分就是使用 kernel 文件时执行的逻辑。

1. 初始化了 IG 中的 object store，它将被 IG 中所有 isolate 共享。
2. 接下来初始化了 array class，因为所有 RawArray 都将被初始化为空 array，首先需要一个 array class。
3. 一些具有参数类型的 VM 类，是 pre-finalized 的，这就使得 CalculateFieldOffsets 不会被调用，所以需要设置它们的 type_arguments_。
4. 初始化众多对象包括 growable object, regexp_table, canonical_* 等等，将这些类添加到 Object_store，或者 core_lib 中。
5. 接下来做了非常多的初始化，懒得看了，参考注释。
6. 其中一些需要编译的会添加到 pending_classes。

#### 8. Do Bootstrapping

源码：[`runtime/vm/object.cc#L2502-L2503`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/object.cc#L2502-L2503)

```cpp title="runtime/vm/object.cc:2495-2513" {8-9}
cls = Class::New<FinalizerEntry, RTN::FinalizerEntry>(isolate_group);
object_store->set_finalizer_entry_class(cls);
pending_classes.Add(cls);
RegisterClass(cls, Symbols::FinalizerEntry(), lib);

// Finish the initialization by compiling the bootstrap scripts containing
// the base interfaces and the implementation of the internal classes.
const Error& error = Error::Handle(
    zone, Bootstrap::DoBootstrapping(kernel_buffer, kernel_buffer_size));
if (!error.IsNull()) {
  return error.ptr();
}

isolate_group->class_table()->CopySizesFromClassObjects();

ClassFinalizer::VerifyBootstrapClasses();

// Set up the intrinsic state of all functions (core, math and typed data).
compiler::Intrinsifier::InitializeState();
```

Finish the initialization by compiling the bootstrap scripts containing the base interfaces and the implementation of the internal classes.

#### 9. bootstrap libs

源码：[`runtime/vm/bootstrap.cc#L180-L191`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/bootstrap.cc#L180-L191) · `Bootstrap::DoBootstrapping()`

```cpp title="runtime/vm/bootstrap.cc:169-198" {12-23}
ErrorPtr Bootstrap::DoBootstrapping(const uint8_t* kernel_buffer,
                                    intptr_t kernel_buffer_size) {
  Thread* thread = Thread::Current();
  auto isolate_group = thread->isolate_group();
  Zone* zone = thread->zone();
  String& uri = String::Handle(zone);
  Library& lib = Library::Handle(zone);

  HANDLESCOPE(thread);

  // Ensure there are library objects for all the bootstrap libraries.
  for (intptr_t i = 0; i < kBootstrapLibraryCount; ++i) {
    ObjectStore::BootstrapLibraryId id = bootstrap_libraries[i].index;
    uri = Symbols::New(thread, bootstrap_libraries[i].uri);
    lib = isolate_group->object_store()->bootstrap_library(id);
    ASSERT(lib.ptr() == Library::LookupLibrary(thread, uri));
    if (lib.IsNull()) {
      lib = Library::NewLibraryHelper(uri, false);
      lib.SetLoadRequested();
      lib.Register(thread);
      isolate_group->object_store()->set_bootstrap_library(id, lib);
    }
  }

  return BootstrapFromKernel(thread, kernel_buffer, kernel_buffer_size);
}
#else
ErrorPtr Bootstrap::DoBootstrapping(const uint8_t* kernel_buffer,
                                    intptr_t kernel_buffer_size) {
  UNREACHABLE();
```

确保 `dart:core, dart:async, dart:collection, dart:convert, dart:developer, dart:ffi, dart:_internal, dart:isolate, dart:math, dart:mirrors, dart:typed_data, dart:_vmservice` 这些类都已经被创建了。

#### 10. Read Program

源码：[`runtime/vm/bootstrap.cc#L115-L116`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/bootstrap.cc#L115-L116) · `BootstrapFromKernel()`

```cpp title="runtime/vm/bootstrap.cc:110-126" {6-7}
static ErrorPtr BootstrapFromKernel(Thread* thread,
                                    const uint8_t* kernel_buffer,
                                    intptr_t kernel_buffer_size) {
  Zone* zone = thread->zone();
  const char* error = nullptr;
  std::unique_ptr<kernel::Program> program = kernel::Program::ReadFromBuffer(
      kernel_buffer, kernel_buffer_size, &error);
  if (program == nullptr) {
    const intptr_t kMessageBufferSize = 512;
    char message_buffer[kMessageBufferSize];
    Utils::SNPrint(message_buffer, kMessageBufferSize,
                   "Can't load Kernel binary: %s.", error);
    const String& msg = String::Handle(String::New(message_buffer, Heap::kOld));
    return ApiError::New(msg, Heap::kOld);
  }

  LongJumpScope jump;
```

从 kernel buffer 中读取 Program

#### 11. Program Rebuild

源码：[`runtime/vm/kernel_binary.cc#L96`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_binary.cc#L96) · `Program::ReadFrom()`

```cpp title="runtime/vm/kernel_binary.cc:96-97" {1}
std::unique_ptr<Program> Program::ReadFrom(Reader* reader, const char** error) {
  if (reader->size() < 70) {
```

到这里会发现其实和 [`load_lib_from_kernel`](#load_lib_from_kernelkernel-ast-转-vm-object) 中的加载 kernel 文件的部分是相同的。

#### 12. Init Fields From Kernel

源码：[`runtime/vm/kernel_loader.cc#L440-L444`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L440-L444) · `KernelLoader::InitializeFields()`

```cpp title="runtime/vm/kernel_loader.cc:433-454" {8-12}
                           program_->library_count(), Heap::kOld));

  const intptr_t kClassesPerLibraryGuess = 5;
  const Array& classes_cache = Array::Handle(
      Z, HashTables::New<UnorderedHashMap<SmiTraits>>(
             kClassesPerLibraryGuess * program_->library_count(), Heap::kOld));

  kernel_program_info_ = KernelProgramInfo::New(
      binary, string_data, metadata_payloads, metadata_mappings,
      constants_table, offsets, names, scripts, libraries_cache, classes_cache);

  H.InitFromKernelProgramInfo(kernel_program_info_);

  Script& script = Script::Handle(Z);
  for (intptr_t index = 0; index < source_table_size; ++index) {
    script = LoadScriptAt(index, uri_to_source_table);
    scripts.SetAt(index, script);
  }
}

KernelLoader::KernelLoader(const KernelProgramInfo& kernel_program_info,
                           const TypedDataBase& kernel_data,
```

该函数主要是初始化 KernelLoader 中 TranslationHelper 的相关 fields。

从 kernel 中读取：offsets, string_data, constants_table, names, metadata_payloads, metadata_mappings, libraries_cache, classes_cache，以及没有初始化的 scripts.

使用这些 kernel 中的内容，新建 kernel_program_info，然后再设置到 TranslationHelper。

在此之后，完成 load script.

#### 13. Obfuscator

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3783`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3783) · `Obfuscator::Obfuscator()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3783-3793" {1}
Obfuscator::Obfuscator(Thread* thread, const String& private_key)
    : state_(nullptr) {
  auto isolate_group = thread->isolate_group();
  if (!isolate_group->obfuscate()) {
    // Nothing to do.
    return;
  }
  auto zone = thread->zone();

  // Create ObfuscationState from ObjectStore::obfuscation_map().
  ObjectStore* store = isolate_group->object_store();
```

新建了 Obfuscator，主要是 obfuscation_state，然后 InitializeRenamingMap：主要是设置保留字，它们各有用处，防止被混淆。

### 加载其余库与返回 Main Library

#### 14. LoadLibrary

源码：[`runtime/vm/bootstrap.cc#L137-L142`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/bootstrap.cc#L137-L142) · `BootstrapFromKernel()`

```cpp title="runtime/vm/bootstrap.cc:130-147" {8-13}
auto isolate_group = thread->isolate_group();

if (isolate_group->obfuscate()) {
  loader.ReadObfuscationProhibitions();
}

// Load the bootstrap libraries in order (see object_store.h).
Library& library = Library::Handle(zone);
for (intptr_t i = 0; i < kBootstrapLibraryCount; ++i) {
  ObjectStore::BootstrapLibraryId id = bootstrap_libraries[i].index;
  library = isolate_group->object_store()->bootstrap_library(id);
  loader.LoadLibrary(library);
}

// Finish bootstrapping, including class finalization.
Finish(thread);

isolate_group->object_store()->InitKnownObjects();
```

和在 [`load_lib_from_kernel #10`](#10-loadlibrary) 的相同，加载所有 bootstrap libs，加载过程中会混淆各种名字。

#### 15. Init Know Objs

源码：[`runtime/vm/bootstrap.cc#L147`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/bootstrap.cc#L147) · `BootstrapFromKernel()`

```cpp title="runtime/vm/bootstrap.cc:144-157" {4}
// Finish bootstrapping, including class finalization.
Finish(thread);

isolate_group->object_store()->InitKnownObjects();

// The platform binary may contain other libraries (e.g., dart:_builtin or
// dart:io) that will not be bundled with application.  Load them now.
const Object& result = Object::Handle(zone, loader.LoadProgram());
program.reset();
if (result.IsError()) {
  return Error::Cast(result).ptr();
}

if (FLAG_precompiled_mode) {
```

#### 16. Load Other Libs

源码：[`runtime/vm/kernel_loader.cc#L511-L514`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L511-L514) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:498-527" {14-17}
ObjectPtr KernelLoader::LoadProgram(bool process_pending_classes) {
  SafepointWriteRwLocker ml(thread_, thread_->isolate_group()->program_lock());
  ASSERT(kernel_program_info_.constants() == Array::null());

  if (!program_->is_single_program()) {
    FATAL(
        "Trying to load a concatenated dill file at a time where that is "
        "not allowed");
  }

  LongJumpScope jump;
  if (setjmp(*jump.Set()) == 0) {
    // Note that `problemsAsJson` on Component is implicitly skipped.
    const intptr_t length = program_->library_count();
    for (intptr_t i = 0; i < length; i++) {
      LoadLibrary(i);
    }

    // Finalize still pending classes if requested.
    if (process_pending_classes) {
      if (!ClassFinalizer::ProcessPendingClasses()) {
        // Class finalization failed -> sticky error would be set.
        return H.thread()->StealStickyError();
      }
    }

    // Sets the constants array to an empty array with the length equal to
    // the number of constants. The array gets filled lazily while reading
    // constants.
    ASSERT(kernel_program_info_.constants_table() != ExternalTypedData::null());
```

加载 program 中其他 library。

#### 17. main_library

源码：[`runtime/vm/kernel_loader.cc#L537-L541`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L537-L541) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:530-549" {8-12}
    const Array& array = Array::Handle(Z, Array::New(num_consts, Heap::kOld));
    for (intptr_t i = 0; i < num_consts; i++) {
      array.SetAt(i, Object::sentinel());
    }
    kernel_program_info_.set_constants(array);
    H.SetConstants(array);  // for caching

    NameIndex main = program_->main_method();
    if (main != -1) {
      NameIndex main_library = H.EnclosingName(main);
      return LookupLibrary(main_library);
    }

    return Library::null();
  }

  // Either class finalization failed or we caught a compile error.
  // In both cases sticky error would be set.
  return Thread::Current()->StealStickyError();
}
```

前面对 pending_classes 完成 finalized，之后初始化了 constants array。

到了这里，返回 main method 所在的 library。

## load_lib_from_kernel：Kernel AST 转 VM Object

> 函数路径：`Dart_LoadLibraryFromKernel` → `LoadLibrary` → `KernelLoader::LoadEntireProgram` → `KernelLoader::LoadProgram` → `KernelLoader::LoadLibrary` → `KernelLoader::LoadClass` → `KernelLoader::FinishClassLoading` → `KernelLoader::LoadProcedure` → `KernelLoader::FinishClassLoading` → `KernelLoader::LoadClass` → … → `LoadLibrary` → `Dart_LoadLibraryFromKernel`

### Kernel 封装与 KernelLoader 入口

#### 1. dart_api_load_library_from_kernel

源码：[`runtime/vm/dart_api_impl.cc#L5873`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5873) · `Dart_LoadLibraryFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:5873-5880" {1}
DART_EXPORT Dart_Handle Dart_LoadLibraryFromKernel(const uint8_t* buffer,
                                                   intptr_t buffer_size) {
#if defined(DART_PRECOMPILED_RUNTIME)
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
#else
  DARTSCOPE(Thread::Current());
  API_TIMELINE_DURATION(T);
  StackZone zone(T);
```

函数入口，传入的是 kernel 文件的起始地址和尺寸。

kernel 文件以 .dill 为后缀，其中包含的是序列化的 kernel AST，package:kernel/ast.dart 定义了 kernel ast 的描述。kernel 语言本身是一种描述 Dart 源码的高级语言，可以被序列化为 .dill 文件或者 txt。可以使用：`pkg/vm/bin/dump_kernel.dart` 生成 txt 或者 `pkg/vm/bin/gen_kernel.dart` 生成 .dill 文件。

AST 是 Dart 源码由 Comman front end (CFE) 生成的，CFE 相当于解释器，Dart 源码也常被 script。CFE 使用 Dart 编写，package:front_end 用于解析源码并生成语法树。Dart SDK 中的众多工具使用 CFE，包括：VM，dart2js 等等。

#### 2. StackZone

源码：[`runtime/vm/dart_api_impl.cc#L5880`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5880) · `Dart_LoadLibraryFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:5876-5888" {5}
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
#else
  DARTSCOPE(Thread::Current());
  API_TIMELINE_DURATION(T);
  StackZone zone(T);

  CHECK_CALLBACK_STATE(T);

  // NOTE: We do not attach a finalizer for this object, because the embedder
  // will/should free it once the isolate group has shutdown.
  const auto& td = ExternalTypedData::Handle(ExternalTypedData::New(
      kExternalTypedDataUint8ArrayCid, const_cast<uint8_t*>(buffer),
      buffer_size, Heap::kOld));
```

StackZone is a wrapper of Zone, Zones support very fast allocation of small chunks of memory. The chunks cannot be deallocated individually, 
but instead zones support deallocating all chunks in one fast operation.

#### 3. ExternalTypedData

源码：[`runtime/vm/dart_api_impl.cc#L5886`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5886) · `Dart_LoadLibraryFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:5882-5897" {5}
  CHECK_CALLBACK_STATE(T);

  // NOTE: We do not attach a finalizer for this object, because the embedder
  // will/should free it once the isolate group has shutdown.
  const auto& td = ExternalTypedData::Handle(ExternalTypedData::New(
      kExternalTypedDataUint8ArrayCid, const_cast<uint8_t*>(buffer),
      buffer_size, Heap::kOld));
  return LoadLibrary(T, td);
#endif  // defined(DART_PRECOMPILED_RUNTIME)
}

DART_EXPORT Dart_Handle Dart_LoadLibrary(Dart_Handle kernel_buffer) {
#if defined(DART_PRECOMPILED_RUNTIME)
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
#else
  DARTSCOPE(Thread::Current());
```

将 kernel 表示为 ExternalTypedData，其实就是 heap 上的一个 object，可以用来保存外部的 Typed Data。这样避免直接操作 kernel 带来的不便。

#### 4. Program

源码：[`runtime/vm/dart_api_impl.cc#L5858`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5858) · `LoadLibrary()`

```cpp title="runtime/vm/dart_api_impl.cc:5855-5864" {4}
static Dart_Handle LoadLibrary(Thread* T, const ExternalTypedData& td) {
  const char* error = nullptr;
  std::unique_ptr<kernel::Program> program =
      kernel::Program::ReadFromTypedData(td, &error);
  if (program == nullptr) {
    return Api::NewError("Can't load Kernel binary: %s.", error);
  }
  const Object& result =
      kernel::KernelLoader::LoadEntireProgram(program.get(), false);
  program.reset();
```

parse kernel 文件的 header 部分，从中读取到的内容创建了 kernel::Program，这部分其实在判断 [`gen_aot_snapshot #11`](#11-检测-null-safety) 的时候就已经做过类似的解析。

因为一个 kernel 文件中可以包含多个 program,这里只 parse 了第一个。

#### 5. LoadEntireProgram

源码：[`runtime/vm/dart_api_impl.cc#L5863`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5863) · `LoadLibrary()`

```cpp title="runtime/vm/dart_api_impl.cc:5859-5876" {5}
  if (program == nullptr) {
    return Api::NewError("Can't load Kernel binary: %s.", error);
  }
  const Object& result =
      kernel::KernelLoader::LoadEntireProgram(program.get(), false);
  program.reset();

  IsolateGroupSource* source = Isolate::Current()->source();
  source->add_loaded_blob(Z, td);

  return Api::NewHandle(T, result.ptr());
}
#endif  // !defined(DART_PRECOMPILED_RUNTIME)

DART_EXPORT Dart_Handle Dart_LoadLibraryFromKernel(const uint8_t* buffer,
                                                   intptr_t buffer_size) {
#if defined(DART_PRECOMPILED_RUNTIME)
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
```

这里才是真的入口，该函数将负责从 kernel AST 转为 vm object。

process_pending_classes = false，所以 LoadLibrary 之后不会处理 pending classes。

#### 6. KernelLoader

源码：[`runtime/vm/kernel_loader.cc#L242`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L242) · `KernelLoader::LoadEntireProgram()`

```cpp title="runtime/vm/kernel_loader.cc:235-244" {8}
Object& KernelLoader::LoadEntireProgram(Program* program,
                                        bool process_pending_classes) {
  Thread* thread = Thread::Current();

  TIMELINE_DURATION(thread, Isolate, "LoadKernel");

  if (program->is_single_program()) {
    KernelLoader loader(program, /*uri_to_source_table=*/nullptr);
    return Object::Handle(loader.LoadProgram(process_pending_classes));
  }
```

创建一个 KernelLoader 类，其中包括：KernelProgramInfo、TranslationHelper 等。

他们通过依次从 kernel 中读取相应的内容，解析并创建的 TypedDataView 或对应的 vm object，其中包括：string_data, metadata_payloads, metadata_mappings, names, scripts, libraries_caches, classes_cache 等等。

TypedDataView 可以理解为将 kernel 中的一项数据比如 classes_cache 包装起来，包括对应的 classid, 起始地址，长度等信息，它是保存在 heap 中的。

然后从 KernelProgramInfo 创建 TranslationHelper。

#### 7. LoadProgram

源码：[`runtime/vm/kernel_loader.cc#L243`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L243) · `KernelLoader::LoadEntireProgram()`

```cpp title="runtime/vm/kernel_loader.cc:241-253" {3}
if (program->is_single_program()) {
  KernelLoader loader(program, /*uri_to_source_table=*/nullptr);
  return Object::Handle(loader.LoadProgram(process_pending_classes));
}

GrowableArray<intptr_t> subprogram_file_starts;
{
  kernel::Reader reader(program->binary());
  index_programs(&reader, &subprogram_file_starts);
}

Zone* zone = thread->zone();
Library& library = Library::Handle(zone);
```

因为 .dill 是可以拼接的，并且 Dart 是懒加载的，所以可以包含其他 program，但需要处理他们的依赖关系，如果没有其他 program，那仅加载唯一的 program 则返回。

对于其他 program，首先索引它们的内存中的位置，然后索引它们的 source tables，之后再 parse 创建 fake-program，最后使用 LoadProgram 加载 fake-program，如果这个 program 加载完成后对应的 Object 是 library，那该 library 中含有 main，就返回。

无论如何最后都使用 LoadProgram 来加载 program/fake-program，这里只考虑单个 program 的情况，多个时同理。

#### 8. 避免程序崩溃

源码：[`runtime/vm/kernel_loader.cc#L509`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L509) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:498-514" {12}
ObjectPtr KernelLoader::LoadProgram(bool process_pending_classes) {
  SafepointWriteRwLocker ml(thread_, thread_->isolate_group()->program_lock());
  ASSERT(kernel_program_info_.constants() == Array::null());

  if (!program_->is_single_program()) {
    FATAL(
        "Trying to load a concatenated dill file at a time where that is "
        "not allowed");
  }

  LongJumpScope jump;
  if (setjmp(*jump.Set()) == 0) {
    // Note that `problemsAsJson` on Component is implicitly skipped.
    const intptr_t length = program_->library_count();
    for (intptr_t i = 0; i < length; i++) {
      LoadLibrary(i);
    }
```

setjmp 和 longjmp 函数，它们是用于实现非本地跳转（non-local jumps）的。这种跳转可以让程序从一个深层的函数调用直接跳转回到一个较高层次的函数，而不需要经过中间的函数返回。

LongJumpScope 保存了当前的环境。

这个 if 语句的含义是：如果是直接从 setjmp 返回（也就是还没有发生错误），那么执行 if 语句块中的代码；如果是通过 longjmp 跳转回来的（也就是发生了错误），那么跳过 if 语句块中的代码。

在发生了严重错误的时候会跳到安全点。

#### 9. Call LoadLibrary

源码：[`runtime/vm/kernel_loader.cc#L513`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L513) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:509-522" {5}
if (setjmp(*jump.Set()) == 0) {
  // Note that `problemsAsJson` on Component is implicitly skipped.
  const intptr_t length = program_->library_count();
  for (intptr_t i = 0; i < length; i++) {
    LoadLibrary(i);
  }

  // Finalize still pending classes if requested.
  if (process_pending_classes) {
    if (!ClassFinalizer::ProcessPendingClasses()) {
      // Class finalization failed -> sticky error would be set.
      return H.thread()->StealStickyError();
    }
  }
```

通过 index 逐个加载所有 library。

### LoadLibrary：Library 与 TopLevel Class

#### 10. LoadLibrary

源码：[`runtime/vm/kernel_loader.cc#L773`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L773) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:773-783" {1}
LibraryPtr KernelLoader::LoadLibrary(intptr_t index) {
  if (!program_->is_single_program()) {
    FATAL(
        "Trying to load a concatenated dill file at a time where that is "
        "not allowed");
  }

  // Read library index.
  library_kernel_offset_ = library_offset(index);
  correction_offset_ = library_kernel_offset_;
  intptr_t library_end = library_offset(index + 1);
```

执行 library 加载的具体操作。加载的是按照等级：library -> class -> field/procedure，对每一个 library 顺着等级依次加载。

#### 11. LookupLibrary

源码：[`runtime/vm/kernel_loader.cc#L808`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L808) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:801-819" {8}
    skip_vmservice_library_ = library_helper.canonical_name_;
    ASSERT(H.IsLibrary(skip_vmservice_library_));
    return Library::null();
  }
}

Library& library =
    Library::Handle(Z, LookupLibrary(library_helper.canonical_name_));

if (library.Loaded()) return library.ptr();

library.set_is_nnbd(library_helper.IsNonNullableByDefault());
const NNBDCompiledMode mode =
    library_helper.GetNonNullableByDefaultCompiledMode();
if (mode == NNBDCompiledMode::kInvalid) {
  H.ReportError(
      "Library '%s' was compiled in an unsupported mixed mode between sound "
      "null safety and not sound null safety.",
      String::Handle(library.url()).ToCString());
```

在加载之前需要查看是否已经加载过：首先读取到当前 library 在 kernel 中的偏移，然后从中读取到 canonical_name_ 用来检查。

这里返回的结果总是 library，如果找到了就返回找到的，找不到则创建一个并添加到 library_cache 中后返回。

#### 12. class_count

源码：[`runtime/vm/kernel_loader.cc#L848`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L848) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:842-858" {7}
const intptr_t start_offset =
    kernel_program_info_.KernelLibraryStartOffset(index);
const intptr_t end_offset =
    kernel_program_info_.KernelLibraryEndOffset(index);
library_kernel_data_ = helper_.reader_.ViewFromTo(start_offset, end_offset);
LibraryIndex library_index(library_kernel_data_);
intptr_t class_count = library_index.class_count();

library_helper.ReadUntilIncluding(LibraryHelper::kName);
library.SetName(H.DartSymbolObfuscate(library_helper.name_index_));

// The bootstrapper will take care of creating the native wrapper classes, but
// we will add the synthetic constructors to them here.
if (library.name() ==
    Symbols::Symbol(Symbols::kDartNativeWrappersLibNameId).ptr()) {
  ASSERT(library.LoadInProgress());
  loading_native_wrappers_library_ = true;
```

设置了 library 中 NNBD(NotNullableByDefault), kernel_library_index, kernel_program_info。

从 library_kernel_data 中读取：procedure_count_, class_count_，它们放在了 kernel 文件最后八个字节，由此创建了 LibraryIndex。

#### 13. SkipExpression

源码：[`runtime/vm/kernel_loader.cc#L881`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L881) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:875-891" {7}
library_helper.ReadUntilExcluding(LibraryHelper::kAnnotations);
intptr_t annotations_kernel_offset =
    helper_.ReaderOffset() - correction_offset_;
const intptr_t annotation_count =
    helper_.ReadListLength();  // read list length.
for (intptr_t i = 0; i < annotation_count; ++i) {
  helper_.SkipExpression();  // read ith annotation.
}
library_helper.SetJustRead(LibraryHelper::kAnnotations);

// Setup toplevel class (which contains library fields/procedures).

// We do not register expression evaluation classes with the VM:
// The expression evaluation functions should be GC-able as soon as
// they are not reachable anymore and we never look them up by name.
const bool register_class =
    library.ptr() != expression_evaluation_library_.ptr();
```

设置 library 的 name, loadinprogress，获取对应的 script，最后跳过 annotation(例如 @param) 的所有表达式。

native_wrappers_library 通常是指包含了原生（native）函数的库。这些库提供了 Dart 代码和底层 C++ 代码（或其他原生代码）之间的接口。

这个 skip 函数很有意思，从某种程度上讲就是 kernel 中表达式的结构。

#### 14. toplevel_class

源码：[`runtime/vm/kernel_loader.cc#L903`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L903) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:896-913" {8}
toplevel_class.set_is_abstract();
toplevel_class.set_is_declaration_loaded();
toplevel_class.set_is_type_finalized();
toplevel_class.set_num_type_arguments_unsafe(0);
library.set_toplevel_class(toplevel_class);

library_helper.ReadUntilExcluding(LibraryHelper::kDependencies);
LoadLibraryImportsAndExports(&library, toplevel_class);
library_helper.SetJustRead(LibraryHelper::kDependencies);

// Everything up til the classes are skipped implicitly, and library_helper
// is no longer used.

const GrowableObjectArray& classes =
    GrowableObjectArray::Handle(Z, IG->object_store()->pending_classes());

// Load all classes.
intptr_t next_class_offset = library_index.ClassOffset(0);
```

top level class 包含 library 中的 fields/procedures，创建一个然后赋值，最后添加到 library。

register_class 是表示是否将类注册到 vm 中，如果不是 expression_evaluation_library_（表达式求值库）就需要注册。Dart 的调试器可以在运行时动态地求值一个表达式，这需要 Dart VM 在运行时编译和执行这个表达式。为了实现这个功能，Dart VM 选择了 "重用"（re-use）已有的 .dill 文件格式和 kernel loader 以及 flow graph building code。

之后使用 library_helper 接着读取只到 kDependencies，然后加载 library 的导入导出。

### LoadClass：字段、构造器与 Procedure 加载

#### 15. LoadClass

源码：[`runtime/vm/kernel_loader.cc#L918`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L918) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:912-931" {7}
// Load all classes.
intptr_t next_class_offset = library_index.ClassOffset(0);
Class& klass = Class::Handle(Z);
for (intptr_t i = 0; i < class_count; ++i) {
  helper_.SetOffset(next_class_offset);
  next_class_offset = library_index.ClassOffset(i + 1);
  LoadClass(library, toplevel_class, next_class_offset, &klass);
  if (register_class) {
    classes.Add(klass, Heap::kOld);
  }
}

if (loading_native_wrappers_library_ || !register_class) {
  FinishTopLevelClassLoading(toplevel_class, library, library_index);
}

// Used for mirrors and allows VM to recognize @pragma annotations on
// libraries.
if (annotation_count > 0) {
  ASSERT(annotations_kernel_offset > 0);
```

上面已经通过 LibraryIndex 读取到了 class_count，这里挨个加载 library 中的 class。

#### 16. LookupClass

源码：[`runtime/vm/kernel_loader.cc#L1319`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1319) · `KernelLoader::LoadClass()`

```cpp title="runtime/vm/kernel_loader.cc:1308-1329" {12}
void KernelLoader::LoadClass(const Library& library,
                             const Class& toplevel_class,
                             intptr_t class_end,
                             Class* out_class) {
  intptr_t class_offset = helper_.ReaderOffset();
  ClassIndex class_index(program_->binary(), class_offset,
                         class_end - class_offset);

  ClassHelper class_helper(&helper_);
  class_helper.ReadUntilIncluding(ClassHelper::kCanonicalName);
  *out_class = LookupClass(library, class_helper.canonical_name_);
  out_class->set_kernel_offset(class_offset - correction_offset_);

  // The class needs to have a script because all the functions in the class
  // will inherit it.  The predicate Function::IsOptimizable uses the absence of
  // a script to detect test functions that should not be optimized.
  if (out_class->script() == Script::null()) {
    class_helper.ReadUntilIncluding(ClassHelper::kSourceUriIndex);
    const Script& script =
        Script::Handle(Z, ScriptAt(class_helper.source_uri_index_));
    out_class->set_script(script);
  }
```

和加载 library 类似，创建了 ClassIndex 其中包含 procedure 数量和偏移，之后创建 ClassHelper 用来读取 kernel binary 中的 class，然后读取了 canonical_name_，用于在查找/创建对应的 class 并返回，最后设置了 out_class 在 kernel 中的偏移。

如果创建新的 class 那也会同时添加到 IG 中的 class_table 中。

#### 17. LoadPreliminaryClass

源码：[`runtime/vm/kernel_loader.cc#L1358`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1358) · `KernelLoader::LoadClass()`

```cpp title="runtime/vm/kernel_loader.cc:1351-1366" {8}
class_helper.SetJustRead(ClassHelper::kAnnotations);
class_helper.ReadUntilExcluding(ClassHelper::kTypeParameters);
intptr_t type_parameter_counts =
    helper_.ReadListLength();  // read type_parameters list length.

ActiveClassScope active_class_scope(&active_class_, out_class);
if (!out_class->is_declaration_loaded()) {
  LoadPreliminaryClass(&class_helper, type_parameter_counts);
} else {
  ASSERT(type_parameter_counts == 0);
  class_helper.SetJustRead(ClassHelper::kTypeParameters);
}

if ((FLAG_enable_mirrors || HasPragma::decode(pragma_bits)) &&
    annotation_count > 0) {
  library.AddMetadata(*out_class, class_offset - correction_offset_);
```

依次从 kernel 中读取：scope, token_pos, is_enum_class, annotation 等，然后设置 out_class 中对应的 field 或 state_bits。

然后判断 class declaration 是否已经加载，然后再来处理 class 的 parameter、bounds、super type、interface 以及其他特性，统称为 初步加载(PreliminaryClass)。

#### 18. AddMetadata

源码：[`runtime/vm/kernel_loader.cc#L1366`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1366) · `KernelLoader::LoadClass()`

```cpp title="runtime/vm/kernel_loader.cc:1364-1374" {3}
if ((FLAG_enable_mirrors || HasPragma::decode(pragma_bits)) &&
    annotation_count > 0) {
  library.AddMetadata(*out_class, class_offset - correction_offset_);
}

// We do not register expression evaluation classes with the VM:
// The expression evaluation functions should be GC-able as soon as
// they are not reachable anymore and we never look them up by name.
const bool register_class =
    library.ptr() != expression_evaluation_library_.ptr();
if (!register_class) {
```

如果使用 mirrors 或者存在 parama 那就更新 library 中的 metadata。

#### 19. FinishClassLoading

源码：[`runtime/vm/kernel_loader.cc#L1379`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1379) · `KernelLoader::LoadClass()`

```cpp title="runtime/vm/kernel_loader.cc:1375-1389" {5}
    H.SetExpressionEvaluationClass(*out_class);
  }

  if (loading_native_wrappers_library_ || !register_class) {
    FinishClassLoading(*out_class, library, toplevel_class, class_offset,
                       class_index, &class_helper);
  }

  helper_.SetOffset(class_end);
}

void KernelLoader::FinishClassLoading(const Class& klass,
                                      const Library& library,
                                      const Class& toplevel_class,
                                      intptr_t class_offset,
```

最后完成加载，其可概括为三部分，分别对应加载：fields, constructors, procedures。

#### 20. for all fields

源码：[`runtime/vm/kernel_loader.cc#L1410`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1410) · `KernelLoader::FinishClassLoading()`

```cpp title="runtime/vm/kernel_loader.cc:1403-1420" {8}
const bool discard_fields = klass.InjectCIDFields();

fields_.Clear();
functions_.Clear();
if (!discard_fields) {
  class_helper->ReadUntilExcluding(ClassHelper::kFields);
  int field_count = helper_.ReadListLength();  // read list length.
  for (intptr_t i = 0; i < field_count; ++i) {
    intptr_t field_offset = helper_.ReaderOffset() - correction_offset_;
    ActiveMemberScope active_member(&active_class_, nullptr);
    FieldHelper field_helper(&helper_);

    field_helper.ReadUntilIncluding(FieldHelper::kSourceUriIndex);
    const Object& script_class =
        ClassForScriptAt(klass, field_helper.source_uri_index_);

    field_helper.ReadUntilExcluding(FieldHelper::kName);
    const String& name = helper_.ReadNameAsFieldName();
```

忽略掉 dart::internal.ClassID 其中的 fields；其他情况需要逐个加载每个 field。

对每个 field 读取到的内容有：name, is_static, is_final, is_const, is_reflectable, is_late, script_class, type, token_pos, end_token_pos, field_offset, has_pragma, is_convariant, is_generic 等等，他们都被存放到 field 中。

然后读到 field_initializer 然后存档，接下来处理 getter/setter，如果是 static 就在 IG 中注册，存在 annotation 就添加 metadata。

最后还要将 本次解析得到的 field 添加到 fields_ 中。

#### 21. for all constructor

源码：[`runtime/vm/kernel_loader.cc#L1543`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1543) · `KernelLoader::FinishClassLoading()`

```cpp title="runtime/vm/kernel_loader.cc:1538-1552" {6}
  klass.SetFields(Array::Handle(Z, MakeFieldsArray()));
}

class_helper->ReadUntilExcluding(ClassHelper::kConstructors);
int constructor_count = helper_.ReadListLength();  // read list length.
for (intptr_t i = 0; i < constructor_count; ++i) {
  intptr_t constructor_offset = helper_.ReaderOffset() - correction_offset_;
  ActiveMemberScope active_member_scope(&active_class_, nullptr);
  ConstructorHelper constructor_helper(&helper_);
  constructor_helper.ReadUntilExcluding(ConstructorHelper::kAnnotations);
  const intptr_t annotation_count = helper_.ReadListLength();
  uint32_t pragma_bits = 0;
  ReadVMAnnotations(library, annotation_count, &pragma_bits);
  constructor_helper.SetJustRead(ConstructorHelper::kAnnotations);
  constructor_helper.ReadUntilExcluding(ConstructorHelper::kFunction);
```

构造器本质上也是个函数，首先处理 annotation 然后是 name, owner, source_uri_index, signature，之后是各种特性，再创建 function，并设置了一些属性。

如果是 final 的，则还需要更新 signature，最后将构造器添加到 functions_ 中，并且更新 metadata。

synthetic 构造器：没有 source_uri，也不可以 debug，因为它是编译器自动生成的构造函数（比如源码中没有构造函数，编译器就会自己创建 synthetic constructors）。

#### 22. LoadProcedure

源码：[`runtime/vm/kernel_loader.cc#L1637`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1637) · `KernelLoader::FinishClassLoading()`

```cpp title="runtime/vm/kernel_loader.cc:1630-1647" {8}
// relative to the library of the class. Hence, we need a correction to get
// the currect procedure offset within the current data.
intptr_t correction = correction_offset_ - library_kernel_offset_;
intptr_t next_procedure_offset = class_index.ProcedureOffset(0) + correction;
for (intptr_t i = 0; i < procedure_count; ++i) {
  helper_.SetOffset(next_procedure_offset);
  next_procedure_offset = class_index.ProcedureOffset(i + 1) + correction;
  LoadProcedure(library, klass, true, next_procedure_offset);
  // LoadProcedure calls Library::GetMetadata which invokes Dart code
  // which may recursively trigger class finalization and FinishClassLoading.
  // In such case, return immediately and avoid overwriting already finalized
  // functions with freshly loaded and not yet finalized.
  if (klass.is_loaded()) {
    return;
  }
}

klass.SetFunctions(Array::Handle(MakeFunctionsArray()));
```

根据 [第 18 步](#18-addmetadata) 中创建的 ClassIndex，来索引所有 procedure，然后再加载它们。

#### 23. Until kFunction

源码：[`runtime/vm/kernel_loader.cc#L1825`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1825) · `KernelLoader::LoadProcedure()`

```cpp title="runtime/vm/kernel_loader.cc:1818-1835" {8}
}
if (procedure_helper.IsMemberSignature()) {
  function.set_is_reflectable(false);
}

ActiveMemberScope active_member(&active_class_, &function);

procedure_helper.ReadUntilExcluding(ProcedureHelper::kFunction);

FunctionNodeHelper function_node_helper(&helper_);
function_node_helper.ReadUntilIncluding(FunctionNodeHelper::kDartAsyncMarker);
if (function_node_helper.async_marker_ == FunctionNodeHelper::kAsync) {
  function.set_modifier(UntaggedFunction::kAsync);
  function.set_is_inlinable(false);
  ASSERT(function.IsAsyncFunction());
} else if (function_node_helper.async_marker_ ==
           FunctionNodeHelper::kAsyncStar) {
  function.set_modifier(UntaggedFunction::kAsyncGen);
```

和前面的 field/constructor 类似，依旧是 parse kernel 前面读取了：signature, name, 和许多特性，创建了 function 然后设置了：pragma, token_pos, is_synthetic, is_visiable, kernel_offset, is_extension_member, dart_scheme, is_reflectable。

如果函数不是 DebugProcedure（expression evaluation libraries 中的 function），那还需要注册，也就是添加到类的 functions_ 数组中。

#### 24. procedure_end

源码：[`runtime/vm/kernel_loader.cc#L1866`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1866) · `KernelLoader::LoadProcedure()`

```cpp title="runtime/vm/kernel_loader.cc:1860-1876" {7}
  function_node_helper.ReadUntilExcluding(
      FunctionNodeHelper::kRedirectingFactoryTarget);
  function.set_is_redirecting_factory(helper_.ReadTag() == kSomething);

  // Everything else is skipped implicitly, and procedure_helper and
  // function_node_helper are no longer used.
  helper_.SetOffset(procedure_end);

  if (annotation_count > 0) {
    library.AddMetadata(function, procedure_offset);
  }
}

const Object& KernelLoader::ClassForScriptAt(const Class& klass,
                                             intptr_t source_uri_index) {
  const Script& correct_script = Script::Handle(Z, ScriptAt(source_uri_index));
  if (klass.script() != correct_script.ptr()) {
```

继续解析 async_marker_，FunctionParameters，InfoMetadata，is_redirecting_factory，这样就完成了 function 的加载。

到此 procedure_helper，function_node_helper 就完成使命，不会再被使用了。后面的 procedure 还会创建新的。KernelReaderHelper helper_ 还会继续往后解析。

后面还会按情况继续加入 metadata。

#### 25. SetFunctions

源码：[`runtime/vm/kernel_loader.cc#L1647-L1650`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1647-L1650) · `KernelLoader::FinishClassLoading()`

```cpp title="runtime/vm/kernel_loader.cc:1640-1660" {8-11}
    // In such case, return immediately and avoid overwriting already finalized
    // functions with freshly loaded and not yet finalized.
    if (klass.is_loaded()) {
      return;
    }
  }

  klass.SetFunctions(Array::Handle(MakeFunctionsArray()));

  ASSERT(!klass.is_loaded());
  klass.set_is_loaded(true);
}

void KernelLoader::FinishLoading(const Class& klass) {
  ASSERT(klass.IsTopLevel() || (klass.kernel_offset() > 0));

  Zone* zone = Thread::Current()->zone();
  const Library& library = Library::Handle(zone, klass.library());
  const Class& toplevel_class = Class::Handle(zone, library.toplevel_class());
  const auto& library_kernel_data =
      TypedDataView::Handle(zone, library.KernelLibrary());
```

使用 MakeFunctionsArray() 创建了函数数组，并关联到了 kclass 中，最后将 kclass 设置为 loaded。

#### 26. class_end

源码：[`runtime/vm/kernel_loader.cc#L1383`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L1383) · `KernelLoader::LoadClass()`

```cpp title="runtime/vm/kernel_loader.cc:1378-1393" {6}
  if (loading_native_wrappers_library_ || !register_class) {
    FinishClassLoading(*out_class, library, toplevel_class, class_offset,
                       class_index, &class_helper);
  }

  helper_.SetOffset(class_end);
}

void KernelLoader::FinishClassLoading(const Class& klass,
                                      const Library& library,
                                      const Class& toplevel_class,
                                      intptr_t class_offset,
                                      const ClassIndex& class_index,
                                      ClassHelper* class_helper) {
  if (klass.is_loaded()) {
    return;
```

到此就完成了整个 class 的 load，将 helper_ 设置到 class_end 之后，接着处理的内容。

### 类注册、常量数组与加载收尾

#### 27. proc register class

源码：[`runtime/vm/kernel_loader.cc#L919-L926`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L919-L926) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:912-933" {8-15}
// Load all classes.
intptr_t next_class_offset = library_index.ClassOffset(0);
Class& klass = Class::Handle(Z);
for (intptr_t i = 0; i < class_count; ++i) {
  helper_.SetOffset(next_class_offset);
  next_class_offset = library_index.ClassOffset(i + 1);
  LoadClass(library, toplevel_class, next_class_offset, &klass);
  if (register_class) {
    classes.Add(klass, Heap::kOld);
  }
}

if (loading_native_wrappers_library_ || !register_class) {
  FinishTopLevelClassLoading(toplevel_class, library, library_index);
}

// Used for mirrors and allows VM to recognize @pragma annotations on
// libraries.
if (annotation_count > 0) {
  ASSERT(annotations_kernel_offset > 0);
  library.AddMetadata(library, annotations_kernel_offset);
}
```

需要注册时：class 会放到 kOld heap 中（用来存放一些大的或者长久存在的，因为其 GC 周期更长），然后放入 classes 数组 对应 IG 中的 pending_classes，precompiler 会预编译这个 pending_classes 数组中的所有 class。

之后再完成 Top Level Class 的加载，和 [第 21 步](#21-for-all-constructor) 非常相似，不同点包括：跳过 extension 相关的内容，不需要处理构造器，创建的 field/procedure 不是添加到 class 中，而是添加到 library 中的。

#### 28. scripts

源码：[`runtime/vm/kernel_loader.cc#L935-L946`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L935-L946) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:931-949" {5-16}
  ASSERT(annotations_kernel_offset > 0);
  library.AddMetadata(library, annotations_kernel_offset);
}

if (register_class) {
  helper_.SetOffset(library_index.SourceReferencesOffset());
  intptr_t count = helper_.ReadUInt();
  const GrowableObjectArray& used_scripts =
      GrowableObjectArray::Handle(library.used_scripts());
  Script& script = Script::Handle(Z);
  for (intptr_t i = 0; i < count; i++) {
    intptr_t uri_index = helper_.ReadUInt();
    script = ScriptAt(uri_index);
    used_scripts.Add(script);
  }
}
if (!library.Loaded()) library.SetLoaded();

return library.ptr();
```

需要注册时，将 KernelLoader 中的 script 同时放入 library 中。

#### 29. library loaded

源码：[`runtime/vm/kernel_loader.cc#L947-L949`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L947-L949) · `KernelLoader::LoadLibrary()`

```cpp title="runtime/vm/kernel_loader.cc:945-959" {3-5}
    }
  }
  if (!library.Loaded()) library.SetLoaded();

  return library.ptr();
}

void KernelLoader::FinishTopLevelClassLoading(
    const Class& toplevel_class,
    const Library& library,
    const LibraryIndex& library_index) {
  if (toplevel_class.is_loaded()) {
    return;
  }
  TIMELINE_DURATION(Thread::Current(), Isolate, "FinishTopLevelClassLoading");
```

#### 30. constants array

源码：[`runtime/vm/kernel_loader.cc#L535`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L535) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:528-541" {8}
ConstantReader constant_reader(&helper_, &active_class_);
const intptr_t num_consts = constant_reader.NumConstants();
const Array& array = Array::Handle(Z, Array::New(num_consts, Heap::kOld));
for (intptr_t i = 0; i < num_consts; i++) {
  array.SetAt(i, Object::sentinel());
}
kernel_program_info_.set_constants(array);
H.SetConstants(array);  // for caching

NameIndex main = program_->main_method();
if (main != -1) {
  NameIndex main_library = H.EnclosingName(main);
  return LookupLibrary(main_library);
}
```

设置 constants array 为长度和 constants 数量相同的空数组，会在以后读到 constants 时延迟填充。

constants array（常量数组）包括：不会变的基本数据类型常量，编译时常量，枚举类型等。

#### 31. main_library

源码：[`runtime/vm/kernel_loader.cc#L540`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/kernel_loader.cc#L540) · `KernelLoader::LoadProgram()`

```cpp title="runtime/vm/kernel_loader.cc:537-549" {4}
    NameIndex main = program_->main_method();
    if (main != -1) {
      NameIndex main_library = H.EnclosingName(main);
      return LookupLibrary(main_library);
    }

    return Library::null();
  }

  // Either class finalization failed or we caught a compile error.
  // In both cases sticky error would be set.
  return Thread::Current()->StealStickyError();
}
```

从 program 的 library 中找到 main_library 然后返回，找不到就返回 null。

#### 32. add_loaded_blob

源码：[`runtime/vm/dart_api_impl.cc#L5866-L5867`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5866-L5867) · `LoadLibrary()`

```cpp title="runtime/vm/dart_api_impl.cc:5855-5878" {12-13}
static Dart_Handle LoadLibrary(Thread* T, const ExternalTypedData& td) {
  const char* error = nullptr;
  std::unique_ptr<kernel::Program> program =
      kernel::Program::ReadFromTypedData(td, &error);
  if (program == nullptr) {
    return Api::NewError("Can't load Kernel binary: %s.", error);
  }
  const Object& result =
      kernel::KernelLoader::LoadEntireProgram(program.get(), false);
  program.reset();

  IsolateGroupSource* source = Isolate::Current()->source();
  source->add_loaded_blob(Z, td);

  return Api::NewHandle(T, result.ptr());
}
#endif  // !defined(DART_PRECOMPILED_RUNTIME)

DART_EXPORT Dart_Handle Dart_LoadLibraryFromKernel(const uint8_t* buffer,
                                                   intptr_t buffer_size) {
#if defined(DART_PRECOMPILED_RUNTIME)
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
#else
  DARTSCOPE(Thread::Current());
```

向 loaded_blobs_（包含了所有已加载的 blob 的弱引用） 添加 ExternalTypedData 表明 已经处理完当前的 blob。

#### 33. load finished

源码：[`runtime/vm/dart_api_impl.cc#L5890`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L5890) · `Dart_LoadLibraryFromKernel()`

```cpp title="runtime/vm/dart_api_impl.cc:5884-5900" {7}
  // NOTE: We do not attach a finalizer for this object, because the embedder
  // will/should free it once the isolate group has shutdown.
  const auto& td = ExternalTypedData::Handle(ExternalTypedData::New(
      kExternalTypedDataUint8ArrayCid, const_cast<uint8_t*>(buffer),
      buffer_size, Heap::kOld));
  return LoadLibrary(T, td);
#endif  // defined(DART_PRECOMPILED_RUNTIME)
}

DART_EXPORT Dart_Handle Dart_LoadLibrary(Dart_Handle kernel_buffer) {
#if defined(DART_PRECOMPILED_RUNTIME)
  return Api::NewError("%s: Cannot compile on an AOT runtime.", CURRENT_FUNC);
#else
  DARTSCOPE(Thread::Current());
  const ExternalTypedData& td =
      Api::UnwrapExternalTypedDataHandle(Z, kernel_buffer);
  if (td.IsNull()) {
```

到此就完成了从 kernel 快照到 vm object 的转换，整体而言这个过程就是一边解析一边创建 vm object，但加载并非完整的，这其中有很多 kernel 快照中的内容跳过或者隐式的被忽略了。

## dart_precompile：AOT 预编译主控流程

> 函数路径：`Dart_Precompile` → `Precompiler::CompileAll` → `Precompiler::DoCompileAll` → `VisitCode`

### Finalize 类与 Precompiler 初始化

#### 1. Dart_precompile

源码：[`runtime/vm/dart_api_impl.cc#L6535`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L6535) · `Dart_Precompile()`

```cpp title="runtime/vm/dart_api_impl.cc:6535-6543" {1}
DART_EXPORT Dart_Handle Dart_Precompile() {
#if defined(TARGET_ARCH_IA32)
  return Api::NewError("AOT compilation is not supported on IA32.");
#elif !defined(DART_PRECOMPILER)
  return Api::NewError(
      "This VM was built without support for AOT compilation.");
#else
  DARTSCOPE(Thread::Current());
  API_TIMELINE_BEGIN_END(T);
```

#### 2. FinalizePendingClasses

源码：[`runtime/vm/dart_api_impl.cc#L6547`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L6547) · `Dart_Precompile()`

```cpp title="runtime/vm/dart_api_impl.cc:6543-6552" {5}
API_TIMELINE_BEGIN_END(T);
if (!FLAG_precompiled_mode) {
  return Api::NewError("Flag --precompilation was not specified.");
}
Dart_Handle result = Api::CheckAndFinalizePendingClasses(T);
if (Api::IsError(result)) {
  return result;
}
CHECK_CALLBACK_STATE(T);
CompilerState state(Thread::Current(), /*is_aot=*/true,
```

将 pending_classes 里面的类中出现的 types 全都 finalize，比如：类型参数，类型参数的边界，父类型和接口等。

Note that the fields and functions have not been parsed yet (unless cls is an anonymous top level class).

#### 3. CompilerState

源码：[`runtime/vm/dart_api_impl.cc#L6552-L6553`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L6552-L6553) · `Dart_Precompile()`

```cpp title="runtime/vm/dart_api_impl.cc:6548-6557" {5-6}
  if (Api::IsError(result)) {
    return result;
  }
  CHECK_CALLBACK_STATE(T);
  CompilerState state(Thread::Current(), /*is_aot=*/true,
                      /*is_optimizing=*/true);
  CHECK_ERROR_HANDLE(Precompiler::CompileAll());
  return Api::Success();
#endif
}
```

CompilerState 保存了许多全局状态，其添加在 thread 上。

#### 4. Precompiler::CompileAll

源码：[`runtime/vm/dart_api_impl.cc#L6554`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L6554) · `Dart_Precompile()`

```cpp title="runtime/vm/dart_api_impl.cc:6552-6563" {3}
  CompilerState state(Thread::Current(), /*is_aot=*/true,
                      /*is_optimizing=*/true);
  CHECK_ERROR_HANDLE(Precompiler::CompileAll());
  return Api::Success();
#endif
}

// Used for StreamingWriteStream/BlobImageWriter sizes for ELF and blobs.
#if !defined(TARGET_ARCH_IA32) && defined(DART_PRECOMPILER)
static constexpr intptr_t kAssemblyInitialSize = 512 * KB;
static constexpr intptr_t kInitialSize = 2 * MB;
static constexpr intptr_t kInitialDebugSize = 1 * MB;
```

编译所有可达的内容。

#### 5. Precompiler

源码：[`runtime/vm/compiler/aot/precompiler.cc#L373`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L373) · `Precompiler::CompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:370-383" {4}
ErrorPtr Precompiler::CompileAll() {
  LongJumpScope jump;
  if (setjmp(*jump.Set()) == 0) {
    Precompiler precompiler(Thread::Current());
    precompiler.DoCompileAll();
    precompiler.ReportStats();
    return Error::null();
  } else {
    return Thread::Current()->StealStickyError();
  }
}

void Precompiler::ReportStats() {
  if (!FLAG_print_precompiler_timings) {
```

包含了丢弃和保留的 library,class,field,function,type,typearg,typeparam 等数组，以及在其之上的编译操作函数。

#### 6. DoCompileAll

源码：[`runtime/vm/compiler/aot/precompiler.cc#L455`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L455) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:455-464" {1}
void Precompiler::DoCompileAll() {
  PRECOMPILER_TIMER_SCOPE(this, CompileAll);
  {
    StackZone stack_zone(T);
    zone_ = stack_zone.GetZone();
    RetainedReasonsWriter reasons_writer(zone_);

    if (reasons_writer.Init(FLAG_write_retained_reasons_to)) {
      retained_reasons_writer_ = &reasons_writer;
    }
```

参考函数内部的注释。

### 类排序（DFS CID）、GDT 与构造器预编译

#### 7. SortClasses

源码：[`runtime/vm/compiler/aot/precompiler.cc#L484`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L484) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:477-492" {8}
FinalizeAllClasses();
ASSERT(Error::Handle(Z, T->sticky_error()).IsNull());

if (FLAG_print_object_layout_to != nullptr) {
  IG->class_table()->PrintObjectLayout(FLAG_print_object_layout_to);
}

ClassFinalizer::SortClasses();

// Collects type usage information which allows us to decide when/how to
// optimize runtime type tests.
TypeUsageInfo type_usage_info(T);

// The cid-ranges of subclasses of a class are e.g. used for is/as checks
// as well as other type checks.
HierarchyInfo hierarchy_info(T);
```

将 IG->object_store()->object_class() 的子类及其子类的子类依次往下，按照 DFS 捋一遍，重新排列 cid，并且 remap cid 作为索引的 class_table 等。

这样做的目的是使得派发更快。

#### 8. 构造 GDT

源码：[`runtime/vm/compiler/aot/precompiler.cc#L495`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L495) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:491-503" {5}
// as well as other type checks.
HierarchyInfo hierarchy_info(T);

dispatch_table_generator_ = new compiler::DispatchTableGenerator(Z);
dispatch_table_generator_->Initialize(IG->class_table());

// After finding all code, and before starting to trace, populate the
// assets map.
GetNativeAssetsMap(T);

// Precompile constructors to compute information such as
// optimized instruction count (used in inlining heuristics).
ClassFinalizer::ClearAllCode(
```

参考：[`dispatch_table_init`](#dispatch_table_init全局派发表gdt构建)

#### 9. 预编译构造器

源码：[`runtime/vm/compiler/aot/precompiler.cc#L508`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L508) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:504-514" {5}
    /*including_nonchanging_cids=*/true);

{
  CompilerState state(thread_, /*is_aot=*/true, /*is_optimizing=*/true);
  PrecompileConstructors();
}

ClassFinalizer::ClearAllCode(
    /*including_nonchanging_cids=*/true);

tracer_ = PrecompilerTracer::StartTracingIfRequested(this);
```

仅对构造器预编译：访问 program 中所有 class，当访问到 function 时如果是构造器调用 CompileFunction 编译该函数。

遍历 program 中的方式：从 library/object_pool/ClosureFunctionsCache/ffi_callback_functions 开始，递归的遍历其中所有 class/function/code 根据 visitor 类型来决定遍历过程中具体的操作；比如这里 class ConstructorVisitor : public FunctionVisitor，当遍历到函数时，执行 ConstructorVisitor 中的 VisitFunction 来完成编译。

CompileFunction 的内容参考：[`compile_function`](#2-编译函数)

### Stub、Root 保活与迭代编译收尾

#### 10. 生成 Stub

源码：[`runtime/vm/compiler/aot/precompiler.cc#L531-L537`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L531-L537) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:525-547" {7-13}
        global_object_pool_builder()->Reset();
        stub_pool.CopyInto(global_object_pool_builder());

        // We have various stubs we would like to generate inside the isolate,
        // to ensure the rest of the AOT compilation will use the
        // isolate-specific stubs (callable via pc-relative calls).
        auto& stub_code = Code::Handle();
#define DO(member, name)                                                       \
  stub_code = StubCode::BuildIsolateSpecific##name##Stub(                      \
      global_object_pool_builder());                                           \
  IG->object_store()->set_##member(stub_code);
        OBJECT_STORE_STUB_CODE_LIST(DO)
#undef DO

        {
          SafepointWriteRwLocker ml(T, T->isolate_group()->program_lock());
          stub_code = StubCode::GetBuildGenericMethodExtractorStub(
              global_object_pool_builder());
        }
        IG->object_store()->set_build_generic_method_extractor_code(stub_code);

        {
          SafepointWriteRwLocker ml(T, T->isolate_group()->program_lock());
```

在 Dart_Init 中使用了 StubCode::Init 对 stub 做了初始化，现在要生成 全局 object pool 从 stub_pool 复制入 global_object_pool 中。

接下来在 isolate 中生成了 object_store_stub 的 code，这样后面 AOT 编译时可以使用 isolate 特有的 stubs。

#### 11. 统计函数名

源码：[`runtime/vm/compiler/aot/precompiler.cc#L555`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L555) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:548-561" {8}
    stub_code = StubCode::GetBuildNonGenericMethodExtractorStub(
        global_object_pool_builder());
  }
  IG->object_store()->set_build_nongeneric_method_extractor_code(
      stub_code);
}

CollectDynamicFunctionNames();

// Start with the allocations and invocations that happen from C++.
{
  TracingScope scope(this);
  AddRoots();
  AddAnnotatedRoots();
```

将 function name 和 function 放入 table，以 name 为 key，如果 key 在 table 中对应的只有一个 function，则将这些函数放入 function_maps_ 中，最后设置 unique_dynamic_targets。

#### 12. AddRoot

源码：[`runtime/vm/compiler/aot/precompiler.cc#L560-L561`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L560-L561) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:557-572" {4-5}
// Start with the allocations and invocations that happen from C++.
{
  TracingScope scope(this);
  AddRoots();
  AddAnnotatedRoots();
}

// With the nnbd experiment enabled, these non-nullable type arguments may
// not be retained, although they will be used and expected to be
// canonical by Dart_NewListOfType.
AddTypeArguments(
    TypeArguments::Handle(Z, IG->object_store()->type_argument_int()));
AddTypeArguments(
    TypeArguments::Handle(Z, IG->object_store()->type_argument_double()));
AddTypeArguments(
    TypeArguments::Handle(Z, IG->object_store()->type_argument_string()));
```

将 Roots/AnnotateRoots 及其关联的所有内容：function, signature, type, class 等等全都添加到 `*_to_retain_` 中保活。

#### 13. Iterate

源码：[`runtime/vm/compiler/aot/precompiler.cc#L580`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L580) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:573-591" {8}
AddTypeArguments(TypeArguments::Handle(
    Z, IG->object_store()->type_argument_string_dynamic()));
AddTypeArguments(TypeArguments::Handle(
    Z, IG->object_store()->type_argument_string_string()));

// Compile newly found targets and add their callees until we reach a
// fixed point.
Iterate();

// Replace the default type testing stubs installed on [Type]s with new
// [Type]-specialized stubs.
AttachOptimizedTypeTestingStub();

{
  // Now we generate the actual object pool instance and attach it to the
  // object store. The AOT runtime will use it from there in the enter
  // dart code stub.
  const auto& pool = ObjectPool::Handle(
      ObjectPool::NewFromBuilder(*global_object_pool_builder()));
```

编译新发现的目标和它们中调用的，直到都编译完，不再有新的目标。

#### 14. 重建 object pool

源码：[`runtime/vm/compiler/aot/precompiler.cc#L590-L591`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L590-L591) · `Precompiler::DoCompileAll()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:586-601" {5-6}
{
  // Now we generate the actual object pool instance and attach it to the
  // object store. The AOT runtime will use it from there in the enter
  // dart code stub.
  const auto& pool = ObjectPool::Handle(
      ObjectPool::NewFromBuilder(*global_object_pool_builder()));
  IG->object_store()->set_global_object_pool(pool);
  global_object_pool_builder()->Reset();

  if (FLAG_disassemble) {
    THR_Print("Global object pool:\n");
    pool.DebugPrint();
  }
}

if (tracer_ != nullptr) {
```

从 global_object_pool_builder 生成新的 ObjectPool，然后添加到 object_store，AOT 运行时会使用这个 ObjectPool。

#### 15. ReplaceFunctionStaticCallEntries

源码：[`runtime/vm/compiler/aot/precompiler.cc#L2115-L2121`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L2115-L2121) · `VisitCode()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:2109-2130" {7-13}
    ASSERT(view.Get<Code::kSCallTableCodeOrTypeTarget>() == Code::null());
    ASSERT(target_function_.HasCode());
    target_code_ = target_function_.CurrentCode();
    ASSERT(!target_code_.IsStubCode());
    view.Set<Code::kSCallTableCodeOrTypeTarget>(target_code_);
    view.Set<Code::kSCallTableFunctionTarget>(Object::null_function());
    if (kind == Code::kCallViaCode) {
      auto const pc_offset =
          Code::OffsetField::decode(kind_and_offset_.Value());
      const uword pc = pc_offset + code.PayloadStart();
      CodePatcher::PatchStaticCallAt(pc, code, target_code_);
      builder.AddObject(Object::ZoneHandle(target_code_.ptr()));
    }
    if (FLAG_trace_precompiler) {
      THR_Print("Updated static call entry to %s in \"%s\"\n",
                target_function_.ToFullyQualifiedCString(),
                code.ToCString());
    }
  }

  code.set_object_pool(ObjectPool::NewFromBuilder(builder));
}
```

## dispatch_table_init：全局派发表（GDT）构建

> 函数路径：`DispatchTableGenerator::Initialize` → `DispatchTableGenerator::ReadTableSelectorInfo` → `DispatchTableGenerator::NumberSelectors` → `DispatchTableGenerator::SetupSelectorRows` → `DispatchTableGenerator::ComputeSelectorOffsets` → `Precompiler::FinalizeDispatchTable`

### 解析 Table Selector Metadata

#### 1. GDT 初始化

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L412`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L412) · `DispatchTableGenerator::Initialize()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:412-420" {1}
void DispatchTableGenerator::Initialize(ClassTable* table) {
  classes_ = table;

  HANDLESCOPE(Thread::Current());
  ReadTableSelectorInfo();
  NumberSelectors();
  SetupSelectorRows();
  ComputeSelectorOffsets();
}
```

这里将进行 全局派发表(GDT) 的初始化。有四个函数层层递进完成。

#### 2. 读取 table selector

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L423-L427`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L423-L427) · `DispatchTableGenerator::ReadTableSelectorInfo()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:422-435" {2-6}
void DispatchTableGenerator::ReadTableSelectorInfo() {
  const auto& object_class = Class::Handle(Z, classes_->At(kInstanceCid));
  const auto& info =
      KernelProgramInfo::Handle(Z, object_class.KernelProgramInfo());
  kernel::TableSelectorMetadata* metadata =
      kernel::TableSelectorMetadataForProgram(info, Z);
  // Errors out if gen_kernel was run in non-AOT mode or without TFA.
  if (metadata == nullptr) {
    FATAL(
        "Missing table selector metadata!\n"
        "Probably gen_kernel was run in non-AOT mode or without TFA.\n");
  }
  for (intptr_t i = 0; i < metadata->selectors.length(); i++) {
    const kernel::TableSelectorInfo* info = &metadata->selectors[i];
```

重新解析 kernel 文件，从中读取 Program 对应的 Table Selector Metadata。

#### 3. 填充 Selector Map

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L434-L438`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L434-L438) · `DispatchTableGenerator::ReadTableSelectorInfo()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:430-447" {5-9}
    FATAL(
        "Missing table selector metadata!\n"
        "Probably gen_kernel was run in non-AOT mode or without TFA.\n");
  }
  for (intptr_t i = 0; i < metadata->selectors.length(); i++) {
    const kernel::TableSelectorInfo* info = &metadata->selectors[i];
    selector_map_.AddSelector(info->call_count, info->called_on_null,
                              info->torn_off);
  }
}

void DispatchTableGenerator::NumberSelectors() {
  num_classes_ = classes_->NumCids();

  Object& obj = Object::Handle(Z);
  Class& klass = Class::Handle(Z);
  Array& functions = Array::Handle(Z);
  Function& function = Function::Handle(Z);
```

将读取解析出来的 TableSelectorInfo 填充到 SelectorMap 中。

#### 4. 设置 dynamic 函数属性

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L467-L468`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L467-L468) · `DispatchTableGenerator::NumberSelectors()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:460-476" {8-9}
                function.PrologueNeedsArgumentsDescriptor();
            // Get assigned selector ID for this function.
            const int32_t sid = selector_map_.SelectorId(function);
            if (sid == SelectorMap::kInvalidSelectorId) {
              // Probably gen_kernel was run in non-AOT mode or without TFA.
              FATAL("Function has no assigned selector ID.\n");
            }
            selector_map_.SetSelectorProperties(sid, on_null_interface,
                                                requires_args_descriptor);
          }
        }
      }
    }
  }

  num_selectors_ = selector_map_.NumIds();
}
```

对 Class 中已实现的 Dynamic 函数（可以包含 Getter/Setter/RegularFunction/Dispatcher 等）设置属性。

### 计算类继承深度与子类 CID 区间

#### 5. 父类数组

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L505-L506`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L505-L506) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:498-514" {8-9}
      concrete = !klass.is_abstract();
      klass = klass.SuperClass();
      if (!klass.IsNull()) {
        parent_cid = klass.id();
      }
    }
  }
  parent_cids[cid] = parent_cid;
  is_concrete_class[cid] = concrete;
}

// Precompute depth level.
std::unique_ptr<int16_t[]> cid_depth(new int16_t[num_classes_]);
for (classid_t cid = kIllegalCid + 1; cid < num_classes_; cid++) {
  int16_t depth = 0;
  classid_t pcid = cid;
  while (pcid != kIllegalCid) {
```

构建了两个数组：一个记录了 cid 对应类的父类 cid，另一个表明该类是具体类还是抽象类。

#### 6. 计算类继承深度

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L514-L517`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L514-L517) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:510-527" {5-8}
std::unique_ptr<int16_t[]> cid_depth(new int16_t[num_classes_]);
for (classid_t cid = kIllegalCid + 1; cid < num_classes_; cid++) {
  int16_t depth = 0;
  classid_t pcid = cid;
  while (pcid != kIllegalCid) {
    pcid = parent_cids[pcid];
    depth++;
  }
  cid_depth[cid] = depth;
}

// Find all regions that have [cid] as parent (which should include [cid])!
std::unique_ptr<GrowableArray<Interval>[]> cid_subclass_ranges(
    new GrowableArray<Interval>[num_classes_]());
for (classid_t cid = kIllegalCid + 1; cid < num_classes_; cid++) {
  classid_t start = kIllegalCid;
  for (classid_t sub_cid = kIllegalCid + 1; sub_cid < num_classes_;
       sub_cid++) {
```

递归地计算类的继承程度直到 kIllegalCid。

#### 7. 子类区间

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L538-L547`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L538-L547) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:531-555" {8-17}
      pcid = parent_cids[pcid];
    }
    const bool is_subclass = cid == pcid;
    const bool in_range = is_subclass && is_concrete_class[sub_cid];

    if (start == kIllegalCid && in_range) {
      start = sub_cid;
    } else if (start != kIllegalCid && !in_range) {
      Interval range(start, sub_cid);
      cid_subclass_ranges[cid].Add(range);
      start = kIllegalCid;
    }
  }
  if (start != kIllegalCid) {
    Interval range(start, num_classes_);
    cid_subclass_ranges[cid].Add(range);
  }
}

// Initialize selector rows.
SelectorRow* selector_rows = Z->Alloc<SelectorRow>(num_selectors_);
for (intptr_t i = 0; i < num_selectors_; i++) {
  TableSelector* selector = &selector_map_.selectors_[i];
  new (&selector_rows[i]) SelectorRow(Z, selector);
  if (selector->called_on_null && !selector->on_null_interface) {
```

通过两次循环通过 parent_cids 数组构造了 cid_subclass_ranges 即 cid 对应的子类 cid 区间。

这里之所以子类 cid 会构成一个个的区间，而非一个个孤立的 cid，是由于 [`dart_precompile #7`](#7-sortclasses) 按照继承的关系深度优先遍历重排 cid 而必然的结果。

### SelectorRow 合并、槽位分配与表项填充

#### 8. 初始化 SelectorRaws

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L555-L558`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L555-L558) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:551-567" {5-8}
SelectorRow* selector_rows = Z->Alloc<SelectorRow>(num_selectors_);
for (intptr_t i = 0; i < num_selectors_; i++) {
  TableSelector* selector = &selector_map_.selectors_[i];
  new (&selector_rows[i]) SelectorRow(Z, selector);
  if (selector->called_on_null && !selector->on_null_interface) {
    selector_rows[i].DefineSelectorImplementationForInterval(
        kNullCid, 0, Interval(kNullCid, kNullCid + 1), nullptr);
  }
}

// Add implementation intervals to the selector rows for all classes that
// have concrete implementations of the selector.
for (classid_t cid = kIllegalCid + 1; cid < num_classes_; cid++) {
  obj = classes_->At(cid);
  if (obj.IsClass()) {
    klass = Class::RawCast(obj.ptr());
    GrowableArray<Interval>& subclass_cid_ranges = cid_subclass_ranges[cid];
```

对那些 NULL 上有 call sits 数据但不属于 interface 的一部分的 selector，使用 nullptr/kNullCid 来创建 CidInterval。

#### 9. 创建 CidInterval

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L582-L586`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L582-L586) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:575-596" {8-12}
const int32_t sid = selector_map_.SelectorId(function);

if (sid != SelectorMap::kInvalidSelectorId) {
  auto MakeIntervals = [&](const Function& function, int32_t sid) {
    // A function handle that survives until the table is built.
    auto& function_handle = Function::ZoneHandle(Z, function.ptr());

    for (intptr_t i = 0; i < subclass_cid_ranges.length(); i++) {
      Interval& subclass_cid_range = subclass_cid_ranges[i];
      selector_rows[sid].DefineSelectorImplementationForInterval(
          cid, depth, subclass_cid_range, &function_handle);
    }
  };
  MakeIntervals(function, sid);

  if (selector_map_.selectors_[sid].torn_off) {
    const String& method_name = String::Handle(Z, function.name());
    const String& getter_name =
        String::Handle(Z, Field::GetterName(method_name));
    const Function& tearoff = Function::Handle(
        Z, function.GetMethodExtractor(getter_name));
    const int32_t tearoff_sid = selector_map_.SelectorId(tearoff);
```

对所有类中所有有具体实现的 selector 都创建 CidInterval，对可 torn off 函数对其 torn off 用法也单独创建 CidInterval。

CidInterval 看起来像是存储值的类：cid, depth, sub_cid_range, function_handle，这四项被存储在其中。

创建完成后添加到 SelectorRaws 中的 class_ranges_ 中。

#### 10. 填充 table_raws

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L612-L614`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L612-L614) · `DispatchTableGenerator::SetupSelectorRows()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:605-619" {8-10}
      }
    }
  }

  // Retain all selectors that contain implementation intervals.
  for (intptr_t i = 0; i < num_selectors_; i++) {
    const TableSelector& selector = selector_map_.selectors_[i];
    if (selector.IsUsed() && selector_rows[i].Finalize()) {
      table_rows_.Add(&selector_rows[i]);
    }
  }
}

void DispatchTableGenerator::ComputeSelectorOffsets() {
  ASSERT(table_rows_.length() > 0);
```

Finalize 是构建 SelectorRaws 中的 ranges_，主要对 selector_row 中的 subclass_cid_range 作：合并，去重，扩展等操作。

然后通过将 selector_raws 中实现的 intervals 存到 table_raws_ 中来保活以供后续操作。

#### 11. 计算 SelectorOffsets

源码：[`runtime/vm/compiler/aot/dispatch_table_generator.cc#L618`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/dispatch_table_generator.cc#L618) · `DispatchTableGenerator::ComputeSelectorOffsets()`

```cpp title="runtime/vm/compiler/aot/dispatch_table_generator.cc:618-628" {1}
void DispatchTableGenerator::ComputeSelectorOffsets() {
  ASSERT(table_rows_.length() > 0);

  RowFitter fitter;

  // Sort the table rows according to popularity, descending.
  struct PopularitySorter {
    static int Compare(SelectorRow* const* a, SelectorRow* const* b) {
      return (*b)->CallCount() - (*a)->CallCount();
    }
  };
```

分三次分别进行：对 table_rows_ 排序，然后从 free_slots_ 的对应位置中寻找是否存在合适的空间来存放当前的 selector_row_，存在就申请这个空间。

`popularity -> kOriginElement, kOriginElement`, `popularity / size -> 0, kLargestSmallOffset`, `size -> kLargestSmallOffset, INT_MAX`

TODO: 最好 debug 看一下 slots 分布情况。

#### 12. 关联 entry

源码：[`runtime/vm/compiler/aot/precompiler.cc#L2041-L2043`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L2041-L2043) · `Precompiler::FinalizeDispatchTable()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:2036-2053" {6-8}
void Precompiler::FinalizeDispatchTable() {
  PRECOMPILER_TIMER_SCOPE(this, FinalizeDispatchTable);
  HANDLESCOPE(T);
  // Build the entries used to serialize the dispatch table before
  // dropping functions, as we may clear references to Code objects.
  const auto& entries =
      Array::Handle(Z, dispatch_table_generator_->BuildCodeArray());
  IG->object_store()->set_dispatch_table_code_entries(entries);
  // Delete the dispatch table generator to ensure there's no attempt
  // to add new entries after this point.
  delete dispatch_table_generator_;
  dispatch_table_generator_ = nullptr;

  if (FLAG_retain_function_objects || !FLAG_trace_precompiler) return;

  FunctionSet printed(HashTables::New<FunctionSet>(/*initial_capacity=*/1024));
  auto& code = Code::Handle(Z);
  auto& function = Function::Handle(Z);
```

自顶向下遍历 class_ranges_，这样子类的函数实体会调换掉父类的，通过这种子类中的函数体覆盖父类的方式，实现派发内容的填充。

## precompiler_iterate：可达函数迭代编译

> 函数路径：`Precompiler::Iterate` → `Precompiler::ProcessFunction` → `Precompiler::CompileFunction` → `PrecompileFunctionHelper` → `PrecompileParsedFunctionHelper::Compile`

### 迭代队列与 ParsedFunction 准备

#### 1. iterate

源码：[`runtime/vm/compiler/aot/precompiler.cc#L781`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L781) · `Precompiler::Iterate()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:781-791" {1}
void Precompiler::Iterate() {
  PRECOMPILER_TIMER_SCOPE(this, Iterate);

  Function& function = Function::Handle(Z);

  phase_ = Phase::kFixpointCodeGeneration;
  while (changed_) {
    changed_ = false;

    while (pending_functions_.Length() > 0) {
      function ^= pending_functions_.RemoveLast();
```

在前面 [`dart_precompile #12`](#12-addroot) 中添加 main 函数到 pending_functions，这里遍历它的同时迭代编译可达的所有函数，直到遍历完成 pending_functions 中的所有函数。

#### 2. 编译函数

源码：[`runtime/vm/compiler/aot/precompiler.cc#L891`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L891) · `Precompiler::ProcessFunction()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:884-899" {8}
              function.ToLibNamePrefixedQualifiedCString(),
              function.token_pos().ToCString(),
              Function::KindToCString(function.kind()));
  }

  ASSERT(!function.is_abstract());

  error_ = CompileFunction(this, thread_, zone_, function);
  if (!error_.IsNull()) {
    Jump(error_);
  }

  // Used in the JIT to save type-feedback across compilations.
  function.ClearICDataArray();
  AddCalleesOf(function, gop_offset);
}
```

编译函数的入口，会被 ProcessFunction 和 VisitFunction 调用。

#### 3. 预编译函数助手

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3780`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3780) · `Precompiler::CompileFunction()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3773-3790" {8}
  ASSERT(CompilerState::Current().is_aot());
  const bool optimized = function.IsOptimizable();  // False for natives.
  DartCompilationPipeline pipeline;
  if (precompiler->is_tracing()) {
    precompiler->tracer_->WriteCompileFunctionEvent(function);
  }

  return PrecompileFunctionHelper(precompiler, &pipeline, function, optimized);
}

Obfuscator::Obfuscator(Thread* thread, const String& private_key)
    : state_(nullptr) {
  auto isolate_group = thread->isolate_group();
  if (!isolate_group->obfuscate()) {
    // Nothing to do.
    return;
  }
  auto zone = thread->zone();
```

#### 4. ParsedFunction

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3706-L3707`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3706-L3707) · `PrecompileFunctionHelper()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3699-3715" {8-9}
StackZone stack_zone(thread);
Zone* const zone = stack_zone.GetZone();
const bool trace_compiler =
    FLAG_trace_compiler || (FLAG_trace_optimizing_compiler && optimized);
Timer per_compile_timer;
per_compile_timer.Start();

ParsedFunction* parsed_function = new (zone)
    ParsedFunction(thread, Function::ZoneHandle(zone, function.ptr()));
if (trace_compiler) {
  THR_Print("Precompiling %sfunction: '%s' @ token %" Pd ", size %" Pd "\n",
            (optimized ? "optimized " : ""),
            function.ToFullyQualifiedCString(), function.token_pos().Pos(),
            (function.end_token_pos().Pos() - function.token_pos().Pos()));
}
{
  HANDLESCOPE(thread);
```

构造了一个 ParsedFunction 用来保存函数解析后的数据，包括：local var, function, code, arguments descriptor, *_tmp_var_, (kernel_)scope_ 等等。

#### 5. helper.Compile

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3714-L3721`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3714-L3721) · `PrecompileFunctionHelper()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3710-3730" {5-12}
            (optimized ? "optimized " : ""),
            function.ToFullyQualifiedCString(), function.token_pos().Pos(),
            (function.end_token_pos().Pos() - function.token_pos().Pos()));
}
{
  HANDLESCOPE(thread);
  pipeline->ParseFunction(parsed_function);
}

PrecompileParsedFunctionHelper helper(precompiler, parsed_function,
                                      optimized);
const bool success = helper.Compile(pipeline);
if (!success) {
  // We got an error during compilation.
  const Error& error = Error::Handle(thread->StealStickyError());
  ASSERT(error.IsLanguageError() &&
         LanguageError::Cast(error).kind() != Report::kBailout);
  return error.ptr();
}

per_compile_timer.Stop();
```

pipeline 中的 ParseFunction 其实没做什么事情。

使用 PrecompileParsedFunctionHelper 中的 Compile 来编译，这是非常关键的函数，完成了主要的编译的调用，主要是构造 FlowGraph，多 PASS 优化 SSA，code gen。

### FlowGraph 构建、SSA 优化管线与代码生成

#### 6. 构建 FlowGraph

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3510-L3512`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3510-L3512) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3503-3517" {8-10}
compiler_state.set_function(function);

{
  ic_data_array = new (zone) ZoneGrowableArray<const ICData*>();

  TIMELINE_DURATION(thread(), CompilerVerbose, "BuildFlowGraph");
  COMPILER_TIMINGS_TIMER_SCOPE(thread(), BuildGraph);
  flow_graph =
      pipeline->BuildFlowGraph(zone, parsed_function(), ic_data_array,
                               Compiler::kNoOSRDeoptId, optimized());
}

if (optimized()) {
  flow_graph->PopulateWithICData(function);
}
```

在编译开始前，对快照类型和可优化性做了检测，不可优化的是外部的函数。

然后创建了一个 SpeculativeInliningPolicy 函数，但 AOT 中是不使用任何推测性优化的，所以这里的存疑。

在之后做了一些 错误处理，配合 else 分支。

在之后要为 BuildFlowGraph 的需要构造 ic_data_array，然后构建 FlowGraph。

具体参考：[`build_flow_graph`](#build_flow_graphkernel-到-il-与控制流图构建)

#### 7. 添加 ICData

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3516`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3516) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3512-3526" {5}
                               Compiler::kNoOSRDeoptId, optimized());
}

if (optimized()) {
  flow_graph->PopulateWithICData(function);
}

const bool print_flow_graph =
    (FLAG_print_flow_graph ||
     (optimized() && FLAG_print_flow_graph_optimized)) &&
    FlowGraphPrinter::ShouldPrint(function);

if (print_flow_graph && !optimized()) {
  FlowGraphPrinter::PrintGraph("Unoptimized Compilation", flow_graph);
}
```

Attaches new ICData's to static/instance calls which don't already have them.

#### 8. RunPipeline

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3533-L3546`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3533-L3546) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3528-3551" {6-19}
CompilerPassState pass_state(thread(), flow_graph, &speculative_policy,
                             precompiler_);
pass_state.reorder_blocks =
    FlowGraph::ShouldReorderBlocks(function, optimized());

if (function.ForceOptimize()) {
  ASSERT(optimized());
  TIMELINE_DURATION(thread(), CompilerVerbose, "OptimizationPasses");
  flow_graph = CompilerPass::RunForceOptimizedPipeline(CompilerPass::kAOT,
                                                       &pass_state);
} else if (optimized()) {
  TIMELINE_DURATION(thread(), CompilerVerbose, "OptimizationPasses");

  AotCallSpecializer call_specializer(precompiler_, flow_graph,
                                      &speculative_policy);
  pass_state.call_specializer = &call_specializer;

  flow_graph = CompilerPass::RunPipeline(CompilerPass::kAOT, &pass_state);
}

ASSERT(pass_state.inline_id_to_function.length() ==
       pass_state.caller_inline_id.length());

ASSERT(precompiler_ != nullptr);
```

构造 SSA 并编译优化：

`ComputeSSA`: 计算静态单赋值 (SSA) 形式。原理是为每个变量分配唯一的标识符，使得每个变量在程序中只有一个定义点。

`ApplyClassIds` (AOT only): 为 AOT 编译分配类 ID。原理是为每个类分配一个唯一的标识符，以便在机器码中引用它们。

`TypePropagation`: 传播类型信息。原理是分析代码流，推断变量和表达式的类型。

`ApplyICData`: 应用内联缓存 (IC) 数据。原理是根据运行时收集的 IC 数据，为函数调用选择合适的内联实现。

`TryOptimizePatterns`: 尝试优化常见的代码模式。原理是识别并优化常见的代码模式，例如冗余的计算、常量表达式等。

`SetOuterInliningId`: 设置外层内联 ID。原理是为每个函数分配一个唯一的 ID，以便在内联过程中进行区分。

`Inlining`: 内联函数调用。原理是将函数调用替换为函数体的代码，从而减少函数调用开销。

`Canonicalize`: 规范化代码。原理是将代码转换为一种更易于理解和分析的形式。

`BranchSimplify`: 简化分支条件。原理是优化分支条件表达式，使其更易于评估。

`IfConvert`: 转换 if 语句。原理是将 if 语句转换为分支结构，并优化分支条件。

`ConstantPropagation`: 传播常量值。原理是分析代码流，将常量表达式替换为其值。

`OptimisticallySpecializeSmiPhis`: 乐观地优化 Smi phi 节点。原理是基于类型推断，将 Smi phi 节点替换为更优化的实现。

`OptimizeTypedDataAccesses`: 优化类型化的数据访问。原理是利用类型信息来优化内存访问操作。

`WidenSmiToInt32`: 将 Smi 转换为 int32。原理是将 Smi 类型的值转换为 int32 类型，以便更好地利用硬件特性。

`SelectRepresentations`: 选择表示形式。原理是根据类型信息和目标平台选择合适的变量和表达式的表示形式。

`CSE`: 公共子表达式消除。原理是识别并消除重复计算的表达式。

`LICM`: 循环不变代码外提。原理是将循环不变代码移出循环体，从而减少循环执行次数。

`DSE`: 死代码消除。原理是分析代码流，删除无法执行到的代码。

`RangeAnalysis`: 范围分析。原理是分析变量的值域，以便进行更精确的优化。

`OptimizeBranches`: 优化分支结构。原理是分析分支条件和目标块，优化分支结构以提高性能。

`TryCatchOptimization`: 尝试-catch 语句优化。原理是识别并优化 try-catch 语句，以减少异常处理开销。

`EliminateEnvironments`: 消除环境。原理是分析代码流，删除不需要的环境记录。

`EliminateDeadPhis`: 消除死 phi 节点。原理是识别并删除无法执行到的 phi 节点。

`DCE`: 死代码消除。原理是分析代码流，删除无法执行到的代码。

`DelayAllocations` (AOT only): 延迟分配。原理是推迟对象分配，以减少内存使用。

`AllocationSinking_Sink`: 内存分配下沉。原理是将内存分配操作下移到代码中更晚的位置，以便更好地进行优化。

`EliminateWriteBarriers`: 消除写屏障。原理是分析代码流，删除不需要的写屏障操作。

`FinalizeGraph`: 完成图的构建。原理是将优化后的代码转换为最终的 IR 形式。

`AllocateRegisters`: 分配寄存器。原理是为变量和表达式分配寄存器，以便生成机器码。

`ReorderBlocks`: 重新排序代码块。原理是根据代码流和目标平台重新排序代码块，以提高性能。

#### 9. Allocation Stubs

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3561`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3561) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3554-3561" {8}
// share the same global object pool. To reduce interleaving of
// unrelated object pool entries from different code objects
// we attempt to pregenerate stubs referenced by the code
// we are going to generate.
//
// Reducing interleaving means reducing recompilations triggered by
// failure to commit object pool into the global object pool.
GenerateNecessaryAllocationStubs(flow_graph);
```

Generate allocation stubs referenced by AllocateObject instructions.

#### 10. Generate Code

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3592`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3592) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3586-3598" {7}
FlowGraphCompiler graph_compiler(
    &assembler, flow_graph, *parsed_function(), optimized(),
    &speculative_policy, pass_state.inline_id_to_function,
    pass_state.inline_id_to_token_pos, pass_state.caller_inline_id,
    ic_data_array, function_stats);
pass_state.graph_compiler = &graph_compiler;
CompilerPass::GenerateCode(&pass_state);
{
  COMPILER_TIMINGS_TIMER_SCOPE(thread(), FinalizeCode);
  TIMELINE_DURATION(thread(), CompilerVerbose, "FinalizeCompilation");
  ASSERT(thread()->IsDartMutatorThread());
  FinalizeCompilation(&assembler, &graph_compiler, flow_graph,
                      function_stats);
```

将 IL 生成为 Assembler。

#### 11. 完成编译

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3597`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3597) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3593-3604" {5}
{
  COMPILER_TIMINGS_TIMER_SCOPE(thread(), FinalizeCode);
  TIMELINE_DURATION(thread(), CompilerVerbose, "FinalizeCompilation");
  ASSERT(thread()->IsDartMutatorThread());
  FinalizeCompilation(&assembler, &graph_compiler, flow_graph,
                      function_stats);
}

if (precompiler_->phase() ==
    Precompiler::Phase::kFixpointCodeGeneration) {
  for (intptr_t i = 0; i < graph_compiler.used_static_fields().length();
       i++) {
```

从 Assembler 转为 Code，然后 attach 到函数上。

#### 12. add field/selector

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3603-L3612`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3603-L3612) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3601-3619" {3-12}
if (precompiler_->phase() ==
    Precompiler::Phase::kFixpointCodeGeneration) {
  for (intptr_t i = 0; i < graph_compiler.used_static_fields().length();
       i++) {
    precompiler_->AddField(*graph_compiler.used_static_fields().At(i));
  }

  const GrowableArray<const compiler::TableSelector*>& call_selectors =
      graph_compiler.dispatch_table_call_targets();
  for (intptr_t i = 0; i < call_selectors.length(); i++) {
    precompiler_->AddTableSelector(call_selectors[i]);
  }
} else {
  // We should not be generating code outside of these two specific
  // precompilation phases.
  RELEASE_ASSERT(
      precompiler_->phase() ==
      Precompiler::Phase::kCompilingConstructorsForInstructionCounts);
}
```

将 Field 和 Table Selector 添加到 precompiler 中生成代码。

#### 13. TryCommitToParent

源码：[`runtime/vm/compiler/aot/precompiler.cc#L3634`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/aot/precompiler.cc#L3634) · `PrecompileParsedFunctionHelper::Compile()`

```cpp title="runtime/vm/compiler/aot/precompiler.cc:3627-3643" {8}
  // In this case we simply retry compilation assuming that we are not
  // going to hit this problem on the second attempt.
  //
  // Note: currently we can't assume that two compilations of the same
  // method will lead to the same IR due to instability of inlining
  // heuristics (under some conditions we might end up inlining
  // more aggressively on the second attempt).
  if (!object_pool_builder.TryCommitToParent()) {
    done = false;
    continue;
  }
  // Exit the loop and the function with the correct result value.
  is_compiled = true;
  done = true;
} else {
  // We bailed out or we encountered an error.
  const Error& error = Error::Handle(thread()->StealStickyError());
```

Try appending all entries from this pool into the parent pool.

This might fail if parent pool was modified invalidating indices which we produced. In this case this function will return false.

## build_flow_graph：Kernel 到 IL 与控制流图构建

> 函数路径：`DartCompilationPipeline::BuildFlowGraph` → `FlowGraphBuilder::BuildGraph` → `StreamingFlowGraphBuilder::BuildGraph` → `StreamingFlowGraphBuilder::BuildGraphOfFunction` → `StreamingFlowGraphBuilder::BuildFunctionBody` → `StreamingFlowGraphBuilder::BuildGraphOfFunction`

### FlowGraphBuilder 入口与 AST 解析

#### 1. entry point

源码：[`runtime/vm/compiler/jit/compiler.cc#L129-L134`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/jit/compiler.cc#L129-L134) · `DartCompilationPipeline::BuildFlowGraph()`

```cpp title="runtime/vm/compiler/jit/compiler.cc:129-140" {1-6}
FlowGraph* DartCompilationPipeline::BuildFlowGraph(
    Zone* zone,
    ParsedFunction* parsed_function,
    ZoneGrowableArray<const ICData*>* ic_data_array,
    intptr_t osr_id,
    bool optimized) {
  kernel::FlowGraphBuilder builder(parsed_function, ic_data_array,
                                   /* not building var desc */ nullptr,
                                   /* not inlining */ nullptr, optimized,
                                   osr_id);
  FlowGraph* graph = builder.BuildGraph();
  ASSERT(graph != nullptr);
```

#### 2. BuildGraph

源码：[`runtime/vm/compiler/jit/compiler.cc#L139`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/jit/compiler.cc#L139) · `DartCompilationPipeline::BuildFlowGraph()`

```cpp title="runtime/vm/compiler/jit/compiler.cc:135-149" {5}
  kernel::FlowGraphBuilder builder(parsed_function, ic_data_array,
                                   /* not building var desc */ nullptr,
                                   /* not inlining */ nullptr, optimized,
                                   osr_id);
  FlowGraph* graph = builder.BuildGraph();
  ASSERT(graph != nullptr);
  return graph;
}

void IrregexpCompilationPipeline::ParseFunction(
    ParsedFunction* parsed_function) {
  VMTagScope tagScope(parsed_function->thread(),
                      VMTag::kCompileParseRegExpTagId);
  Zone* zone = parsed_function->zone();
  RegExp& regexp = RegExp::Handle(parsed_function->function().regexp());
```

kernel::FlowGraphBuilder 包含了构建 flowgraph 所需的所有结构和方法。

#### 3. kernel to il

源码：[`runtime/vm/compiler/frontend/kernel_to_il.cc#L816-L818`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_to_il.cc#L816-L818) · `FlowGraphBuilder::BuildGraph()`

```cpp title="runtime/vm/compiler/frontend/kernel_to_il.cc:809-828" {8-10}
    }
  }
#endif

  auto& kernel_data = TypedDataView::Handle(Z, function.KernelLibrary());
  intptr_t kernel_data_program_offset = function.KernelLibraryOffset();

  StreamingFlowGraphBuilder streaming_flow_graph_builder(
      this, kernel_data, kernel_data_program_offset);
  auto result = streaming_flow_graph_builder.BuildGraph();

  FinalizeCoverageArray();
  result->set_coverage_array(coverage_array());

  if (streaming_flow_graph_builder.num_ast_nodes() >
      FLAG_huge_method_cutoff_in_ast_nodes) {
    if (FLAG_print_huge_methods) {
      OS::PrintErr(
          "Warning: \'%s\' from \'%s\' is too large. Some optimizations have "
          "been "
```

Kernel-to-IL translation starts in dart::kernel::StreamingFlowGraphBuilder::BuildGraph, and this function also handles construction of IL for various artificial functions.

#### 4. Parse Kernel AST

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L912`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L912) · `StreamingFlowGraphBuilder::BuildGraph()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:906-920" {7}
ActiveClassScope active_class_scope(active_class(), &klass);
ActiveMemberScope active_member(active_class(), &outermost_function);
FunctionType& signature = FunctionType::Handle(Z, function.signature());
ActiveTypeParametersScope active_type_params(active_class(), function,
                                             &signature, Z);

ParseKernelASTFunction();

switch (function.kind()) {
  case UntaggedFunction::kRegularFunction:
  case UntaggedFunction::kGetterFunction:
  case UntaggedFunction::kSetterFunction:
  case UntaggedFunction::kClosureFunction:
  case UntaggedFunction::kConstructor: {
    if (FlowGraphBuilder::IsRecognizedMethodForFlowGraph(function)) {
```

读取解析 kernel，设置 ForwardingStub 目标，或者设置 Parameter(实参) 的默认值。

#### 5. build for kRegularFunction

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L923`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L923) · `StreamingFlowGraphBuilder::BuildGraph()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:919-933" {5}
case UntaggedFunction::kConstructor: {
  if (FlowGraphBuilder::IsRecognizedMethodForFlowGraph(function)) {
    return B->BuildGraphOfRecognizedMethod(function);
  }
  return BuildGraphOfFunction(function.IsGenerativeConstructor());
}
case UntaggedFunction::kImplicitGetter:
case UntaggedFunction::kImplicitStaticGetter:
case UntaggedFunction::kImplicitSetter: {
  return B->BuildGraphOfFieldAccessor(function);
}
case UntaggedFunction::kFieldInitializer:
  return BuildGraphOfFieldInitializer();
case UntaggedFunction::kDynamicInvocationForwarder:
  return B->BuildGraphOfDynamicInvocationForwarder(function);
```

按照 function 的类型会使用不同的构建函数，这里以 kRegularFunction 为主线。

这其中将依次构建：Entry, Prologue, Type check, function body 等。

`FlowGraph -> Fragment(Block) -> Instr`

### Entry、Prologue 与类型检查构建

#### 6. Reading Function Information

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L785-L794`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L785-L794) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:778-798" {8-17}
FlowGraph* StreamingFlowGraphBuilder::BuildGraphOfFunction(
    bool is_constructor) {
  const Function& dart_function = parsed_function()->function();

  LocalVariable* first_parameter = nullptr;
  TokenPosition token_position = TokenPosition::kNoSource;
  {
    AlternativeReadingScope alt(&reader_);
    FunctionNodeHelper function_node_helper(this);
    function_node_helper.ReadUntilExcluding(
        FunctionNodeHelper::kPositionalParameters);
    intptr_t list_length = ReadListLength();  // read number of positionals.
    if (list_length > 0) {
      intptr_t first_parameter_offset = ReaderOffset() + data_program_offset_;
      first_parameter = LookupVariable(first_parameter_offset);
    }
    token_position = function_node_helper.position_;
  }

  auto graph_entry = flow_graph_builder_->graph_entry_ =
      new (Z) GraphEntryInstr(*parsed_function(), flow_graph_builder_->osr_id_);
```

The code uses an AlternativeReadingScope to safely read function information without affecting the main reader.

It extracts the number of positional parameters and obtains the first parameter variable if available.

Additionally, it records the token position for later use.

#### 7. Build Function Entry

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L797-L801`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L797-L801) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:794-805" {4-8}
  token_position = function_node_helper.position_;
}

auto graph_entry = flow_graph_builder_->graph_entry_ =
    new (Z) GraphEntryInstr(*parsed_function(), flow_graph_builder_->osr_id_);

auto normal_entry = flow_graph_builder_->BuildFunctionEntry(graph_entry);
graph_entry->set_normal_entry(normal_entry);

PrologueInfo prologue_info(-1, -1);
BlockEntryInstr* instruction_cursor =
    flow_graph_builder_->BuildPrologue(normal_entry, &prologue_info);
```

A GraphEntryInstr is created representing the entry point of the flow graph.

The BuildFunctionEntry method creates the normal entry point for the function.

#### 8. Build Prologue

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L803-L808`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L803-L808) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:801-813" {3-8}
graph_entry->set_normal_entry(normal_entry);

PrologueInfo prologue_info(-1, -1);
BlockEntryInstr* instruction_cursor =
    flow_graph_builder_->BuildPrologue(normal_entry, &prologue_info);

const Fragment regular_prologue = BuildRegularFunctionPrologue(
    dart_function, token_position, first_parameter);

// TODO(#34162): We can remove the default type handling (and
// shorten the prologue type handling sequence) for non-dynamic invocations of
// regular methods.
const Fragment type_args_handling = TypeArgumentsHandling(dart_function);
```

A PrologueInfo object is used to store information about the prologue layout.

The BuildPrologue method builds the prologue instructions and updates the instruction cursor.

Depending on the function type and attributes, additional prologue fragments are built.

BuildRegularFunctionPrologue: Handles regular function prologue setup, including type arguments handling.

#### 9. Type handle/check

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L813-L827`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L813-L827) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:810-834" {4-18}
// TODO(#34162): We can remove the default type handling (and
// shorten the prologue type handling sequence) for non-dynamic invocations of
// regular methods.
const Fragment type_args_handling = TypeArgumentsHandling(dart_function);

Fragment implicit_type_checks;
if (dart_function.NeedsTypeArgumentTypeChecks()) {
  B->BuildTypeArgumentTypeChecks(
      TypeChecksToBuild::kCheckCovariantTypeParameterBounds,
      &implicit_type_checks);
}

Fragment explicit_type_checks;
Fragment implicit_redefinitions;
if (dart_function.NeedsArgumentTypeChecks()) {
  B->BuildArgumentTypeChecks(&explicit_type_checks, &implicit_type_checks,
                             &implicit_redefinitions);
}

// The RawParameter variables should be set to null to avoid retaining more
// objects than necessary during GC.
const Fragment body =
    ClearRawParameters(dart_function) + B->BuildNullAssertions() +
    InitSuspendableFunction(dart_function) +
    BuildFunctionBody(dart_function, first_parameter, is_constructor);
```

TypeArgumentsHandling: Handles type arguments based on function requirements.

BuildTypeArgumentTypeChecks: Adds implicit type checks for type parameters.

BuildArgumentTypeChecks: Adds explicit type checks for function arguments.

### 函数体指令生成与 FlowGraph 定型

#### 10. Building Function Body

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L831-L834`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L831-L834) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:829-845" {3-6}
// The RawParameter variables should be set to null to avoid retaining more
// objects than necessary during GC.
const Fragment body =
    ClearRawParameters(dart_function) + B->BuildNullAssertions() +
    InitSuspendableFunction(dart_function) +
    BuildFunctionBody(dart_function, first_parameter, is_constructor);

auto extra_entry_point_style =
    ChooseEntryPointStyle(dart_function, implicit_type_checks,
                          regular_prologue, type_args_handling);

Fragment function(instruction_cursor);
FunctionEntryInstr* extra_entry = nullptr;
switch (extra_entry_point_style) {
  case UncheckedEntryPointStyle::kNone: {
    function += regular_prologue + type_args_handling + implicit_type_checks +
                explicit_type_checks + body;
```

To avoid unnecessary memory retention, raw parameter variables are set to null.

The actual function body is built using BuildFunctionBody.

#### 11. Build Initializer

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L669-L671`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L669-L671) · `StreamingFlowGraphBuilder::BuildFunctionBody()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:660-681" {10-12}
Fragment StreamingFlowGraphBuilder::BuildFunctionBody(
    const Function& dart_function,
    LocalVariable* first_parameter,
    bool constructor) {
  Fragment body;

  // TODO(27590): Currently the [VariableDeclaration]s from the
  // initializers will be visible inside the entire body of the constructor.
  // We should make a separate scope for them.
  if (constructor) {
    body += BuildInitializers(Class::Handle(Z, dart_function.Owner()));
  }

  if (body.is_closed()) return body;

  FunctionNodeHelper function_node_helper(this);
  function_node_helper.ReadUntilExcluding(FunctionNodeHelper::kBody);

  const bool has_body = ReadTag() == kSomething;  // read first part of body.

  if (dart_function.is_native()) {
    body += B->NativeFunctionBody(dart_function, first_parameter);
```

It builds the instructions for initializing fields and local variables declared within a constructor.

#### 12. Build Statement

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L686-L688`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L686-L688) · `StreamingFlowGraphBuilder::BuildFunctionBody()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:680-698" {7-9}
if (dart_function.is_native()) {
  body += B->NativeFunctionBody(dart_function, first_parameter);
} else if (dart_function.is_external()) {
  body += ThrowNoSuchMethodError(TokenPosition::kNoSource, dart_function,
                                 /*incompatible_arguments=*/false);
  body += ThrowException(TokenPosition::kNoSource);  // Close graph.
} else if (has_body) {
  body += BuildStatement();
}

if (body.is_open()) {
  if (parsed_function()->function().IsSyncGenerator()) {
    // Return false from sync* function to indicate the end of iteration.
    body += Constant(Bool::False());
  } else {
    body += NullConstant();
  }
  body += Return(dart_function.end_token_pos());
}
```

It utilizes different build methods based on the type of statement to accurately represent the Dart code structure in the Fragment format.

#### 13. Choosing Entry Point Style

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L836-L838`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L836-L838) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:829-841" {8-10}
// The RawParameter variables should be set to null to avoid retaining more
// objects than necessary during GC.
const Fragment body =
    ClearRawParameters(dart_function) + B->BuildNullAssertions() +
    InitSuspendableFunction(dart_function) +
    BuildFunctionBody(dart_function, first_parameter, is_constructor);

auto extra_entry_point_style =
    ChooseEntryPointStyle(dart_function, implicit_type_checks,
                          regular_prologue, type_args_handling);

Fragment function(instruction_cursor);
FunctionEntryInstr* extra_entry = nullptr;
```

The code determines the appropriate style for the unchecked entry point.

This is based on the presence of type checks and function attributes.

#### 14. Generating Function Fragment

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L840-L875`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L840-L875) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:838-877" {3-38}
                          regular_prologue, type_args_handling);

Fragment function(instruction_cursor);
FunctionEntryInstr* extra_entry = nullptr;
switch (extra_entry_point_style) {
  case UncheckedEntryPointStyle::kNone: {
    function += regular_prologue + type_args_handling + implicit_type_checks +
                explicit_type_checks + body;
    break;
  }
  case UncheckedEntryPointStyle::kSeparate: {
    ASSERT(instruction_cursor == normal_entry);
    ASSERT(type_args_handling.is_empty());

    const Fragment prologue_copy = BuildRegularFunctionPrologue(
        dart_function, token_position, first_parameter);

    extra_entry = B->BuildSeparateUncheckedEntryPoint(
        normal_entry,
        /*normal_prologue=*/regular_prologue + implicit_type_checks,
        /*extra_prologue=*/prologue_copy,
        /*shared_prologue=*/explicit_type_checks,
        /*body=*/body);
    break;
  }
  case UncheckedEntryPointStyle::kSharedWithVariable: {
    Fragment prologue(normal_entry, instruction_cursor);
    prologue += regular_prologue;
    prologue += type_args_handling;
    prologue += explicit_type_checks;
    extra_entry = B->BuildSharedUncheckedEntryPoint(
        /*shared_prologue_linked_in=*/prologue,
        /*skippable_checks=*/implicit_type_checks,
        /*redefinitions_if_skipped=*/implicit_redefinitions,
        /*body=*/body);
    break;
  }
}
if (extra_entry != nullptr) {
  B->RecordUncheckedEntryPoint(graph_entry, extra_entry);
```

Based on the chosen entry point style, the function fragment is constructed.

- kNone: Combines regular prologue, type arguments handling, checks, and body.
- kSeparate: Creates a separate unchecked entry point with duplicated prologue and shared body.
- kSharedWithVariable: Creates a shared prologue with skippable checks and combines it with the body.

A separate entry point is built if necessary using BuildSeparateUncheckedEntryPoint.

The entry points are recorded with the RecordUncheckedEntryPoint method.

#### 15. Finalizing FlowGraph

源码：[`runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L884-L887`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc#L884-L887) · `StreamingFlowGraphBuilder::BuildGraphOfFunction()`

```cpp title="runtime/vm/compiler/frontend/kernel_binary_flowgraph.cc:880-897" {5-8}
  // When compiling for OSR, use a depth first search to find the OSR
  // entry and make graph entry jump to it instead of normal entry.
  // Catch entries are always considered reachable, even if they
  // become unreachable after OSR.
  if (flow_graph_builder_->IsCompiledForOsr()) {
    graph_entry->RelinkToOsrEntry(Z,
                                  flow_graph_builder_->last_used_block_id_ + 1);
  }
  return new (Z)
      FlowGraph(*parsed_function(), graph_entry,
                flow_graph_builder_->last_used_block_id_, prologue_info);
}

FlowGraph* StreamingFlowGraphBuilder::BuildGraph() {
  ASSERT(Error::Handle(Z, H.thread()->sticky_error()).IsNull());
  ASSERT(flow_graph_builder_ != nullptr);

  const Function& function = parsed_function()->function();
```

If compiled for OSR, the graph entry is relinked to the OSR entry point.

Finally, a new FlowGraph object is created and returned.

## generate_code：FlowGraph 编译为本地机器码

> 函数路径：`CompilerPass::RunPipelineWithPasses` → `FlowGraphCompiler::CompileGraph` → `FlowGraphCompiler::VisitBlocks` → `FlowGraphCompiler::CompileGraph`

### FlowGraphCompiler 与 EmitNativeCode

#### 1. Compile Graph

源码：[`runtime/vm/compiler/compiler_pass.cc#L612`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/compiler_pass.cc#L612) · `CompilerPass::RunPipelineWithPasses()`

```cpp title="runtime/vm/compiler/compiler_pass.cc:605-612" {8}
                                     /*force*/ true, &instruction_count,
                                     &call_site_count);
  flow_graph->function().set_inlining_depth(state->inlining_depth);
  // Remove redefinitions for the rest of the pipeline.
  flow_graph->RemoveRedefinitions();
});

COMPILER_PASS(GenerateCode, { state->graph_compiler->CompileGraph(); });
```

[`precompiler_iterate #10`](#10-generate-code) 从这里调用 GenerateCode 入口在此。

#### 2. Init Compiler

源码：[`runtime/vm/compiler/backend/flow_graph_compiler.cc#L626`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/backend/flow_graph_compiler.cc#L626) · `FlowGraphCompiler::CompileGraph()`

```cpp title="runtime/vm/compiler/backend/flow_graph_compiler.cc:625-634" {2}
void FlowGraphCompiler::CompileGraph() {
  InitCompiler();

#if !defined(TARGET_ARCH_IA32)
  // For JIT we have multiple entrypoints functionality which moved the frame
  // setup into the [TargetEntryInstr] (which will set the constant pool
  // allowed bit to true).  Despite this we still have to set the
  // constant pool allowed bit to true here as well, because we can generate
  // code for [CatchEntryInstr]s, which need the pool.
  assembler()->set_constant_pool_allowed(true);
```

init compressed_stackmaps_builder_, pc_descriptors_list_, exception_handlers_list_, catch_entry_moves_maps_builder_

Set to true if optimized code has IC calls: may_reoptimize_, init edge counter array.

#### 3. Visit Blocks

源码：[`runtime/vm/compiler/backend/flow_graph_compiler.cc#L638`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/backend/flow_graph_compiler.cc#L638) · `FlowGraphCompiler::CompileGraph()`

```cpp title="runtime/vm/compiler/backend/flow_graph_compiler.cc:634-648" {5}
  assembler()->set_constant_pool_allowed(true);
#endif

  EmitFunctionEntrySourcePositionDescriptorIfNeeded();
  VisitBlocks();

#if defined(DEBUG)
  assembler()->Breakpoint();
#endif

  if (!skip_body_compilation()) {
#if !defined(TARGET_ARCH_IA32)
    ASSERT(assembler()->constant_pool_allowed());
#endif
    GenerateDeferredCode();
```

#### 4. Emit Native Code

源码：[`runtime/vm/compiler/backend/flow_graph_compiler.cc#L711`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/backend/flow_graph_compiler.cc#L711) · `FlowGraphCompiler::VisitBlocks()`

```cpp title="runtime/vm/compiler/backend/flow_graph_compiler.cc:706-720" {6}
BeginCodeSourceRange(entry->source());
ASSERT(pending_deoptimization_env_ == nullptr);
pending_deoptimization_env_ = entry->env();
set_current_instruction(entry);
StatsBegin(entry);
entry->EmitNativeCode(this);
StatsEnd(entry);
set_current_instruction(nullptr);
pending_deoptimization_env_ = nullptr;
EndCodeSourceRange(entry->source());

if (skip_body_compilation()) {
  ASSERT(entry == flow_graph().graph_entry()->normal_entry());
  break;
}
```

从这里调用 il.cc 中的 *::EmitNativeCode()

#### 5. GenerateDeferredCode

源码：[`runtime/vm/compiler/backend/flow_graph_compiler.cc#L648`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/compiler/backend/flow_graph_compiler.cc#L648) · `FlowGraphCompiler::CompileGraph()`

```cpp title="runtime/vm/compiler/backend/flow_graph_compiler.cc:641-658" {8}
  assembler()->Breakpoint();
#endif

  if (!skip_body_compilation()) {
#if !defined(TARGET_ARCH_IA32)
    ASSERT(assembler()->constant_pool_allowed());
#endif
    GenerateDeferredCode();
  }

  for (intptr_t i = 0; i < indirect_gotos_.length(); ++i) {
    indirect_gotos_[i]->ComputeOffsetTable(this);
  }
}

void FlowGraphCompiler::VisitBlocks() {
  CompactBlocks();
  if (compiler::Assembler::EmittingComments()) {
```
