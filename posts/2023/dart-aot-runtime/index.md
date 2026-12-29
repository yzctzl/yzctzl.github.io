---
title: "Dart AOT Runtime 与 Snapshot 解析源码阅读"
date: 2023-12-23
tags: ["Dart", "VM", "AOT", "SourceCode"]
description: "基于 Dart SDK 3.2.3 的 CodeTour 源码精读笔记，梳理 dartaotruntime 加载 ELF AOT 快照、创建主 Isolate 与事件循环调度流程，以及 analyze_snapshot 反序列化 Cluster 与导出快照元数据的实现。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [dart-lang/sdk v3.2.3 (`7beebdd`)](https://github.com/dart-lang/sdk/tree/7beebdd410282beccfd3a75ae13fd0d288b14a5e)，覆盖 `dartaotruntime` 与 `analyze_snapshot` 两个子项目。AOT 编译侧见 [Dart VM AOT 编译管线源码阅读](/posts/2023/dart-aot-compiler/)。

**阅读脉络**：[`dart_precompiled_runtime`](#dart_precompiled_runtimedartaotruntime-启动与执行) → [`analyze_snapshot`](#analyze_snapshotaot-快照反序列化与信息导出)

## dart_precompiled_runtime：dartaotruntime 启动与执行

> 函数路径：`main` → `Snapshot::TryReadAppSnapshot` → `main` → `RunMainIsolate` → `CreateAndSetupDartDevIsolate` → `MutatorThreadPool::NotifyIdle` → `IsolateGroup` → `Dart_CreateIsolateGroup` → `CreateIsolate` → `CreateAndSetupDartDevIsolate` → … → `DartLibraryCalls::HandleMessage` → `DartEntry::InvokeFunction`

### 入口、ELF 符号加载与 Dart VM 初始化

#### 1. bin::main

源码：[`runtime/bin/main.cc#L9`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main.cc#L9) · `main()`

```cpp title="runtime/bin/main.cc:8-11" {2}
int main(int argc, char** argv) {
  dart::bin::main(argc, argv);
  UNREACHABLE();
}
```

这里是 dartaotruntime 的调用入口。

#### 2. Try Read Appended

源码：[`runtime/bin/main_impl.cc#L1208`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1208) · `main()`

```cpp title="runtime/bin/main_impl.cc:1201-1218" {8}
// snapshot, load and run that.
// Any arguments passed to such an executable are meant for the actual
// application so skip all Dart VM flag parsing.

const size_t kPathBufSize = PATH_MAX + 1;
char executable_path[kPathBufSize];
if (Platform::ResolveExecutablePathInto(executable_path, kPathBufSize) > 0) {
  app_snapshot = Snapshot::TryReadAppendedAppSnapshotElf(executable_path);
  if (app_snapshot != nullptr) {
    script_name = argv[0];

    // Store the executable name.
    Platform::SetExecutableName(argv[0]);

    // Parse out options to be passed to dart main.
    for (int i = 1; i < argc; i++) {
      dart_options.AddArgument(argv[i]);
    }
```

Read File, Check for payload appended at the end of the container file. If header is found, jump to payload offset.

jit 则返回 app_snapshot 不为空。

#### 3. Parse Argument

源码：[`runtime/bin/main_impl.cc#L1225-L1227`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1225-L1227) · `main()`

```cpp title="runtime/bin/main_impl.cc:1218-1239" {8-10}
      }
    }
  }
#endif

  // Parse command line arguments.
  if (app_snapshot == nullptr) {
    bool success = Options::ParseArguments(
        argc, argv, vm_run_app_snapshot, &vm_options, &script_name,
        &dart_options, &print_flags_seen, &verbose_debug_seen);
    if (!success) {
      if (Options::help_option()) {
        Options::PrintUsage();
        Platform::Exit(0);
      } else if (Options::version_option()) {
        Options::PrintVersion();
        Platform::Exit(0);
      } else if (print_flags_seen) {
        // Will set the VM flags, print them out and then we exit as no
        // script was specified on the command line.
        char* error =
            Dart_SetVMFlags(vm_options.count(), vm_options.arguments());
```

解析输入参数，设置 vm_options

#### 4. Load Snapshot

源码：[`runtime/bin/main_impl.cc#L1265-L1280`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1265-L1280) · `main()`

```cpp title="runtime/bin/main_impl.cc:1263-1286" {3-18}
Loader::InitOnce();

auto try_load_snapshots_lambda = [&](void) -> void {
  if (app_snapshot == nullptr) {
    // For testing purposes we add a flag to debug-mode to use the
    // in-memory ELF loader.
    const bool force_load_elf_from_memory =
        false DEBUG_ONLY(|| Options::force_load_elf_from_memory());
    app_snapshot =
        Snapshot::TryReadAppSnapshot(script_name, force_load_elf_from_memory);
  }
  if (app_snapshot != nullptr) {
    vm_run_app_snapshot = true;
    app_snapshot->SetBuffers(&vm_snapshot_data, &vm_snapshot_instructions,
                             &app_isolate_snapshot_data,
                             &app_isolate_snapshot_instructions);
  }
};

// At this point, script_name now points to a script if DartDev is disabled
// or a valid file path was provided as the first non-flag argument.
// Otherwise, script_name can be nullptr if DartDev should be run.
if (script_name != nullptr) {
  if (!CheckForInvalidPath(script_name)) {
```

该 lambda 函数从 ELF 加载到了 四个符号，并设置了 app_snapshot 的 buffer

#### 5. Read Dyn Lib

源码：[`runtime/bin/snapshot_utils.cc#L617-L622`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/snapshot_utils.cc#L617-L622) · `Snapshot::TryReadAppSnapshot()`

```cpp title="runtime/bin/snapshot_utils.cc:610-631" {8-13}
  // On Linux and OSX, resolve the script path before passing into dlopen()
  // since dlopen will not search the filesystem for paths like 'libtest.so'.
  std::unique_ptr<char, decltype(std::free)*> absolute_path{
      realpath(script_name, nullptr), std::free};
  script_name = absolute_path.get();
#endif

  if (!force_load_elf_from_memory) {
    snapshot = TryReadAppSnapshotDynamicLibrary(script_name);
    if (snapshot != nullptr) {
      return snapshot;
    }
  }

  snapshot = TryReadAppSnapshotElf(script_name, /*file_offset=*/0,
                                   force_load_elf_from_memory);
  if (snapshot != nullptr) {
    return snapshot;
  }
#endif  // defined(DART_PRECOMPILED_RUNTIME)
  return nullptr;
}
```

从 ELF 中读取到了 vm isolate/snapshot data/instrs 符号，然后构建了 DylibAppSnapshot

#### 6. Set VM Flags

源码：[`runtime/bin/main_impl.cc#L1315`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1315) · `main()`

```cpp title="runtime/bin/main_impl.cc:1308-1326" {8}
  char* error = nullptr;
  if (!dart::embedder::InitOnce(&error)) {
    Syslog::PrintErr("Standalone embedder initialization failed: %s\n", error);
    free(error);
    Platform::Exit(kErrorExitCode);
  }

  error = Dart_SetVMFlags(vm_options.count(), vm_options.arguments());
  if (error != nullptr) {
    Syslog::PrintErr("Setting VM flags failed: %s\n", error);
    free(error);
    Platform::Exit(kErrorExitCode);
  }

// Note: must read platform only *after* VM flags are parsed because
// they might affect how the platform is loaded.
#if !defined(DART_PRECOMPILED_RUNTIME)
  // Load vm_platform_strong.dill for dart:* source support.
  dfe.Init();
```

设置 flags，做完准备工作下面又开始初始化 Dart VM 了。

#### 7. Dart Initialize

源码：[`runtime/bin/main_impl.cc#L1377`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1377) · `main()`

```cpp title="runtime/bin/main_impl.cc:1370-1387" {8}
#if defined(DART_PRECOMPILED_RUNTIME)
  init_params.vmex_resource = ZX_HANDLE_INVALID;
#else
  init_params.vmex_resource = Platform::GetVMEXResource();
#endif
#endif

  error = Dart_Initialize(&init_params);
  if (error != nullptr) {
    dart::embedder::Cleanup();
    Syslog::PrintErr("VM initialization failed: %s\n", error);
    free(error);
    Platform::Exit(kErrorExitCode);
  }

  Dart_SetServiceStreamCallbacks(&ServiceStreamListenCallback,
                                 &ServiceStreamCancelCallback);
  Dart_SetFileModifiedCallback(&FileModifiedCallback);
```

使用 ELF 中的 vm_snapshot_data/instruction 初始化 Dart VM，和在 [`analyze_snapshot #4`](#4-initialize) 以及 [`gen_aot_snapshot #7`](/posts/2023/dart-aot-compiler/#7-初始化-vm) 中的类似。

### 创建主 IsolateGroup、Heap 与 Isolate

#### 8. Run Main Isolate

源码：[`runtime/bin/main_impl.cc#L1427-L1428`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1427-L1428) · `main()`

```cpp title="runtime/bin/main_impl.cc:1420-1438" {8-9}
  } else {
    if (Options::gen_snapshot_kind() == kKernel) {
      CompileAndSaveKernel(script_name, package_config_override,
                           &dart_options);

    } else {
      // Run the main isolate until we aren't told to restart.
      RunMainIsolate(script_name, package_config_override,
                     force_no_sound_null_safety, &dart_options);
    }
  }
}

// Terminate process exit-code handler.
Process::TerminateExitCodeHandler();

error = Dart_Cleanup();
if (error != nullptr) {
  Syslog::PrintErr("VM cleanup failed: %s\n", error);
```

Run the main isolate until we aren't told to restart.

#### 9. Isolate Flags

源码：[`runtime/bin/main_impl.cc#L1015-L1016`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1015-L1016) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1008-1026" {8-9}
    Platform::SetProcessName(name);
  }

  // Call CreateIsolateGroupAndSetup which creates an isolate and loads up
  // the specified application script.
  char* error = nullptr;
  int exit_code = 0;
  Dart_IsolateFlags flags;
  Dart_IsolateFlagsInitialize(&flags);
  flags.is_system_isolate = Options::mark_main_isolate_as_system_isolate();
  bool dontneed_safe = true;
#if defined(DART_HOST_OS_LINUX)
  // This would also be true in Linux, except that Google3 overrides the default
  // ELF interpreter to one that apparently doesn't create proper mappings.
  dontneed_safe = false;
#elif defined(DEBUG)
  // If the snapshot isn't file-backed, madvise(DONT_NEED) is destructive.
  if (Options::force_load_elf_from_memory()) {
    dontneed_safe = false;
```

初始化 Isolate Flags

#### 10. Create IG & Setup

源码：[`runtime/bin/main_impl.cc#L1031-L1036`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1031-L1036) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1024-1046" {8-13}
  // If the snapshot isn't file-backed, madvise(DONT_NEED) is destructive.
  if (Options::force_load_elf_from_memory()) {
    dontneed_safe = false;
  }
#endif
  flags.snapshot_is_dontneed_safe = dontneed_safe;

  Dart_Isolate isolate = CreateIsolateGroupAndSetupHelper(
      /* is_main_isolate */ true, script_name, "main",
      Options::packages_file() == nullptr ? package_config_override
                                          : Options::packages_file(),
      &flags, nullptr /* callback_data */, &error, &exit_code,
      force_no_sound_null_safety);

  if (isolate == nullptr) {
    Syslog::PrintErr("%s\n", error);
    free(error);
    error = nullptr;
    Process::TerminateExitCodeHandler();
    error = Dart_Cleanup();
    if (error != nullptr) {
      Syslog::PrintErr("VM cleanup failed: %s\n", error);
      free(error);
```

接下来十几步将深入其中。

#### 11. Detect Null Safety

源码：[`runtime/bin/main_impl.cc#L720-L723`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L720-L723) · `CreateAndSetupDartDevIsolate()`

```cpp title="runtime/bin/main_impl.cc:713-733" {8-11}
    const uint8_t* ignore_vm_snapshot_instructions;
    app_snapshot->SetBuffers(
        &ignore_vm_snapshot_data, &ignore_vm_snapshot_instructions,
        &isolate_snapshot_data, &isolate_snapshot_instructions);
  }

  bool isolate_run_app_snapshot = true;
  flags->null_safety =
      Dart_DetectNullSafety(nullptr, nullptr, nullptr, isolate_snapshot_data,
                            isolate_snapshot_instructions, nullptr, -1);
#else
  // JIT: Main isolate starts from the app snapshot, if any. Other isolates
  // use the core libraries snapshot.
  bool isolate_run_app_snapshot = false;
  const uint8_t* isolate_snapshot_data = core_isolate_snapshot_data;
  const uint8_t* isolate_snapshot_instructions =
      core_isolate_snapshot_instructions;
  if ((app_isolate_snapshot_data != nullptr) &&
      (is_main_isolate || ((app_script_uri != nullptr) &&
                           (strcmp(script_uri, app_script_uri) == 0)))) {
    isolate_run_app_snapshot = true;
```

检测 null-safety，直接返回对应的 vm flag。

#### 12. Create IG

源码：[`runtime/bin/main_impl.cc#L821-L823`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L821-L823) · `CreateAndSetupDartDevIsolate()`

```cpp title="runtime/bin/main_impl.cc:814-833" {8-10}
    isolate_data = new IsolateData(isolate_group_data);
    isolate = Dart_CreateIsolateGroup(script_uri, name, isolate_snapshot_data,
                                      isolate_snapshot_instructions, flags,
                                      isolate_group_data, isolate_data, error);
  }
#else
  isolate_data = new IsolateData(isolate_group_data);
  isolate = Dart_CreateIsolateGroup(script_uri, name, isolate_snapshot_data,
                                    isolate_snapshot_instructions, flags,
                                    isolate_group_data, isolate_data, error);
#endif  // !defined(DART_PRECOMPILED_RUNTIME)

  Dart_Isolate created_isolate = nullptr;
  if (isolate == nullptr) {
    delete isolate_data;
    delete isolate_group_data;
  } else {
    created_isolate = IsolateSetupHelper(
        isolate, is_main_isolate, script_uri, packages_config,
        isolate_run_app_snapshot, flags, error, exit_code);
```

1. 首先创建 IsolateGroupSource: Represents the information used for spawning the first isolate within an isolate group. All isolates within a group will refer to this IsolateGroupSource.
2. 然后创建 isolateGroup

#### 13. Not VM Isolate

源码：[`runtime/vm/isolate.cc#L387`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/isolate.cc#L387) · `MutatorThreadPool::NotifyIdle()`

```cpp title="runtime/vm/isolate.cc:380-392" {8}
      max_active_mutators_(Scavenger::MaxMutatorThreadCount())
#if !defined(PRODUCT)
      ,
      debugger_(new GroupDebugger(this))
#endif
{
  FlagsCopyFrom(api_flags);
  const bool is_vm_isolate = Dart::VmIsolateNameEquals(source_->name);
  if (!is_vm_isolate) {
    thread_pool_.reset(
        new MutatorThreadPool(this, FLAG_disable_thread_pool_limit
                                        ? 0
                                        : Scavenger::MaxMutatorThreadCount()));
```

通过名字是否为 vm-isolate 来判断是否是 vm_isolate，对于用户代码是 main 或其他。

#### 14. thread_pool

源码：[`runtime/vm/isolate.cc#L389-L392`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/isolate.cc#L389-L392) · `MutatorThreadPool::NotifyIdle()`

```cpp title="runtime/vm/isolate.cc:387-400" {3-6}
const bool is_vm_isolate = Dart::VmIsolateNameEquals(source_->name);
if (!is_vm_isolate) {
  thread_pool_.reset(
      new MutatorThreadPool(this, FLAG_disable_thread_pool_limit
                                      ? 0
                                      : Scavenger::MaxMutatorThreadCount()));
}
{
  WriteRwLocker wl(ThreadState::Current(), isolate_groups_rwlock_);
  // Keep isolate IDs less than 2^53 so web clients of the service
  // protocol can process it properly.
  //
  // See https://github.com/dart-lang/sdk/issues/53081.
  id_ = isolate_group_random_->NextJSInt();
```

对于非 vm-isolate 通过创建 thread_pool

#### 15. class table

源码：[`runtime/vm/isolate.cc#L402-L404`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/isolate.cc#L402-L404) · `MutatorThreadPool::NotifyIdle()`

```cpp title="runtime/vm/isolate.cc:398-412" {5-7}
    //
    // See https://github.com/dart-lang/sdk/issues/53081.
    id_ = isolate_group_random_->NextJSInt();
  }
  heap_walk_class_table_ = class_table_ =
      new ClassTable(&class_table_allocator_);
  cached_class_table_table_.store(class_table_->table());
}

IsolateGroup::IsolateGroup(std::shared_ptr<IsolateGroupSource> source,
                           void* embedder_data,
                           Dart_IsolateFlags api_flags)
    : IsolateGroup(source, embedder_data, new ObjectStore(), api_flags) {
  if (object_store() != nullptr) {
    object_store()->InitStubs();
```

使用 IG 的 class table 来创建新的 class table，并初始化了一些无法实例化的类。后面存到 cache table 中

#### 16. Init Stubs

源码：[`runtime/vm/isolate.cc#L411-L413`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/isolate.cc#L411-L413) · `IsolateGroup()`

```cpp title="runtime/vm/isolate.cc:410-423" {2-4}
    : IsolateGroup(source, embedder_data, new ObjectStore(), api_flags) {
  if (object_store() != nullptr) {
    object_store()->InitStubs();
  }
}

IsolateGroup::~IsolateGroup() {
  // Ensure we destroy the heap before the other members.
  heap_ = nullptr;
  ASSERT(marking_stack_ == nullptr);

  if (obfuscation_map_ != nullptr) {
    for (intptr_t i = 0; obfuscation_map_[i] != nullptr; i++) {
      delete[] obfuscation_map_[i];
```

使用 宏 初始化了所有存根函数。

#### 17. Create Heap

源码：[`runtime/vm/dart_api_impl.cc#L1373-L1374`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1373-L1374) · `Dart_CreateIsolateGroup()`

```cpp title="runtime/vm/dart_api_impl.cc:1368-1377" {6-7}
const char* non_null_name = name == nullptr ? "isolate" : name;
std::unique_ptr<IsolateGroupSource> source(
    new IsolateGroupSource(script_uri, non_null_name, snapshot_data,
                           snapshot_instructions, nullptr, -1, *flags));
auto group = new IsolateGroup(std::move(source), isolate_group_data, *flags);
group->CreateHeap(
    /*is_vm_isolate=*/false, IsServiceOrKernelIsolateName(non_null_name));
IsolateGroup::RegisterIsolateGroup(group);
Dart_Isolate isolate = CreateIsolate(group, /*is_new_group=*/true,
                                     non_null_name, isolate_data, error);
```

创建 heap，添加到 isolate_group

#### 18. Create Isolate

源码：[`runtime/vm/dart_api_impl.cc#L1376-L1377`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1376-L1377) · `Dart_CreateIsolateGroup()`

```cpp title="runtime/vm/dart_api_impl.cc:1374-1387" {3-4}
      /*is_vm_isolate=*/false, IsServiceOrKernelIsolateName(non_null_name));
  IsolateGroup::RegisterIsolateGroup(group);
  Dart_Isolate isolate = CreateIsolate(group, /*is_new_group=*/true,
                                       non_null_name, isolate_data, error);
  if (isolate != nullptr) {
    group->set_initial_spawn_successful();
  }
  return isolate;
}

DART_EXPORT Dart_Isolate
Dart_CreateIsolateGroupFromKernel(const char* script_uri,
                                  const char* name,
                                  const uint8_t* kernel_buffer,
```

从 isolate_data 在 IG 中创建一个 Isolate

#### 19. Initialize IG

源码：[`runtime/vm/dart_api_impl.cc#L1276-L1278`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L1276-L1278) · `CreateIsolate()`

```cpp title="runtime/vm/dart_api_impl.cc:1270-1289" {7-9}
    // We enter an API scope here as InitializeIsolate could compile some
    // bootstrap library files which call out to a tag handler that may create
    // Api Handles when an error is encountered.
    T->EnterApiScope();
    auto& error_obj = Error::Handle(Z);
    if (is_new_group) {
      error_obj = Dart::InitializeIsolateGroup(
          T, source->snapshot_data, source->snapshot_instructions,
          source->kernel_buffer, source->kernel_buffer_size);
    }
    if (error_obj.IsNull()) {
      error_obj = Dart::InitializeIsolate(T, is_new_group, isolate_data);
    }
    if (error_obj.IsNull()) {
#if defined(DEBUG) && !defined(DART_PRECOMPILED_RUNTIME)
      if (FLAG_check_function_fingerprints && !FLAG_precompiled_mode) {
        Library::CheckFunctionFingerprints();
      }
#endif  // defined(DEBUG) && !defined(DART_PRECOMPILED_RUNTIME).
      success = true;
```

和前面 vm 的初始化类似，从快照中初始化 IG

### 核心库初始化与查找 Main Closure

#### 20. Isolate Setup Helper

源码：[`runtime/bin/main_impl.cc#L831-L833`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L831-L833) · `CreateAndSetupDartDevIsolate()`

```cpp title="runtime/bin/main_impl.cc:824-841" {8-10}
#endif  // !defined(DART_PRECOMPILED_RUNTIME)

  Dart_Isolate created_isolate = nullptr;
  if (isolate == nullptr) {
    delete isolate_data;
    delete isolate_group_data;
  } else {
    created_isolate = IsolateSetupHelper(
        isolate, is_main_isolate, script_uri, packages_config,
        isolate_run_app_snapshot, flags, error, exit_code);
  }
  int64_t end = Dart_TimelineGetMicros();
  Dart_RecordTimelineEvent("CreateIsolateGroupAndSetupHelper", start, end,
                           /*flow_id_count=*/0, nullptr,
                           Dart_Timeline_Event_Duration,
                           /*argument_count=*/0, nullptr, nullptr);
  return created_isolate;
}
```

创建一个启动助手。

启动一些核心函数 SetupCoreLibraries: isolate/core/async/io/cli 等等；设置包配置（package config）；Dart_SetNativeResolver 用于将 Dart 中的函数映射到本地实现。

初始化 Loader，invoke _Init 等等

#### 21. invokestub

源码：[`runtime/vm/dart_entry.cc#L125-L132`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_entry.cc#L125-L132) · `DartEntry::InvokeFunction()`

```cpp title="runtime/vm/dart_entry.cc:118-144" {8-15}
#else
      static_cast<intptr_t>(function.CurrentCode()),
#endif
      static_cast<intptr_t>(arguments_descriptor.ptr()),
      static_cast<intptr_t>(arguments.ptr()),
      reinterpret_cast<intptr_t>(thread)));
#else  // USING_SIMULATOR
  return static_cast<ObjectPtr>((reinterpret_cast<invokestub>(stub))(
#if defined(DART_PRECOMPILED_RUNTIME)
      function.entry_point(),
#else
      static_cast<uword>(function.CurrentCode()),
#endif
      static_cast<uword>(arguments_descriptor.ptr()),
      static_cast<uword>(arguments.ptr()), thread));
#endif
}

#if defined(TESTING)
NO_SANITIZE_SAFE_STACK
ObjectPtr DartEntry::InvokeCode(const Code& code,
                                const Array& arguments_descriptor,
                                const Array& arguments,
                                Thread* thread) {
#if defined(DART_PRECOMPILER)
  if (FLAG_precompiled_mode) {
    FATAL("Should never invoke Dart code during AOT compilation");
```

使用 invokestub 来调用 dart 函数，invokestub 是函数指针类型，该指针指向一个 C ABI 的函数。

#### 22. pkg resolv: _Init

源码：[`runtime/bin/loader.cc#L47-L48`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/loader.cc#L47-L48) · `Loader::Init()`

```cpp title="runtime/bin/loader.cc:35-59" {13-14}
Dart_Handle Loader::Init(const char* packages_file,
                         const char* working_directory,
                         const char* root_script_uri) {
  const int kNumArgs = 3;
  Dart_Handle dart_args[kNumArgs];
  dart_args[0] = (packages_file == nullptr)
                     ? Dart_Null()
                     : Dart_NewStringFromCString(packages_file);
  dart_args[1] = Dart_NewStringFromCString(working_directory);
  dart_args[2] = (root_script_uri == nullptr)
                     ? Dart_Null()
                     : Dart_NewStringFromCString(root_script_uri);
  return Dart_Invoke(DartUtils::LookupBuiltinLib(),
                     DartUtils::NewString("_Init"), kNumArgs, dart_args);
}

#if !defined(DART_PRECOMPILED_RUNTIME)
static void MallocFinalizer(void* isolate_callback_data, void* peer) {
  free(peer);
}
static Dart_Handle WrapMallocedKernelBuffer(uint8_t* kernel_buffer,
                                            intptr_t kernel_buffer_size) {
  Dart_Handle result = Dart_NewExternalTypedDataWithFinalizer(
      Dart_TypedData_kUint8, kernel_buffer, kernel_buffer_size, kernel_buffer,
      kernel_buffer_size, MallocFinalizer);
```

初始化 Dart 程序在运行时解析包时所需的状态

#### 23. Root Library

源码：[`runtime/bin/main_impl.cc#L1063`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1063) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1056-1074" {8}
  Dart_Handle result;

  Dart_EnterScope();

  // Kernel snapshots should have been handled before reaching this point.
  ASSERT(Options::gen_snapshot_kind() != kKernel);
  // Lookup the library of the root script.
  Dart_Handle root_lib = Dart_RootLibrary();

#if !defined(DART_PRECOMPILED_RUNTIME)
  if (Options::compile_all()) {
    result = Dart_CompileAll();
    CHECK_RESULT(result);
  }
#endif  // !defined(DART_PRECOMPILED_RUNTIME)

  if (Dart_IsNull(root_lib)) {
    ErrorExit(kErrorExitCode, "Unable to find root library for '%s'\n",
              script_name);
```

前面初始化 IG 完成之前退出了 Isolate，这里重新进入，并从 object_store()->root_library() 获取到 root library.

#### 24. main closure

源码：[`runtime/bin/main_impl.cc#L1080-L1081`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1080-L1081) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1073-1090" {8-9}
  ErrorExit(kErrorExitCode, "Unable to find root library for '%s'\n",
            script_name);
}

// Create a closure for the main entry point which is in the exported
// namespace of the root library or invoke a getter of the same name
// in the exported namespace and return the resulting closure.
Dart_Handle main_closure =
    Dart_GetField(root_lib, Dart_NewStringFromCString("main"));
CHECK_RESULT(main_closure);
if (!Dart_IsClosure(main_closure)) {
  ErrorExit(kErrorExitCode, "Unable to find 'main' in root library '%s'\n",
            script_name);
}

// Call _startIsolate in the isolate library to enable dispatching the
// initial startup message.
const intptr_t kNumIsolateArgs = 2;
```

找出 main field，然后转为 closure

#### 25. Start Main Isolate

源码：[`runtime/bin/main_impl.cc#L1095-L1099`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1095-L1099) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1091-1107" {5-9}
Dart_Handle isolate_args[kNumIsolateArgs];
isolate_args[0] = main_closure;                          // entryPoint
isolate_args[1] = dart_options->CreateRuntimeOptions();  // args

Dart_Handle isolate_lib =
    Dart_LookupLibrary(Dart_NewStringFromCString("dart:isolate"));
result =
    Dart_Invoke(isolate_lib, Dart_NewStringFromCString("_startMainIsolate"),
                kNumIsolateArgs, isolate_args);
CHECK_RESULT(result);

// Keep handling messages until the last active receive port is closed.
result = Dart_RunLoop();
// Generate an app snapshot after execution if specified.
if (Options::gen_snapshot_kind() == kAppJIT) {
  if (!Dart_IsCompilationError(result)) {
    Snapshot::GenerateAppJIT(Options::snapshot_filename());
```

查找 dart::isolate 库，并使用 Dart_Invoke 调用 _startMainIsolate，传入的参数中包含了 runtime_options 和 main_closure

### 事件循环、MessageHandlerTask 与线程池执行

#### 26. Run Loop

源码：[`runtime/bin/main_impl.cc#L1103`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/main_impl.cc#L1103) · `RunMainIsolate()`

```cpp title="runtime/bin/main_impl.cc:1099-1112" {5}
                kNumIsolateArgs, isolate_args);
CHECK_RESULT(result);

// Keep handling messages until the last active receive port is closed.
result = Dart_RunLoop();
// Generate an app snapshot after execution if specified.
if (Options::gen_snapshot_kind() == kAppJIT) {
  if (!Dart_IsCompilationError(result)) {
    Snapshot::GenerateAppJIT(Options::snapshot_filename());
  }
}
CHECK_RESULT(result);

WriteDepsFile();
```

用于运行 Dart 虚拟机事件循环的 API。它允许 Dart 代码在 Dart 虚拟机中执行，并处理异步事件，如定时器、I/O 操作、消息传递等。

#### 27. Exit I to RunLoop

源码：[`runtime/vm/dart_api_impl.cc#L2026`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L2026) · `Dart_RunLoop()`

```cpp title="runtime/vm/dart_api_impl.cc:2014-2035" {13}
DART_EXPORT Dart_Handle Dart_RunLoop() {
  Isolate* I;
  bool result;
  {
    Thread* T = Thread::Current();
    I = T->isolate();
    CHECK_API_SCOPE(T);
    CHECK_CALLBACK_STATE(T);
  }
  API_TIMELINE_BEGIN_END(Thread::Current());
  // The message handler run loop does not expect to have a current isolate
  // so we exit the isolate here and enter it again after the runloop is done.
  ::Dart_ExitIsolate();
  {
    Monitor monitor;
    MonitorLocker ml(&monitor);
    RunLoopData data;
    data.monitor = &monitor;
    data.done = false;
    result =
        I->message_handler()->Run(I->group()->thread_pool(), nullptr,
                                  RunLoopDone, reinterpret_cast<uword>(&data));
```

message handler 在运行循环之前不希望存在 current isolate 所以这里退出，循环运行完之后重新进入。

#### 28. Message Handler Run

源码：[`runtime/vm/dart_api_impl.cc#L2033-L2035`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_api_impl.cc#L2033-L2035) · `Dart_RunLoop()`

```cpp title="runtime/vm/dart_api_impl.cc:2029-2045" {5-7}
  MonitorLocker ml(&monitor);
  RunLoopData data;
  data.monitor = &monitor;
  data.done = false;
  result =
      I->message_handler()->Run(I->group()->thread_pool(), nullptr,
                                RunLoopDone, reinterpret_cast<uword>(&data));
  if (result) {
    while (!data.done) {
      ml.Wait();
    }
  }
}
::Dart_EnterIsolate(Api::CastIsolate(I));
if (!result) {
  Thread* T = Thread::Current();
  TransitionNativeToVM transition(T);
```

消息处理器的入口函数：调用线程池的 Run 方法，运行 MessageHandlerTask 任务。MessageHandlerTask 是一个消息处理器的任务类，负责具体的消息处理工作。

#### 29. MessageHandlerTask

源码：[`runtime/vm/message_handler.cc#L119`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/message_handler.cc#L119) · `MessageHandler::Run()`

```cpp title="runtime/vm/message_handler.cc:112-128" {8}
  ASSERT(pool_ == nullptr);
  ASSERT(!delete_me_);
  pool_ = pool;
  start_callback_ = start_callback;
  end_callback_ = end_callback;
  callback_data_ = data;
  task_running_ = true;
  bool result = pool_->Run<MessageHandlerTask>(this);
  if (!result) {
    pool_ = nullptr;
    start_callback_ = nullptr;
    end_callback_ = nullptr;
    callback_data_ = 0;
    task_running_ = false;
  }
  return result;
}
```

#### 30. Start Thread

源码：[`runtime/vm/thread_pool.cc#L94`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/thread_pool.cc#L94) · `ThreadPool::RunImpl()`

```cpp title="runtime/vm/thread_pool.cc:84-103" {11}
bool ThreadPool::RunImpl(std::unique_ptr<Task> task) {
  Worker* new_worker = nullptr;
  {
    MonitorLocker ml(&pool_monitor_);
    if (shutting_down_) {
      return false;
    }
    new_worker = ScheduleTaskLocked(&ml, std::move(task));
  }
  if (new_worker != nullptr) {
    new_worker->StartThread();
  }
  return true;
}

bool ThreadPool::CurrentThreadIsWorker() {
  auto worker =
      static_cast<Worker*>(OSThread::Current()->owning_thread_pool_worker_);
  return worker != nullptr && worker->pool_ == this;
}
```

#### 31. Dart Worker

源码：[`runtime/vm/thread_pool.cc#L296-L297`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/thread_pool.cc#L296-L297) · `ThreadPool::Worker::StartThread()`

```cpp title="runtime/vm/thread_pool.cc:295-307" {2-3}
void ThreadPool::Worker::StartThread() {
  int result = OSThread::Start("DartWorker", &Worker::Main,
                               reinterpret_cast<uword>(this));
  if (result != 0) {
    FATAL("Could not start worker thread: result = %d.", result);
  }
}

void ThreadPool::Worker::Main(uword args) {
  // Call the thread start hook here to notify the embedder that the
  // thread pool thread has started.
  Dart_ThreadStartCallback start_cb = Dart::thread_start_callback();
  if (start_cb != nullptr) {
```

在系统中启动了 DartWorker 为名字的 thread，对于 Linux 调用的是：os_thread_linux.cc 中的 ThreadStart。该线程中执行的函数是：Worker::Main。

#### 32. call Worker::Main

源码：[`runtime/vm/os_thread_linux.cc#L154`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/os_thread_linux.cc#L154) · `ThreadStart()`

```cpp title="runtime/vm/os_thread_linux.cc:147-164" {8}
  // Create new OSThread object and set as TLS for new thread.
  OSThread* thread = OSThread::CreateOSThread();
  if (thread != nullptr) {
    OSThread::SetCurrent(thread);
    thread->SetName(name);
    UnblockSIGPROF();
    // Call the supplied thread start function handing it its parameters.
    function(parameter);
  }

  return nullptr;
}

int OSThread::Start(const char* name,
                    ThreadStartFunction function,
                    uword parameter) {
  pthread_attr_t attr;
  int result = pthread_attr_init(&attr);
```

#### 33. Pool Worker Loop

源码：[`runtime/vm/thread_pool.cc#L330`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/thread_pool.cc#L330) · `ThreadPool::Worker::Main()`

```cpp title="runtime/vm/thread_pool.cc:323-340" {8}
#if defined(DEBUG)
  {
    MonitorLocker ml(&pool->pool_monitor_);
    ASSERT(pool->idle_workers_.ContainsForDebugging(worker));
  }
#endif

  pool->WorkerLoop(worker);

  worker->os_thread_ = nullptr;
  os_thread->owning_thread_pool_worker_ = nullptr;

  // Call the thread exit hook here to notify the embedder that the
  // thread pool thread is exiting.
  Dart_ThreadExitCallback exit_cb = Dart::thread_exit_callback();
  if (exit_cb != nullptr) {
    exit_cb();
  }
```

#### 34. task->Run()

源码：[`runtime/vm/thread_pool.cc#L158`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/thread_pool.cc#L158) · `ThreadPool::WorkerLoop()`

```cpp title="runtime/vm/thread_pool.cc:146-168" {13}
void ThreadPool::WorkerLoop(Worker* worker) {
  WorkerList dead_workers_to_join;

  while (true) {
    MonitorLocker ml(&pool_monitor_);

    if (!tasks_.IsEmpty()) {
      IdleToRunningLocked(worker);
      while (!tasks_.IsEmpty()) {
        std::unique_ptr<Task> task(tasks_.RemoveFirst());
        pending_tasks_--;
        MonitorLeaveScope mls(&ml);
        task->Run();
        ASSERT(Isolate::Current() == nullptr);
        task.reset();
      }
      RunningToIdleLocked(worker);
    }

    if (running_workers_.IsEmpty()) {
      ASSERT(tasks_.IsEmpty());
      OnEnterIdleLocked(&ml);
      if (!tasks_.IsEmpty()) {
```

#### 35. TaskCallback

源码：[`runtime/vm/message_handler.cc#L457`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/message_handler.cc#L457) · `MessageHandler::TaskCallback()`

```cpp title="runtime/vm/message_handler.cc:450-470" {8}
        ASSERT(Isolate::Current() == nullptr);
        start_callback_ = nullptr;
        ml.Enter();
      }

      // Handle any pending messages for this message handler.
      if (status != kShutdown) {
        status = HandleMessages(&ml, (status == kOK), true);
      }
    }

    // The isolate exits when it encounters an error or when it no
    // longer has live ports.
    if (status != kOK || !KeepAliveLocked()) {
#if !defined(PRODUCT)
      if (ShouldPauseOnExit(status)) {
        if (FLAG_trace_service_pause_events) {
          OS::PrintErr(
              "Isolate %s paused before exiting. "
              "Use the Observatory to release it.\n",
              name());
```

#### 36. DartEntry::InvokeFunction

源码：[`runtime/vm/dart_entry.cc#L718`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_entry.cc#L718) · `DartLibraryCalls::HandleMessage()`

```cpp title="runtime/vm/dart_entry.cc:711-727" {8}
  Array& args =
      Array::Handle(zone, isolate->isolate_object_store()->dart_args_2());
  ASSERT(!args.IsNull());
  args.SetAt(0, Integer::Handle(zone, Integer::New(port_id)));
  args.SetAt(1, message);
  DebuggerSetResumeIfStepping(isolate);
  const Object& handler =
      Object::Handle(zone, DartEntry::InvokeFunction(function, args));
  return handler.ptr();
}

ObjectPtr DartLibraryCalls::HandleFinalizerMessage(
    const FinalizerBase& finalizer) {
  if (FLAG_trace_finalizers) {
    THR_Print("Running finalizer %p callback on isolate %p\n",
              finalizer.ptr()->untag(), finalizer.isolate());
  }
```

#### 37. invokestub

源码：[`runtime/vm/dart_entry.cc#L125-L132`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart_entry.cc#L125-L132) · `DartEntry::InvokeFunction()`

```cpp title="runtime/vm/dart_entry.cc:118-144" {8-15}
#else
      static_cast<intptr_t>(function.CurrentCode()),
#endif
      static_cast<intptr_t>(arguments_descriptor.ptr()),
      static_cast<intptr_t>(arguments.ptr()),
      reinterpret_cast<intptr_t>(thread)));
#else  // USING_SIMULATOR
  return static_cast<ObjectPtr>((reinterpret_cast<invokestub>(stub))(
#if defined(DART_PRECOMPILED_RUNTIME)
      function.entry_point(),
#else
      static_cast<uword>(function.CurrentCode()),
#endif
      static_cast<uword>(arguments_descriptor.ptr()),
      static_cast<uword>(arguments.ptr()), thread));
#endif
}

#if defined(TESTING)
NO_SANITIZE_SAFE_STACK
ObjectPtr DartEntry::InvokeCode(const Code& code,
                                const Array& arguments_descriptor,
                                const Array& arguments,
                                Thread* thread) {
#if defined(DART_PRECOMPILER)
  if (FLAG_precompiled_mode) {
    FATAL("Should never invoke Dart code during AOT compilation");
```

重新回到 invokestub

## analyze_snapshot：AOT 快照反序列化与信息导出

> 函数路径：`main` → `RunAnalyzer` → `Dart::DartInit` → `Deserializer::Deserialize` → `FullSnapshotReader::ReadVMSnapshot` → `Dart::DartInit` → `RunAnalyzer` → `SnapshotAnalyzer::DumpSnapshotInformation` → `SnapshotAnalyzer::DumpInterestingObjects` → `SnapshotAnalyzer::DumpSnapshotInformation`

### 加载 ELF 符号与 VM Snapshot Setup

#### 1. RunAnalyzer

源码：[`runtime/bin/analyze_snapshot.cc#L261`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L261) · `main()`

```cpp title="runtime/bin/analyze_snapshot.cc:259-270" {3}
int main(int argc, char** argv) {
#ifdef SUPPORT_ANALYZE_SNAPSHOT
  return dart::bin::RunAnalyzer(argc, argv);
#else
  dart::Syslog::PrintErr("Unsupported platform.\n");
  dart::Syslog::PrintErr(
      "Requires SDK with following "
      "flags:\n\tTARGET_ARCH_IS_64_BIT\n\tDART_PRECOMPILED_RUNTIME\n\tDART_"
      "TARGET_OS_ANDROID || DART_TARGET_OS_LINUX");
  return dart::bin::kErrorExitCode;
#endif
}
```

analyze_snapshot 和 blutter 中第一部分 DartApp 和 DartLoader 部分非常相似，可以说 DartApp 就是其的增强版。

#### 2. Set VM Flags

源码：[`runtime/bin/analyze_snapshot.cc#L162`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L162) · `RunAnalyzer()`

```cpp title="runtime/bin/analyze_snapshot.cc:155-174" {8}
// TODO(#47924): Implement auto-parsing of flags from the snapshot file.
if (vm_options.count() == 0) {
  vm_options.AddArgument("--enable_mirrors=false");
  vm_options.AddArgument("--background_compilation");
  vm_options.AddArgument("--precompilation");
}

char* error = Dart_SetVMFlags(vm_options.count(), vm_options.arguments());
if (error != nullptr) {
  Syslog::PrintErr("Setting VM flags failed: %s\n", error);
  free(error);
  return kErrorExitCode;
}

const char* script_name = nullptr;
script_name = inputs.GetArgument(0);

// Dart_LoadELF will crash on nonexistent file non-gracefully
// even though it should return `nullptr`.
File* const file = File::Open(/*namespc=*/nullptr, script_name, File::kRead);
```

设置 vm flags，这些 flags 要么来自命令行指定的参数，要么是默认的，将在该函数中设置它们的值。

#### 3. Load ELF

源码：[`runtime/bin/analyze_snapshot.cc#L182-L185`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L182-L185) · `RunAnalyzer()`

```cpp title="runtime/bin/analyze_snapshot.cc:175-195" {8-11}
if (file == nullptr) {
  Syslog::PrintErr("Snapshot file does not exist\n");
  return kErrorExitCode;
}
file->Release();

const char* loader_error = nullptr;
Dart_LoadedElf* loaded_elf = Dart_LoadELF(
    script_name, 0, &loader_error, &vm_snapshot_data,
    &vm_snapshot_instructions, &vm_isolate_data, &vm_isolate_instructions);

if (loaded_elf == nullptr) {
  Syslog::PrintErr("Failure calling Dart_LoadELF:\n%s\n", loader_error);
  return kErrorExitCode;
}

// Begin initialization
Dart_InitializeParams init_params = {};
memset(&init_params, 0, sizeof(init_params));
init_params.version = DART_INITIALIZE_PARAMS_CURRENT_VERSION;
init_params.vm_snapshot_data = vm_snapshot_data;
```

加载了 ELF 文件到内存中，从中读取到了四个 dynamic_symbol 的符号地址。

#### 4. Initialize

源码：[`runtime/bin/analyze_snapshot.cc#L207`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L207) · `RunAnalyzer()`

```cpp title="runtime/bin/analyze_snapshot.cc:200-217" {8}
  init_params.file_write = DartUtils::WriteFile;
  init_params.file_close = DartUtils::CloseFile;
  init_params.entropy_source = DartUtils::EntropySource;
#if defined(DART_HOST_OS_FUCHSIA)
  init_params.vmex_resource = Platform::GetVMEXResource();
#endif

  error = Dart_Initialize(&init_params);
  if (error != nullptr) {
    Syslog::PrintErr("VM initialization failed: %s\n", error);
    free(error);
    return kErrorExitCode;
  }

  auto isolate_group_data = std::unique_ptr<IsolateGroupData>(
      new IsolateGroupData(nullptr, nullptr, nullptr, false));

  Dart_IsolateFlags isolate_flags;
```

#### 5. Snapshot Setup

源码：[`runtime/vm/dart.cc#L283`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L283) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:276-287" {8}
}
if (vm_isolate_ != nullptr) {
  return Utils::StrDup("VM initialization is in an inconsistent state.");
}

const Snapshot* snapshot = nullptr;
if (params->vm_snapshot_data != nullptr) {
  snapshot = Snapshot::SetupFromBuffer(params->vm_snapshot_data);
  if (snapshot == nullptr) {
    return Utils::StrDup("Invalid vm isolate snapshot seen");
  }
}
```

直接将 ELF 中的 vm_snapshot_data reinterpret_cast 为 Snapshot

`const Snapshot* snapshot = reinterpret_cast<const Snapshot*>(params->vm_snapshot_data);`

#### 6. Init VM Flags

源码：[`runtime/vm/dart.cc#L294-L295`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L294-L295) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:290-306" {5-6}
// during snapshot generation time also at runtime (this avoids the need
// for the embedder to pass the same flags used during snapshot generation
// also to the runtime).
if (snapshot != nullptr) {
  char* error =
      SnapshotHeaderReader::InitializeGlobalVMFlagsFromSnapshot(snapshot);
  if (error != nullptr) {
    return error;
  }
}

FrameLayout::Init();

set_thread_start_callback(params->thread_start);
set_thread_exit_callback(params->thread_exit);
SetFileCallbacks(params->file_open, params->file_read, params->file_write,
                 params->file_close);
```

从 snapshot 中读取 vm flags/feature

#### 7. IG and Heap

源码：[`runtime/vm/dart.cc#L379-L382`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L379-L382) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:372-392" {8-11}
// We make a fake [IsolateGroupSource] here, since the "vm-isolate" is not
// really an isolate itself - it acts more as a container for VM-global
// objects.
std::unique_ptr<IsolateGroupSource> source(new IsolateGroupSource(
    kVmIsolateName, kVmIsolateName, params->vm_snapshot_data,
    params->vm_snapshot_instructions, nullptr, -1, api_flags));
// ObjectStore should be created later, after null objects are initialized.
auto group = new IsolateGroup(std::move(source), /*embedder_data=*/nullptr,
                              /*object_store=*/nullptr, api_flags);
group->CreateHeap(/*is_vm_isolate=*/true,
                  /*is_service_or_kernel_isolate=*/false);
IsolateGroup::RegisterIsolateGroup(group);
vm_isolate_ =
    Isolate::InitIsolate(kVmIsolateName, group, api_flags, is_vm_isolate);
group->set_initial_spawn_successful();

// Verify assumptions about executing in the VM isolate.
ASSERT(vm_isolate_ == Isolate::Current());
ASSERT(vm_isolate_ == Thread::Current()->isolate());

Thread* T = Thread::Current();
```

创建了 IsolateGroup 和 Heap。

#### 8. Object::Init

源码：[`runtime/vm/dart.cc#L400`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L400) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:393-409" {8}
    ASSERT(T != nullptr);
    StackZone zone(T);
    HandleScope handle_scope(T);
    Object::InitNullAndBool(vm_isolate_->group());
    vm_isolate_->isolate_group_->set_object_store(new ObjectStore());
    vm_isolate_->isolate_object_store()->Init();
    vm_isolate_->finalizers_ = GrowableObjectArray::null();
    Object::Init(vm_isolate_->group());
    OffsetsTable::Init();
    ArgumentsDescriptor::Init();
    ICData::Init();
    if (params->vm_snapshot_data != nullptr) {
#if defined(SUPPORT_TIMELINE)
      TimelineBeginEndScope tbes(Timeline::GetVMStream(), "ReadVMSnapshot");
#endif
      ASSERT(snapshot != nullptr);
      vm_snapshot_kind_ = snapshot->kind();
```

这里初始化了非常多 Object，object store 初始化。

### Cluster 反序列化（Alloc / Fill / PostLoad）

#### 9. Read VM Snapshot

源码：[`runtime/vm/dart.cc#L431-L432`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L431-L432) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:424-442" {8-9}
#else
        StubCode::Init();
        Object::FinishInit(vm_isolate_->group());
#endif
      } else {
        return Utils::StrDup("Invalid vm isolate snapshot seen");
      }
      FullSnapshotReader reader(snapshot, params->vm_snapshot_instructions, T);
      const Error& error = Error::Handle(reader.ReadVMSnapshot());
      if (!error.IsNull()) {
        // Must copy before leaving the zone.
        return Utils::StrDup(error.ToErrorCString());
      }

      Object::FinishInit(vm_isolate_->group());
#if defined(SUPPORT_TIMELINE)
      if (tbes.enabled()) {
        tbes.SetNumArguments(2);
        tbes.FormatArgument(0, "snapshotSize", "%" Pd, snapshot->length());
```

读取 version&feature 对比是否与当前相同，然后设置了 IG SetupImagePage，其实就是一段内存区间，使用 Deserializer，反序列化 root。

#### 10. Instr Tables

源码：[`runtime/vm/app_snapshot.cc#L9422-L9423`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/app_snapshot.cc#L9422-L9423) · `Deserializer::Deserialize()`

```cpp title="runtime/vm/app_snapshot.cc:9415-9430" {8-9}
      // data resides in RO memory and is immovable and immortal making it
      // safe to use DataStart result outside of NoSafepointScope.
      NoSafepointScope no_safepoint;
      instruction_table_data = reinterpret_cast<uword>(
          OneByteString::DataStart(String::Handle(static_cast<StringPtr>(
              image_reader_->GetObjectAt(instruction_table_data_offset)))));
    }
    instructions_table_ = InstructionsTable::New(
        instructions_table_len, start_pc, end_pc, instruction_table_data);
  }
#else
  ASSERT(instructions_table_len == 0);
#endif  // defined(DART_PRECOMPILED_RUNTIME)

  bool primary;
  {
```

重建了 InstructionsTable.

#### 11. Read Alloc Cluster

源码：[`runtime/vm/app_snapshot.cc#L9458-L9459`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/app_snapshot.cc#L9458-L9459) · `Deserializer::Deserialize()`

```cpp title="runtime/vm/app_snapshot.cc:9451-9468" {8-9}
            " base objects, but deserializer provided %" Pd,
            num_base_objects_, next_ref_index_ - kFirstReference);
    }

    {
      TIMELINE_DURATION(thread(), Isolate, "ReadAlloc");
      for (intptr_t i = 0; i < num_clusters_; i++) {
        clusters_[i] = ReadCluster();
        clusters_[i]->ReadAlloc(this);
#if defined(DEBUG)
        intptr_t serializers_next_ref_index_ = Read<int32_t>();
        ASSERT_EQUAL(serializers_next_ref_index_, next_ref_index_);
#endif
      }
    }

    // We should have completely filled the ref array.
    ASSERT_EQUAL(next_ref_index_ - kFirstReference, num_objects_);
```

读取 Cluster 的类型创建各个反序列化类，然后申请对应数量 Instance 空间。

#### 12. Fill Cluster

源码：[`runtime/vm/app_snapshot.cc#L9473`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/app_snapshot.cc#L9473) · `Deserializer::Deserialize()`

```cpp title="runtime/vm/app_snapshot.cc:9470-9484" {4}
    {
      TIMELINE_DURATION(thread(), Isolate, "ReadFill");
      for (intptr_t i = 0; i < num_clusters_; i++) {
        clusters_[i]->ReadFill(this, primary);
#if defined(DEBUG)
        int32_t section_marker = Read<int32_t>();
        ASSERT(section_marker == kSectionMarker);
#endif
      }
    }

    roots->ReadRoots(this);

#if defined(DEBUG)
    int32_t section_marker = Read<int32_t>();
```

上面对每个 cluster 读取申请了空间，这里填充了内容。

Cluster 类型是丰富的：Library/Class/Function/Code/Type 等等，他们都是继承自 DeserializationCluster，实现了对应的填充方式，它们是序列化的逆操作。

#### 13. Cluster PostLoad

源码：[`runtime/vm/app_snapshot.cc#L9504`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/app_snapshot.cc#L9504) · `Deserializer::Deserialize()`

```cpp title="runtime/vm/app_snapshot.cc:9497-9514" {8}
    isolate_group->heap()->Verify("Deserializer::Deserialize");
  }
#endif

  {
    TIMELINE_DURATION(thread(), Isolate, "PostLoad");
    for (intptr_t i = 0; i < num_clusters_; i++) {
      clusters_[i]->PostLoad(this, refs, primary);
    }
  }

  if (isolate_group->snapshot_is_dontneed_safe()) {
    size_t clustered_length =
        reinterpret_cast<uword>(AddressOfCurrentPosition()) -
        reinterpret_cast<uword>(clustered_start);
    VirtualMemory::DontNeed(const_cast<void*>(clustered_start),
                            clustered_length);
  }
```

完成加载的后处理。

#### 14. Init BSS

源码：[`runtime/vm/app_snapshot.cc#L9904-L9906`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/app_snapshot.cc#L9904-L9906) · `FullSnapshotReader::ReadVMSnapshot()`

```cpp title="runtime/vm/app_snapshot.cc:9897-9916" {8-10}
  VMDeserializationRoots roots;
  deserializer.Deserialize(&roots);

#if defined(DART_PRECOMPILED_RUNTIME)
  // Initialize entries in the VM portion of the BSS segment.
  ASSERT(Snapshot::IncludesCode(kind_));
  Image image(instructions_image_);
  if (auto const bss = image.bss()) {
    BSS::Initialize(thread_, bss, /*vm=*/true);
  }
#endif  // defined(DART_PRECOMPILED_RUNTIME)

  return ApiError::null();
}

ApiErrorPtr FullSnapshotReader::ReadProgramSnapshot() {
  SnapshotHeaderReader header_reader(kind_, buffer_, size_);
  intptr_t offset = 0;
  char* error =
      header_reader.VerifyVersionAndFeatures(thread_->isolate_group(), &offset);
```

Initialize entries in the VM portion of the BSS segment.

#### 15. type test stubs

源码：[`runtime/vm/dart.cc#L438`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L438) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:431-448" {8}
      FullSnapshotReader reader(snapshot, params->vm_snapshot_instructions, T);
      const Error& error = Error::Handle(reader.ReadVMSnapshot());
      if (!error.IsNull()) {
        // Must copy before leaving the zone.
        return Utils::StrDup(error.ToErrorCString());
      }

      Object::FinishInit(vm_isolate_->group());
#if defined(SUPPORT_TIMELINE)
      if (tbes.enabled()) {
        tbes.SetNumArguments(2);
        tbes.FormatArgument(0, "snapshotSize", "%" Pd, snapshot->length());
        tbes.FormatArgument(
            1, "heapSize", "%" Pd,
            vm_isolate_group()->heap()->UsedInWords(Heap::kOld) * kWordSize);
      }
#endif  // !defined(PRODUCT)
      if (FLAG_trace_isolates) {
```

初始化类型测试存根，在 StubCode::LoadOnce() 之后调用。

#### 16. Init VM Constants

源码：[`runtime/vm/dart.cc#L472`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/dart.cc#L472) · `Dart::DartInit()`

```cpp title="runtime/vm/dart.cc:465-483" {8}
      StubCode::Init();
      Object::FinishInit(vm_isolate_->group());
      Symbols::Init(vm_isolate_->group());
#endif
    }
    // We need to initialize the constants here for the vm isolate thread due to
    // bootstrapping issues.
    T->InitVMConstants();
#if defined(TARGET_ARCH_IA32) || defined(TARGET_ARCH_X64)
    // Dart VM requires at least SSE2.
    if (!TargetCPUFeatures::sse2_supported()) {
      return Utils::StrDup("SSE2 is required.");
    }
#endif
    {
#if defined(SUPPORT_TIMELINE)
      TimelineBeginEndScope tbes(Timeline::GetVMStream(), "FinalizeVMIsolate");
#endif
      Object::FinalizeVMIsolate(vm_isolate_->group());
```

### 重建 Program Snapshot 与 Dump 对象元数据

#### 17. Create IG

源码：[`runtime/bin/analyze_snapshot.cc#L224-L227`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L224-L227) · `RunAnalyzer()`

```cpp title="runtime/bin/analyze_snapshot.cc:217-237" {8-11}
Dart_IsolateFlags isolate_flags;
Dart_IsolateFlagsInitialize(&isolate_flags);
// Null safety can be determined from the snapshot itself
isolate_flags.null_safety =
    Dart_DetectNullSafety(nullptr, nullptr, nullptr, vm_snapshot_data,
                          vm_snapshot_instructions, nullptr, -1);

Dart_CreateIsolateGroup(nullptr, nullptr, vm_isolate_data,
                        vm_isolate_instructions, &isolate_flags,
                        isolate_group_data.get(),
                        /*isolate_data=*/nullptr, &error);

if (error != nullptr) {
  Syslog::PrintErr("Dart_CreateIsolateGroup Error: %s\n", error);
  free(error);
  return kErrorExitCode;
}

dart::snapshot_analyzer::Dart_SnapshotAnalyzerInformation info = {
    vm_snapshot_data, vm_snapshot_instructions, vm_isolate_data,
    vm_isolate_instructions};
```

从 vm isolate data/instruction 创建 IG，和前面构造 snapshot IG 有点类似，这里使用：FullSnapshotReader::ReadProgramSnapshot

#### 18. Dump Info

源码：[`runtime/bin/analyze_snapshot.cc#L243`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/bin/analyze_snapshot.cc#L243) · `RunAnalyzer()`

```cpp title="runtime/bin/analyze_snapshot.cc:236-253" {8}
    vm_snapshot_data, vm_snapshot_instructions, vm_isolate_data,
    vm_isolate_instructions};

char* out = nullptr;
intptr_t out_len = 0;

Dart_EnterScope();
Dart_DumpSnapshotInformationAsJson(info, &out, &out_len);
WriteFile(out_path, out, out_len);

// Since ownership of the JSON buffer is ours, free before we exit.
free(out);

Dart_ExitScope();
Dart_ShutdownIsolate();
// Unload our DartELF to avoid leaks
Dart_UnloadELF(loaded_elf);
return 0;
```

前面已经将 ELF 中的四个 entries 加载完成，创建了 I/IG，然后 program spawn 到 vm 上了；这一部分相当于 DartApp 的初始化部分。

该函数将从快照中 dump 出众多信息。

#### 19. Dump Some Objs

源码：[`runtime/vm/analyze_snapshot_api_impl.cc#L380`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/analyze_snapshot_api_impl.cc#L380) · `SnapshotAnalyzer::DumpSnapshotInformation()`

```cpp title="runtime/vm/analyze_snapshot_api_impl.cc:373-389" {8}
                     info_.vm_isolate_instructions);
  js_.CloseObject();

  {
    // Debug builds assert that our thread has a lock before accessing
    // vm internal fields.
    SafepointReadRwLocker ml(thread_, thread_->isolate_group()->program_lock());
    DumpInterestingObjects();
    DumpMetadata();
  }

  // Close our empty object.
  js_.CloseObject();

  // Give ownership to caller.
  js_.Steal(buffer, buffer_length);
}
```

#### 20. Discover Objects

源码：[`runtime/vm/analyze_snapshot_api_impl.cc#L248-L252`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/analyze_snapshot_api_impl.cc#L248-L252) · `SnapshotAnalyzer::DumpInterestingObjects()`

```cpp title="runtime/vm/analyze_snapshot_api_impl.cc:241-263" {8-12}
FieldVisitor visitor(thread_->isolate_group());
std::function<void(ObjectPtr)> handle_object = [&](ObjectPtr value) {
  if (!value.IsHeapObject()) return;

  // Ensure we never handle an object more than once.
  if (heap_->GetObjectId(value) != 0) return;

  heap_->SetObjectId(value, kStartIndex + discovered_objects.size());
  discovered_objects.push_back(&Object::Handle(zone, value));

  // Ensure all references of this object are visited first.
  value->untag()->VisitPointers(&visitor);
};
visitor.init(&handle_object);

// BEGIN Visit all things we are interested in.

// - All constants reachable via object pool
object = thread_->isolate_group()->object_store()->global_object_pool();
handle_object(object.ptr());

// - All libraries
object = thread_->isolate_group()->object_store()->libraries();
```

循环遍历 object store 中所有 library，和 class_table 中所有 class，将他们全都添加到 discovered_objects。

#### 21. Dump Objects

源码：[`runtime/vm/analyze_snapshot_api_impl.cc#L285-L316`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/analyze_snapshot_api_impl.cc#L285-L316) · `SnapshotAnalyzer::DumpInterestingObjects()`

```cpp title="runtime/vm/analyze_snapshot_api_impl.cc:281-316" {5-36}
js_.OpenObject();
js_.PrintProperty("type", "NoValue");
js_.CloseObject();

for (size_t id = 0; id < discovered_objects.size(); ++id) {
  const auto* object = discovered_objects[id];
  js_.OpenObject();
  // TODO(balid): Remove this as it can be inferred from the array position.
  // Used for manual debugging at the moment.
  js_.PrintProperty64("id", id + kStartIndex);
  // Order matters here, Strings are a subtype of Instance, for example.
  if (object->IsNull()) {
    js_.PrintProperty("type", "Null");
  } else if (object->IsLibrary()) {
    DumpLibrary(Library::Cast(*object));
  } else if (object->IsObjectPool()) {
    DumpObjectPool(ObjectPool::Cast(*object));
  } else if (object->IsClass()) {
    DumpClass(Class::Cast(*object));
  } else if (object->IsFunction()) {
    DumpFunction(Function::Cast(*object));
  } else if (object->IsCode()) {
    DumpCode(Code::Cast(*object));
  } else if (object->IsField()) {
    DumpField(Field::Cast(*object));
  } else if (object->IsString()) {
    DumpString(String::Cast(*object));
  } else if (object->IsArray()) {
    js_.PrintProperty("type", "Array");
    const Array& array = Array::Handle(Array::RawCast(object->ptr()));
    DumpArray(array, "elements");
  } else if (object->IsType()) {
    DumpType(Type::Cast(*object));
  } else if (object->IsInstance()) {
    DumpInstance(*object);
  }
```

与 DartApp 不同，这里主要是提取了一些数据，没有尝试还原内容。

#### 22. Dump Metadata

源码：[`runtime/vm/analyze_snapshot_api_impl.cc#L381`](https://github.com/dart-lang/sdk/blob/7beebdd410282beccfd3a75ae13fd0d288b14a5e/runtime/vm/analyze_snapshot_api_impl.cc#L381) · `SnapshotAnalyzer::DumpSnapshotInformation()`

```cpp title="runtime/vm/analyze_snapshot_api_impl.cc:374-389" {8}
  js_.CloseObject();

  {
    // Debug builds assert that our thread has a lock before accessing
    // vm internal fields.
    SafepointReadRwLocker ml(thread_, thread_->isolate_group()->program_lock());
    DumpInterestingObjects();
    DumpMetadata();
  }

  // Close our empty object.
  js_.CloseObject();

  // Give ownership to caller.
  js_.Steal(buffer, buffer_length);
}
```

dump 快照中的结构体或数据的基本信息。
