---
title: "Frida GumJS（V8 绑定）源码阅读：脚本生命周期与 Interceptor 绑定"
date: 2024-02-02
tags: ["Frida", "V8", "Reverse", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码精读笔记，梳理 GumV8ScriptBackend 初始化、JS 线程调度（Scheduler/MainLoop）、V8 Isolate 与 Context 构建、Interceptor JS 模块绑定，以及脚本加载执行触发原生 attach 的全链路。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [frida-gum 16.1.10 (`53bf303`)](https://github.com/frida/frida-gum/tree/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f)，按 `v8_test_interceptor` 与 `v8_run_create_script` 两条线索记录 GumJS V8 绑定实现。

**阅读脉络**：[`v8_test_interceptor`](#v8_test_interceptorv8-backend调度线程与脚本执行) → [`v8_run_create_script`](#v8_run_create_scriptgumv8script-实例化与模块注入)

## v8_test_interceptor：V8 Backend、调度线程与脚本执行

> 函数路径：`main` → `gum_script_backend_obtain_v8` → `gum_v8_script_backend_class_init` → `gum_v8_script_backend_iface_init` → `gum_v8_script_backend_init` → `main` → `TESTCASE` → `test_script_fixture_compile_and_load_script` → `gum_v8_script_backend_create_sync` → `gum_script_task_run_in_js_thread_sync` → … → `gum_v8_script_execute_entrypoints` → `GUMJS_DEFINE_FUNCTION`

### 初始化 GumV8ScriptBackend 与测试组

#### 1. obtain v8

源码：[`frida-gum/tests/gumtest.c#L282`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L282) · `main()`

```c title="frida-gum/tests/gumtest.c:275-291" {8}
  {
    GumScriptBackend * qjs_backend, * v8_backend;

    qjs_backend = gum_script_backend_obtain_qjs ();
    if (qjs_backend != NULL)
      TESTLIST_REGISTER_WITH_DATA (script, qjs_backend);

    v8_backend = gum_script_backend_obtain_v8 ();
    if (v8_backend != NULL)
      TESTLIST_REGISTER_WITH_DATA (script, v8_backend);

# ifndef HAVE_ASAN
    if (g_test_slow () && gum_kernel_api_is_available ())
      TESTLIST_REGISTER (kscript);
# endif
  }
#endif
```

在注册测试之前首先创建与初始化 GumV8ScriptBackend

#### 2. new GumV8ScriptBackend

源码：[`frida-gum/bindings/gumjs/gumscriptbackend.c#L118`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptbackend.c#L118) · `gum_script_backend_obtain_v8()`

```c title="frida-gum/bindings/gumjs/gumscriptbackend.c:109-131" {10}
GumScriptBackend *
gum_script_backend_obtain_v8 (void)
{
  static gsize gonce_value;

  if (g_once_init_enter (&gonce_value))
  {
    GumScriptBackend * backend;

    backend = g_object_new (GUM_V8_TYPE_SCRIPT_BACKEND, NULL);

    _gum_register_early_destructor (gum_script_backend_deinit_v8);

    g_once_init_leave (&gonce_value, GPOINTER_TO_SIZE (backend) + 1);
  }

  return GSIZE_TO_POINTER (gonce_value - 1);
}

static void
gum_script_backend_deinit_v8 (void)
{
  g_object_unref (gum_script_backend_obtain_v8 ());
```

使用 g_object_new 创建，调用顺序可以参考 [`g_object_new`](/posts/2024/frida-gum-foundation/#g_object_newgobject-类型声明注册与实例化)，大致为：`class_init -> iface_init -> init -> constructor`

#### 3. v8s backend def

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L168-L173`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L168-L173)

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:161-181" {8-13}
static gboolean gum_v8_script_backend_is_locked (GumScriptBackend * backend);

static void gum_v8_script_backend_on_context_created (GumV8ScriptBackend * self,
    Local<Context> * context, GumV8Script * script);
static void gum_v8_script_backend_on_context_destroyed (
    GumV8ScriptBackend * self, Local<Context> * context, GumV8Script * script);

G_DEFINE_TYPE_EXTENDED (GumV8ScriptBackend,
                        gum_v8_script_backend,
                        G_TYPE_OBJECT,
                        0,
                        G_IMPLEMENT_INTERFACE (GUM_TYPE_SCRIPT_BACKEND,
                            gum_v8_script_backend_iface_init))

static void
gum_v8_script_backend_class_init (GumV8ScriptBackendClass * klass)
{
  auto object_class = G_OBJECT_CLASS (klass);

  object_class->finalize = gum_v8_script_backend_finalize;
}
```

gum_v8_script_backend 的定义在这里

#### 4. v8s backend class init

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L180`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L180) · `gum_v8_script_backend_class_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:176-187" {5}
gum_v8_script_backend_class_init (GumV8ScriptBackendClass * klass)
{
  auto object_class = G_OBJECT_CLASS (klass);

  object_class->finalize = gum_v8_script_backend_finalize;
}

static void
gum_v8_script_backend_iface_init (gpointer g_iface,
                                  gpointer iface_data)
{
  auto iface = (GumScriptBackendInterface *) g_iface;
```

设置销毁函数

#### 5. v8s backend iface init

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L189-L205`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L189-L205) · `gum_v8_script_backend_iface_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:185-211" {5-21}
                                  gpointer iface_data)
{
  auto iface = (GumScriptBackendInterface *) g_iface;

  iface->create = gum_v8_script_backend_create;
  iface->create_finish = gum_v8_script_backend_create_finish;
  iface->create_sync = gum_v8_script_backend_create_sync;
  iface->create_from_bytes = gum_v8_script_backend_create_from_bytes;
  iface->create_from_bytes_finish =
      gum_v8_script_backend_create_from_bytes_finish;
  iface->create_from_bytes_sync = gum_v8_script_backend_create_from_bytes_sync;

  iface->compile = gum_v8_script_backend_compile;
  iface->compile_finish = gum_v8_script_backend_compile_finish;
  iface->compile_sync = gum_v8_script_backend_compile_sync;
  iface->snapshot = gum_v8_script_backend_snapshot;
  iface->snapshot_finish = gum_v8_script_backend_snapshot_finish;
  iface->snapshot_sync = gum_v8_script_backend_snapshot_sync;

  iface->with_lock_held = gum_v8_script_backend_with_lock_held;
  iface->is_locked = gum_v8_script_backend_is_locked;
}

static void
gum_v8_script_backend_init (GumV8ScriptBackend * self)
{
  self->scope_mutex_trapped = FALSE;
```

实现了接口

#### 6. v8s backend init

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L214-L215`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L214-L215) · `gum_v8_script_backend_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:210-225" {5-6}
{
  self->scope_mutex_trapped = FALSE;

  g_mutex_init (&self->mutex);
  self->live_scripts = g_hash_table_new (NULL, NULL);
  self->platform = NULL;
}

static void
gum_v8_script_backend_finalize (GObject * object)
{
  auto self = GUM_V8_SCRIPT_BACKEND (object);

  delete self->platform;
  g_hash_table_unref (self->live_scripts);
  g_mutex_clear (&self->mutex);
```

初始化 live_scripts 以后用来存放存活的脚本，会在 v8 context 创建时添加 script 到其中

#### 7. register testlist

源码：[`frida-gum/tests/gumtest.c#L284`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumtest.c#L284) · `main()`

```c title="frida-gum/tests/gumtest.c:278-291" {7}
    qjs_backend = gum_script_backend_obtain_qjs ();
    if (qjs_backend != NULL)
      TESTLIST_REGISTER_WITH_DATA (script, qjs_backend);

    v8_backend = gum_script_backend_obtain_v8 ();
    if (v8_backend != NULL)
      TESTLIST_REGISTER_WITH_DATA (script, v8_backend);

# ifndef HAVE_ASAN
    if (g_test_slow () && gum_kernel_api_is_available ())
      TESTLIST_REGISTER (kscript);
# endif
  }
#endif
```

单独为 v8 注册测试列表，前面同样的方式注册 qjs 的测试列表，这样来分别测试

#### 8. interceptor testgroup

源码：[`frida-gum/tests/gumjs/script.c#L53-L88`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script.c#L53-L88)

```c title="frida-gum/tests/gumjs/script.c:49-88" {5-40}
    TESTENTRY (weak_callback_should_not_be_exclusive)
  TESTGROUP_END ()

  TESTGROUP_BEGIN ("Interceptor")
    TESTENTRY (argument_can_be_read)
    TESTENTRY (argument_can_be_replaced)
    TESTENTRY (return_value_can_be_read)
    TESTENTRY (return_value_can_be_replaced)
    TESTENTRY (return_address_can_be_read)
    TESTENTRY (general_purpose_register_can_be_read)
    TESTENTRY (general_purpose_register_can_be_written)
    TESTENTRY (vector_register_can_be_read)
    TESTENTRY (double_register_can_be_read)
    TESTENTRY (float_register_can_be_read)
    TESTENTRY (status_register_can_be_read)
    TESTENTRY (system_error_can_be_read_from_interceptor_listener)
    TESTENTRY (system_error_can_be_read_from_replacement_function)
    TESTENTRY (system_error_can_be_replaced_from_interceptor_listener)
    TESTENTRY (system_error_can_be_replaced_from_replacement_function)
    TESTENTRY (invocations_are_bound_on_tls_object)
    TESTENTRY (invocations_provide_thread_id)
    TESTENTRY (invocations_provide_call_depth)
#ifndef HAVE_MIPS
    TESTENTRY (invocations_provide_context_for_backtrace)
#endif
    TESTENTRY (invocations_provide_context_serializable_to_json)
    TESTENTRY (listener_can_be_detached)
    TESTENTRY (listener_can_be_detached_by_destruction_mid_call)
    TESTENTRY (all_listeners_can_be_detached)
    TESTENTRY (function_can_be_replaced)
    TESTENTRY (function_can_be_replaced_and_called_immediately)
    TESTENTRY (function_can_be_reverted)
    TESTENTRY (replaced_function_should_have_invocation_context)
    TESTENTRY (instructions_can_be_probed)
    TESTENTRY (interceptor_should_support_native_pointer_values)
    TESTENTRY (interceptor_should_handle_bad_pointers)
    TESTENTRY (interceptor_should_refuse_to_attach_without_any_callbacks)
#ifdef HAVE_DARWIN
    TESTENTRY (interceptor_and_js_should_not_deadlock)
#endif
```

这里为 v8 注册了很多测试，可以注意到，v8 和 qjs 的测试是完全相同的。

所以一般情况下 qjs 其实完全够用了，qjs 的作者也是 QEMU 和 FFMPEG 的原作者，v8 的优势在于其 jit 速度很快，参考：https://bellard.org/quickjs/，不过有 code sign 时不会开启 jit

### 创建脚本任务与 Scheduler JS 线程调度

#### 9. compile and load

源码：[`frida-gum/tests/gumjs/script.c#L7023-L7029`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script.c#L7023-L7029) · `TESTCASE()`

```c title="frida-gum/tests/gumjs/script.c:7021-7039" {3-9}
TESTCASE (function_can_be_replaced)
{
  COMPILE_AND_LOAD_SCRIPT (
      "Interceptor.replace(" GUM_PTR_CONST ","
      "    new NativeCallback(arg => {"
      "  send(arg);"
      "  return 1337;"
      "}, 'int', ['int']));",
      target_function_int);

  EXPECT_NO_MESSAGES ();
  g_assert_cmpint (target_function_int (7), ==, 1337);
  EXPECT_SEND_MESSAGE_WITH ("7");
  EXPECT_NO_MESSAGES ();

  gum_script_unload_sync (fixture->script, NULL);
  target_function_int (1);
  EXPECT_NO_MESSAGES ();
}
```

编译并且加载脚本，这里随便选一个，其实编译和加载的流程都是相同的，不同的只是脚本本身或者说在运行时中的用户编写的脚本完成的任务不同。

#### 10. exist -> unload

源码：[`frida-gum/tests/gumjs/script-fixture.c#L373-L378`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script-fixture.c#L373-L378) · `test_script_fixture_compile_and_load_script()`

```c title="frida-gum/tests/gumjs/script-fixture.c:364-381" {10-15}
static void
test_script_fixture_compile_and_load_script (TestScriptFixture * fixture,
                                             const gchar * source_template,
                                             ...)
{
  va_list args;
  gchar * source;
  GError * err = NULL;

  if (fixture->script != NULL)
  {
    gum_script_unload_sync (fixture->script, NULL);
    g_object_unref (fixture->script);
    fixture->script = NULL;
  }

  va_start (args, source_template);
  source = g_strdup_vprintf (source_template, args);
```

存在 script 则首先 unload

#### 11. fill source

源码：[`frida-gum/tests/gumjs/script-fixture.c#L380-L382`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script-fixture.c#L380-L382) · `test_script_fixture_compile_and_load_script()`

```c title="frida-gum/tests/gumjs/script-fixture.c:380-385" {1-3}
va_start (args, source_template);
source = g_strdup_vprintf (source_template, args);
va_end (args);

fixture->script = gum_script_backend_create_sync (fixture->backend,
    "testcase", source, NULL, NULL, &err);
```

填充 script source，这里是因为拦截器需要内存地址才能正确的运行，而内存地址只有运行起来才能知道，所以这里将函数地址或其他类似内容传进来。

#### 12. create sync

源码：[`frida-gum/tests/gumjs/script-fixture.c#L384-L385`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script-fixture.c#L384-L385) · `test_script_fixture_compile_and_load_script()`

```c title="frida-gum/tests/gumjs/script-fixture.c:382-394" {3-4}
va_end (args);

fixture->script = gum_script_backend_create_sync (fixture->backend,
    "testcase", source, NULL, NULL, &err);
if (err != NULL)
  g_printerr ("%s\n", err->message);
g_assert_nonnull (fixture->script);
g_assert_null (err);

g_free (source);

gum_script_set_message_handler (fixture->script,
    test_script_fixture_store_message, fixture, NULL);
```

创建了一个 task 用来包装 gum_v8_script，gum_v8_script 代表了一个脚本及其运行时，后面会使用 scheduler 在新的线程中运行这个 task

#### 13. sb => v8sb

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L304`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L304) · `gum_v8_script_backend_create_sync()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:296-307" {9}
static GumScript *
gum_v8_script_backend_create_sync (GumScriptBackend * backend,
                                   const gchar * name,
                                   const gchar * source,
                                   GBytes * snapshot,
                                   GCancellable * cancellable,
                                   GError ** error)
{
  auto self = GUM_V8_SCRIPT_BACKEND (backend);

  auto task = gum_create_script_task_new (self, name, source, snapshot,
      cancellable, NULL, NULL);
```

因为这里使用接口调用的，所以首先需要转为 v8_script_backend

#### 14. new script task

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L306-L307`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L306-L307) · `gum_v8_script_backend_create_sync()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:304-310" {3-4}
auto self = GUM_V8_SCRIPT_BACKEND (backend);

auto task = gum_create_script_task_new (self, name, source, snapshot,
    cancellable, NULL, NULL);
gum_script_task_run_in_js_thread_sync (task,
    gum_v8_script_backend_get_scheduler (self));
auto script = GUM_SCRIPT (gum_script_task_propagate_pointer (task, error));
```

创建一个 task，这个 task 运行的函数是：gum_create_script_task_run，task_data 是 name, source, snapshot(null) 构成的 GumCreateScriptData。

[第 14 步](#14-new-script-task) 到 [第 23 步](#23-task-func) 是使用 GLib 来在新的 thread 通过调度器调用这个 task

#### 15. run task in js thread

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L308-L309`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L308-L309) · `gum_v8_script_backend_create_sync()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:306-319" {3-4}
  auto task = gum_create_script_task_new (self, name, source, snapshot,
      cancellable, NULL, NULL);
  gum_script_task_run_in_js_thread_sync (task,
      gum_v8_script_backend_get_scheduler (self));
  auto script = GUM_SCRIPT (gum_script_task_propagate_pointer (task, error));
  g_object_unref (task);

  return script;
}

static GumScriptTask *
gum_create_script_task_new (GumV8ScriptBackend * backend,
                            const gchar * name,
                            const gchar * source,
```

gum_v8_script_backend_get_scheduler 函数会检查是否已经创建 GumV8Platform 如果有直接使用其中的 scheduler；如果未创建会新建一个：GumV8Platform 是 v8 引擎（JavaScript运行环境）的一个封装，且提供了其中一些必要的功能，它的初始化是：

```cpp
// set v8 flags first ...
// then constructor
GumV8Platform::GumV8Platform ()
  : disposing (false),
    scheduler (gum_script_backend_get_scheduler ()),
    page_allocator (new GumV8PageAllocator ()),
    array_buffer_allocator (new GumV8ArrayBufferAllocator ()),
    threading_backend (new GumV8ThreadingBackend ()),
    tracing_controller (new TracingController ())
{
  g_mutex_init (&mutex);

  g_object_ref (scheduler);

  V8::InitializePlatform (this);
  V8::Initialize ();
}
```

可见 scheduler 的新建是 g_obejct_new 一个新的 gum_script_scheduler

#### 16. push job on js thread

源码：[`frida-gum/bindings/gumjs/gumscripttask.c#L290-L292`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscripttask.c#L290-L292) · `gum_script_task_run_in_js_thread_sync()`

```c title="frida-gum/bindings/gumjs/gumscripttask.c:281-301" {10-12}
void
gum_script_task_run_in_js_thread_sync (GumScriptTask * self,
                                       GumScriptScheduler * scheduler)
{
  self->synchronous = TRUE;

  g_mutex_init (&self->mutex);
  g_cond_init (&self->cond);

  gum_script_scheduler_push_job_on_js_thread (scheduler, G_PRIORITY_DEFAULT,
      (GumScriptJobFunc) gum_script_task_run, g_object_ref (self),
      g_object_unref);

  g_mutex_lock (&self->mutex);
  while (!self->completed)
    g_cond_wait (&self->cond, &self->mutex);
  g_mutex_unlock (&self->mutex);

  g_cond_clear (&self->cond);
  g_mutex_clear (&self->mutex);
}
```

创建 job 添加到 g_idle_source_new 创建的 source 中，然后把 source 添加到 js_context 中的 sources 中

#### 17. new job

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L155`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L155) · `gum_script_scheduler_push_job_on_js_thread()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:145-162" {11}
void
gum_script_scheduler_push_job_on_js_thread (GumScriptScheduler * self,
                                            gint priority,
                                            GumScriptJobFunc func,
                                            gpointer data,
                                            GDestroyNotify data_destroy)
{
  GumScriptJob * job;
  GSource * source;

  job = gum_script_job_new (self, func, data, data_destroy);

  source = g_idle_source_new ();
  g_source_set_priority (source, priority);
  g_source_set_callback (source,
      (GSourceFunc) gum_script_scheduler_perform_js_job,
      job,
      (GDestroyNotify) gum_script_job_free);
```

func 是 gum_script_task_run，data 是 [第 14 步](#14-new-script-task) 中创建的 task

#### 18. set source callback

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L159-L162`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L159-L162) · `gum_script_scheduler_push_job_on_js_thread()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:155-167" {5-8}
  job = gum_script_job_new (self, func, data, data_destroy);

  source = g_idle_source_new ();
  g_source_set_priority (source, priority);
  g_source_set_callback (source,
      (GSourceFunc) gum_script_scheduler_perform_js_job,
      job,
      (GDestroyNotify) gum_script_job_free);
  g_source_attach (source, self->js_context);
  g_source_unref (source);

  gum_script_scheduler_start (self);
}
```

Sets the callback function for a source. The callback for a source is called from the source’s dispatch function.

#### 19. start scheduler

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L166`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L166) · `gum_script_scheduler_push_job_on_js_thread()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:162-176" {5}
      (GDestroyNotify) gum_script_job_free);
  g_source_attach (source, self->js_context);
  g_source_unref (source);

  gum_script_scheduler_start (self);
}

void
gum_script_scheduler_push_job_on_thread_pool (GumScriptScheduler * self,
                                              GumScriptJobFunc func,
                                              gpointer data,
                                              GDestroyNotify data_destroy)
{
  if (self->thread_pool == NULL)
  {
```

在新的线程中启用 gum_script_scheduler_run_js_loop

#### 20. js_thread

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L117-L118`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L117-L118) · `gum_script_scheduler_start()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:106-128" {12-13}
void
gum_script_scheduler_start (GumScriptScheduler * self)
{
  if (self->disposed)
    return;

  if (self->enable_background_thread && self->js_thread == NULL &&
      g_atomic_int_add (&self->start_request_seqno, 1) == 0)
  {
    self->js_loop = g_main_loop_new (self->js_context, TRUE);

    self->js_thread = g_thread_new ("gum-js-loop",
        (GThreadFunc) gum_script_scheduler_run_js_loop, self);
  }
}

void
gum_script_scheduler_stop (GumScriptScheduler * self)
{
  if (self->js_thread != NULL)
  {
    gum_script_scheduler_push_job_on_js_thread (self, G_PRIORITY_LOW,
        (GumScriptJobFunc) g_main_loop_quit, self->js_loop, NULL);
```

这个新的线程将一直运行，直到 g_main_loop_quit 被调用，或者 g_main_loop_ref 的引用计数减少到 0。

这个线程会处理通过诸如 g_main_context_invoke 或 g_idle_add 等函数投递到 self->js_context 的任务。

这里添加的是 gum_script_scheduler_perform_js_job 参考 [第 18 步](#18-set-source-callback)

#### 21. g_main_loop_run

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L211`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L211) · `gum_script_scheduler_run_js_loop()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:207-223" {5}
static gpointer
gum_script_scheduler_run_js_loop (GumScriptScheduler * self)
{
  g_main_context_push_thread_default (self->js_context);
  g_main_loop_run (self->js_loop);
  g_main_context_pop_thread_default (self->js_context);

  return NULL;
}

GumScriptJob *
gum_script_job_new (GumScriptScheduler * scheduler,
                    GumScriptJobFunc func,
                    gpointer data,
                    GDestroyNotify data_destroy)
{
  GumScriptJob * job;
```

#### 22. job->func

源码：[`frida-gum/bindings/gumjs/gumscriptscheduler.c#L193`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscriptscheduler.c#L193) · `gum_script_scheduler_perform_js_job()`

```c title="frida-gum/bindings/gumjs/gumscriptscheduler.c:190-202" {4}
static gboolean
gum_script_scheduler_perform_js_job (GumScriptJob * job)
{
  job->func (job->data);

  return FALSE;
}

static void
gum_script_scheduler_perform_pool_job (GumScriptJob * job,
                                       GumScriptScheduler * self)
{
  job->func (job->data);
```

根据 [第 16 步](#16-push-job-on-js-thread) 这里调用的是：gum_script_task_run

#### 23. task->func

源码：[`frida-gum/bindings/gumjs/gumscripttask.c#L309`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumscripttask.c#L309) · `gum_script_task_run()`

```c title="frida-gum/bindings/gumjs/gumscripttask.c:303-319" {7}
static void
gum_script_task_run (GumScriptTask * self)
{
  if (self->cancellable == NULL ||
      !g_cancellable_is_cancelled (self->cancellable))
  {
    self->func (self, self->source_object, self->task_data, self->cancellable);
  }
}

static gboolean
gum_script_task_complete (GumScriptTask * self)
{
  if (self->callback != NULL)
  {
    self->callback (self->source_object, G_ASYNC_RESULT (self),
        self->callback_data);
```

这里就是 [第 14 步](#14-new-script-task) 中创建的 task，对应的函数是：gum_create_script_task_run，这个函数负责创建一个新的 V8 JavaScript 脚本执行环境并编译 js 脚本。

[`v8_run_create_script`](#v8_run_create_scriptgumv8script-实例化与模块注入)

#### 24. set message handler

源码：[`frida-gum/tests/gumjs/script-fixture.c#L393-L394`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script-fixture.c#L393-L394) · `test_script_fixture_compile_and_load_script()`

```c title="frida-gum/tests/gumjs/script-fixture.c:386-397" {8-9}
  if (err != NULL)
    g_printerr ("%s\n", err->message);
  g_assert_nonnull (fixture->script);
  g_assert_null (err);

  g_free (source);

  gum_script_set_message_handler (fixture->script,
      test_script_fixture_store_message, fixture, NULL);

  gum_script_load_sync (fixture->script, NULL);
}
```

调用 gum_v8_script_set_message_handler 设置 script 的 handler 为  test_script_fixture_store_message：
```c
  script->message_handler = handler;
  script->message_handler_data = data;
  script->message_handler_data_destroy = data_destroy;
```

### 加载脚本、运行 Bundle 与桥接 Interceptor.attach

#### 25. script load sync

源码：[`frida-gum/tests/gumjs/script-fixture.c#L396`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/gumjs/script-fixture.c#L396) · `test_script_fixture_compile_and_load_script()`

```c title="frida-gum/tests/gumjs/script-fixture.c:394-405" {3}
      test_script_fixture_store_message, fixture, NULL);

  gum_script_load_sync (fixture->script, NULL);
}

static TestScriptMessageItem *
test_script_fixture_try_pop_message (TestScriptFixture * fixture,
                                     guint timeout)
{
  if (g_queue_is_empty (&fixture->messages))
  {
    GSource * source;
```

加载脚本，将在此处执行 [`interceptor`](/posts/2024/frida-gum-interceptor/#interceptor三级跳板与完整控制流总览) 操作，创建跳板等

#### 26. new load task

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L1184-L1185`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L1184-L1185) · `gum_v8_script_load_sync()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:1178-1195" {7-8}
static void
gum_v8_script_load_sync (GumScript * script,
                         GCancellable * cancellable)
{
  auto self = GUM_V8_SCRIPT (script);

  auto task = gum_script_task_new ((GumScriptTaskFunc) gum_v8_script_do_load,
      self, cancellable, NULL, NULL);
  gum_script_task_run_in_js_thread_sync (task,
      gum_v8_script_backend_get_scheduler (self->backend));
  gum_script_task_propagate_pointer (task, NULL);
  g_object_unref (task);
}

static void
gum_v8_script_do_load (GumScriptTask * task,
                       GumV8Script * self,
                       gpointer task_data,
```

又一次构造新的 task，参考从 [第 14 步](#14-new-script-task) 到 [第 23 步](#23-task-func) 这里是几乎完全相同，唯一的不同点是这里调用 gum_v8_script_do_load，略过这部分，直接看 gum_v8_script_do_load

#### 27. execute entrypoint

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L1203`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L1203) · `gum_v8_script_do_load()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:1192-1213" {12}
static void
gum_v8_script_do_load (GumScriptTask * task,
                       GumV8Script * self,
                       gpointer task_data,
                       GCancellable * cancellable)
{
  if (self->state != GUM_SCRIPT_STATE_CREATED)
    goto invalid_operation;

  self->state = GUM_SCRIPT_STATE_LOADING;

  gum_v8_script_execute_entrypoints (self, task);

  return;

invalid_operation:
  {
    gum_script_task_return_error (task,
        g_error_new_literal (
          GUM_ERROR,
          GUM_ERROR_NOT_SUPPORTED,
          "Invalid operation"));
```

这里将执行前面编译的 script，也就是会执行 Interceptor

#### 28. compile bundle script

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L1227`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L1227) · `gum_v8_script_execute_entrypoints()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:1217-1229" {11}
static void
gum_v8_script_execute_entrypoints (GumV8Script * self,
                                   GumScriptTask * task)
{
  bool done;
  {
    ScriptScope scope (self);
    auto isolate = self->isolate;
    auto context = isolate->GetCurrentContext ();

    auto runtime = gum_v8_bundle_new (isolate, gumjs_runtime_modules);
    gum_v8_bundle_run (runtime);
    gum_v8_bundle_free (runtime);
```

编译 bundle 脚本，名字为：frida.js，入参使用十进制存储的，frida.js 在 `tmp-{os}-{arch}/frida-gum/bindings/gumjs/runtime-build-v8/frida.js`

与 [`v8_run_create_script #17`](#17-set-callback) 绑定 v8 和 native 代码不同，这段代码的目的就是执行 gumjs_runtime_modules 中所有模块的 JavaScript 代码，在运行你自己编写的 JavaScript 代码前，先设置好运行环境。这确保了 GumJS 的所有功能在你的代码运行前都已经可用。

#### 29. run bundle

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L1228`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L1228) · `gum_v8_script_execute_entrypoints()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:1227-1238" {2}
auto runtime = gum_v8_bundle_new (isolate, gumjs_runtime_modules);
gum_v8_bundle_run (runtime);
gum_v8_bundle_free (runtime);

auto program = self->program;
if (program->entrypoints != NULL)
{
  auto entrypoints = program->entrypoints;

  auto pending = Array::New (isolate, entrypoints->len);
  for (guint i = 0; i != entrypoints->len; i++)
  {
```

运行 bundle 脚本，这样就把需要的类比如 hexdump 就启动起来了。

Runs the script returning the resulting value. It will be run in the context in which it was created (ScriptCompiler::CompileBound or UnboundScript::BindToCurrentContext())

#### 30. code->Run

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L1268-L1269`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L1268-L1269) · `gum_v8_script_execute_entrypoints()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:1261-1278" {8-9}
        .ToLocalChecked ())
        .ToLocalChecked ();

    done = false;
  }
  else
  {
    auto code = Local<Script>::New (isolate, *program->global_code);
    auto result = code->Run (context);
    _gum_v8_ignore_result (result);

    done = true;
  }
}

if (done)
{
  self->state = GUM_SCRIPT_STATE_LOADED;
```

获取 code 句柄，然后运行，code 是包含我们写的 js 编译出来的字节码或机器码

#### 31. gumjs interceptor attach

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L534`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L534) · `GUMJS_DEFINE_FUNCTION()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:534-544" {1}
GUMJS_DEFINE_FUNCTION (gumjs_interceptor_attach)
{
  if (info.Length () < 3)
  {
    _gum_v8_throw_ascii_literal (isolate, "missing argument");
    return;
  }

  gpointer target;
  GumV8InvocationListener * listener;
  auto target_val = info[0];
```

运行编译后的字节码，其中使用 Interceptor.attach()，会调用到这里，
```c
// Expands to
class GumV8Closure_gumjs_interceptor_attach {
public:
  GumV8Closure_gumjs_interceptor_attach(const FunctionCallbackInfo<Value> &info)
      : module((GumV8Interceptor *)info.Data().As<External>()->Value()),
        core(module->core), args(&_args), info(info), isolate(core->isolate) {
    _args.info = &info;
    _args.core = core;
  }
  void invoke();

protected:
  GumV8Interceptor *module;
  GumV8Core *core;
  const GumV8Args *args;
  const FunctionCallbackInfo<Value> &info;
  Isolate *isolate;
  GumV8Args _args;
};
static void gumjs_interceptor_attach(const FunctionCallbackInfo<Value> &info) {
  GumV8Closure_gumjs_interceptor_attach closure(info);
  closure.invoke();
}
void GumV8Closure_gumjs_interceptor_attach ::invoke()
```

#### 32. parse on_enter/leave

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L576-L578`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L576-L578) · `GUMJS_DEFINE_FUNCTION()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:569-584" {8-10}
  listener = GUM_V8_INVOCATION_LISTENER (l);
}
else
{
  Local<Function> on_enter_js, on_leave_js;
  GumV8CHook on_enter_c, on_leave_c;

  if (!_gum_v8_args_parse (args, "pF*{onEnter?,onLeave?}", &target,
      &on_enter_js, &on_enter_c,
      &on_leave_js, &on_leave_c))
  {
    return;
  }

  if (!on_enter_js.IsEmpty () || !on_leave_js.IsEmpty ())
  {
```

解析获取到编译完的 on_enter 和 on_leave 函数，*_js 是 v8::Function

#### 33. init V8JSCallListener

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L583-L593`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L583-L593) · `GUMJS_DEFINE_FUNCTION()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:579-605" {5-15}
{
  return;
}

if (!on_enter_js.IsEmpty () || !on_leave_js.IsEmpty ())
{
  auto l = GUM_V8_JS_CALL_LISTENER (
      g_object_new (GUM_V8_TYPE_JS_CALL_LISTENER, NULL));
  if (!on_enter_js.IsEmpty ())
    l->on_enter = new Global<Function> (isolate, on_enter_js);
  if (!on_leave_js.IsEmpty ())
    l->on_leave = new Global<Function> (isolate, on_leave_js);

  listener = GUM_V8_INVOCATION_LISTENER (l);
}
else if (on_enter_c != NULL || on_leave_c != NULL)
{
  auto l = GUM_V8_C_CALL_LISTENER (
      g_object_new (GUM_V8_TYPE_C_CALL_LISTENER, NULL));
  l->on_enter = on_enter_c;
  l->on_leave = on_leave_c;

  listener = GUM_V8_INVOCATION_LISTENER (l);
}
else
{
  _gum_v8_throw_ascii_literal (isolate, "expected at least one callback");
```

如果写的是纯 js 代码，那只有 V8::Function，现在绑定到 intercepor 的 listener 上

#### 34. interceptor attach

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L628-L629`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L628-L629) · `GUMJS_DEFINE_FUNCTION()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:621-638" {8-9}
  }
}
else
{
  listener_function_data = NULL;
}

auto attach_ret = gum_interceptor_attach (module->interceptor, target,
    GUM_INVOCATION_LISTENER (listener), listener_function_data);

if (attach_ret == GUM_ATTACH_OK)
{
  auto listener_template_value (Local<Object>::New (isolate,
      *module->invocation_listener_value));
  auto listener_value (listener_template_value->Clone ());
  listener_value->SetAlignedPointerInInternalField (0, listener);

  g_hash_table_add (module->invocation_listeners, listener);
```

到此 binding 部分就结束了，完成了 c++ 到 js 的转换，接下来的部分就是 [`interceptor`](/posts/2024/frida-gum-interceptor/#interceptor三级跳板与完整控制流总览) 了

## v8_run_create_script：GumV8Script 实例化与模块注入

> 函数路径：`gum_create_script_task_new` → `gum_create_script_task_run` → `gum_v8_script_class_init` → `gum_v8_script_iface_init` → `gum_v8_script_init` → `gum_v8_script_constructed` → `gum_create_script_task_run` → `gum_v8_script_create_context` → `_gum_v8_interceptor_init` → `_gum_v8_module_add` → … → `gum_v8_script_create_context` → `gum_v8_script_compile`

### GumV8Script GObject 构造与 V8 Isolate 创建

#### 1. script task

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L338-L342`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L338-L342) · `gum_create_script_task_new()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:331-345" {8-12}
      (GumScriptTaskFunc) gum_create_script_task_run, backend, cancellable,
      callback, user_data);
  gum_script_task_set_task_data (task, d,
      (GDestroyNotify) gum_create_script_data_free);
  return task;
}

static void
gum_create_script_task_run (GumScriptTask * task,
                            GumV8ScriptBackend * self,
                            GumCreateScriptData * d,
                            GCancellable * cancellable)
{
  auto script = GUM_V8_SCRIPT (g_object_new (GUM_V8_TYPE_SCRIPT,
      "name", d->name,
```

task 是在 [`v8_test_interceptor #14`](#14-new-script-task) 中创建的，目的是用来创建 gum_v8_script，这里 Data 包括了需要编译的脚本和名字

#### 2. new script

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L344-L350`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L344-L350) · `gum_create_script_task_run()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:342-360" {3-9}
                            GCancellable * cancellable)
{
  auto script = GUM_V8_SCRIPT (g_object_new (GUM_V8_TYPE_SCRIPT,
      "name", d->name,
      "source", d->source,
      "snapshot", d->snapshot,
      "main-context", gum_script_task_get_context (task),
      "backend", self,
      NULL));
  g_signal_connect_swapped (script, "context-created",
      G_CALLBACK (gum_v8_script_backend_on_context_created), self);
  g_signal_connect_swapped (script, "context-destroyed",
      G_CALLBACK (gum_v8_script_backend_on_context_destroyed), self);

  GError * error = NULL;
  gum_v8_script_create_context (script, &error);

  if (error == NULL)
  {
```

使用 g_object_new 创建 gum_v8_script，将 ScriptData 中的内容设置为 script 的属性

#### 3. class func init

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L236-L240`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L236-L240) · `gum_v8_script_class_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:231-245" {6-10}
static void
gum_v8_script_class_init (GumV8ScriptClass * klass)
{
  auto object_class = G_OBJECT_CLASS (klass);

  object_class->constructed = gum_v8_script_constructed;
  object_class->dispose = gum_v8_script_dispose;
  object_class->finalize = gum_v8_script_finalize;
  object_class->get_property = gum_v8_script_get_property;
  object_class->set_property = gum_v8_script_set_property;

  g_object_class_install_property (object_class, PROP_NAME,
      g_param_spec_string ("name", "Name", "Name", NULL,
      (GParamFlags) (G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY |
      G_PARAM_STATIC_STRINGS)));
```

设置 v8scriptclass 中的构造派发销毁等几个函数

#### 4. class property install

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L242-L263`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L242-L263) · `gum_v8_script_class_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:240-267" {3-24}
object_class->set_property = gum_v8_script_set_property;

g_object_class_install_property (object_class, PROP_NAME,
    g_param_spec_string ("name", "Name", "Name", NULL,
    (GParamFlags) (G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY |
    G_PARAM_STATIC_STRINGS)));
g_object_class_install_property (object_class, PROP_SOURCE,
    g_param_spec_string ("source", "Source", "Source code", NULL,
    (GParamFlags) (G_PARAM_WRITABLE | G_PARAM_CONSTRUCT_ONLY |
    G_PARAM_STATIC_STRINGS)));
g_object_class_install_property (object_class, PROP_SNAPSHOT,
    g_param_spec_boxed ("snapshot", "Snapshot", "Snapshot", G_TYPE_BYTES,
    (GParamFlags) (G_PARAM_WRITABLE | G_PARAM_CONSTRUCT_ONLY |
    G_PARAM_STATIC_STRINGS)));
g_object_class_install_property (object_class, PROP_MAIN_CONTEXT,
    g_param_spec_boxed ("main-context", "MainContext",
    "MainContext being used", G_TYPE_MAIN_CONTEXT,
    (GParamFlags) (G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY |
    G_PARAM_STATIC_STRINGS)));
g_object_class_install_property (object_class, PROP_BACKEND,
    g_param_spec_object ("backend", "Backend", "Backend being used",
    GUM_V8_TYPE_SCRIPT_BACKEND,
    (GParamFlags) (G_PARAM_READWRITE | G_PARAM_CONSTRUCT_ONLY |
    G_PARAM_STATIC_STRINGS)));

gum_v8_script_signals[CONTEXT_CREATED] = g_signal_new ("context-created",
    G_TYPE_FROM_CLASS (klass), G_SIGNAL_RUN_LAST, 0, NULL, NULL,
    g_cclosure_marshal_VOID__POINTER, G_TYPE_NONE, 1, G_TYPE_POINTER);
```

安装一些属性，包括：PROP_NAME，PROP_SOURCE，PROP_SNAPSHOT，PROP_MAIN_CONTEXT，PROP_BACKEND

#### 5. class signal init

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L265-L271`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L265-L271) · `gum_v8_script_class_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:263-279" {3-9}
      G_PARAM_STATIC_STRINGS)));

  gum_v8_script_signals[CONTEXT_CREATED] = g_signal_new ("context-created",
      G_TYPE_FROM_CLASS (klass), G_SIGNAL_RUN_LAST, 0, NULL, NULL,
      g_cclosure_marshal_VOID__POINTER, G_TYPE_NONE, 1, G_TYPE_POINTER);
  gum_v8_script_signals[CONTEXT_DESTROYED] = g_signal_new ("context-destroyed",
      G_TYPE_FROM_CLASS (klass), G_SIGNAL_RUN_LAST, 0, NULL, NULL,
      g_cclosure_marshal_VOID__POINTER, G_TYPE_NONE, 1, G_TYPE_POINTER);
}

static void
gum_v8_script_iface_init (gpointer g_iface,
                          gpointer iface_data)
{
  auto iface = (GumScriptInterface *) g_iface;

  iface->load = gum_v8_script_load;
```

定义了两个信号 "context-created" 和 "context-destroyed"。当特定事件发生时，对象可以发出这些信号，同时连接到这些信号的处理函数可以被运行。

#### 6. impl iface

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L279-L292`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L279-L292) · `gum_v8_script_iface_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:275-297" {5-18}
                          gpointer iface_data)
{
  auto iface = (GumScriptInterface *) g_iface;

  iface->load = gum_v8_script_load;
  iface->load_finish = gum_v8_script_load_finish;
  iface->load_sync = gum_v8_script_load_sync;
  iface->unload = gum_v8_script_unload;
  iface->unload_finish = gum_v8_script_unload_finish;
  iface->unload_sync = gum_v8_script_unload_sync;

  iface->set_message_handler = gum_v8_script_set_message_handler;
  iface->post = gum_v8_script_post;

  iface->set_debug_message_handler = gum_v8_script_set_debug_message_handler;
  iface->post_debug_message = gum_v8_script_post_debug_message;

  iface->get_stalker = gum_v8_script_get_stalker;
}

static void
gum_v8_script_init (GumV8Script * self)
{
```

实现了接口

#### 7. v8 script init

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L296`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L296) · `gum_v8_script_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:295-306" {2}
static void
gum_v8_script_init (GumV8Script * self)
{
  self->state = GUM_SCRIPT_STATE_CREATED;
  self->on_unload = NULL;

  g_mutex_init (&self->inspector_mutex);
  g_cond_init (&self->inspector_cond);
  self->inspector_state = GUM_V8_RUNNING;
  self->context_group_id = 1;

  g_queue_init (&self->debug_messages);
```

继续初始化，设置状态等

#### 8. v8 script constructed

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L313`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L313) · `gum_v8_script_constructed()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:312-320" {2}
static void
gum_v8_script_constructed (GObject * object)
{
  auto self = GUM_V8_SCRIPT (object);

  G_OBJECT_CLASS (gum_v8_script_parent_class)->constructed (object);

  Isolate::CreateParams params;
  params.snapshot_blob = self->snapshot_blob;
```

主要是 v8 引擎的初始化操作，包括初始化 Isolate 以及设置处理各种场景的策略和回调函数等

#### 9. isolate params

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L319-L323`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L319-L323) · `gum_v8_script_constructed()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:315-326" {5-9}
auto self = GUM_V8_SCRIPT (object);

G_OBJECT_CLASS (gum_v8_script_parent_class)->constructed (object);

Isolate::CreateParams params;
params.snapshot_blob = self->snapshot_blob;
params.array_buffer_allocator =
    ((GumV8Platform *) gum_v8_script_backend_get_platform (self->backend))
    ->GetArrayBufferAllocator ();

Isolate * isolate = Isolate::New (params);
isolate->SetData (0, self);
```

设置 v8 isolate params

#### 10. new/init isolate

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L325-L330`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L325-L330) · `gum_v8_script_constructed()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:323-338" {3-8}
    ->GetArrayBufferAllocator ();

Isolate * isolate = Isolate::New (params);
isolate->SetData (0, self);
isolate->SetFatalErrorHandler (gum_v8_script_on_fatal_error);
isolate->SetMicrotasksPolicy (MicrotasksPolicy::kExplicit);
isolate->SetHostImportModuleDynamicallyCallback (gum_import_module);
self->isolate = isolate;

{
  Locker locker (isolate);
  Isolate::Scope isolate_scope (isolate);
  HandleScope handle_scope (isolate);

  auto client = new GumInspectorClient (self);
  self->inspector_client = client;
```

将当前实例指定为隔离区的关联数据。
设置遇到致命错误时的回调函数。
设置微任务的策略。
设置动态导入模块的回调函数。

#### 11. inspector

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L337-L341`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L337-L341) · `gum_v8_script_constructed()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:333-351" {5-9}
    Locker locker (isolate);
    Isolate::Scope isolate_scope (isolate);
    HandleScope handle_scope (isolate);

    auto client = new GumInspectorClient (self);
    self->inspector_client = client;

    auto inspector = V8Inspector::create (isolate, client);
    self->inspector = inspector.release ();
  }
}

static void
gum_v8_script_dispose (GObject * object)
{
  auto self = GUM_V8_SCRIPT (object);
  auto script = GUM_SCRIPT (self);

  gum_v8_script_set_message_handler (script, NULL, NULL, NULL);
```

创建一个监视器的客户端对象，并与隔离区一起创建一个 V8 监视器 (inspector)。这个监视器用于开发者工具协议（DevTools Protocol）。

#### 12. connect signal

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L351-L354`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L351-L354) · `gum_create_script_task_run()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:338-357" {14-17}
static void
gum_create_script_task_run (GumScriptTask * task,
                            GumV8ScriptBackend * self,
                            GumCreateScriptData * d,
                            GCancellable * cancellable)
{
  auto script = GUM_V8_SCRIPT (g_object_new (GUM_V8_TYPE_SCRIPT,
      "name", d->name,
      "source", d->source,
      "snapshot", d->snapshot,
      "main-context", gum_script_task_get_context (task),
      "backend", self,
      NULL));
  g_signal_connect_swapped (script, "context-created",
      G_CALLBACK (gum_v8_script_backend_on_context_created), self);
  g_signal_connect_swapped (script, "context-destroyed",
      G_CALLBACK (gum_v8_script_backend_on_context_destroyed), self);

  GError * error = NULL;
  gum_v8_script_create_context (script, &error);
```

把 context 的创建销毁信号关联到 backend 中的创建与销毁函数，参考 [第 5 步](#5-class-signal-init)

### 创建 Context、注册 Interceptor 模块与类模板

#### 13. create context

源码：[`frida-gum/bindings/gumjs/gumv8scriptbackend.cpp#L357`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8scriptbackend.cpp#L357) · `gum_create_script_task_run()`

```cpp title="frida-gum/bindings/gumjs/gumv8scriptbackend.cpp:354-367" {4}
    G_CALLBACK (gum_v8_script_backend_on_context_destroyed), self);

GError * error = NULL;
gum_v8_script_create_context (script, &error);

if (error == NULL)
{
  gum_script_task_return_pointer (task, script, g_object_unref);
}
else
{
  gum_script_task_return_error (task, error);
  g_object_unref (script);
}
```

创建与初始化 v8 引擎的 v8::Context

#### 14. v8 interceptor init

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L529-L530`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L529-L530) · `gum_v8_script_create_context()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:522-539" {8-9}
    _gum_v8_file_init (&self->file, &self->core, global_templ);
    _gum_v8_checksum_init (&self->checksum, &self->core, global_templ);
    _gum_v8_stream_init (&self->stream, &self->core, global_templ);
    _gum_v8_socket_init (&self->socket, &self->core, global_templ);
#ifdef HAVE_SQLITE
    _gum_v8_database_init (&self->database, &self->core, global_templ);
#endif
    _gum_v8_interceptor_init (&self->interceptor, &self->core,
        global_templ);
    _gum_v8_api_resolver_init (&self->api_resolver, &self->core, global_templ);
    _gum_v8_symbol_init (&self->symbol, &self->core, global_templ);
    _gum_v8_cmodule_init (&self->cmodule, &self->core, global_templ);
    _gum_v8_instruction_init (&self->instruction, &self->core, global_templ);
    _gum_v8_code_writer_init (&self->code_writer, &self->core, global_templ);
    _gum_v8_code_relocator_init (&self->code_relocator, &self->code_writer,
        &self->instruction, &self->core, global_templ);
    _gum_v8_stalker_init (&self->stalker, &self->code_writer,
        &self->instruction, &self->core, global_templ);
```

在 v8::Context 中初始化了非常多内容，这里以 Interceptor 为例

#### 15. interceptor obtain

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L330`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L330) · `_gum_v8_interceptor_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:321-341" {10}
void
_gum_v8_interceptor_init (GumV8Interceptor * self,
                          GumV8Core * core,
                          Local<ObjectTemplate> scope)
{
  auto isolate = core->isolate;

  self->core = core;

  self->interceptor = gum_interceptor_obtain ();

  self->invocation_listeners = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_v8_invocation_listener_destroy);
  self->invocation_context_values = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_v8_invocation_context_free);
  self->invocation_args_values = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_v8_invocation_args_free);
  self->invocation_return_values = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_v8_invocation_return_value_free);
  self->replacement_by_address = g_hash_table_new_full (NULL, NULL, NULL,
      (GDestroyNotify) gum_v8_replace_entry_free);
```

interceptor 的创建和初始化

#### 16. interceptor module

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L346-L348`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L346-L348) · `_gum_v8_interceptor_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:339-358" {8-10}
    (GDestroyNotify) gum_v8_invocation_return_value_free);
self->replacement_by_address = g_hash_table_new_full (NULL, NULL, NULL,
    (GDestroyNotify) gum_v8_replace_entry_free);
self->flush_timer = NULL;

auto module = External::New (isolate, self);

auto interceptor = _gum_v8_create_module ("Interceptor", scope, isolate);
_gum_v8_module_add (module, interceptor, gumjs_interceptor_functions,
    isolate);

auto listener = _gum_v8_create_class ("InvocationListener", nullptr, scope,
    module, isolate);
_gum_v8_class_add (listener, gumjs_invocation_listener_functions, module,
    isolate);
self->invocation_listener = new Global<FunctionTemplate> (isolate, listener);

auto ic = _gum_v8_create_class ("InvocationContext", nullptr, scope,
    module, isolate);
_gum_v8_class_add (ic, gumjs_invocation_context_values, module, isolate);
```

创建并初始化名为 "Interceptor" 的 V8 模块。

然后将源模块对象中定义的函数添加到目标模块对象中。
在这个函数调用中，module 是目标模块，interceptor 是源模块，gumjs_interceptor_functions 是要添加的函数列表。这些操作的环境是 isolate 。这意味着，将给定的函数列表中的函数添加到目标模块，以便在 JavaScript 中可以通过目标模块调用这些函数。

#### 17. set callback

源码：[`frida-gum/bindings/gumjs/gumv8value.cpp#L1889-L1890`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8value.cpp#L1889-L1890) · `_gum_v8_module_add()`

```cpp title="frida-gum/bindings/gumjs/gumv8value.cpp:1880-1902" {10-11}
void
_gum_v8_module_add (Local<External> module,
                    Local<ObjectTemplate> object,
                    const GumV8Function * functions,
                    Isolate * isolate)
{
  auto func = functions;
  while (func->name != NULL)
  {
    object->Set (_gum_v8_string_new_ascii (isolate, func->name),
        FunctionTemplate::New (isolate, func->callback, module));
    func++;
  }
}

Local<FunctionTemplate>
_gum_v8_create_class (const gchar * name,
                      FunctionCallback ctor,
                      Local<ObjectTemplate> scope,
                      Local<External> module,
                      Isolate * isolate)
{
  auto klass = FunctionTemplate::New (isolate, ctor, module);
```

通过 v8::FunctionTemplate 来设置回调函数，这样在 javascript 中就可以使用 Interceptor.{name} 来调用，例如对于 `{"_attach", gumjs_interceptor_attach}`，在 javascript 中使用  `Interceptor._attach` 相当于调用：gumjs_interceptor_attach

参考：https://stackoverflow.com/questions/15731699/how-to-bind-a-stdfunction-to-javascript-v8

#### 18. interceptor class

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L350-L354`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L350-L354) · `_gum_v8_interceptor_init()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:344-364" {7-11}
auto module = External::New (isolate, self);

auto interceptor = _gum_v8_create_module ("Interceptor", scope, isolate);
_gum_v8_module_add (module, interceptor, gumjs_interceptor_functions,
    isolate);

auto listener = _gum_v8_create_class ("InvocationListener", nullptr, scope,
    module, isolate);
_gum_v8_class_add (listener, gumjs_invocation_listener_functions, module,
    isolate);
self->invocation_listener = new Global<FunctionTemplate> (isolate, listener);

auto ic = _gum_v8_create_class ("InvocationContext", nullptr, scope,
    module, isolate);
_gum_v8_class_add (ic, gumjs_invocation_context_values, module, isolate);
NamedPropertyHandlerConfiguration ic_access;
ic_access.setter = gumjs_invocation_context_set_property;
ic_access.data = module;
ic_access.flags = PropertyHandlerFlags::kNonMasking;
ic->InstanceTemplate ()->SetHandler (ic_access);
self->invocation_context = new Global<FunctionTemplate> (isolate, ic);
```

在 scope 中创建了 InvocationListener，然后和 [第 17 步](#17-set-callback) 类似，通过将其中的函数和 native 代码绑定，最后将创建的 FunctionTemplate 的本地引用转化为 `Global<FunctionTemplate>` 的全局引用并将其存储在 self->invocation_listener 中

后面三个也类似的过程

#### 19. v8 context

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L541-L550`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L541-L550) · `gum_v8_script_create_context()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:534-558" {8-17}
_gum_v8_instruction_init (&self->instruction, &self->core, global_templ);
_gum_v8_code_writer_init (&self->code_writer, &self->core, global_templ);
_gum_v8_code_relocator_init (&self->code_relocator, &self->code_writer,
    &self->instruction, &self->core, global_templ);
_gum_v8_stalker_init (&self->stalker, &self->code_writer,
    &self->instruction, &self->core, global_templ);

Local<Context> context (Context::New (isolate, NULL, global_templ));
{
  auto name_buffer = gum_string_buffer_from_utf8 (self->name);
  V8ContextInfo info (context, self->context_group_id,
      name_buffer->string ());
  self->inspector->contextCreated (info);
}
g_signal_emit (self, gum_v8_script_signals[CONTEXT_CREATED], 0, &context);
self->context = new Global<Context> (isolate, context);
Context::Scope context_scope (context);
_gum_v8_core_realize (&self->core);
_gum_v8_kernel_realize (&self->kernel);
_gum_v8_memory_realize (&self->memory);
_gum_v8_module_realize (&self->module);
_gum_v8_process_realize (&self->process);
_gum_v8_thread_realize (&self->thread);
_gum_v8_file_realize (&self->file);
_gum_v8_checksum_realize (&self->checksum);
```

创建一个新的 V8 Context，并将它注册到 Inspector 中，同时发出一个信号，这个信号会触发：gum_v8_script_backend_on_context_created，然后将这个 Context 设置为当前活跃的 Context

gum_v8_script_backend_on_context_created：会把 script 添加到 live_scripts 中

### Realize 模块对象与编译用户脚本

#### 20. interceptor realize

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L564`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L564) · `gum_v8_script_create_context()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:560-574" {5}
    _gum_v8_socket_realize (&self->socket);
#ifdef HAVE_SQLITE
    _gum_v8_database_realize (&self->database);
#endif
    _gum_v8_interceptor_realize (&self->interceptor);
    _gum_v8_api_resolver_realize (&self->api_resolver);
    _gum_v8_symbol_realize (&self->symbol);
    _gum_v8_cmodule_realize (&self->cmodule);
    _gum_v8_instruction_realize (&self->instruction);
    _gum_v8_code_writer_realize (&self->code_writer);
    _gum_v8_code_relocator_realize (&self->code_relocator);
    _gum_v8_stalker_realize (&self->stalker);

    self->program = gum_v8_script_compile (self, isolate, context, error);
  }
```

实现 GumV8Interceptor 类的实例化工作，此过程包括创建一些必要的 JavaScript 对象，它们在 V8 引擎中同时保持了一个全局引用。

这些对象主要包括 InvocationListener, InvocationContext, InvocationArgs 和 InvocationReturn

#### 21. v8 class realize

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L390-L395`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L390-L395) · `_gum_v8_interceptor_realize()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:384-405" {7-12}
void
_gum_v8_interceptor_realize (GumV8Interceptor * self)
{
  auto isolate = self->core->isolate;
  auto context = isolate->GetCurrentContext ();

  auto listener = Local<FunctionTemplate>::New (isolate,
      *self->invocation_listener);
  auto listener_value = listener->GetFunction (context).ToLocalChecked ()
      ->NewInstance (context, 0, nullptr).ToLocalChecked ();
  self->invocation_listener_value =
      new Global<Object> (isolate, listener_value);

  auto ic = Local<FunctionTemplate>::New (isolate, *self->invocation_context);
  auto ic_value = ic->GetFunction (context).ToLocalChecked ()
      ->NewInstance (context, 0, nullptr).ToLocalChecked ();
  self->invocation_context_value = new Global<Object> (isolate, ic_value);

  auto ia = Local<FunctionTemplate>::New (isolate, *self->invocation_args);
  auto ia_value = ia->GetFunction (context).ToLocalChecked ()
      ->NewInstance (context, 0, nullptr).ToLocalChecked ();
  self->invocation_args_value = new Global<Object> (isolate, ia_value);
```

对于 InvocationListener, InvocationContext, InvocationArgs, InvocationReturn，都是通过将其从 `Global<FunctionTemplate>` 转化成一个 `Local<FunctionTemplate>` 对象，然后获取其对应的构造函数，并用这个构造函数创建一个新的 JavaScript 对象实例，并将其再次将其转化为 `Global<Object>` 对象进行持久化。

#### 22. persistent object

源码：[`frida-gum/bindings/gumjs/gumv8interceptor.cpp#L412-L414`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8interceptor.cpp#L412-L414) · `_gum_v8_interceptor_realize()`

```cpp title="frida-gum/bindings/gumjs/gumv8interceptor.cpp:405-423" {8-10}
  self->invocation_args_value = new Global<Object> (isolate, ia_value);

  auto ir = Local<FunctionTemplate>::New (isolate, *self->invocation_return);
  auto ir_value = ir->GetFunction (context).ToLocalChecked ()
      ->NewInstance (context, 0, nullptr).ToLocalChecked ();
  self->invocation_return_value = new Global<Object> (isolate, ir_value);

  self->cached_invocation_context =
      gum_v8_invocation_context_new_persistent (self);
  self->cached_invocation_context_in_use = FALSE;

  self->cached_invocation_args =
      gum_v8_invocation_args_new_persistent (self);
  self->cached_invocation_args_in_use = FALSE;

  self->cached_invocation_return_value =
      gum_v8_invocation_return_value_new_persistent (self);
  self->cached_invocation_return_value_in_use = FALSE;
}
```

创建了三个持久化的 InvocationContext, InvocationArgs 和 InvocationReturn 的实例，这是通过 gum_v8_invocation_context_new_persistent，gum_v8_invocation_args_new_persistent 和 gum_v8_invocation_return_value_new_persistent 函数进行的。这三个对象分别用于存储方法调用的上下文信息，参数信息以及返回值信息，以便在后续的拦截过程中使用。

#### 23. script compile

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L573`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L573) · `gum_v8_script_create_context()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:566-583" {8}
  _gum_v8_symbol_realize (&self->symbol);
  _gum_v8_cmodule_realize (&self->cmodule);
  _gum_v8_instruction_realize (&self->instruction);
  _gum_v8_code_writer_realize (&self->code_writer);
  _gum_v8_code_relocator_realize (&self->code_relocator);
  _gum_v8_stalker_realize (&self->stalker);

  self->program = gum_v8_script_compile (self, isolate, context, error);
}

if (self->program == NULL)
{
  gum_v8_script_destroy_context (self);
  return FALSE;
}

g_free (self->source);
self->source = NULL;
```

前面完成了绑定与实例化，现在编译用户写的 js 脚本

#### 24. Script::Compile

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L718`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L718) · `gum_v8_script_compile()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:711-722" {8}
    .ToLocalChecked ();
ScriptOrigin origin (isolate, resource_name);

auto source_str = String::NewFromUtf8 (isolate, source).ToLocalChecked ();

Local<Script> code;
TryCatch trycatch (isolate);
auto maybe_code = Script::Compile (context, source_str, &origin);
if (maybe_code.ToLocal (&code))
{
  program->global_code = new Global<Script> (isolate, code);
}
```

context 代表当前 v8 中的上下文，前面绑定和实例化都在其中；source_str 是 js 源码，也就是用户编写的待编译源码；ScriptOrigin 用于追踪 JavaScript 源代码的来源。

如果有 code_sign 也就是 iOS 那只能 --jitless，如果是安卓那这里编译出来的是 v8 的字节码，并非机器码

#### 25. program

源码：[`frida-gum/bindings/gumjs/gumv8script.cpp#L721`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/bindings/gumjs/gumv8script.cpp#L721) · `gum_v8_script_compile()`

```cpp title="frida-gum/bindings/gumjs/gumv8script.cpp:718-731" {4}
auto maybe_code = Script::Compile (context, source_str, &origin);
if (maybe_code.ToLocal (&code))
{
  program->global_code = new Global<Script> (isolate, code);
}
else
{
  Local<Message> message = trycatch.Message ();
  Local<Value> exception = trycatch.Exception ();
  String::Utf8Value exception_str (isolate, exception);
  g_set_error (error, GUM_ERROR, GUM_ERROR_FAILED, "Script(line %d): %s",
      message->GetLineNumber (context).FromMaybe (-1), *exception_str);
  goto propagate_error;
}
```

到此，program 就初始化完成了，后面会在 [`v8_test_interceptor #30`](#30-code-run) 中被使用
