---
title: "Frida Gum 基础设施：GLib 对象模型、API Resolver 与 Backtracer"
date: 2024-01-04
tags: ["Frida", "Reverse", "ARM64", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码精读笔记，记录 Frida 编译调试环境配置，并剖析 frida-gum 依赖的 GObject 类型实例化流程、GLib 测试框架宏机制、Android/ELF 符号解析器（ApiResolver）与 ARM64 堆栈回溯器（Backtracer）。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应版本为 [frida 16.1.10](https://github.com/frida/frida/tree/16.1.10)（[frida-gum `53bf303`](https://github.com/frida/frida-gum/tree/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f) / [frida-core `a593852`](https://github.com/frida/frida-core/tree/a5938525ee6c39dbed44f49592b1b2f9f59cbaca)）。

**阅读脉络**：[`g_object_new`](#g_object_newgobject-类型声明注册与实例化) → [`glib_testing_framework`](#glib_testing_frameworkgum-测试框架注册与运行) → [`gum_api_resolver`](#gum_api_resolver模块枚举与-elf-符号解析) → [`gum_test_backtracer`](#gum_test_backtracerarm64-堆栈回溯实现)

## 环境配置

使用 vscode + clangd + vala 来作为开发调试环境。

### dev

依旧需要先编译，得到 `compile_commands.json`，然后配合 clangd 插件和 vala 插件，vala 插件需要[vala lsp](https://github.com/vala-lang/vala-language-server) 中下载 deb 包。

frida 编译会自动从 `https://build.frida.re/` 中下载编译所需环境，该地址没有被墙，若网速不佳可设置代理。如果编译安卓还需手动下载 NDK，然后添加到环境中：`export ANDROID_NDK_ROOT=/path/to/android-ndk-r25c`。

执行 `make` 指令，就可以看到能编译的模块。如果需要符号，可以修改 `config.mk` 文件，去掉其中的 `--strip`，因为修改 `asan` 需要重新编译所有依赖模块。

vala 编译之前会生成 c 代码，保存在 `build/tmp_*` 内，编译后的成品在 `build/frida_*` 中。

### dbg

调试可以使用 `CodeLLDB`，参考仓库中的 `launch.json`：

```json title=".vscode/launch.json"
{
  // Use IntelliSense to learn about possible attributes.
  // Hover to view descriptions of existing attributes.
  // For more information, visit: https://go.microsoft.com/fwlink/?linkid=830387
  "version": "0.2.0",
  "configurations": [
    {
      "type": "lldb",
      "request": "launch",
      "name": "frida-server",
      "program": "${workspaceFolder}/build/frida-linux-x86_64/bin/frida-server",
      "args": [],
      "cwd": "${workspaceFolder}"
    },
    {
      "type": "lldb",
      "request": "launch",
      "name": "frida-server",
      "program": "${workspaceFolder}/build/tmp-linux-x86_64/frida-gum/tests/gum-tests",
      "args": [],
      "cwd": "${workspaceFolder}"
    }
  ]
}
```

vala 调试时会存在很多 c 代码路径不匹配的问题，可以依靠 断点+f5 搭配进入想看的代码，否则 f10/f11 很容易进入汇编；也可以直接在 Visual Studio 中调试，在 vs 中编译无需特殊配置，打开 `frida.sln` 直接编译调试即可。

## 简介

code tours 主要包含下面几部分，首先是 frida-gum：
1. interceptor：inlinehook 的实现
2. stalker：dynamic binary instrumentation 的实现
3. memory monitor：内存监控的实现
4. gumjs v8 binding：gumjs v8 与 interceptor 绑定的实现
5. api resolver：gum 内部关于符号解析的实现
6. backtracer：堆栈回溯的实现

然后是 frida-core 中的几部分，比较简略：
1. frida-server
2. frida-gadget
3. frida-agent

## g_object_new：GObject 类型声明、注册与实例化

> 函数路径：`gum_interceptor_obtain` → `gum_interceptor_class_init` → `gum_interceptor_init`

### 类型声明、定义宏展开与 g_object_new 流程

#### 1. declare_final_interceptor

源码：[`frida-gum/gum/guminterceptor.h#L16-L18`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.h#L16-L18)

```c title="frida-gum/gum/guminterceptor.h:9-30" {8-10}
#define __GUM_INTERCEPTOR_H__

#include <gum/gumdefs.h>
#include <gum/guminvocationlistener.h>

G_BEGIN_DECLS

#define GUM_TYPE_INTERCEPTOR (gum_interceptor_get_type ())
GUM_DECLARE_FINAL_TYPE (GumInterceptor, gum_interceptor, GUM, INTERCEPTOR,
                        GObject)

typedef GArray GumInvocationStack;
typedef guint GumInvocationState;

typedef enum
{
  GUM_ATTACH_OK               =  0,
  GUM_ATTACH_WRONG_SIGNATURE  = -1,
  GUM_ATTACH_ALREADY_ATTACHED = -2,
  GUM_ATTACH_POLICY_VIOLATION = -3,
  GUM_ATTACH_WRONG_TYPE       = -4,
} GumAttachReturn;
```

`GUM_DECLARE_FINAL_TYPE` 即 `G_DECLARE_FINAL_TYPE`，用于声明一个无子类的 `final` 类。

```c
GType gum_interceptor_get_type (void);                                                           
G_GNUC_BEGIN_IGNORE_DEPRECATIONS                                                                  
typedef struct _GumInterceptor GumInterceptor;                                                    
typedef struct { GObjectClass parent_class; } GumInterceptorClass;                               
                                                                                      
_GLIB_DEFINE_AUTOPTR_CHAINUP (GumInterceptor, GObject)                                           
G_DEFINE_AUTOPTR_CLEANUP_FUNC (GumInterceptorClass, g_type_class_unref)                           
                                                                                      
G_GNUC_UNUSED static inline GumInterceptor * GUM_INTERCEPTOR (gpointer ptr) {                       
  return G_TYPE_CHECK_INSTANCE_CAST (ptr, gum_interceptor_get_type (), GumInterceptor); }         
G_GNUC_UNUSED static inline gboolean GUM_IS_INTERCEPTOR (gpointer ptr) {
  return G_TYPE_CHECK_INSTANCE_TYPE (ptr, gum_interceptor_get_type ()); }                        
G_GNUC_END_IGNORE_DEPRECATIONS
```

#### 2. define_interceptor

源码：[`frida-gum/gum/guminterceptor.c#L240-L242`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L240-L242)

```c title="frida-gum/gum/guminterceptor.c:233-251" {8-10}
    gpointer address);
static gboolean gum_interceptor_has (GumInterceptor * self,
    gpointer function_address);

static gpointer gum_page_address_from_pointer (gpointer ptr);
static gint gum_page_address_compare (gconstpointer a, gconstpointer b);

#ifndef GUM_DIET
G_DEFINE_TYPE (GumInterceptor, gum_interceptor, G_TYPE_OBJECT)
#endif

static GMutex _gum_interceptor_lock;
static GumInterceptor * _the_interceptor = NULL;

static GumSpinlock gum_interceptor_thread_context_lock = GUM_SPINLOCK_INIT;
static GHashTable * gum_interceptor_thread_contexts;
static GPrivate gum_interceptor_context_private =
    G_PRIVATE_INIT ((GDestroyNotify) release_interceptor_thread_context);
static GumTlsKey gum_interceptor_guard_key;
```

在 [第 1 步](#1-declare_final_interceptor) 中声明了拦截器，这里要定义，还是使用 `GObject` 中默认的定义方式。

这其中有三个比较重要：
1. `gum_interceptor_class_init`：如果类是首次调用，那首先调用该函数初始化
2. `gum_interceptor_init`：初始化类的对象是调用
3. `g_type_register_static_simple`：将用户自己定义的类型注册到系统中

```c
static void     gum_interceptor_init       (GumInterceptor      *self);   // user define
static void     gum_interceptor_class_init (GumInterceptorClass *klass);  // user define
static gpointer gum_interceptor_parent_class = NULL;
static gint     GumInterceptor_private_offset;
static void     gum_interceptor_class_intern_init (gpointer klass)
{
  gum_interceptor_parent_class = g_type_class_peek_parent (klass);
  if (GumInterceptor_private_offset != 0)
    g_type_class_adjust_private_offset (klass, &GumInterceptor_private_offset);
  gum_interceptor_class_init ((GumInterceptorClass*) klass);
}
static inline gpointer gum_interceptor_get_instance_private (GumInterceptor *self)
{
  return (G_STRUCT_MEMBER_P (self, GumInterceptor_private_offset));
}

GType
gum_interceptor_get_type (void)
{
  static gsize static_g_define_type_id = 0;
  if (g_once_init_enter (&static_g_define_type_id))
    {
      GType g_define_type_id =
        g_type_register_static_simple (GTK_TYPE_WIDGET,
                                       g_intern_static_string ("GumInterceptor"),
                                       sizeof (GumInterceptorClass),
                                       (GClassInitFunc) gum_interceptor_class_intern_init,
                                       sizeof (GumInterceptor),
                                       (GInstanceInitFunc) gum_interceptor_init,
                                       0);
      {
        GumInterceptor_private_offset =
          g_type_add_instance_private (g_define_type_id, sizeof (GumInterceptorPrivate));
      }
      {  // interface
        const GInterfaceInfo g_implement_interface_info = {
          (GInterfaceInitFunc) gum_interceptor_gizmo_init
        };
        g_type_add_interface_static (g_define_type_id, TYPE_GIZMO, &g_implement_interface_info);
      }
      g_once_init_leave (&static_g_define_type_id, g_define_type_id);
    }
  return static_g_define_type_id;
}
```

#### 3. g_object_new

源码：[`frida-gum/gum/guminterceptor.c#L377`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L377) · `gum_interceptor_obtain()`

```c title="frida-gum/gum/guminterceptor.c:370-387" {8}
#ifndef GUM_DIET
  if (_the_interceptor != NULL)
  {
    interceptor = GUM_INTERCEPTOR (g_object_ref (_the_interceptor));
  }
  else
  {
    _the_interceptor = g_object_new (GUM_TYPE_INTERCEPTOR, NULL);
    g_object_weak_ref (G_OBJECT (_the_interceptor),
        the_interceptor_weak_notify, NULL);

    interceptor = _the_interceptor;
  }
#else
  if (_the_interceptor != NULL)
  {
    interceptor = gum_object_ref (_the_interceptor);
  }
```

其包含两个参数：第一个是 `object_type` 使用：`gum_interceptor_get_type()` 获得的，第二个参数是属性，这里是 `NULL`。

`g_object_new` 是如何生成对象呢？大致流程为：`*_class_init -> *_interface_init -> *_init -> *_constructed`，详细如下：
1. `g_object_new` 只能用来生成 `g_object` 所以先检查第一个参数是否是 `g_object` 的子类；
2. 然后根据是否存在属性调用不同的函数：`g_object_newv` 和 `g_object_newvlist`，前者用于无属性，后者有。
3. `g_object_newv` 会调用 `g_type_class_peek_static(object_type)` 来取得 `object_type` 的 `class`；
4. 如果 `class` 没有初始化, 那么会调用 `type_class_init_Wm` 来初始化 `class`，如果在注册类型的时候指定了 `class_init`, 会被调用；
5. 由于传递给 `g_object_newv` 的 `parameters` 为空, 所以会直接调用 `gobjectclass` 的构造器来构造对象，一般是 `g_object_constructor`；
6. `g_object_constructor` 会调用 `g_type_create_instance` 来创建对象实例（分配内存），这里类似虚函数；
7. `g_type_create_instance` 会调依次调用祖先对象的初始化函数，调用完成后再调用自己对象的初始化函数，在这里就是 `gum_interceptor_init`.

参考：[gobject 中 g_object_new 流程简介](https://blog.csdn.net/hpu11/article/details/62238289)

### GumInterceptor 类与实例初始化

#### 4. gum_interceptor_class_init

源码：[`frida-gum/gum/guminterceptor.c#L258`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L258) · `gum_interceptor_class_init()`

```c title="frida-gum/gum/guminterceptor.c:257-264" {2}
static void
gum_interceptor_class_init (GumInterceptorClass * klass)
{
  GObjectClass * object_class = G_OBJECT_CLASS (klass);

  object_class->dispose = gum_interceptor_dispose;
  object_class->finalize = gum_interceptor_finalize;
}
```

如果类尚未初始化，那就要首先调用该初始化函数。

#### 5. gum_interceptor_init

源码：[`frida-gum/gum/guminterceptor.c#L287`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L287) · `gum_interceptor_init()`

```c title="frida-gum/gum/guminterceptor.c:286-292" {2}
static void
gum_interceptor_init (GumInterceptor * self)
{
  g_rec_mutex_init (&self->mutex);

  self->function_by_address = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_function_context_destroy);
```

每次生成对象都会调用。

#### 6. function_by_address

源码：[`frida-gum/gum/guminterceptor.c#L291-L292`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L291-L292) · `gum_interceptor_init()`

```c title="frida-gum/gum/guminterceptor.c:287-294" {5-6}
gum_interceptor_init (GumInterceptor * self)
{
  g_rec_mutex_init (&self->mutex);

  self->function_by_address = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_function_context_destroy);

  gum_code_allocator_init (&self->allocator, GUM_INTERCEPTOR_CODE_SLICE_SIZE);
```

被 hook 的函数地址与该函数上下文构成的表

#### 7. init_code_allocator

源码：[`frida-gum/gum/guminterceptor.c#L294`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L294) · `gum_interceptor_init()`

```c title="frida-gum/gum/guminterceptor.c:292-297" {3}
      (GDestroyNotify) gum_function_context_destroy);

  gum_code_allocator_init (&self->allocator, GUM_INTERCEPTOR_CODE_SLICE_SIZE);

  gum_interceptor_transaction_init (&self->current_transaction, self);
}
```

初始化代码调度器

#### 8. init_interceptor_transaction

源码：[`frida-gum/gum/guminterceptor.c#L296`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L296) · `gum_interceptor_init()`

```c title="frida-gum/gum/guminterceptor.c:294-306" {3}
  gum_code_allocator_init (&self->allocator, GUM_INTERCEPTOR_CODE_SLICE_SIZE);

  gum_interceptor_transaction_init (&self->current_transaction, self);
}

static void
gum_interceptor_do_dispose (GumInterceptor * self)
{
  GUM_INTERCEPTOR_LOCK (self);
  gum_interceptor_transaction_begin (&self->current_transaction);
  self->current_transaction.is_dirty = TRUE;

  g_hash_table_remove_all (self->function_by_address);
```

初始化拦截器交易

## glib_testing_framework：Gum 测试框架注册与运行

### g_test_init、TESTLIST 宏展开与用例执行

#### 1. g_test_init

源码：[`frida-gum/tests/gumtest.c#L125`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L125) · `main()`

```c title="frida-gum/tests/gumtest.c:118-135" {8}
# ifdef HAVE_GUMJS
  gio_init ();
# endif
#endif
#ifdef HAVE_GIOOPENSSL
  g_io_module_openssl_register ();
#endif
  g_test_init (&argc, &argv, NULL);
  gum_init ();

  _test_util_init ();
  lowlevel_helpers_init ();

#ifdef HAVE_ASAN
  {
    const gchar * asan_options;

    asan_options = g_getenv ("ASAN_OPTIONS");
```

初始化 GLib 测试框架。
可以参考：
1. [GLib Testing Framework](https://docs.gtk.org/glib/testing.html)
2. [使用Glib中测试框架对C代码进行单元测试](https://blog.csdn.net/witton/article/details/130293496)

#### 2. TESTLIST_REGISTER

源码：[`frida-gum/tests/gumtest.c#L199`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L199) · `main()`

```c title="frida-gum/tests/gumtest.c:192-210" {8}
    TESTLIST_REGISTER (armrelocator);
  TESTLIST_REGISTER (thumbwriter);
  if (cs_support (CS_ARCH_ARM))
    TESTLIST_REGISTER (thumbrelocator);
  TESTLIST_REGISTER (arm64writer);
  if (cs_support (CS_ARCH_ARM64))
    TESTLIST_REGISTER (arm64relocator);
  TESTLIST_REGISTER (interceptor);
#ifdef HAVE_DARWIN
  TESTLIST_REGISTER (interceptor_darwin);
#endif
#ifdef HAVE_ANDROID
  TESTLIST_REGISTER (interceptor_android);
#endif
#ifdef HAVE_ARM
  TESTLIST_REGISTER (interceptor_arm);
#endif
#ifdef HAVE_ARM64
  TESTLIST_REGISTER (interceptor_arm64);
```

interceptor 测试集注册，所有的测试示例，都会在这里被注册到 `vtable`。实际上调用的是：`test_interceptor_add_tests()`

```c
do {
  extern void test_interceptor_add_tests(gpointer fixture_data);
  test_interceptor_add_tests(((void *)0));
} while (0)
```

#### 3. TESTLIST

源码：[`frida-gum/tests/core/interceptor.c#L10`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor.c#L10)

```c title="frida-gum/tests/core/interceptor.c:3-12" {8}
 * Copyright (C) 2008 Christian Berentsen <jc.berentsen@gmail.com>
 *
 * Licence: wxWindows Library Licence, Version 3.1
 */

#include "interceptor-fixture.c"

TESTLIST_BEGIN (interceptor)
  TESTENTRY (cpu_register_clobber)
  TESTENTRY (cpu_flag_clobber)
```

这个宏实际上是：`test_interceptor_add_tests`，所以 [第 1 步](#1-g_test_init) 直接调用这里。

#### 4. TESTENTRY

源码：[`frida-gum/tests/core/interceptor.c#L11`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor.c#L11)

```c title="frida-gum/tests/core/interceptor.c:10-21" {2}
TESTLIST_BEGIN (interceptor)
  TESTENTRY (cpu_register_clobber)
  TESTENTRY (cpu_flag_clobber)

  TESTENTRY (i_can_has_attachability)
#ifdef HAVE_I386
  TESTENTRY (already_attached)
  TESTENTRY (relative_proxy_function)
  TESTENTRY (absolute_indirect_proxy_function)
  TESTENTRY (two_indirects_to_function)
  TESTENTRY (relocation_of_early_call)
# if GLIB_SIZEOF_VOID_P == 8
```

每个测试单元，都是这样一个 `TESTENTRY` 宏，其原型是 `g_test_add` 这个 `GLib` 中的宏，它们最终调用的都是 `g_test_add_vatble(/* */)`，其作用是注册这个测试单元，对应 `g_test_run` 来运行。

`g_test_add_vtable` 中包含了六个参数，这里要按需转为 `add_vtable`，例如当前例子中对应参数为：
1. `path`：当前测试单元路径
2. `sizeof(TestInterceptorFixture)`：测试参数或数据的大小
3. `fixture_data`：测试参数或数据
4. `test_interceptor_fixture_setup`：测试前的准备函数，这里对应 `interceptor` 初始化函数。
5. `test_interceptor_cpu_register_clobber`：单元测试函数
6. `test_interceptor_fixture_teardown`：后处理函数

```c
// Expands to
do {
  gchar *path;
  extern void test_interceptor_cpu_register_clobber(
      TestInterceptorFixture * fixture, gconstpointer data);
  path = g_strconcat("/"
                     "Core/Interceptor",
                     group, "cpu_register_clobber", ((void *)0));
  do {
    void (*add_vtable)(const char *, gsize, gconstpointer,
                       void (*)(TestInterceptorFixture *, gconstpointer),
                       void (*)(TestInterceptorFixture *, gconstpointer),
                       void (*)(TestInterceptorFixture *, gconstpointer)) =
        (void (*)(const gchar *, gsize, gconstpointer,
                  void (*)(TestInterceptorFixture *, gconstpointer),
                  void (*)(TestInterceptorFixture *, gconstpointer),
                  void (*)(TestInterceptorFixture *,
                           gconstpointer)))g_test_add_vtable;
    add_vtable(path, sizeof(TestInterceptorFixture), fixture_data,
               test_interceptor_fixture_setup,
               test_interceptor_cpu_register_clobber,
               test_interceptor_fixture_teardown);
  } while (0);
  g_free(path);
} while (0);
```

#### 5. g_test_run

源码：[`frida-gum/tests/gumtest.c#L305-L312`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L305-L312) · `main()`

```c title="frida-gum/tests/gumtest.c:298-322" {8-15}
#ifdef _MSC_VER
#pragma warning (pop)
#endif

  num_tests = get_number_of_tests_in_suite (g_test_get_root ());

  timer = g_timer_new ();
  result = g_test_run ();
  t = g_timer_elapsed (timer, NULL);
  g_timer_destroy (timer);

  g_print ("\nRan %d tests in %.2f seconds\n", num_tests, t);

#if DEBUG_HEAP_LEAKS || defined (HAVE_ASAN)
  {
    GMainContext * context;

    context = g_main_context_get_thread_default ();
    while (g_main_context_pending (context))
      g_main_context_iteration (context, FALSE);
  }

  gum_shutdown ();
# ifdef HAVE_GUMJS
  gio_shutdown ();
```

测试单元至此已经全都注册了，统计测试单元的数量，设置计时器，然后执行测试单元，执行完成后销毁计时器，打印统计信息。

## gum_api_resolver：模块枚举与 ELF 符号解析

> 函数路径：`TESTCASE` → `gum_module_api_resolver_new` → `gum_module_api_resolver_init` → `gum_module_map_new` → `gum_module_map_update` → `gum_process_enumerate_modules` → `gum_do_enumerate_modules` → `gum_android_enumerate_modules` → `gum_enumerate_soinfo` → `gum_emit_module_if_not_cloaked` → … → `gum_elf_module_enumerate_dynamic_symbols` → `gum_module_api_resolver_enumerate_matches`

### 创建 Resolver 与枚举进程模块

#### 1. query

源码：[`frida-gum/tests/core/apiresolver.c#L62`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/apiresolver.c#L62) · `TESTCASE()`

```c title="frida-gum/tests/core/apiresolver.c:55-66" {8}
TESTCASE (module_exports_can_be_resolved_case_insensitively)
{
  TestForEachContext ctx;
  GError * error = NULL;
#ifdef HAVE_WINDOWS
  const gchar * query = "exports:*!_OpEn*/i";
#else
  const gchar * query = "exports:*!OpEn*/i";
#endif

  fixture->resolver = gum_api_resolver_make ("module");
  g_assert_nonnull (fixture->resolver);
```

匹配规则

#### 2. make resolver

源码：[`frida-gum/tests/core/apiresolver.c#L65`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/apiresolver.c#L65) · `TESTCASE()`

```c title="frida-gum/tests/core/apiresolver.c:62-74" {4}
  const gchar * query = "exports:*!OpEn*/i";
#endif

  fixture->resolver = gum_api_resolver_make ("module");
  g_assert_nonnull (fixture->resolver);

  ctx.number_of_calls = 0;
  ctx.value_to_return = TRUE;
  gum_api_resolver_enumerate_matches (fixture->resolver, query, match_found_cb,
      &ctx, &error);
  g_assert_no_error (error);
  g_assert_cmpuint (ctx.number_of_calls, >, 1);
}
```

Resolves exported and imported functions of shared libraries currently loaded.

#### 3. g_object_new resolver

源码：[`frida-gum/gum/gummoduleapiresolver.c#L162`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L162) · `gum_module_api_resolver_new()`

```c title="frida-gum/gum/gummoduleapiresolver.c:159-172" {4}
GumApiResolver *
gum_module_api_resolver_new (void)
{
  return g_object_new (GUM_TYPE_MODULE_API_RESOLVER, NULL);
}

static void
gum_module_api_resolver_enumerate_matches (GumApiResolver * resolver,
                                           const gchar * query,
                                           GumFoundApiFunc func,
                                           gpointer user_data,
                                           GError ** error)
{
  GumModuleApiResolver * self = GUM_MODULE_API_RESOLVER (resolver);
```

创建 gum_module_api_resolver，参考 [`g_object_new`](#g_object_newgobject-类型声明注册与实例化)，创建过程会调用：gum_module_api_resolver_class_init, gum_module_api_resolver_iface_init, gum_module_api_resolver_init 等

#### 4. all modules

源码：[`frida-gum/gum/gummoduleapiresolver.c#L116`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L116) · `gum_module_api_resolver_init()`

```c title="frida-gum/gum/gummoduleapiresolver.c:106-126" {11}
static void
gum_module_api_resolver_init (GumModuleApiResolver * self)
{
  GArray * entries;
  guint i;

  self->query_pattern =
      g_regex_new ("(imports|exports|sections):(.+)!([^\\n\\r\\/]+)(\\/i)?",
          0, 0, NULL);

  self->all_modules = gum_module_map_new ();
  self->module_by_name = g_hash_table_new_full (g_str_hash, g_str_equal, g_free,
      (GDestroyNotify) gum_module_metadata_unref);
  entries = gum_module_map_get_values (self->all_modules);
  for (i = 0; i != entries->len; i++)
  {
    GumModuleDetails * d = &g_array_index (entries, GumModuleDetails, i);
    GumModuleMetadata * module;

    module = g_slice_new (GumModuleMetadata);
    module->ref_count = 2;
```

#### 5. update module map

源码：[`frida-gum/gum/gummodulemap.c#L86`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummodulemap.c#L86) · `gum_module_map_new()`

```c title="frida-gum/gum/gummodulemap.c:79-96" {8}
GumModuleMap *
gum_module_map_new (void)
{
  GumModuleMap * map;

  map = g_object_new (GUM_TYPE_MODULE_MAP, NULL);

  gum_module_map_update (map);

  return map;
}

GumModuleMap *
gum_module_map_new_filtered (GumModuleMapFilterFunc func,
                             gpointer data,
                             GDestroyNotify data_destroy)
{
  GumModuleMap * map;
```

#### 6. proc enum modules

源码：[`frida-gum/gum/gummodulemap.c#L123`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummodulemap.c#L123) · `gum_module_map_update()`

```c title="frida-gum/gum/gummodulemap.c:119-136" {5}
void
gum_module_map_update (GumModuleMap * self)
{
  gum_module_map_clear (self);
  gum_process_enumerate_modules (gum_add_module, self);
  g_array_sort (self->modules, (GCompareFunc) gum_module_details_compare_base);
}

GArray *
gum_module_map_get_values (GumModuleMap * self)
{
  return self->modules;
}

static void
gum_module_map_clear (GumModuleMap * self)
{
  guint i;
```

传入参数 gum_add_module 其会添加 GumModuleDetails 到 map 中

#### 7. _proc enum modules

源码：[`frida-gum/gum/gumprocess.c#L248`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L248) · `gum_process_enumerate_modules()`

```c title="frida-gum/gum/gumprocess.c:240-258" {9}
void
gum_process_enumerate_modules (GumFoundModuleFunc func,
                               gpointer user_data)
{
  GumEmitModulesContext ctx;

  ctx.func = func;
  ctx.user_data = user_data;
  _gum_process_enumerate_modules (gum_emit_module_if_not_cloaked, &ctx);
}

static gboolean
gum_emit_module_if_not_cloaked (const GumModuleDetails * details,
                                gpointer user_data)
{
  GumEmitModulesContext * ctx = user_data;

  if (gum_cloak_has_range_containing (details->range->base_address))
    return TRUE;
```

func gum_emit_module_if_not_cloaked 会调用 add module 添加到 map 中

#### 8. do enum modules

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1066`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1066) · `gum_do_enumerate_modules()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1065-1074" {2}
static void
gum_do_enumerate_modules (const gchar * libc_name,
                          GumFoundModuleFunc func,
                          gpointer user_data)
{
  const GumProgramModules * pm;
  static gsize iterate_phdr_value = 0;
  GumDlIteratePhdrImpl iterate_phdr;

  pm = gum_query_program_modules ();
```

func 是 gum_emit_module_if_not_cloaked

#### 9. query prog module

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1074`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1074) · `gum_do_enumerate_modules()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1070-1077" {5}
const GumProgramModules * pm;
static gsize iterate_phdr_value = 0;
GumDlIteratePhdrImpl iterate_phdr;

pm = gum_query_program_modules ();

if (pm->rtld == GUM_PROGRAM_RTLD_NONE)
{
```

通过查询和解析进程的内存映射信息，来找出运行进程的主程序模块、动态链接器及 vDSO 的信息

#### 10. rtld none

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1076-L1085`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1076-L1085) · `gum_do_enumerate_modules()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1074-1091" {3-12}
  pm = gum_query_program_modules ();

  if (pm->rtld == GUM_PROGRAM_RTLD_NONE)
  {
    if (!func (&pm->program, user_data))
      return;

    if (pm->vdso.range->base_address != 0)
      func (&pm->vdso, user_data);

    return;
  }

#if defined (HAVE_ANDROID) && !defined (GUM_DIET)
  if (gum_android_get_linker_flavor () == GUM_ANDROID_LINKER_NATIVE)
  {
    gum_android_enumerate_modules (func, user_data);
    return;
```

如果程序运行时的动态链接器（rtld）为 GUM_PROGRAM_RTLD_NONE，表示这是一个静态链接的程序，并且没有动态链接库，那么只对程序模块和 vDSO 执行 func 函数，然后直接返回。

### Android Linker solist 遍历

#### 11. android enum modules

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1090`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1090) · `gum_do_enumerate_modules()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1087-1099" {4}
#if defined (HAVE_ANDROID) && !defined (GUM_DIET)
  if (gum_android_get_linker_flavor () == GUM_ANDROID_LINKER_NATIVE)
  {
    gum_android_enumerate_modules (func, user_data);
    return;
  }
#endif

  if (g_once_init_enter (&iterate_phdr_value))
  {
    GumAddress impl;

    impl = gum_module_find_export_by_name (libc_name, "dl_iterate_phdr");
```

如果定义了 ARM 宏但是 cpu 信息是 x86，那就赋值为模拟器 linker，其他情况下使用原生 linker，调安卓特有枚举模块方法

如果上面的条件不满足，就是走到下面的逻辑，用 linux 下的通用方法：
程序会查找 libc 库中名为 dl_iterate_phdr 的导出函数。这个函数可以用来枚举程序使用的所有动态链接库。获取到 dl_iterate_phdr 以后，使用这个函数来枚举模块。
如果 dl_iterate_phdr 没有找到，那么就调用 gum_linux_enumerate_modules_using_proc_maps 来枚举模块。这个函数通过解析 /proc/self/maps 文件来获取模块的信息。

#### 12. enumerate_soinfo

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1027`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1027) · `gum_android_enumerate_modules()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1018-1037" {10}
void
gum_android_enumerate_modules (GumFoundModuleFunc func,
                               gpointer user_data)
{
  GumEnumerateModulesContext ctx;

  ctx.func = func;
  ctx.user_data = user_data;

  gum_enumerate_soinfo ((GumFoundSoinfoFunc) gum_emit_module_from_soinfo, &ctx);
}

static gboolean
gum_emit_module_from_soinfo (const GumSoinfoDetails * details,
                             GumEnumerateModulesContext * ctx)
{
  gchar * name;
  GumModuleDetails module;
  GumMemoryRange range;
  gboolean carry_on;
```

gum_emit_module_from_soinfo 的作用是将 soinfodetails 转为 moduledetails 然后调用 gum_emit_module_if_not_cloaked 添加到 map 中

#### 13. get linker api

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1074`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1074) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1064-1079" {11}
static void
gum_enumerate_soinfo (GumFoundSoinfoFunc func,
                      gpointer user_data)
{
  GumLinkerApi * api;
  GumSoinfo * somain, * sovdso, * solinker, * si, * next;
  GHashTable * ranges;
  GumSoinfoDetails details;
  gboolean carry_on;

  api = gum_linker_api_get ();

  pthread_mutex_lock (api->dl_mutex);

  somain = api->solist_get_somain ();
  sovdso = NULL;
```

会根据 api 版本差异获取 linker api

#### 14. add so main

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1078-L1085`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1078-L1085) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1074-1089" {5-12}
api = gum_linker_api_get ();

pthread_mutex_lock (api->dl_mutex);

somain = api->solist_get_somain ();
sovdso = NULL;
solinker = NULL;

ranges = NULL;

gum_init_soinfo_details (&details, somain, api, &ranges);
carry_on = func (&details, user_data);

next = NULL;
for (si = api->solist_get_head (); carry_on && si != NULL; si = next)
{
```

使用 linker API 中的 solist_get_somain 函数获取主程序的 so 信息，并保存 somain

#### 15. solist_get_head

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1088`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1088) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1085-1090" {4}
carry_on = func (&details, user_data);

next = NULL;
for (si = api->solist_get_head (); carry_on && si != NULL; si = next)
{
  gum_init_soinfo_details (&details, si, api, &ranges);
```

在 Linux 系统中，当一个动态链接库（shared object，so）被加载时，linker 就会把它添加到一个链表中。使用 solist_get_head 来获取链表的头部，使用 si->next 获取下一个

#### 16. init so detail

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1090`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1090) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1088-1093" {3}
for (si = api->solist_get_head (); carry_on && si != NULL; si = next)
{
  gum_init_soinfo_details (&details, si, api, &ranges);

  if (si == somain)
    goto skip;
```

初始化 so 的 detail

#### 17. skip somain/vdso/linker

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1092-L1105`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1092-L1105) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1090-1107" {3-16}
gum_init_soinfo_details (&details, si, api, &ranges);

if (si == somain)
  goto skip;

if (gum_android_is_vdso_module_name (details.path))
{
  sovdso = si;
  goto skip;
}

if (gum_android_is_linker_module_name (details.path))
{
  solinker = si;
  goto skip;
}

carry_on = func (&details, user_data);
```

#### 18. add so in solist

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1107`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1107) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1107-1114" {1}
    carry_on = func (&details, user_data);

skip:
    next = details.body->next;
  }

  if (carry_on && sovdso != NULL)
  {
```

#### 19. add vdso/linker

源码：[`frida-gum/gum/backend-linux/gumandroid.c#L1113-L1123`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumandroid.c#L1113-L1123) · `gum_enumerate_soinfo()`

```c title="frida-gum/gum/backend-linux/gumandroid.c:1109-1133" {5-15}
skip:
    next = details.body->next;
  }

  if (carry_on && sovdso != NULL)
  {
    gum_init_soinfo_details (&details, sovdso, api, &ranges);
    carry_on = func (&details, user_data);
  }

  if (carry_on && solinker != NULL)
  {
    gum_init_soinfo_details (&details, solinker, api, &ranges);
    carry_on = func (&details, user_data);
  }

  pthread_mutex_unlock (api->dl_mutex);

  if (ranges != NULL)
    g_hash_table_unref (ranges);
}

static void
gum_init_soinfo_details (GumSoinfoDetails * details,
                         GumSoinfo * si,
```

在最后添加 vdso 和 linker

#### 20. cloak or not

源码：[`frida-gum/gum/gumprocess.c#L257-L258`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L257-L258) · `gum_emit_module_if_not_cloaked()`

```c title="frida-gum/gum/gumprocess.c:251-261" {7-8}
static gboolean
gum_emit_module_if_not_cloaked (const GumModuleDetails * details,
                                gpointer user_data)
{
  GumEmitModulesContext * ctx = user_data;

  if (gum_cloak_has_range_containing (details->range->base_address))
    return TRUE;

  return ctx->func (details, ctx->user_data);
}
```

#### 21. add_module

源码：[`frida-gum/gum/gummodulemap.c#L165`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummodulemap.c#L165) · `gum_add_module()`

```c title="frida-gum/gum/gummodulemap.c:158-175" {8}
      return TRUE;
  }

  copy.name = g_strdup (details->name);
  copy.range = g_slice_dup (GumMemoryRange, details->range);
  copy.path = g_strdup (details->path);

  g_array_append_val (self->modules, copy);

  return TRUE;
}

static gint
gum_module_details_compare_base (const GumModuleDetails * lhs_module,
                                 const GumModuleDetails * rhs_module)
{
  GumAddress lhs = lhs_module->range->base_address;
  GumAddress rhs = rhs_module->range->base_address;
```

添加 moduledetail 的信息拷贝到 GumModuleMap 中的 modules 中

### 解析查询规则与模块匹配

#### 22. resolver match

源码：[`frida-gum/tests/core/apiresolver.c#L70-L71`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/apiresolver.c#L70-L71) · `TESTCASE()`

```c title="frida-gum/tests/core/apiresolver.c:63-81" {8-9}
#endif

  fixture->resolver = gum_api_resolver_make ("module");
  g_assert_nonnull (fixture->resolver);

  ctx.number_of_calls = 0;
  ctx.value_to_return = TRUE;
  gum_api_resolver_enumerate_matches (fixture->resolver, query, match_found_cb,
      &ctx, &error);
  g_assert_no_error (error);
  g_assert_cmpuint (ctx.number_of_calls, >, 1);
}

TESTCASE (module_imports_can_be_resolved)
{
#ifdef HAVE_DARWIN
  GError * error = NULL;
  const gchar * query = "imports:gum-tests!*";
  guint number_of_imports_seen = 0;
```

从 [第 2 步](#2-make-resolver) 到 [第 21 步](#21-add_module) 本质上其实是从 linker 中取出了已加载的 so 信息，现在在其中对 query 做枚举

#### 23. module resolver match

源码：[`frida-gum/gum/gummoduleapiresolver.c#L165-L170`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L165-L170) · `gum_module_api_resolver_new()`

```c title="frida-gum/gum/gummoduleapiresolver.c:159-178" {7-12}
GumApiResolver *
gum_module_api_resolver_new (void)
{
  return g_object_new (GUM_TYPE_MODULE_API_RESOLVER, NULL);
}

static void
gum_module_api_resolver_enumerate_matches (GumApiResolver * resolver,
                                           const gchar * query,
                                           GumFoundApiFunc func,
                                           gpointer user_data,
                                           GError ** error)
{
  GumModuleApiResolver * self = GUM_MODULE_API_RESOLVER (resolver);
  GMatchInfo * query_info;
  gboolean ignore_case;
  gchar * collection, * module_query, * item_query;
  gboolean no_patterns_in_item_query;
  GPatternSpec * module_spec, * item_spec;
  GHashTableIter module_iter;
```

使用接口调用到该函数，这个函数会遍历所有的模块和其中的API，并使用提供的查询模式进行匹配。一旦找到一个匹配项，它就会调用提供的回调函数，并将 GumApiDetails 结构体作为参数传递，该结构体包含了匹配到的API的详细信息。

在找到匹配之后会调用 func，这里是 match_found_cb

#### 24. parse query

源码：[`frida-gum/gum/gummoduleapiresolver.c#L183-L214`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L183-L214) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:179-214" {5-36}
GHashTable * seen_modules;
gboolean carry_on;
GumModuleMetadata * module;

g_regex_match (self->query_pattern, query, 0, &query_info);
if (!g_match_info_matches (query_info))
  goto invalid_query;

ignore_case = g_match_info_get_match_count (query_info) >= 5;

collection = g_match_info_fetch (query_info, 1);
module_query = g_match_info_fetch (query_info, 2);
item_query = g_match_info_fetch (query_info, 3);

g_match_info_free (query_info);

if (ignore_case)
{
  gchar * str;

  str = g_utf8_strdown (module_query, -1);
  g_free (module_query);
  module_query = str;

  str = g_utf8_strdown (item_query, -1);
  g_free (item_query);
  item_query = str;
}

no_patterns_in_item_query =
    !ignore_case &&
    strchr (item_query, '*') == NULL &&
    strchr (item_query, '?') == NULL;

module_spec = g_pattern_spec_new (module_query);
item_spec = g_pattern_spec_new (item_query);
```

从 query 中获取匹配信息，query 是有格式的：`"(imports|exports|sections):(.+)!([^\\n\\r\\/]+)(\\/i)?"`，通过这个 pattern 分割各部分

最后这两行代码是根据 module_query 和 item_query 创建模式匹配规则

#### 25. tables

源码：[`frida-gum/gum/gummoduleapiresolver.c#L216-L218`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L216-L218) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:214-224" {3-5}
item_spec = g_pattern_spec_new (item_query);

g_hash_table_iter_init (&module_iter, self->module_by_name);
seen_modules = g_hash_table_new (NULL, NULL);
carry_on = TRUE;

while (carry_on &&
    g_hash_table_iter_next (&module_iter, NULL, (gpointer *) &module))
{
  const gchar * module_name = module->name;
  const gchar * module_path = module->path;
```

创建和初始化了两个列表，分别是全部模块和以查找模块的列表

#### 26. match module

源码：[`frida-gum/gum/gummoduleapiresolver.c#L223-L242`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L223-L242) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:220-246" {4-23}
while (carry_on &&
    g_hash_table_iter_next (&module_iter, NULL, (gpointer *) &module))
{
  const gchar * module_name = module->name;
  const gchar * module_path = module->path;
  gchar * module_name_copy = NULL;
  gchar * module_path_copy = NULL;

  if (g_hash_table_contains (seen_modules, module))
    continue;
  g_hash_table_add (seen_modules, module);

  if (ignore_case)
  {
    module_name_copy = g_utf8_strdown (module_name, -1);
    module_name = module_name_copy;

    module_path_copy = g_utf8_strdown (module_path, -1);
    module_path = module_path_copy;
  }

  if (g_pattern_match_string (module_spec, module_name) ||
      g_pattern_match_string (module_spec, module_path))
  {
    GHashTable * functions;
    GHashTableIter function_iter;
    GumFunctionMetadata * function;
```

query 中 so 是否匹配当前处理的 so，判断路径和名称，如果匹配才执行下面的逻辑，如果 query 指定了 so，会在此过滤，如果是 null，这里就无所谓了

#### 27. process sections

源码：[`frida-gum/gum/gummoduleapiresolver.c#L248`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L248) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:244-257" {5}
GHashTable * functions;
GHashTableIter function_iter;
GumFunctionMetadata * function;

if (collection[0] == 's')
{
  GArray * sections;
  guint i;

  sections = gum_module_metadata_get_sections (module);
  for (i = 0; i != sections->len; i++)
  {
    const GumSectionDetails * section = &g_array_index (sections,
        GumSectionDetails, i);
```

首先获取 section 列表，然后挨个对 section 名字和 item_query 做匹配，匹配成功会调用 match_found_cb

#### 28. no pattern export

源码：[`frida-gum/gum/gummoduleapiresolver.c#L280`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L280) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:273-290" {8}
            g_free ((gpointer) details.name);
          }
        }

        continue;
      }

      if (collection[0] == 'e' && no_patterns_in_item_query)
      {
        GumApiDetails details;

        details.address =
            gum_module_find_export_by_name (module->path, item_query);
        details.size = GUM_API_SIZE_NONE;

#ifndef HAVE_WINDOWS
        if (details.address != 0)
        {
```

因为没有 pattern，调用 gum_module_find_export_by_name 来匹配（实际上是使用 dlsym 实现的），如果匹配到返回导出符号地址，然后判断该地址是否属于目标 so 文件，如果属于在重组 details.name，然后调用 match_found_cb

#### 29. iter import/export

源码：[`frida-gum/gum/gummoduleapiresolver.c#L320-L326`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L320-L326) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:315-335" {6-12}
  g_assert (module_name_copy == NULL && module_path_copy == NULL);

  continue;
}

functions = (collection[0] == 'i')
    ? gum_module_metadata_get_imports (module)
    : gum_module_metadata_get_exports (module);

g_hash_table_iter_init (&function_iter, functions);
while (carry_on &&
    g_hash_table_iter_next (&function_iter, NULL, (gpointer *) &function))
{
  const gchar * function_name = function->name;
  gchar * function_name_copy = NULL;

  if (ignore_case)
  {
    function_name_copy = g_utf8_strdown (function_name, -1);
    function_name = function_name_copy;
  }
```

从 elf 中读取到所有导入或者导出表中的函数，然后迭代每个函数。解析 elf 文件的过程比较复杂。

### 枚举 ELF 导出表与动态符号解析

#### 30. enum exports

源码：[`frida-gum/gum/gummoduleapiresolver.c#L422-L423`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L422-L423) · `gum_module_metadata_get_exports()`

```c title="frida-gum/gum/gummoduleapiresolver.c:415-433" {8-9}
static GHashTable *
gum_module_metadata_get_exports (GumModuleMetadata * self)
{
  if (self->export_by_name == NULL)
  {
    self->export_by_name = g_hash_table_new_full (g_str_hash, g_str_equal,
        g_free, (GDestroyNotify) gum_function_metadata_free);
    gum_module_enumerate_exports (self->path,
        gum_module_metadata_collect_export, self->export_by_name);
  }

  return self->export_by_name;
}

static GArray *
gum_module_metadata_get_sections (GumModuleMetadata * self)
{
  if (self->sections == NULL)
  {
```

枚举导出表，使用 collect_export 来将函数保存到 export_by_name 中

#### 31. enum exports of linker

源码：[`frida-gum/gum/gumelfmodule.c#L1514-L1515`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1514-L1515) · `gum_elf_module_enumerate_exports()`

```c title="frida-gum/gum/gumelfmodule.c:1506-1525" {9-10}
void
gum_elf_module_enumerate_exports (GumElfModule * self,
                                  GumFoundExportFunc func,
                                  gpointer user_data)
{
  GumElfEnumerateExportsContext ctx;

#ifdef HAVE_ANDROID
  if (self->source_path != NULL &&
      gum_android_is_linker_module_name (self->source_path))
  {
    const gchar ** magic_exports;
    guint i;

    magic_exports = gum_android_get_magic_linker_export_names ();

    for (i = 0; magic_exports[i] != NULL; i++)
    {
      const gchar * name = magic_exports[i];
      GumExportDetails d;
```

会对 linker 做特殊处理

#### 32. enum dyn symbol

源码：[`frida-gum/gum/gumelfmodule.c#L1541`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1541) · `gum_elf_module_enumerate_exports()`

```c title="frida-gum/gum/gumelfmodule.c:1534-1551" {8}
    }
  }
#endif

  ctx.func = func;
  ctx.user_data = user_data;

  gum_elf_module_enumerate_dynamic_symbols (self, gum_emit_elf_export, &ctx);
}

static gboolean
gum_emit_elf_export (const GumElfSymbolDetails * details,
                     gpointer user_data)
{
  GumElfEnumerateExportsContext * ctx = user_data;

  if (details->shdr_index != GUM_ELF_SHDR_INDEX_UNDEF &&
      (details->type == GUM_ELF_SYMBOL_FUNC ||
```

通过该函数枚举指定节的符号，其中指定节是使用 gum_emit_elf_export 来判断的

#### 33. store symtab params

源码：[`frida-gum/gum/gumelfmodule.c#L1591-L1594`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1591-L1594) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1585-1596" {7-10}
ctx.entries = NULL;
ctx.entry_size = 0;
ctx.entry_count = 0;

ctx.module = self;

gum_elf_module_enumerate_dynamic_entries (self, gum_store_symtab_params,
    &ctx);
if (ctx.pending != 0 || ctx.entry_count == 0)
  return;

gum_elf_module_enumerate_sections (self, gum_adjust_symtab_params, &ctx);
```

函数调用 gum_elf_module_enumerate_dynamic_entries 存储符号表的参数到 ctx 结构体中。如果动态入口表中的待处理项不为0或者符号项数为0，则函数直接返回。

#### 34. adjust symtab params

源码：[`frida-gum/gum/gumelfmodule.c#L1596`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1596) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1594-1601" {3}
  return;

gum_elf_module_enumerate_sections (self, gum_adjust_symtab_params, &ctx);

data = gum_elf_module_get_live_data (self, &size);

for (i = 1; i != ctx.entry_count; i++)
{
```

调用 gum_elf_module_enumerate_sections 函数调整符号表参数

#### 35. for every entry_count

源码：[`frida-gum/gum/gumelfmodule.c#L1600`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1600) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1596-1606" {5}
gum_elf_module_enumerate_sections (self, gum_adjust_symtab_params, &ctx);

data = gum_elf_module_get_live_data (self, &size);

for (i = 1; i != ctx.entry_count; i++)
{
  gconstpointer entry = (const guint8 *) ctx.entries + (i * ctx.entry_size);
  GumElfSym sym;
  GumElfSymbolDetails details;

  gum_elf_module_read_symbol (self, entry, &sym);
```

这个循环遍历了每一个符号表项

#### 36. read symbol

源码：[`frida-gum/gum/gumelfmodule.c#L1606`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1606) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1602-1610" {5}
gconstpointer entry = (const guint8 *) ctx.entries + (i * ctx.entry_size);
GumElfSym sym;
GumElfSymbolDetails details;

gum_elf_module_read_symbol (self, entry, &sym);

gum_elf_module_parse_symbol (self, &sym, self->dynamic_strings, &details);
if (details.name != NULL)
  GUM_CHECK_STR_BOUNDS (details.name, "symbol name");
```

从符号表项读取符号到 sym

#### 37. parse symbol

源码：[`frida-gum/gum/gumelfmodule.c#L1608`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1608) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1606-1615" {3}
gum_elf_module_read_symbol (self, entry, &sym);

gum_elf_module_parse_symbol (self, &sym, self->dynamic_strings, &details);
if (details.name != NULL)
  GUM_CHECK_STR_BOUNDS (details.name, "symbol name");
else
  details.name = "";

if (!func (&details, user_data))
  return;
```

将解析结果存储在 GumElfSymbolDetails 结构体 details 中

#### 38. gum_emit_elf_export

源码：[`frida-gum/gum/gumelfmodule.c#L1614`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumelfmodule.c#L1614) · `gum_elf_module_enumerate_dynamic_symbols()`

```c title="frida-gum/gum/gumelfmodule.c:1610-1624" {5}
      GUM_CHECK_STR_BOUNDS (details.name, "symbol name");
    else
      details.name = "";

    if (!func (&details, user_data))
      return;
  }

propagate_error:
  return;
}

static void
gum_elf_module_parse_symbol (GumElfModule * self,
                             const GumElfSym * sym,
```

这个检查的结果会决定是否对这个符号进行处理，也就是说，只有当符号的节头索引不是未定义，类型是函数或物体，绑定是全局的或弱的，这个符号才会被保存

#### 39. match i/e func

源码：[`frida-gum/gum/gummoduleapiresolver.c#L337-L352`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gummoduleapiresolver.c#L337-L352) · `gum_module_api_resolver_enumerate_matches()`

```c title="frida-gum/gum/gummoduleapiresolver.c:333-358" {5-20}
      function_name_copy = g_utf8_strdown (function_name, -1);
      function_name = function_name_copy;
    }

    if (g_pattern_match_string (item_spec, function_name))
    {
      GumApiDetails details;

      details.name = g_strconcat (
          (function->module != NULL) ? function->module : module->path,
          "!",
          function->name,
          NULL);
      details.address = function->address;
      details.size = GUM_API_SIZE_NONE;

      carry_on = func (&details, user_data);

      g_free ((gpointer) details.name);
    }

    g_free (function_name_copy);
  }
}

g_free (module_path_copy);
```

匹配上导入或者导出表中某一项，这里的处理方式和前面类似

## gum_test_backtracer：ARM64 堆栈回溯实现

> 函数路径：`main` → `TESTCASE` → `backtrace_collector_on_enter` → `gum_backtracer_generate_with_limit` → `gum_arm64_backtracer_new` → `gum_arm64_backtracer_generate`

### 测试入口与通过 Interceptor 触发回溯

#### 1. testlist register

源码：[`frida-gum/tests/gumtest.c#L232`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L232) · `main()`

```c title="frida-gum/tests/gumtest.c:225-243" {8}
    TESTLIST_REGISTER (stalker_darwin);
#endif
  }

  TESTLIST_REGISTER (api_resolver);
#if !defined (HAVE_QNX) && \
    !(defined (HAVE_MIPS))
  TESTLIST_REGISTER (backtracer);
#endif

  /* Heap */
  TESTLIST_REGISTER (allocation_tracker);
#ifdef HAVE_WINDOWS
  TESTLIST_REGISTER (allocator_probe);
  TESTLIST_REGISTER (allocator_probe_cxx);
  TESTLIST_REGISTER (cobjecttracker);
  TESTLIST_REGISTER (instancetracker);
#endif
  TESTLIST_REGISTER (pagepool);
```

注册 backtracer 单元测试

#### 2. with_interceptor

源码：[`frida-gum/tests/core/backtracer.c#L62`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/backtracer.c#L62) · `TESTCASE()`

```c title="frida-gum/tests/core/backtracer.c:62-69" {1}
TESTCASE (full_cycle_with_interceptor)
{
  GumInterceptor * interceptor;
  BacktraceCollector * collector;
  int (* open_impl) (const char * path, int oflag, ...);
  int (* close_impl) (int fd);
  int fd;
  GumReturnAddressDetails on_enter, on_leave;
```

以 interceptor 为例，在 listener 的 on_enter 和 on_leave 都生成 backtracer

#### 3. backtrace_collector

源码：[`frida-gum/tests/core/backtracer.c#L72`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/backtracer.c#L72) · `TESTCASE()`

```c title="frida-gum/tests/core/backtracer.c:68-81" {5}
  int fd;
  GumReturnAddressDetails on_enter, on_leave;

  interceptor = gum_interceptor_obtain ();
  collector = backtrace_collector_new_with_backtracer (fixture->backtracer);

#ifdef HAVE_WINDOWS
  open_impl = _open;
  close_impl = _close;
#else
  open_impl =
      GSIZE_TO_POINTER (gum_module_find_export_by_name (NULL, "open"));
  close_impl =
      GSIZE_TO_POINTER (gum_module_find_export_by_name (NULL, "close"));
```

创建 listener

#### 4. interceptor attach

源码：[`frida-gum/tests/core/backtracer.c#L84-L85`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/backtracer.c#L84-L85) · `TESTCASE()`

```c title="frida-gum/tests/core/backtracer.c:80-96" {5-6}
  close_impl =
      GSIZE_TO_POINTER (gum_module_find_export_by_name (NULL, "close"));
#endif

  gum_interceptor_attach (interceptor, open_impl,
      GUM_INVOCATION_LISTENER (collector), NULL);

  g_assert_cmpuint (collector->last_on_enter.len, ==, 0);
  g_assert_cmpuint (collector->last_on_leave.len, ==, 0);
  fd = open_impl ("badger.txt", O_RDONLY);
  g_assert_cmpuint (collector->last_on_enter.len, !=, 0);
  g_assert_cmpuint (collector->last_on_leave.len, !=, 0);

  gum_interceptor_detach (interceptor, GUM_INVOCATION_LISTENER (collector));

  if (fd != -1)
    close_impl (fd);
```

#### 5. backtracer generate

源码：[`frida-gum/tests/core/backtracer-fixture.c#L117-L118`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/backtracer-fixture.c#L117-L118) · `backtrace_collector_on_enter()`

```c title="frida-gum/tests/core/backtracer-fixture.c:111-128" {7-8}
static void
backtrace_collector_on_enter (GumInvocationListener * listener,
                              GumInvocationContext * context)
{
  BacktraceCollector * self = (BacktraceCollector *) listener;

  gum_backtracer_generate (self->backtracer, context->cpu_context,
      &self->last_on_enter);
}

static void
backtrace_collector_on_leave (GumInvocationListener * listener,
                              GumInvocationContext * context)
{
  BacktraceCollector * self = (BacktraceCollector *) listener;

  gum_backtracer_generate (self->backtracer, context->cpu_context,
      &self->last_on_leave);
```

无论 on_enter 还是 on_leave 都是调用这个函数

#### 6. iface->generate

源码：[`frida-gum/gum/gumbacktracer.c#L158`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumbacktracer.c#L158) · `gum_backtracer_generate_with_limit()`

```c title="frida-gum/gum/gumbacktracer.c:147-160" {12}
void
gum_backtracer_generate_with_limit (GumBacktracer * self,
                                    const GumCpuContext * cpu_context,
                                    GumReturnAddressArray * return_addresses,
                                    guint limit)
{
#ifndef GUM_DIET
  GumBacktracerInterface * iface = GUM_BACKTRACER_GET_IFACE (self);

  g_assert (iface->generate != NULL);

  iface->generate (self, cpu_context, return_addresses, limit);
#endif
}
```

通过接口调用 generate，对于 Android 使用 gumarm64backtracer

### ARM64 栈区间扫描与返回地址校验

#### 7. arm64 backtracer

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L80-L84`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L80-L84) · `gum_arm64_backtracer_new()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:74-92" {7-11}
GumBacktracer *
gum_arm64_backtracer_new (void)
{
  return g_object_new (GUM_TYPE_ARM64_BACKTRACER, NULL);
}

static void
gum_arm64_backtracer_generate (GumBacktracer * backtracer,
                               const GumCpuContext * cpu_context,
                               GumReturnAddressArray * return_addresses,
                               guint limit)
{
  GumArm64Backtracer * self;
  GumInvocationStack * invocation_stack;
  const gsize * start_address, * end_address;
  guint start_index, skips_pending, depth, n, i;
  GumMemoryRange stack_ranges[2];
  gsize page_size;
  const gsize * p;
```

返回是通过 return_addresses 完成的

#### 8. return_addresses[0]

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L97-L104`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L97-L104) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:94-112" {4-11}
self = GUM_ARM64_BACKTRACER (backtracer);
invocation_stack = gum_interceptor_get_current_stack ();

if (cpu_context != NULL)
{
  start_address = GSIZE_TO_POINTER (cpu_context->sp);
  return_addresses->items[0] = gum_invocation_stack_translate (
      invocation_stack, GSIZE_TO_POINTER (cpu_context->lr));
  start_index = 1;
  skips_pending = 0;
}
else
{
  asm ("\tmov %0, sp" : "=r" (start_address));
  start_index = 0;
  skips_pending = 1;
}

end_address = start_address + 2048;
```

标记传入 cpu 上下文的 sp 为 start_address 

如果 cpu_context 非空，那从 cpu_context 获取到 lr，这里还要剔除 trampoline

#### 9. get thread stack

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L114`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L114) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:112-117" {3}
end_address = start_address + 2048;

n = gum_thread_try_get_ranges (stack_ranges, G_N_ELEMENTS (stack_ranges));
for (i = 0; i != n; i++)
{
  const GumMemoryRange * r = &stack_ranges[i];
```

在多线程中，每个线程都有自己的栈，使用 pthread_attr_getstack 获取 stack_address 和 stack_size

#### 10. in stack ranges

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L115-L124`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L115-L124) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:114-131" {2-11}
n = gum_thread_try_get_ranges (stack_ranges, G_N_ELEMENTS (stack_ranges));
for (i = 0; i != n; i++)
{
  const GumMemoryRange * r = &stack_ranges[i];

  if (GUM_MEMORY_RANGE_INCLUDES (r, GUM_ADDRESS (start_address)))
  {
    end_address = GSIZE_TO_POINTER (r->base_address + r->size);
    break;
  }
}

page_size = gum_query_page_size ();

depth = MIN (limit, G_N_ELEMENTS (return_addresses->items));

for (i = start_index, p = start_address; p < end_address; p++)
{
```

如果 start_address 包含在 stack_ranges 中的范围内，将 end_address 设置为线程栈帧的结束地址

#### 11. start to end

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L130`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L130) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:126-137" {5}
page_size = gum_query_page_size ();

depth = MIN (limit, G_N_ELEMENTS (return_addresses->items));

for (i = start_index, p = start_address; p < end_address; p++)
{
  gboolean valid = FALSE;
  gsize value;
  GumMemoryRange vr;

  if ((GPOINTER_TO_SIZE (p) & (page_size - 1)) == 0)
  {
```

从当前栈 sp，遍历到线程的栈底；这里注意：当一个函数被调用时，它的返回地址通常会被压入栈顶，然后栈指针会更新以指向这个新压入的元素（即返回地址）。所以，在函数被调用后，sp 的值会指向这个函数的返回地址。

回头来看，这里采用一种简单粗暴的方式，从当前 sp 开始遍历所有地址直到线程栈帧结束，只要其指向的地址的上一条指令是一个合法的跳转，那就标记为一个合法的回溯，添加到回溯列表中

#### 12. next_range writable

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L136-L143`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L136-L143) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:132-145" {5-12}
gboolean valid = FALSE;
gsize value;
GumMemoryRange vr;

if ((GPOINTER_TO_SIZE (p) & (page_size - 1)) == 0)
{
  GumMemoryRange next_range;
  next_range.base_address = GUM_ADDRESS (p);
  next_range.size = page_size;
  if (!gum_memory_map_contains (self->writable, &next_range))
    break;
}

value = gum_strip_item (*p);
```

如果当前地址 p 在 page 的最后，那要设置 next_range，然后确保当前进程可写 next_range 的内存页

#### 13. lr - 4

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L145-L148`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L145-L148) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:145-154" {1-4}
value = gum_strip_item (*p);

vr.base_address = value - 4;
vr.size = 4;

if (value > page_size + 4 &&
    (value & 0x3) == 0 &&
    gum_memory_map_contains (self->code, &vr))
{
  gsize translated_value;
```

vr 是 value - 4，也就是跳转指令

#### 14. check addr

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L150-L152`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L150-L152) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:148-162" {3-5}
vr.size = 4;

if (value > page_size + 4 &&
    (value & 0x3) == 0 &&
    gum_memory_map_contains (self->code, &vr))
{
  gsize translated_value;

  translated_value = GPOINTER_TO_SIZE (gum_invocation_stack_translate (
      invocation_stack, GSIZE_TO_POINTER (value)));
  if (translated_value != value)
  {
    value = translated_value;
    valid = TRUE;
  }
```

判断 value 是否指向一个位于有效代码段，且是 4 字节对齐（即：可能是一个完整的 ARM 指令）的地址

接下来的检测用来判断是否 valid，如果需要剔除掉 trampoline，或者是 BL 指令，那 value 是一个合法的回溯地址

#### 15. add to return_address

源码：[`frida-gum/gum/arch-arm64/gumarm64backtracer.c#L188`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64backtracer.c#L188) · `gum_arm64_backtracer_generate()`

```c title="frida-gum/gum/arch-arm64/gumarm64backtracer.c:181-197" {8}
    }
  }

  if (valid)
  {
    if (skips_pending == 0)
    {
      return_addresses->items[i++] = GSIZE_TO_POINTER (value);
      if (i == depth)
        break;
    }
    else
    {
      skips_pending--;
    }
  }
}
```
