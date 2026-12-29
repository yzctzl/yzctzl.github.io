---
title: "Frida Gum Stalker 动态二进制插桩（DBI）源码阅读"
date: 2024-01-23
featured: true
tags: ["Frida", "Reverse", "ARM64", "DBI", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码精读笔记，沿 ARM64 测试用例完整追踪 GumStalker 动态二进制插桩引擎：涵盖手工构造代码页触发 follow_me、ExecCtx 与动态基本块缓存（Slab/Trust Threshold）管理、基本块实时重编译，以及 DefaultTransformer 指令级变换处理。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [frida-gum 16.1.10 (`53bf303`)](https://github.com/frida/frida-gum/tree/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f)，聚焦 ARM64 架构下的 Stalker DBI 主流程（最后一节 `stalker_default_transformer` 保留原笔记中的未完结标记）。

**阅读脉络**：[`stalker_test_call`](#stalker_test_callarm64-测试入口与手工构造跟踪调用) → [`stalker_follow_me`](#stalker_follow_me构建-execctx-与动态块调度) → [`stalker_compile_block`](#stalker_compile_block基本块实时重编译) → [`stalker_default_transformer🚧`](#stalker_default_transformer默认指令变换器)

## stalker_test_call：ARM64 测试入口与手工构造跟踪调用

> 函数路径：`invoke_flat_expecting_return_value` → `test_arm64_stalker_fixture_setup` → `invoke_flat_expecting_return_value` → `test_arm64_stalker_fixture_follow_and_invoke` → `gum_stalker_follow_me` → `test_arm64_stalker_fixture_follow_and_invoke`

### 复制模板代码与初始化 Stalker/Sink

#### 1. dup tpl code

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64.c#L182-L183`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64.c#L182-L183) · `invoke_flat_expecting_return_value()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64.c:174-196" {9-10}
static StalkerTestFunc
invoke_flat_expecting_return_value (TestArm64StalkerFixture * fixture,
                                    GumEventType mask,
                                    guint expected_return_value)
{
  StalkerTestFunc func;
  gint ret;

  func = (StalkerTestFunc) test_arm64_stalker_fixture_dup_code (fixture,
      flat_code, sizeof (flat_code));

  fixture->sink->mask = mask;
  ret = test_arm64_stalker_fixture_follow_and_invoke (fixture, func, -1);
  g_assert_cmpint (ret, ==, expected_return_value);

  return func;
}

static StalkerTestFunc
invoke_flat (TestArm64StalkerFixture * fixture,
             GumEventType mask)
{
  return invoke_flat_expecting_return_value (fixture, mask, 2);
```

传入了 flat_code 代码模板，和模板的大小，在 fixture_dump_code 内部就近申请一块空间，然后把模板代码复制进去，最后设置权限 rx.

这个测试实例的工作逻辑是：通过模板代码构造一个函数，被视作需要 stalker 的函数，然后重新申请一个 page，构造一段 code，完成 follow, call tpl, unfollow，最后调用这段 code。是一种全手工的方式2333

#### 2. new stalker,transformer,sink

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L84-L86`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L84-L86) · `test_arm64_stalker_fixture_setup()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:80-96" {5-7}
static void
test_arm64_stalker_fixture_setup (TestArm64StalkerFixture * fixture,
                                  gconstpointer data)
{
  fixture->stalker = gum_stalker_new ();
  fixture->transformer = NULL;
  fixture->sink = GUM_FAKE_EVENT_SINK (gum_fake_event_sink_new ());

  silence_warnings ();
}

static void
test_arm64_stalker_fixture_teardown (TestArm64StalkerFixture * fixture,
                                     gconstpointer data)
{
  while (gum_stalker_garbage_collect (fixture->stalker))
    g_usleep (10000);
```

根据 TESTENTRY 的展开，首先调用 stalker_fixture_setup，这里先初始化了一个新的 stalker，过程类似：[`g_object_new`](/posts/2024/frida-gum-foundation/#g_object_newgobject-类型声明注册与实例化)，用来保存整个 stalker 中的各类信息。使用相同的方式创建了 sink。transformer 设置为 NULL，留给后面按需创建。

GumStalker：这是Frida Stalker引擎的主要入口点。它负责全局设置，如最小信任阀值，以及启动或停止某个特定线程的跟踪。GumStalker实例提供了跟踪的基本的API，比如开始或停止对线程的跟踪等。

Transformer：此结构用于代码块的实时转换，在Frida中提供了多种转换器以完成不同的目标，你可以选择最适合你需求的转换器。例如，如果你在研究一个应用程序并想在不影响其行为的同时了解更多关于其运行结构的信息，那么你可能需要一个可以生成详尽日志的转换器。

Sink：Sink在这里的主要作用是收集和储存由transformer转换后的代码块和一些额外元信息。在写自己的sink实现时，你可以通过继承基类并实现其中的method来决定如何处理这些信息。

#### 3. follow and invoke

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64.c#L186`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64.c#L186) · `invoke_flat_expecting_return_value()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64.c:174-196" {13}
static StalkerTestFunc
invoke_flat_expecting_return_value (TestArm64StalkerFixture * fixture,
                                    GumEventType mask,
                                    guint expected_return_value)
{
  StalkerTestFunc func;
  gint ret;

  func = (StalkerTestFunc) test_arm64_stalker_fixture_dup_code (fixture,
      flat_code, sizeof (flat_code));

  fixture->sink->mask = mask;
  ret = test_arm64_stalker_fixture_follow_and_invoke (fixture, func, -1);
  g_assert_cmpint (ret, ==, expected_return_value);

  return func;
}

static StalkerTestFunc
invoke_flat (TestArm64StalkerFixture * fixture,
             GumEventType mask)
{
  return invoke_flat_expecting_return_value (fixture, mask, 2);
```

custom invoke code as we want to stalk a deterministic code sequence.

### 动态生成 follow_me / call / unfollow 序列并执行

#### 4. alloc code page

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L142-L144`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L142-L144) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:131-146" {12-14}
static gint
test_arm64_stalker_fixture_follow_and_invoke (TestArm64StalkerFixture * fixture,
                                              StalkerTestFunc func,
                                              gint arg)
{
  GumAddressSpec spec;
  guint8 * code;
  GumArm64Writer cw;
  gint ret;
  GCallback invoke_func;

  spec.near_address = gum_strip_code_pointer (gum_stalker_follow_me);
  spec.max_distance = G_MAXINT32 / 2;
  code = gum_alloc_n_pages_near (1, GUM_PAGE_RW, &spec);

  gum_arm64_writer_init (&cw, code);
```

申请一个 page 用来保存生成的代码

#### 5. writer init

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L146-L150`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L146-L150) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:144-155" {3-7}
code = gum_alloc_n_pages_near (1, GUM_PAGE_RW, &spec);

gum_arm64_writer_init (&cw, code);

gum_arm64_writer_put_push_reg_reg (&cw, ARM64_REG_X29, ARM64_REG_X30);
gum_arm64_writer_put_mov_reg_reg (&cw, ARM64_REG_X29, ARM64_REG_SP);

gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_follow_me), 3,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->transformer),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->sink));
```

写入器初始化；x29/x30 入栈，sp 移动到 x29(fp)。为下面的调用做准备。

#### 6. stalker follow me

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L151-L155`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L151-L155) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:149-167" {3-7}
gum_arm64_writer_put_mov_reg_reg (&cw, ARM64_REG_X29, ARM64_REG_SP);

gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_follow_me), 3,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->transformer),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->sink));

/* call function -int func(int x)- and save address before and after call */
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X0, GUM_ADDRESS (arg));
fixture->last_invoke_calladdr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_call_address_with_arguments (&cw, GUM_ADDRESS (func), 0);
fixture->last_invoke_retaddr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X1, GUM_ADDRESS (&ret));
gum_arm64_writer_put_str_reg_reg_offset (&cw, ARM64_REG_W0, ARM64_REG_X1, 0);

gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_unfollow_me), 1,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker));
```

调用 gum_stalker_follow_me，传入 fixture 中的三个参数。实际上调用的是：`_gum_stalker_do_follow_me`，参考 `gumstalker-arm64-glue.S`

这里是同步情况，拦截了像 recv() 这样的 API 调用，我们希望开始跟踪我们正在执行的线程。在这里，我们只需调用 gum_stalker_follow_me()，它会重新编译其返回地址处的指令，并用第一个重新编译的指令的地址替换返回地址。

对于第二种情况，我们调用 gum_stalker_follow(target_thread_id)，这将挂起目标线程，然后读取其 PC（程序计数器：x86上的EIP或RIP）寄存器并在该处重新编译指令，然后将该线程的 PC 寄存器更新为第一个重新编译指令的地址，最后恢复线程。

[Anatomy of a code tracer](https://medium.com/@oleavr/anatomy-of-a-code-tracer-b081aadb0df8)

#### 7. bl do follow me

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64-glue.S#L10-L21`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64-glue.S#L10-L21) · `gum_stalker_follow_me()`

```asm title="frida-gum/gum/backend-arm64/gumstalker-arm64-glue.S:10-27" {1-12}
gum_stalker_follow_me:
#endif
  stp x29, x30, [sp, -16]!
  mov x29, sp
  mov x3, x30
#ifdef __APPLE__
  bl __gum_stalker_do_follow_me
#else
  bl _gum_stalker_do_follow_me
#endif
  ldp x29, x30, [sp], 16
  br x0

#ifdef __APPLE__
  .globl _gum_stalker_activate
_gum_stalker_activate:
#else
  .globl gum_stalker_activate
```

这是一段汇编胶水，用来粘合调用者对 _gum_stalker_do_follow_me 调用。

x30 就是 lr，传入作为 _gum_stalker_do_follow_me 的最后一个参数

#### 8. last calladdr

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L158-L159`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L158-L159) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:151-162" {8-9}
gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_follow_me), 3,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->transformer),
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->sink));

/* call function -int func(int x)- and save address before and after call */
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X0, GUM_ADDRESS (arg));
fixture->last_invoke_calladdr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_call_address_with_arguments (&cw, GUM_ADDRESS (func), 0);
fixture->last_invoke_retaddr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X1, GUM_ADDRESS (&ret));
```

arg 入 x0，作为参数调用，标记 last_invoke_calladdr

#### 9. call func

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L160`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L160) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:158-163" {3}
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X0, GUM_ADDRESS (arg));
fixture->last_invoke_calladdr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_call_address_with_arguments (&cw, GUM_ADDRESS (func), 0);
fixture->last_invoke_retaddr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X1, GUM_ADDRESS (&ret));
gum_arm64_writer_put_str_reg_reg_offset (&cw, ARM64_REG_W0, ARM64_REG_X1, 0);
```

调用测试，当然这里调用的是模板代码

#### 10. last retaddr

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L161-L163`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L161-L163) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:159-167" {3-5}
fixture->last_invoke_calladdr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_call_address_with_arguments (&cw, GUM_ADDRESS (func), 0);
fixture->last_invoke_retaddr = gum_arm64_writer_cur (&cw);
gum_arm64_writer_put_ldr_reg_address (&cw, ARM64_REG_X1, GUM_ADDRESS (&ret));
gum_arm64_writer_put_str_reg_reg_offset (&cw, ARM64_REG_W0, ARM64_REG_X1, 0);

gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_unfollow_me), 1,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker));
```

调用结束，返回地址标记为 last_invoke_retaddr。ret 保存到 x1，然后 w0,x1 入栈

#### 11. stalker unfollow

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L165-L167`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L165-L167) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:163-170" {3-5}
gum_arm64_writer_put_str_reg_reg_offset (&cw, ARM64_REG_W0, ARM64_REG_X1, 0);

gum_arm64_writer_put_call_address_with_arguments (&cw,
    GUM_ADDRESS (gum_stalker_unfollow_me), 1,
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker));

gum_arm64_writer_put_pop_reg_reg (&cw, ARM64_REG_X29, ARM64_REG_X30);
gum_arm64_writer_put_ret (&cw);
```

调用 gum_stalker_unfollow_me，结束 stalker

#### 12. ret

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L169-L170`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L169-L170) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:167-177" {3-4}
    GUM_ARG_ADDRESS, GUM_ADDRESS (fixture->stalker));

gum_arm64_writer_put_pop_reg_reg (&cw, ARM64_REG_X29, ARM64_REG_X30);
gum_arm64_writer_put_ret (&cw);

gum_arm64_writer_flush (&cw);
gum_memory_mark_code (cw.base, gum_arm64_writer_offset (&cw));
gum_arm64_writer_clear (&cw);

invoke_func =
    GUM_POINTER_TO_FUNCPTR (GCallback, gum_sign_code_pointer (code));
```

弹栈 x29/x30，然后 ret 返回

#### 13. invoke code

源码：[`frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c#L176-L178`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/arch-arm64/stalker-arm64-fixture.c#L176-L178) · `test_arm64_stalker_fixture_follow_and_invoke()`

```c title="frida-gum/tests/core/arch-arm64/stalker-arm64-fixture.c:172-188" {5-7}
  gum_arm64_writer_flush (&cw);
  gum_memory_mark_code (cw.base, gum_arm64_writer_offset (&cw));
  gum_arm64_writer_clear (&cw);

  invoke_func =
      GUM_POINTER_TO_FUNCPTR (GCallback, gum_sign_code_pointer (code));
  invoke_func ();

  gum_free_pages (code);

  return ret;
}

static void
silence_warnings (void)
{
  (void) put_debug_print_pointer;
```

调用刚才写入这段代码，这段代码的汇编示例

```sh
(gdb) x/20i invoke_func
   0x5556ee6000:	stp	x29, x30, [sp, #-16]!
   0x5556ee6004:	mov	x29, sp
   0x5556ee6008:	ldr	x2, 0x5556ee6038 //sink
   0x5556ee600c:	mov	x1, xzr //transformer
   0x5556ee6010:	ldr	x0, 0x5556ee6040 //stalker
   0x5556ee6014:	bl	0x555602e458 <gum_stalker_follow_me>
   0x5556ee6018:	ldr	x0, 0x5556ee6048 // load arg
   0x5556ee601c:	bl	0x5556ee4000 //bl StalkerTestFunc 
   0x5556ee6020:	ldr	x1, 0x5556ee6050
   0x5556ee6024:	str	w0, [x1]
   0x5556ee6028:	ldr	x0, 0x5556ee6040
   0x5556ee602c:	bl	0x5556021d70 <gum_stalker_unfollow_me>
   0x5556ee6030:	ldp	x29, x30, [sp], #16
   0x5556ee6034:	ret
   0x5556ee6038:	tbz	x16, #56, 0x5556ee4c28
   0x5556ee603c:	udf	#127
   0x5556ee6040:	tbz	x0, #55, 0x5556ee2744
   0x5556ee6044:	udf	#127
   0x5556ee6048:	.inst	0xffffffff ; undefined
   0x5556ee604c:	.inst	0xffffffff ; undefined
```

## stalker_follow_me：构建 ExecCtx 与动态块调度

> 函数路径：`_gum_stalker_do_follow_me` → `gum_stalker_create_exec_ctx` → `gum_exec_ctx_new` → `gum_stalker_create_exec_ctx` → `_gum_stalker_do_follow_me` → `gum_exec_ctx_obtain_block_for` → `gum_exec_ctx_maybe_emit_compile_event`

### 创建与初始化 GumExecCtx（Writer / Relocator / Slab）

#### 1. create exec ctx

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L1277-L1278`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L1277-L1278) · `_gum_stalker_do_follow_me()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:1268-1288" {10-11}
gpointer
_gum_stalker_do_follow_me (GumStalker * self,
                           GumStalkerTransformer * transformer,
                           GumEventSink * sink,
                           gpointer ret_addr)
{
  GumExecCtx * ctx;
  gpointer code_address;

  ctx = gum_stalker_create_exec_ctx (self, gum_process_get_current_thread_id (),
      transformer, sink);
  g_private_set (&gum_stalker_exec_ctx_private, ctx);

  ctx->current_block = gum_exec_ctx_obtain_block_for (ctx, ret_addr,
      &code_address);

  if (gum_exec_ctx_maybe_unfollow (ctx, ret_addr))
  {
    gum_stalker_destroy_exec_ctx (self, ctx);
    return ret_addr;
  }
```

exec_ctx 包含了 stalker 执行过程中许多上下文，初始化其中的：sink, transformer, slab 等

#### 2. new exec_ctx

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L1935`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L1935) · `gum_stalker_create_exec_ctx()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:1929-1948" {7}
static GumExecCtx *
gum_stalker_create_exec_ctx (GumStalker * self,
                             GumThreadId thread_id,
                             GumStalkerTransformer * transformer,
                             GumEventSink * sink)
{
  GumExecCtx * ctx = gum_exec_ctx_new (self, thread_id, transformer, sink);

  GUM_STALKER_LOCK (self);
  self->contexts = g_slist_prepend (self->contexts, ctx);
  GUM_STALKER_UNLOCK (self);

  return ctx;
}

static void
gum_stalker_destroy_exec_ctx (GumStalker * self,
                              GumExecCtx * ctx)
{
  GSList * entry;
```

#### 3. alloc exec_ctx

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2080-L2081`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2080-L2081) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2068-2085" {13-14}
static GumExecCtx *
gum_exec_ctx_new (GumStalker * stalker,
                  GumThreadId thread_id,
                  GumStalkerTransformer * transformer,
                  GumEventSink * sink)
{
  GumExecCtx * ctx;
  guint8 * base;
  GumCodeSlab * code_slab;
  GumSlowSlab * slow_slab;
  GumDataSlab * data_slab;

  base = gum_memory_allocate (NULL, stalker->ctx_size, stalker->page_size,
      stalker->is_rwx_supported ? GUM_PAGE_RWX : GUM_PAGE_RW);

  ctx = (GumExecCtx *) base;

  ctx->state = GUM_EXEC_CTX_ACTIVE;
```

申请一段页对齐的空间用来保存 exec_ctx，设置权限 +w

#### 4. init writer,relocator

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2085-L2092`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2085-L2092) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2081-2095" {5-12}
    stalker->is_rwx_supported ? GUM_PAGE_RWX : GUM_PAGE_RW);

ctx = (GumExecCtx *) base;

ctx->state = GUM_EXEC_CTX_ACTIVE;

ctx->stalker = g_object_ref (stalker);
ctx->thread_id = thread_id;

gum_arm64_writer_init (&ctx->code_writer, NULL);
gum_arm64_writer_init (&ctx->slow_writer, NULL);
gum_arm64_relocator_init (&ctx->relocator, NULL, &ctx->code_writer);

if (transformer != NULL)
  ctx->transformer = g_object_ref (transformer);
```

初始化 exec_ctx，包括 code_writer, slow_writer, relocator

#### 5. transform_impl

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2094-L2099`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2094-L2099) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2092-2102" {3-8}
gum_arm64_relocator_init (&ctx->relocator, NULL, &ctx->code_writer);

if (transformer != NULL)
  ctx->transformer = g_object_ref (transformer);
else
  ctx->transformer = gum_stalker_transformer_make_default ();
ctx->transform_block_impl =
    GUM_STALKER_TRANSFORMER_GET_IFACE (ctx->transformer)->transform_block;

if (sink != NULL)
  ctx->sink = g_object_ref (sink);
```

如果外部传入了 transformer 则使用外部的，如果没有新建一个默认的：Creates a default #GumStalkerTransformer that recompiles code without any custom transformations.

#### 6. sink_impl

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2101-L2107`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2101-L2107) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2099-2114" {3-9}
    GUM_STALKER_TRANSFORMER_GET_IFACE (ctx->transformer)->transform_block;

if (sink != NULL)
  ctx->sink = g_object_ref (sink);
else
  ctx->sink = gum_event_sink_make_default ();

ctx->sink_mask = gum_event_sink_query_mask (ctx->sink);
ctx->sink_process_impl = GUM_EVENT_SINK_GET_IFACE (ctx->sink)->process;

ctx->observer = NULL;

ctx->thunks = base + stalker->thunks_offset;
ctx->infect_thunk = ctx->thunks;

gum_spinlock_init (&ctx->code_lock);
```

如果传入了 sink(接收器) 使用传入的，否则创建默认的：Creates a default #GumEventSink that throws away any events directed at it.

#### 7. spinlock

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2114`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2114) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2111-2118" {4}
ctx->thunks = base + stalker->thunks_offset;
ctx->infect_thunk = ctx->thunks;

gum_spinlock_init (&ctx->code_lock);

code_slab = (GumCodeSlab *) (base + stalker->code_slab_offset);
gum_code_slab_init (code_slab, stalker->code_slab_size_initial, 0,
    stalker->page_size);
```

自旋锁与互斥锁有点类似，只是自旋锁不会引起调用者睡眠，如果自旋锁已经被别的执行单元保持，调用者就一直循环在那里看是否该自旋锁的保持者已经释放了锁，”自旋”一词就是因此而得名。由于自旋锁使用者一般保持锁时间非常短，因此选择自旋而不是睡眠是非常必要的，自旋锁的效率远高于互斥锁。

#### 8. slab ini

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2116-L2131`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2116-L2131) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2114-2135" {3-18}
gum_spinlock_init (&ctx->code_lock);

code_slab = (GumCodeSlab *) (base + stalker->code_slab_offset);
gum_code_slab_init (code_slab, stalker->code_slab_size_initial, 0,
    stalker->page_size);
gum_exec_ctx_add_code_slab (ctx, code_slab);

slow_slab = (GumSlowSlab *) (base + stalker->slow_slab_offset);
gum_slow_slab_init (slow_slab, stalker->slow_slab_size_initial, 0,
    stalker->page_size);
gum_exec_ctx_add_slow_slab (ctx, slow_slab);

data_slab = (GumDataSlab *) (base + stalker->data_slab_offset);
gum_data_slab_init (data_slab, stalker->data_slab_size_initial, 0);
gum_exec_ctx_add_data_slab (ctx, data_slab);

ctx->scratch_slab = (GumCodeSlab *) (base + stalker->scratch_slab_offset);
gum_scratch_slab_init (ctx->scratch_slab, stalker->scratch_slab_size);

ctx->mappings = gum_metal_hash_table_new (NULL, NULL);

gum_exec_ctx_ensure_inline_helpers_reachable (ctx);
```

创建和初始化了四个 slab，code_slab 和 slow_slab 主要负责存储预编译过的代码块，data_slab 存储的元数据旨在优化代码执行，scratch_slab 用于存储临时编译的代码。

#### 9. helper reachable

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2135`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2135) · `gum_exec_ctx_new()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2131-2144" {5}
  gum_scratch_slab_init (ctx->scratch_slab, stalker->scratch_slab_size);

  ctx->mappings = gum_metal_hash_table_new (NULL, NULL);

  gum_exec_ctx_ensure_inline_helpers_reachable (ctx);

  ctx->depth = 0;

#ifdef HAVE_LINUX
  ctx->excluded_calls = gum_metal_hash_table_new (NULL, NULL);
#endif

  return ctx;
}
```

调用一遍：minimal_prolog_helper -> minimal_epilog_helper -> full_prolog_helper -> full_epilog_helper 正确调用则不会产生什么影响。

#### 10. append to stalker

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L1938`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L1938) · `gum_stalker_create_exec_ctx()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:1929-1948" {10}
static GumExecCtx *
gum_stalker_create_exec_ctx (GumStalker * self,
                             GumThreadId thread_id,
                             GumStalkerTransformer * transformer,
                             GumEventSink * sink)
{
  GumExecCtx * ctx = gum_exec_ctx_new (self, thread_id, transformer, sink);

  GUM_STALKER_LOCK (self);
  self->contexts = g_slist_prepend (self->contexts, ctx);
  GUM_STALKER_UNLOCK (self);

  return ctx;
}

static void
gum_stalker_destroy_exec_ctx (GumStalker * self,
                              GumExecCtx * ctx)
{
  GSList * entry;
```

添加到 stalker->contexts 的开头，会被首先返回

#### 11. set private

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L1279`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L1279) · `_gum_stalker_do_follow_me()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:1268-1282" {12}
gpointer
_gum_stalker_do_follow_me (GumStalker * self,
                           GumStalkerTransformer * transformer,
                           GumEventSink * sink,
                           gpointer ret_addr)
{
  GumExecCtx * ctx;
  gpointer code_address;

  ctx = gum_stalker_create_exec_ctx (self, gum_process_get_current_thread_id (),
      transformer, sink);
  g_private_set (&gum_stalker_exec_ctx_private, ctx);

  ctx->current_block = gum_exec_ctx_obtain_block_for (ctx, ret_addr,
      &code_address);
```

设置为全局变量

### obtain_block：信任阈值、块编译、映射表与 Sink 消费

#### 12. obtain block

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L1281-L1282`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L1281-L1282) · `_gum_stalker_do_follow_me()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:1279-1291" {3-4}
g_private_set (&gum_stalker_exec_ctx_private, ctx);

ctx->current_block = gum_exec_ctx_obtain_block_for (ctx, ret_addr,
    &code_address);

if (gum_exec_ctx_maybe_unfollow (ctx, ret_addr))
{
  gum_stalker_destroy_exec_ctx (self, ctx);
  return ret_addr;
}

gum_event_sink_start (ctx->sink);
ctx->sink_started = TRUE;
```

代码的重定向将在这里面执行

#### 13. trust_threshold

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2517-L2520`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2517-L2520) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2511-2528" {7-10}
block = gum_metal_hash_table_lookup (ctx->mappings, real_address);
if (block != NULL)
{
  const gint trust_threshold = ctx->stalker->trust_threshold;
  gboolean still_up_to_date;

  still_up_to_date =
      (trust_threshold >= 0 && block->recycle_count >= trust_threshold) ||
      memcmp (block->real_start, gum_exec_block_get_snapshot_start (block),
          block->real_size) == 0;

  gum_spinlock_release (&ctx->code_lock);

  if (still_up_to_date)
  {
    if (trust_threshold > 0)
      block->recycle_count++;
  }
```

代码的重定向是以一个基本块为单位的，基本块以跳转为终结。

当一个块以一个静态分支结束，如 b 0x56，我们可以在目标的重新编译版本上用一个直接分支来进行 backpatch。然而，我们必须非常小心，因为应用程序可能在运行时修改自己的代码。

所以，每次我们准备执行一个块时，我们都会持续检查这个块是否发生了变化，一旦它被成功地循环了信任阈值次数，我们就认为它是可信的，并且在静态分支上使用一个直接分支到重新编译的目标进行后补丁。这样做的开销为零。

#### 14. out of date

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2531`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2531) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2527-2537" {5}
      block->recycle_count++;
  }
  else
  {
    gum_exec_ctx_recompile_block (ctx, block);
  }
}
else
{
  block = gum_exec_block_new (ctx);
  block->real_start = real_address;
```

代码块已经改变，需要重新编译

#### 15. new block

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2536`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2536) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2532-2541" {5}
  }
}
else
{
  block = gum_exec_block_new (ctx);
  block->real_start = real_address;
  gum_exec_block_maybe_inherit_exclusive_access_state (block, block->next);
  gum_exec_ctx_compile_block (ctx, block, real_address, block->code_start,
      GUM_ADDRESS (block->code_start), &block->real_size, &block->code_size,
      &block->slow_size);
```

code_slab，
slow_slab，
data_slab，
原来的空间足够则不必新建，否则创建新的

#### 16. compile block

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2539-L2541`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2539-L2541) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2536-2543" {4-6}
block = gum_exec_block_new (ctx);
block->real_start = real_address;
gum_exec_block_maybe_inherit_exclusive_access_state (block, block->next);
gum_exec_ctx_compile_block (ctx, block, real_address, block->code_start,
    GUM_ADDRESS (block->code_start), &block->real_size, &block->code_size,
    &block->slow_size);
gum_exec_block_commit (block);
gum_exec_block_propagate_exclusive_access_state (block);
```

#### 17. block commit

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2542`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2542) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2540-2545" {3}
    GUM_ADDRESS (block->code_start), &block->real_size, &block->code_size,
    &block->slow_size);
gum_exec_block_commit (block);
gum_exec_block_propagate_exclusive_access_state (block);

gum_metal_hash_table_insert (ctx->mappings, real_address, block);
```

它调用gum_slab_reserve在执行代码块的内存区域预留出块容量这么大的空间，这样紧接着可以安全地写入数据。

在预留出的内存空间写入完成后，通过调用gum_stalker_freeze将这个空间冻结，也就是设置为只读，来避免之后的意外修改。

#### 18. insert to mapping

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2545`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2545) · `gum_exec_ctx_obtain_block_for()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2542-2555" {4}
    gum_exec_block_commit (block);
    gum_exec_block_propagate_exclusive_access_state (block);

    gum_metal_hash_table_insert (ctx->mappings, real_address, block);

    gum_spinlock_release (&ctx->code_lock);

    gum_exec_ctx_maybe_emit_compile_event (ctx, block);
  }

  *code_address = block->code_start;

  return block;
}
```

类似 interceptor 中的 function_by_address，添加 input code address 和 重定向（重编译）的 block，到 ctx->mappings hash table

#### 19. sink process

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2775-L2784`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2775-L2784) · `gum_exec_ctx_maybe_emit_compile_event()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2771-2794" {5-14}
static void
gum_exec_ctx_maybe_emit_compile_event (GumExecCtx * ctx,
                                       GumExecBlock * block)
{
  if ((ctx->sink_mask & GUM_COMPILE) != 0)
  {
    GumEvent ev;

    ev.type = GUM_COMPILE;
    ev.compile.start = block->real_start;
    ev.compile.end = block->real_start + block->real_size;

    ctx->sink_process_impl (ctx->sink, &ev, NULL);
  }
}

gboolean
gum_stalker_iterator_next (GumStalkerIterator * self,
                           const cs_insn ** insn)
{
  GumGeneratorContext * gc = self->generator_context;
  GumArm64Relocator * rl = gc->relocator;
  GumInstruction * instruction;
  gboolean is_first_instruction;
```

a "sink" is generally an entity or component with a method for processing incoming events.

## stalker_compile_block：基本块实时重编译

### 重置输出缓冲、插入探针与调用 Transformer

#### 1. exec_ctx compile block

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2689-L2697`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2689-L2697) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2682-2705" {8-16}
  gum_slab_reserve (&slow_slab->slab, *slow_size);
  gum_stalker_freeze (stalker, slow_start, *slow_size);

  block->code_slab = prev_code_slab;
  block->slow_slab = prev_slow_slab;
}

static void
gum_exec_ctx_compile_block (GumExecCtx * ctx,
                            GumExecBlock * block,
                            gconstpointer input_code,
                            gpointer output_code,
                            GumAddress output_pc,
                            guint * input_size,
                            guint * output_size,
                            guint * slow_size)
{
  GumArm64Writer * cw = &ctx->code_writer;
  GumArm64Writer * cws = &ctx->slow_writer;
  GumArm64Relocator * rl = &ctx->relocator;
  GumGeneratorContext gc;
  GumStalkerIterator iterator;
  GumStalkerOutput output;
  gboolean all_labels_resolved;
```

执行动态重编译代码块的函数

#### 2. out/slow code reset

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2708-L2712`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2708-L2712) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2704-2714" {5-9}
GumStalkerOutput output;
gboolean all_labels_resolved;
gboolean all_slow_labels_resolved;

gum_arm64_writer_reset (cw, output_code);
cw->pc = output_pc;

gum_arm64_writer_reset (cws, block->slow_start);
cws->pc = GUM_ADDRESS (block->slow_start);

gum_arm64_relocator_reset (rl, input_code, cw);
```

重置写入器，让写入器知道向何处写入

#### 3. relocator reset

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2714-L2716`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2714-L2716) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2712-2719" {3-5}
cws->pc = GUM_ADDRESS (block->slow_start);

gum_arm64_relocator_reset (rl, input_code, cw);

gum_ensure_code_readable (input_code, ctx->stalker->page_size);

gc.instruction = NULL;
gc.relocator = rl;
```

设置，重定向器，设置输入代码和输出的写入器；

确保代码是可达的，android 上尝试设置内存 page rwx

#### 4. init gc and iter

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2718-L2732`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2718-L2732) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2716-2738" {3-17}
gum_ensure_code_readable (input_code, ctx->stalker->page_size);

gc.instruction = NULL;
gc.relocator = rl;
gc.code_writer = cw;
gc.slow_writer = cws;
gc.continuation_real_address = NULL;
gc.opened_prolog = GUM_PROLOG_NONE;

iterator.exec_context = ctx;
iterator.exec_block = block;
iterator.generator_context = &gc;

iterator.instruction.ci = NULL;
iterator.instruction.start = NULL;
iterator.instruction.end = NULL;
iterator.requirements = GUM_REQUIRE_NOTHING;

output.writer.arm64 = cw;
output.encoding = GUM_INSTRUCTION_DEFAULT;

gum_arm64_writer_put_ldp_reg_reg_reg_offset (cw, ARM64_REG_X16, ARM64_REG_X17,
    ARM64_REG_SP, 16 + GUM_RED_ZONE_SIZE, GUM_INDEX_POST_ADJUST);
```

初始化 生成上下文 和 代码迭代器。
GumStalkerIterator 是一个用于迭代原始指令的数据结构，也就是说，它提供了一种方法来一次处理一个指令。通过这个迭代器，你可以在输入代码流的每个指令位置停下来，然后观察或修改它们。

#### 5. ldp x16/17

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2737-L2738`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2737-L2738) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2734-2740" {4-5}
output.writer.arm64 = cw;
output.encoding = GUM_INSTRUCTION_DEFAULT;

gum_arm64_writer_put_ldp_reg_reg_reg_offset (cw, ARM64_REG_X16, ARM64_REG_X17,
    ARM64_REG_SP, 16 + GUM_RED_ZONE_SIZE, GUM_INDEX_POST_ADJUST);

gum_exec_block_maybe_write_call_probe_code (block, &gc);
```

在这个函数调用中，寄存器 X16 和 X17 会把数据从 SP 寄存器指向的堆栈内存中加载出来，偏移量为 16 加上红区（Red Zone）大小。
GUM_RED_ZONE_SIZE 在 Frida 中定义为 128 字节，这是 ARM64 ABI 遵循的规定，即在当前栈帧的最低地址和下一个栈帧之间保留 128 字节的空闲区域，称为 "Red Zone"。处理器会保证在没有调整栈指针的情况下，这128字节的区域是安全的。

这里加载 x16/17 是为了进入被hook的函数前保存原有的上下文，防止被污染

#### 6. call probe

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2740`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2740) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2738-2743" {3}
    ARM64_REG_SP, 16 + GUM_RED_ZONE_SIZE, GUM_INDEX_POST_ADJUST);

gum_exec_block_maybe_write_call_probe_code (block, &gc);

ctx->pending_calls++;
ctx->transform_block_impl (ctx->transformer, &iterator, &output);
```

作用是在执行块中可能插入函数调用探针的代码。"可能"的含义是如果在这个执行块中有任何已注册的函数调用探针，那么它就会生成探测代码。这个函数z作为动态二进制插桩（DBI）技术的一部分，用于监控程序的运行情况，例如跟踪函数调用。

#### 7. transform block

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2742-L2744`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2742-L2744) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2740-2747" {3-5}
gum_exec_block_maybe_write_call_probe_code (block, &gc);

ctx->pending_calls++;
ctx->transform_block_impl (ctx->transformer, &iterator, &output);
ctx->pending_calls--;

if (gc.continuation_real_address != NULL)
{
```

调用 transformer 完成指令转换

#### 8. continue real addr

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2746-L2754`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2746-L2754) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2744-2756" {3-11}
ctx->pending_calls--;

if (gc.continuation_real_address != NULL)
{
  GumBranchTarget continue_target = { 0, };

  continue_target.absolute_address = gc.continuation_real_address;
  continue_target.reg = ARM64_REG_INVALID;
  gum_exec_block_write_jmp_transfer_code (block, &continue_target,
      GUM_ENTRYGATE (jmp_continuation), &gc);
}

gum_arm64_writer_put_brk_imm (cw, 14);
```

需要在 read address 上继续执行，jmp 上去

#### 9. put brk

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2756`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2756) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2756-2760" {1}
gum_arm64_writer_put_brk_imm (cw, 14);

all_labels_resolved = gum_arm64_writer_flush (cw);
if (!all_labels_resolved)
  gum_panic ("Failed to resolve labels");
```

放入 brk 执行到此处会触发断点，表示已经完成了动态重编译

#### 10. writer flush

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2758-L2764`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2758-L2764) · `gum_exec_ctx_write_scratch_slab()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2756-2774" {3-9}
  gum_arm64_writer_put_brk_imm (cw, 14);

  all_labels_resolved = gum_arm64_writer_flush (cw);
  if (!all_labels_resolved)
    gum_panic ("Failed to resolve labels");

  all_slow_labels_resolved = gum_arm64_writer_flush (cws);
  if (!all_slow_labels_resolved)
    gum_panic ("Failed to resolve slow labels");

  *input_size = rl->input_cur - rl->input_start;
  *output_size = gum_arm64_writer_offset (cw);
  *slow_size = gum_arm64_writer_offset (cws);
}

static void
gum_exec_ctx_maybe_emit_compile_event (GumExecCtx * ctx,
                                       GumExecBlock * block)
{
```

如果存在未解析的标签，程序会引发panic。

## stalker_default_transformer🚧：默认指令变换器

> 函数路径：`gum_default_stalker_transformer_iface_init` → `gum_default_stalker_transformer_transform_block` → `gum_stalker_iterator_next` → `gum_stalker_iterator_keep` → `gum_exec_block_virtualize_branch_insn` → `gum_stalker_iterator_keep`

### 变换循环、逐条读取指令与事件注入

#### 1. transformer iface init

源码：[`frida-gum/gum/gumstalker.c#L244`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumstalker.c#L244) · `gum_default_stalker_transformer_iface_init()`

```c title="frida-gum/gum/gumstalker.c:238-250" {7}
static void
gum_default_stalker_transformer_iface_init (gpointer g_iface,
                                            gpointer iface_data)
{
  GumStalkerTransformerInterface * iface = g_iface;

  iface->transform_block = gum_default_stalker_transformer_transform_block;
}

static void
gum_default_stalker_transformer_init (GumDefaultStalkerTransformer * self)
{
}
```

由 [`g_object_new`](/posts/2024/frida-gum-foundation/#g_object_newgobject-类型声明注册与实例化) 可知默认的 transform_block_impl 在这里。

#### 2. loop

源码：[`frida-gum/gum/gumstalker.c#L258-L261`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumstalker.c#L258-L261) · `gum_default_stalker_transformer_transform_block()`

```c title="frida-gum/gum/gumstalker.c:254-271" {5-8}
    GumStalkerTransformer * transformer,
    GumStalkerIterator * iterator,
    GumStalkerOutput * output)
{
  while (gum_stalker_iterator_next (iterator, NULL))
  {
    gum_stalker_iterator_keep (iterator);
  }
}

static void
gum_callback_stalker_transformer_class_init (
    GumCallbackStalkerTransformerClass * klass)
{
  GObjectClass * object_class = G_OBJECT_CLASS (klass);

  object_class->finalize = gum_callback_stalker_transformer_finalize;
}
```

循环处理每条指令

#### 3. implicitly requested

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2804-L2808`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2804-L2808) · `gum_stalker_iterator_next()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2797-2811" {8-12}
instruction = self->generator_context->instruction;
is_first_instruction = instruction == NULL;

if (instruction != NULL)
{
  gboolean skip_implicitly_requested;

  skip_implicitly_requested = rl->outpos != rl->inpos;
  if (skip_implicitly_requested)
  {
    gum_arm64_relocator_skip_one (rl);
  }

  if (gum_stalker_iterator_is_out_of_space (self))
  {
```

当重定位器的输出位置（重写后指向的代码位置）和输入位置（被追踪的代码位置）不同时，跳过隐式的请求指令

#### 4. out of space

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2810-L2818`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2810-L2818) · `gum_stalker_iterator_next()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2810-2825" {1-9}
  if (gum_stalker_iterator_is_out_of_space (self))
  {
    gc->continuation_real_address = instruction->end;
    return FALSE;
  }
  else if (!skip_implicitly_requested && gum_arm64_relocator_eob (rl))
  {
    return FALSE;
  }
}

instruction = &self->instruction;

n_read = gum_arm64_relocator_read_one (rl, &instruction->ci);
if (n_read == 0)
  return FALSE;
```

code_slab 空间不够，这个阈值是被追踪的指令块的尺寸 + 2048，或者 end of block 时，返回 false

#### 5. read one

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2823`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2823) · `gum_stalker_iterator_next()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2821-2830" {3}
instruction = &self->instruction;

n_read = gum_arm64_relocator_read_one (rl, &instruction->ci);
if (n_read == 0)
  return FALSE;

instruction->start = GSIZE_TO_POINTER (instruction->ci->address);
instruction->end = instruction->start + instruction->ci->size;

self->generator_context->instruction = instruction;
```

读取一条指令，放入 iter 中的 instruction->ci 中。参考：[`interceptor_pre_trampoline #3`](/posts/2024/frida-gum-interceptor/#3-read-one)

#### 6. block event

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2832-L2836`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2832-L2836) · `gum_stalker_iterator_next()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2828-2846" {5-9}
  instruction->end = instruction->start + instruction->ci->size;

  self->generator_context->instruction = instruction;

  if (is_first_instruction && (self->exec_context->sink_mask & GUM_BLOCK) != 0)
  {
    gum_exec_block_write_block_event_code (self->exec_block, gc,
        GUM_CODE_INTERRUPTIBLE);
  }

  if (insn != NULL)
    *insn = instruction->ci;

  return TRUE;
}

static gboolean
gum_stalker_iterator_is_out_of_space (GumStalkerIterator * self)
{
```

如果是首条指令，并且 sink 需要记录 block，则插入 block event，主要是通过调用：gum_exec_ctx_emit_block_event 然后执行 sink_process_impl

#### 7. exclusive load/store

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2872-L2896`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2872-L2896) · `gum_stalker_iterator_keep()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2868-2896" {5-29}
GumVirtualizationRequirements requirements;

requirements = GUM_REQUIRE_NOTHING;

switch (insn->id)
{
  case ARM64_INS_LDAXR:
  case ARM64_INS_LDAXP:
  case ARM64_INS_LDAXRB:
  case ARM64_INS_LDAXRH:
  case ARM64_INS_LDXR:
  case ARM64_INS_LDXP:
  case ARM64_INS_LDXRB:
  case ARM64_INS_LDXRH:
    block->flags |= GUM_EXEC_BLOCK_HAS_EXCLUSIVE_LOAD;
    break;
  case ARM64_INS_STXR:
  case ARM64_INS_STXP:
  case ARM64_INS_STXRB:
  case ARM64_INS_STXRH:
  case ARM64_INS_STLXR:
  case ARM64_INS_STLXP:
  case ARM64_INS_STLXRB:
  case ARM64_INS_STLXRH:
    block->flags |= GUM_EXEC_BLOCK_HAS_EXCLUSIVE_STORE;
    break;
  default:
    break;
}
```

包含互斥的加载和存储。

ldxr指令：内存独占加载指令。从内存中以独占的方式加载内存地址的值到通用寄存器里；stxr指令：内存独占存储指令。以独占的方式把新的数据存储到内存中。

ldxr是内存加载指令的一种，不过它会通过独占监控器（exclusive monitor）来监控器这个内存的访问，独占监控器会把这个内存地址标记为独占访问模式，保证以独占的方式来访问这个内存地址，不受其他因素的影响。而stxr是有条件的存储指令，它会把新数据写入ldxr指令标记独占访问的内存地址里。

#### 8. GUM EXEC

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2898-L2902`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2898-L2902) · `gum_stalker_iterator_keep()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2898-2912" {1-5}
if ((self->exec_context->sink_mask & GUM_EXEC) != 0 &&
    (block->flags & GUM_EXEC_BLOCK_USES_EXCLUSIVE_ACCESS) == 0)
{
  gum_exec_block_write_exec_event_code (block, gc, GUM_CODE_INTERRUPTIBLE);
}

switch (insn->id)
{
  case ARM64_INS_B:
  case ARM64_INS_BR:
  case ARM64_INS_BRAA:
  case ARM64_INS_BRAAZ:
  case ARM64_INS_BRAB:
  case ARM64_INS_BRABZ:
  case ARM64_INS_BL:
```

GUM_EXEC 竟然是每条指令都插入 sink

### 分支、调用、返回与系统调用指令改写

#### 9. branch insn

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2922`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2922) · `gum_stalker_iterator_keep()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2915-2932" {8}
case ARM64_INS_BLRAAZ:
case ARM64_INS_BLRAB:
case ARM64_INS_BLRABZ:
case ARM64_INS_CBZ:
case ARM64_INS_CBNZ:
case ARM64_INS_TBZ:
case ARM64_INS_TBNZ:
  requirements = gum_exec_block_virtualize_branch_insn (block, gc);
  break;
case ARM64_INS_RET:
case ARM64_INS_RETAA:
case ARM64_INS_RETAB:
  requirements = gum_exec_block_virtualize_ret_insn (block, gc);
  break;
case ARM64_INS_SVC:
  requirements = gum_exec_block_virtualize_sysenter_insn (block, gc);
  break;
case ARM64_INS_SMC:
```

对于跳转指令的处理动态生成代码的核心逻辑

TODO: https://zhuanlan.zhihu.com/p/606152271 , https://zhuanlan.zhihu.com/p/606492395

#### 10. branch target

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4243-L4296`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4243-L4296) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4239-4296" {5-58}
is_conditional = (id == ARM64_INS_B && cc != ARM64_CC_INVALID) ||
    (id == ARM64_INS_CBZ) || (id == ARM64_INS_CBNZ) ||
    (id == ARM64_INS_TBZ) || (id == ARM64_INS_TBNZ);

target.origin_ip = insn->end;

switch (id)
{
  case ARM64_INS_B:
  case ARM64_INS_BL:
    g_assert (op->type == ARM64_OP_IMM);

    target.absolute_address = GSIZE_TO_POINTER (op->imm);
    target.reg = ARM64_REG_INVALID;

    break;
  case ARM64_INS_BR:
  case ARM64_INS_BRAA:
  case ARM64_INS_BRAAZ:
  case ARM64_INS_BRAB:
  case ARM64_INS_BRABZ:
  case ARM64_INS_BLR:
  case ARM64_INS_BLRAA:
  case ARM64_INS_BLRAAZ:
  case ARM64_INS_BLRAB:
  case ARM64_INS_BLRABZ:
    g_assert (op->type == ARM64_OP_REG);

    target.reg = op->reg;

    break;
  case ARM64_INS_CBZ:
  case ARM64_INS_CBNZ:
    op2 = &arm64->operands[1];

    g_assert (op->type == ARM64_OP_REG);
    g_assert (op2->type == ARM64_OP_IMM);

    target.absolute_address = GSIZE_TO_POINTER (op2->imm);
    target.reg = ARM64_REG_INVALID;

    break;
  case ARM64_INS_TBZ:
  case ARM64_INS_TBNZ:
    op2 = &arm64->operands[1];
    op3 = &arm64->operands[2];

    g_assert (op->type == ARM64_OP_REG);
    g_assert (op2->type == ARM64_OP_IMM);
    g_assert (op3->type == ARM64_OP_IMM);

    target.absolute_address = GSIZE_TO_POINTER (op3->imm);
    target.reg = ARM64_REG_INVALID;

    break;
  default:
    g_assert_not_reached ();
}
```

按照指令类型，从指令中读取出跳转目标

#### 11. relocator outpos++

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4314`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4314) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4307-4317" {8}
case ARM64_INS_CBNZ:
case ARM64_INS_TBZ:
case ARM64_INS_TBNZ:
{
  gpointer is_false;
  GumExecCtxReplaceCurrentBlockFunc regular_entry_func, cond_entry_func;

  gum_arm64_relocator_skip_one (gc->relocator);

  is_false =
      GUINT_TO_POINTER ((GPOINTER_TO_UINT (insn->start) << 16) | 0xbeef);
```

重定向器跳过一个位置

#### 12. label

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4316-L4317`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4316-L4317) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4314-4327" {3-4}
gum_arm64_relocator_skip_one (gc->relocator);

is_false =
    GUINT_TO_POINTER ((GPOINTER_TO_UINT (insn->start) << 16) | 0xbeef);

if (is_conditional)
{
  gum_exec_block_close_prolog (block, gc, gc->code_writer);

  regular_entry_func = NULL;

  /* jump to is_false if is_false */
  switch (id)
  {
```

构造一个 label，在条件跳转中用来标记跳转指令

#### 13. put cond insn

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4336-L4339`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4336-L4339) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4329-4349" {8-11}
{
  arm64_cc not_cc;

  g_assert (cc != ARM64_CC_INVALID);
  g_assert (cc > ARM64_CC_INVALID);
  g_assert (cc <= ARM64_CC_NV);

  not_cc = cc + 2 * (cc % 2) - 1;
  gum_arm64_writer_put_b_cond_label (cw, not_cc, is_false);

  cond_entry_func = GUM_ENTRYGATE (jmp_cond_cc);

  break;
}
case ARM64_INS_CBZ:
  gum_arm64_writer_put_cbnz_reg_label (cw, op->reg, is_false);
  cond_entry_func = GUM_ENTRYGATE (jmp_cond_cbz);
  break;
case ARM64_INS_CBNZ:
  gum_arm64_writer_put_cbz_reg_label (cw, op->reg, is_false);
  cond_entry_func = GUM_ENTRYGATE (jmp_cond_cbnz);
```

后面几行的处理也很类似，放置 label，然后将 label 加入 label_refs，写入跳转指令，但 not_cc 含义不清楚。现在还没有具体的操作数。

设置条件入口函数：gum_exec_ctx_replace_current_block_from_jmp_cond_cc

```c
static gpointer gum_exec_ctx_replace_current_block_from_jmp_cond_cc(
    GumExecBlock *block, gpointer start_address, gpointer from_insn) {
  GumExecCtx *ctx = block->ctx;
  if (ctx->observer != ((void *)0))
    gum_stalker_observer_increment_jmp_cond_cc(ctx->observer);
  return gum_exec_ctx_switch_block(ctx, block, start_address, from_insn);
}
```

#### 14. write jmp transfer

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4375-L4389`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4375-L4389) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4368-4395" {8-22}
    if (target.reg != ARM64_REG_INVALID)
      regular_entry_func = GUM_ENTRYGATE (jmp_reg);
    else
      regular_entry_func = GUM_ENTRYGATE (jmp_imm);
    cond_entry_func = NULL;
  }

  gum_exec_block_write_jmp_transfer_code (block, &target,
      is_conditional ? cond_entry_func : regular_entry_func, gc);

  if (is_conditional)
  {
    GumBranchTarget cond_target = { 0, };

    cond_target.absolute_address = insn->end;
    cond_target.reg = ARM64_REG_INVALID;

    gum_arm64_writer_put_label (cw, is_false);

    gum_exec_block_write_jmp_transfer_code (block, &cond_target,
        cond_entry_func, gc);
  }

  break;
}
case ARM64_INS_BL:
case ARM64_INS_BLR:
case ARM64_INS_BLRAA:
```

执行 backpatch，TODO: 深究其细节

#### 15. target exclude

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4415-L4439`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4415-L4439) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4411-4439" {5-29}
        target_is_excluded =
            gum_stalker_is_excluding (ctx->stalker, target.absolute_address);
      }

      if (target_is_excluded)
      {
        GumBranchTarget next_instruction = { 0, };

        gum_exec_block_close_prolog (block, gc, gc->code_writer);

        /*
         * Since write_begin_call() and write_end_call() are implemented as
         * generated code, we can make the necessary updates to the ExecCtx
         * without the overhead of opening and closing a prolog.
         */
        gum_exec_ctx_write_begin_call (ctx, cw, insn->end);
        gum_arm64_relocator_write_one (gc->relocator);
#ifdef HAVE_LINUX
        gum_metal_hash_table_insert (ctx->excluded_calls, cw->code, insn->end);
#endif
        gum_exec_ctx_write_end_call (ctx, cw);

        next_instruction.absolute_address = insn->end;
        next_instruction.reg = ARM64_REG_INVALID;
        gum_exec_block_write_jmp_transfer_code (block, &next_instruction,
            GUM_ENTRYGATE (excluded_call_imm), gc);

        return GUM_REQUIRE_NOTHING;
      }
```

这段代码的功能是处理被排除的指令的情况，它首先准备了下一条指令的信息，然后复制当前被排除的指令，并在必要时将该指令加入到排除列表中。然后生成一个跳转指令，使得执行流可以跳转到下一条指令的位置。

#### 16. write call invoke

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L4442`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L4442) · `gum_exec_block_virtualize_branch_insn()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:4441-4451" {2}
      gum_arm64_relocator_skip_one (gc->relocator);
      gum_exec_block_write_call_invoke_code (block, &target, gc);

      break;
    }
    default:
      g_assert_not_reached ();
  }

  return GUM_REQUIRE_NOTHING;
}
```

#### 17. ret insn

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2927`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2927) · `gum_stalker_iterator_keep()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2920-2931" {8}
case ARM64_INS_TBZ:
case ARM64_INS_TBNZ:
  requirements = gum_exec_block_virtualize_branch_insn (block, gc);
  break;
case ARM64_INS_RET:
case ARM64_INS_RETAA:
case ARM64_INS_RETAB:
  requirements = gum_exec_block_virtualize_ret_insn (block, gc);
  break;
case ARM64_INS_SVC:
  requirements = gum_exec_block_virtualize_sysenter_insn (block, gc);
  break;
```

TODO: https://zhuanlan.zhihu.com/p/606432788

#### 18. sysenter insn

源码：[`frida-gum/gum/backend-arm64/gumstalker-arm64.c#L2930`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/gumstalker-arm64.c#L2930) · `gum_stalker_iterator_keep()`

```c title="frida-gum/gum/backend-arm64/gumstalker-arm64.c:2927-2940" {4}
    requirements = gum_exec_block_virtualize_ret_insn (block, gc);
    break;
  case ARM64_INS_SVC:
    requirements = gum_exec_block_virtualize_sysenter_insn (block, gc);
    break;
  case ARM64_INS_SMC:
  case ARM64_INS_HVC:
    g_assert_not_reached ();
    break;
  default:
    requirements = GUM_REQUIRE_RELOCATION;
}

gum_exec_block_close_prolog (block, gc, gc->code_writer);
```

TODO
