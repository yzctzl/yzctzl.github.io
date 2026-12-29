---
title: "Frida Gum Interceptor（ARM64 Inline Hook）三级跳板与调用分发"
date: 2024-02-19
featured: true
tags: ["Frida", "Reverse", "ARM64", "Hook", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码精读笔记，按原始阅读与实际执行链路完整剖析 frida-gum ARM64 Inline Hook 核心实现：涵盖三级跳板总览、Attach/Replace 事务、三级 Enter/Leave Thunk 汇编构造、指令重定位与二级跳板生成、一级跳板激活写入，以及运行时 Invocation 分发。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [frida-gum 16.1.10 (`53bf303`)](https://github.com/frida/frida-gum/tree/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f)，按「总览 → 挂载/替换 → 构建三级/二级跳板 → 一级跳板激活 → 运行时分发 → 测试用例」顺序串联全部 11 份 Interceptor CodeTour。

**阅读脉络**：[`interceptor`](#interceptor三级跳板与完整控制流总览) → [`interceptor_attach`](#interceptor_attach挂载监听器与事务提交流程) → [`interceptor_replace`](#interceptor_replace函数替换流程) → [`interceptor_instrument`](#interceptor_instrument构建-functioncontext-与延迟激活) → [`interceptor_backend`](#interceptor_backend三级跳板enterleave-thunk汇编构造) → [`interceptor_pre_trampoline`](#interceptor_pre_trampoline指令可重定位性检测) → [`interceptor_trampoline`](#interceptor_trampoline二级跳板trampoline构造) → [`interceptor_activate`](#interceptor_activate一级跳板写入与入口-patch) → [`interceptor_begin_invocation`](#interceptor_begin_invocation进入-hook-的运行时分发) → [`interceptor_end_invocation`](#interceptor_end_invocation离开-hook-的回调与恢复) → [`interceptor_test_listener`](#interceptor_test_listenerandroid-listener-测试用例追踪)

## interceptor：三级跳板与完整控制流总览

> 函数路径：`gum_interceptor_attach` → `gum_interceptor_instrument` → `gum_emit_enter_thunk` → `gum_function_context_find_taken_listener_slot` → `_gum_function_context_begin_invocation` → `gum_emit_epilog` → `gum_emit_leave_thunk` → `_gum_function_context_end_invocation` → `gum_emit_leave_thunk` → `gum_interceptor_instrument` → … → `gum_interceptor_activate` → `_gum_interceptor_backend_activate_trampoline`

### 三级跳板总览与 Begin/End Invocation

#### 1. interceptor instrument

源码：[`frida-gum/gum/guminterceptor.c#L437-L438`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L437-L438) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:430-447" {8-9}
gum_interceptor_ignore_current_thread (self);
GUM_INTERCEPTOR_LOCK (self);
gum_interceptor_transaction_begin (&self->current_transaction);
self->current_transaction.is_dirty = TRUE;

function_address = gum_interceptor_resolve (self, function_address);

function_ctx = gum_interceptor_instrument (self, GUM_INTERCEPTOR_TYPE_DEFAULT,
    function_address, &error);

if (function_ctx == NULL)
  goto instrumentation_error;

if (gum_function_context_has_listener (function_ctx, listener))
  goto already_attached;

gum_function_context_add_listener (function_ctx, listener,
    listener_function_data);
```

拦截器指令的构造，主要是多级跳板的构建：[`interceptor_instrument`](#interceptor_instrument构建-functioncontext-与延迟激活)

#### 2. backend_create

源码：[`frida-gum/gum/guminterceptor.c#L872-L873`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L872-L873) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:865-886" {8-9}
    return NULL;
  }
  return ctx;
}

if (self->backend == NULL)
{
  self->backend =
      _gum_interceptor_backend_create (&self->mutex, &self->allocator);
}

ctx = gum_function_context_new (self, function_address, type);

if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
  if (!_gum_interceptor_backend_claim_grafted_trampoline (self->backend, ctx))
    goto policy_violation;
}
else
{
  if (!_gum_interceptor_backend_create_trampoline (self->backend, ctx))
    goto wrong_signature;
```

构造 thunks，可以被称作：三级跳板；

一级跳板的作用是从被 hook 位置跳转到 trampoline 上，其在 [`interceptor_activate`](#interceptor_activate一级跳板写入与入口-patch) 被写入；

trampoline 可被称为二级跳板，主要包括三部分：enter_thunk, leave_thunk, 重写的被 hook 函数的被覆盖的部分（被称作：on_invoke_trampoline），前两者的作用是在 thunk 调用中传递 function_ctx(x17)，这部分包含在：[`interceptor_trampoline`](#interceptor_trampoline二级跳板trampoline构造)

thunks 可被称为三级跳板，它通过 [`interceptor_backend #6`](#6-emit-thunks) 而被释放到内存，将在其中构造完整的 begin_invocation/end_incovation 调用；

invocation 是整个拦截器的核心，on_enter/on_leave/replacement 都在此分发。

前三个跳板主要是为了调用 invocation，通过这三级跳版，完成了控制流从被拦截函数到 frida-gum 中的 invocation 的切换。

#### 3. call begin with args

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1054-L1059`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1054-L1059) · `gum_emit_enter_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1042-1070" {13-18}
static void
gum_emit_enter_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X2, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT + G_STRUCT_OFFSET (GumCpuContext, lr));
  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X3, ARM64_REG_SP,
      GUM_FRAME_OFFSET_NEXT_HOP);

  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_begin_invocation), 4,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2,
      GUM_ARG_REGISTER, ARM64_REG_X3);

  gum_emit_epilog (aw);
}

static void
gum_emit_leave_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
```

构造一个函数调用的汇编代码，也就是 invocation，是带参数的，参数由可变参数来传递，在寄存器 x17, x1, x2, x3 中，对应：
`GumFunctionContext *function_ctx, GumCpuContext *cpu_context, gpointer *caller_ret_addr, gpointer *next_hop`。

x17 保存的是 function_ctx 它是从二级跳板传来的 [`interceptor_trampoline #6`](#6-br-enter_thunk)。
next_hop 指向下一跳地址，会在 begin_invocation 中赋值。
caller_ret_address 指向执行完 br x16，之后的返回地址。
[`interceptor_begin_invocation`](#interceptor_begin_invocation进入-hook-的运行时分发)

注意：这里是 bl/blr 所以执行 begin_invocation 完毕之后，还会回来继续执行，同样之后的 leave_thunk 也是。
注意：x2/x3 都是指向栈中空间的，所以任何对 caller_ret_address/next_hop 的修改都是对栈中数据的修改，它们会被 emit_epilog 再次恢复出来。

#### 4. begin invocation

源码：[`frida-gum/gum/guminterceptor.c#L1470-L1474`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1470-L1474) · `gum_function_context_find_taken_listener_slot()`

```c title="frida-gum/gum/guminterceptor.c:1463-1483" {8-12}
    if (*slot != NULL)
      return slot;
  }

  return NULL;
}

void
_gum_function_context_begin_invocation (GumFunctionContext * function_ctx,
                                        GumCpuContext * cpu_context,
                                        gpointer * caller_ret_addr,
                                        gpointer * next_hop)
{
  GumInterceptor * interceptor;
  InterceptorThreadContext * interceptor_ctx;
  GumInvocationStack * stack;
  GumInvocationStackEntry * stack_entry;
  GumInvocationContext * invocation_ctx = NULL;
  gint system_error;
  gboolean invoke_listeners = TRUE;
  gboolean will_trap_on_leave;
```

控制权的转移过程为：从被 hook 的函数转移到 trampoline，然后再转移到 frida-gum 的该函数中。

#### 5. invoke listener on_enter

源码：[`frida-gum/gum/guminterceptor.c#L1576-L1580`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1576-L1580) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1569-1592" {8-12}
      state.point_cut = GUM_POINT_ENTER;
      state.entry = listener_entry;
      state.interceptor_ctx = interceptor_ctx;
      state.invocation_data = stack_entry->listener_invocation_data[i];
      invocation_ctx->backend->data = &state;

#ifndef GUM_DIET
      if (listener_entry->listener_interface->on_enter != NULL)
      {
        listener_entry->listener_interface->on_enter (
            listener_entry->listener_instance, invocation_ctx);
      }
#else
      gum_invocation_listener_on_enter (listener_entry->listener_instance,
          invocation_ctx);
#endif
    }

    system_error = invocation_ctx->system_error;
  }

  if (!will_trap_on_leave && invoke_listeners)
  {
    gum_invocation_stack_pop (interceptor_ctx->stack);
```

执行监听器的 on_enter 函数

#### 6. ret reg

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1149`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1149) · `gum_emit_epilog()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1143-1153" {7}
  /* Restore vector registers */
  for (i = 0; i != 32; i += 2)
    gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_Q0 + i, ARM64_REG_Q1 + i);

  gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_X16, ARM64_REG_X17);
#ifndef HAVE_PTRAUTH
  gum_arm64_writer_put_ret_reg (aw, ARM64_REG_X16);
#else
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);
#endif
}
```

在恢复上下文后有很多寄存器都没有变化，其中两个可能发生了改变：cpuctx 中的 lr 和 next_hop。

前者用来决定 ret x16 执行完后的返回地址；后者决定监听器 on_enter 完成后要执行的内容，可能是：被重写的函数或者替换函数。

**在这里将会调用替换后的函数或者重写后的被 hook 函数**。

#### 7. call end with address

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1074-L1078`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1074-L1078) · `gum_emit_leave_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1064-1086" {11-15}
static void
gum_emit_leave_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X2, ARM64_REG_SP,
      GUM_FRAME_OFFSET_NEXT_HOP);

  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_end_invocation), 3,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2);

  gum_emit_epilog (aw);
}

static void
gum_emit_prolog (GumArm64Writer * aw)
{
  gint i;
```

同 [第 11 步](#11-br-enter_thunk) [第 12 步](#12-br-leave_thunk) 的相同，将参数移动到 x0-x2，然后调用 [`interceptor_end_invocation`](#interceptor_end_invocation离开-hook-的回调与恢复)。

#### 8. invoke listener on_leave

源码：[`frida-gum/gum/guminterceptor.c#L1691-L1695`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1691-L1695) · `_gum_function_context_end_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1684-1704" {8-12}
    state.point_cut = GUM_POINT_LEAVE;
    state.entry = listener_entry;
    state.interceptor_ctx = interceptor_ctx;
    state.invocation_data = stack_entry->listener_invocation_data[i];
    invocation_ctx->backend->data = &state;

#ifndef GUM_DIET
    if (listener_entry->listener_interface->on_leave != NULL)
    {
      listener_entry->listener_interface->on_leave (
          listener_entry->listener_instance, invocation_ctx);
    }
#else
    gum_invocation_listener_on_leave (listener_entry->listener_instance,
        invocation_ctx);
#endif
  }

  gum_thread_set_system_error (invocation_ctx->system_error);

  gum_invocation_stack_pop (interceptor_ctx->stack);
```

中间这段和 06 非常类似，初始化了传入的两个参数，然后调用 on_leave 监听器

#### 9. emit epilog

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1080`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1080) · `gum_emit_leave_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1074-1086" {7}
  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_end_invocation), 3,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2);

  gum_emit_epilog (aw);
}

static void
gum_emit_prolog (GumArm64Writer * aw)
{
  gint i;
```

返回被拦截函数的调用者

### 二级跳板生成与指令重定位

#### 10. create trampoline

源码：[`frida-gum/gum/guminterceptor.c#L885`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L885) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:878-894" {8}
if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
  if (!_gum_interceptor_backend_claim_grafted_trampoline (self->backend, ctx))
    goto policy_violation;
}
else
{
  if (!_gum_interceptor_backend_create_trampoline (self->backend, ctx))
    goto wrong_signature;
}

g_hash_table_insert (self->function_by_address, function_address, ctx);

gum_interceptor_transaction_schedule_update (&self->current_transaction, ctx,
    gum_interceptor_activate);

return ctx;
```

创建二级跳板

#### 11. br enter_thunk

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L742-L745`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L742-L745) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:737-751" {6-9}
  gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_X0, ARM64_REG_LR);
}

if (ctx->type != GUM_INTERCEPTOR_TYPE_FAST)
{
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
      GUM_ADDRESS (gum_sign_code_pointer (self->enter_thunk)));
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

  ctx->on_leave_trampoline = gum_arm64_writer_cur (aw);

  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
      GUM_ADDRESS (gum_sign_code_pointer (self->leave_thunk)));
```

写入二级跳板指令：x17 设置为 ctx 地址，注意：ctx 是 frida-gum 中创建的，在跳板中直接被使用，而跳板在 slice 中和 gum 大概率并不在一块内存。

br x16 进入三级跳板

#### 12. br leave_thunk

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L749-L752`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L749-L752) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:745-762" {5-8}
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

  ctx->on_leave_trampoline = gum_arm64_writer_cur (aw);

  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
      GUM_ADDRESS (gum_sign_code_pointer (self->leave_thunk)));
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);
}

ctx->on_invoke_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));

gum_arm64_relocator_reset (ar, function_address, aw);

signature = g_string_sized_new (16);
```

写入二级跳板指令：x17 保存 ctx，br leave_thunk

#### 13. read lr => load caller

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L795-L796`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L795-L796) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:788-809" {8-9}
 *
 * This is however a bit risky done blindly, so we try to limit the
 * scope to the bare minimum. A potentially better longer term solution
 * is to analyze the function and patch each point of return, so we don't
 * have to replace LR on entry. That is however a bit complex, so we
 * opt for this simpler solution for now.
 */
is_eligible_for_lr_rewriting = strcmp (signature->str, "mov;b") == 0 ||
    g_str_has_prefix (signature->str, "stp;mov;mov;bl");

g_string_free (signature, TRUE);

if (is_eligible_for_lr_rewriting)
{
  const cs_insn * insn;

  while ((insn = gum_arm64_relocator_peek_next_write_insn (ar)) != NULL)
  {
    if (insn->id == ARM64_INS_MOV &&
        insn->detail->arm64.operands[1].reg == ARM64_REG_LR)
    {
      arm64_reg dst_reg = insn->detail->arm64.operands[0].reg;
```

部分函数会使用 lr：比如 dlopen 会根据被调用者来判断特定的库是否允许被调用者使用，但我们可能会修改 lr，所以我们把 lr 读替换为 load 真实的调用者。

这样盲目地做有一些风险，因此我们尽量将其范围限制在最小的情况下。一个潜在更好的长期解决方案是分析函数并修补每个返回点，以便我们不必在入口处替换 LR。然而，这样做有些复杂，因此我们目前选择了这个更简单的解决方案。

#### 14. relocator write all

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L852`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L852) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:845-856" {8}
    {
      gum_arm64_relocator_write_one (ar);
    }
  }
}
else
{
  gum_arm64_relocator_write_all (ar);
}

if (!ar->eoi)
{
```

重定位器全部写入，对于其中的偏移 imm，需要重写，其他的原样写入。

#### 15. resume func

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L855-L863`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L855-L863) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:852-872" {4-12}
    gum_arm64_relocator_write_all (ar);
  }

  if (!ar->eoi)
  {
    GumAddress resume_at;

    resume_at = gum_sign_code_address (
        GUM_ADDRESS (function_address) + reloc_bytes);
    gum_arm64_writer_put_ldr_reg_address (aw, data->scratch_reg, resume_at);
    gum_arm64_writer_put_br_reg (aw, data->scratch_reg);
  }

  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);

  ctx->overwritten_prologue_len = reloc_bytes;
  gum_memcpy (ctx->overwritten_prologue, function_address, reloc_bytes);

  return TRUE;
}
```

resume_at 指向被覆盖指令的下一个地址，然后 br 跳转，表示让被 hook 函数在执行完重写的那部分之后继续执行。

### 事务提交与激活写入

#### 16. task->func()

源码：[`frida-gum/gum/guminterceptor.c#L1078-L1079`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1078-L1079) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1072-1089" {7-8}
  for (i = 0; i != pending->len; i++)
  {
    GumUpdateTask * update;

    update = &g_array_index (pending, GumUpdateTask, i);

    update->func (interceptor, update->ctx,
        _gum_interceptor_backend_get_function_address (update->ctx));
  }
}

if (!rwx_supported)
{
  for (cur = addresses; cur != NULL; cur = cur->next)
  {
    gpointer target_page = cur->data;

    gum_mprotect (target_page, page_size, GUM_PAGE_RX);
```

两层遍历，让所有 pending_update_tasks 中的 tasks 都执行。

#### 17. interceptor_activate

源码：[`frida-gum/gum/guminterceptor.c#L915-L917`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L915-L917) · `gum_interceptor_activate()`

```c title="frida-gum/gum/guminterceptor.c:914-927" {2-4}
static void
gum_interceptor_activate (GumInterceptor * self,
                          GumFunctionContext * ctx,
                          gpointer prologue)
{
  if (ctx->destroyed)
    return;

  g_assert (!ctx->activated);
  ctx->activated = TRUE;

  _gum_interceptor_backend_activate_trampoline (self->backend, ctx,
      prologue);
}
```

该函数用于激活跳板，在 transaction end 中被调用 也就是 update task 中的 func

三个参数分别为：拦截器，函数上下文，被 hook 函数地址

#### 18. writer flush

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L965`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L965) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:958-977" {8}
        gum_arm64_writer_put_br_reg (aw, data->scratch_reg);
        break;
      default:
        g_assert_not_reached ();
    }
  }

  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= data->redirect_code_size);
}

void
_gum_interceptor_backend_deactivate_trampoline (GumInterceptorBackend * self,
                                                GumFunctionContext * ctx,
                                                gpointer prologue)
{
#ifdef HAVE_DARWIN
  if (ctx->grafted_hook != NULL)
  {
    _gum_grafted_hook_deactivate (ctx->grafted_hook);
```

## interceptor_attach：挂载监听器与事务提交流程

> 函数路径：`gum_interceptor_attach` → `gum_code_allocator_commit` → `gum_interceptor_transaction_end`

### 忽略当前线程、开启事务与挂载 Listener

#### 1. ignore current thread

源码：[`frida-gum/gum/guminterceptor.c#L430`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L430) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:420-433" {11}
GumAttachReturn
gum_interceptor_attach (GumInterceptor * self,
                        gpointer function_address,
                        GumInvocationListener * listener,
                        gpointer listener_function_data)
{
  GumAttachReturn result = GUM_ATTACH_OK;
  GumFunctionContext * function_ctx;
  GumInstrumentationError error;

  gum_interceptor_ignore_current_thread (self);
  GUM_INTERCEPTOR_LOCK (self);
  gum_interceptor_transaction_begin (&self->current_transaction);
  self->current_transaction.is_dirty = TRUE;
```

获取（不存在就新建）线程上下文：thread context，对其中 ignore_level++。

ignore_level 可以理解为跟踪线程当前在拦截器（Interceptor）地址空间中的深度，如果我们调用了一个正在被 Intercepted/Hooked 的函数，并且这个函数自己又调用了另外一个被 Hook 的函数，那这两次的调用其实是有层级的。而在代码中，这种深度就是利用 ignore_level 来进行标记和追踪的。

每次进入一个新的拦截函数时，ignore_level 会增加，每次退出的时候，ignore_level 会减少。这样我们就可以保证在同一个线程中的多次拦截操作不会相互干扰，不会出现递归或者是循环调用。

#### 2. transaction begin

源码：[`frida-gum/gum/guminterceptor.c#L432`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L432) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:430-435" {3}
gum_interceptor_ignore_current_thread (self);
GUM_INTERCEPTOR_LOCK (self);
gum_interceptor_transaction_begin (&self->current_transaction);
self->current_transaction.is_dirty = TRUE;

function_address = gum_interceptor_resolve (self, function_address);
```

开始 Transaction（事务），一个事务要么完整执行，要么完全不执行，不可执行一部分。拦截器的一次 attach 或者 replace 就是一个事务。这是一种保证系统稳定和避免错动作的机制。

#### 3. interceptor resolve

源码：[`frida-gum/gum/guminterceptor.c#L435`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L435) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:432-438" {4}
gum_interceptor_transaction_begin (&self->current_transaction);
self->current_transaction.is_dirty = TRUE;

function_address = gum_interceptor_resolve (self, function_address);

function_ctx = gum_interceptor_instrument (self, GUM_INTERCEPTOR_TYPE_DEFAULT,
    function_address, &error);
```

function_address 如果已经包含在 function_by_address 中则直接返回，不在其中则需要反汇编解析，如果是 `b #imm` 则返回 imm。

function_by_address 主要用于存储和管理已经被 Hook 的函数及其相关的上下文信息（所有被 hook 的函数都被封装为 _GumFunctionContext 的上下文），这些是通过函数的地址来区分和索引的。保持追踪到的 Hook 函数的唯一性，避免重复 Hook 同一函数地址。

如果 hook 到跳转上，则跳转的目标被视为需要被 hook 的函数。

#### 4. interceptor instrument

源码：[`frida-gum/gum/guminterceptor.c#L437-L438`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L437-L438) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:435-444" {3-4}
function_address = gum_interceptor_resolve (self, function_address);

function_ctx = gum_interceptor_instrument (self, GUM_INTERCEPTOR_TYPE_DEFAULT,
    function_address, &error);

if (function_ctx == NULL)
  goto instrumentation_error;

if (gum_function_context_has_listener (function_ctx, listener))
  goto already_attached;
```

拦截器指令的构造，主要是多级跳板的构建：[`interceptor_instrument`](#interceptor_instrument构建-functioncontext-与延迟激活)

#### 5. has listener

源码：[`frida-gum/gum/guminterceptor.c#L443`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L443) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:440-447" {4}
if (function_ctx == NULL)
  goto instrumentation_error;

if (gum_function_context_has_listener (function_ctx, listener))
  goto already_attached;

gum_function_context_add_listener (function_ctx, listener,
    listener_function_data);
```

如果当前函数的上下文中包含这个监听器，那就无需再次添加

#### 6. add listener

源码：[`frida-gum/gum/guminterceptor.c#L447`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L447) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:443-457" {5}
  if (gum_function_context_has_listener (function_ctx, listener))
    goto already_attached;

  gum_function_context_add_listener (function_ctx, listener,
      listener_function_data);

  goto beach;

instrumentation_error:
  {
    switch (error)
    {
      case GUM_INSTRUMENTATION_ERROR_WRONG_SIGNATURE:
        result = GUM_ATTACH_WRONG_SIGNATURE;
        break;
```

添加用户自定义的监听器到函数上下文中：
1. 取出旧的监听器表
2. 新建一个监听器表，并把旧的全都拷贝一份保存其中
3. 把当前监听器放入新表
4. 更新上下文
5. 把旧表添加到待销毁任务表中，这是一个 transaction 维护的表，做垃圾回收的任务

### 事务结束、内存权限修改与指令缓存刷新

#### 7. transaction end

源码：[`frida-gum/gum/guminterceptor.c#L476-L478`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L476-L478) · `gum_interceptor_attach()`

```c title="frida-gum/gum/guminterceptor.c:469-488" {8-10}
already_attached:
  {
    result = GUM_ATTACH_ALREADY_ATTACHED;
    goto beach;
  }
beach:
  {
    gum_interceptor_transaction_end (&self->current_transaction);
    GUM_INTERCEPTOR_UNLOCK (self);
    gum_interceptor_unignore_current_thread (self);

    return result;
  }
}

void
gum_interceptor_detach (GumInterceptor * self,
                        GumInvocationListener * listener)
{
  GHashTableIter iter;
```

事务结束，ignore_level--，注入跳板，下面跟进

#### 8. commit pages

源码：[`frida-gum/gum/gumcodeallocator.c#L209-L227`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumcodeallocator.c#L209-L227) · `gum_code_allocator_commit()`

```c title="frida-gum/gum/gumcodeallocator.c:200-227" {10-28}
gum_code_allocator_commit (GumCodeAllocator * self)
{
  gboolean rwx_supported;
  GSList * cur;
  GHashTableIter iter;
  gpointer key;

  rwx_supported = gum_query_is_rwx_supported ();

  for (cur = self->uncommitted_pages; cur != NULL; cur = cur->next)
  {
    GumCodePages * pages = cur->data;
    GumCodeSegment * segment = pages->segment;

    if (segment != NULL)
    {
      gum_code_segment_realize (segment);
      gum_code_segment_map (segment, 0,
          gum_code_segment_get_virtual_size (segment),
          gum_code_segment_get_address (segment));
    }
    else
    {
      gum_mprotect (pages->data, pages->size, GUM_PAGE_RX);
    }
  }
  g_slist_free (self->uncommitted_pages);
  self->uncommitted_pages = NULL;
```

主要作用是将之前未提交的代码段进行提交和映射，同时处理一些申请的内存空间的权限使 pages 可执行

#### 9. clear cache

源码：[`frida-gum/gum/gumcodeallocator.c#L229-L236`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumcodeallocator.c#L229-L236) · `gum_code_allocator_commit()`

```c title="frida-gum/gum/gumcodeallocator.c:227-239" {3-10}
self->uncommitted_pages = NULL;

g_hash_table_iter_init (&iter, self->dirty_pages);
while (g_hash_table_iter_next (&iter, &key, NULL))
{
  GumCodePages * pages = key;

  gum_clear_cache (pages->data, pages->size);
}
g_hash_table_remove_all (self->dirty_pages);

if (!rwx_supported)
{
```

aarch64 的 instruction cache 并不是和 x86/x86_64 一样同步更新的，在内存中指令更新时，aarch64 icache 中的指令依旧是原来旧的。

手动更新 icache 中的指令。这样 page 就是 dirty 了。

icache 不自动还可用来检测虚拟机，可以参考：[基于Cache的Android模拟器检测](https://www.wireghost.cn/2018/03/10/%E5%9F%BA%E4%BA%8ECache%E7%9A%84Android%E6%A8%A1%E6%8B%9F%E5%99%A8%E6%A3%80%E6%B5%8B/)

#### 10. unref free slices

源码：[`frida-gum/gum/gumcodeallocator.c#L238-L242`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumcodeallocator.c#L238-L242) · `gum_code_allocator_commit()`

```c title="frida-gum/gum/gumcodeallocator.c:236-252" {3-7}
  g_hash_table_remove_all (self->dirty_pages);

  if (!rwx_supported)
  {
    g_list_foreach (self->free_slices, (GFunc) gum_code_pages_unref, NULL);
    self->free_slices = NULL;
  }
}

static GumCodeSlice *
gum_code_allocator_try_alloc_batch_near (GumCodeAllocator * self,
                                         const GumAddressSpec * spec)
{
  GumCodeSlice * result = NULL;
  gboolean rwx_supported, code_segment_supported;
  gsize page_size, size_in_pages, size_in_bytes;
  GumCodeSegment * segment;
```

如果当前的环境不支持 rwx 权限的内存（即读写执行内存），那就会选择释放所有这些空闲的内存切片

#### 11. transaction reinit

源码：[`frida-gum/gum/guminterceptor.c#L1002-L1005`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1002-L1005) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:995-1011" {8-11}
if (g_queue_is_empty (self->pending_destroy_tasks) &&
    g_hash_table_size (self->pending_update_tasks) == 0)
{
  interceptor->current_transaction.is_dirty = FALSE;
  goto no_changes;
}

transaction_copy = interceptor->current_transaction;
self = &transaction_copy;
gum_interceptor_transaction_init (&interceptor->current_transaction,
    interceptor);

addresses = g_hash_table_get_keys (self->pending_update_tasks);
addresses = g_list_sort (addresses, gum_page_address_compare);

if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
```

对当前的事务使用当前拦截器来重新初始化

#### 12. code signing

源码：[`frida-gum/gum/guminterceptor.c#L1010`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1010) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1007-1019" {4}
addresses = g_hash_table_get_keys (self->pending_update_tasks);
addresses = g_list_sort (addresses, gum_page_address_compare);

if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
  for (cur = addresses; cur != NULL; cur = cur->next)
  {
    gpointer target_page = cur->data;
    GArray * pending;
    guint i;

    pending = g_hash_table_lookup (self->pending_update_tasks, target_page);
    g_assert (pending != NULL);
```

关于代码签名 [细说iOS代码签名](http://xelz.info/blog/2019/01/11/ios-code-signature-1/)

#### 13. rwx_support

源码：[`frida-gum/gum/guminterceptor.c#L1042`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1042) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1035-1050" {8}
gboolean rwx_supported, code_segment_supported;

page_size = gum_query_page_size ();

rwx_supported = gum_query_is_rwx_supported ();
code_segment_supported = gum_code_segment_is_supported ();

if (rwx_supported || !code_segment_supported)
{
  GumPageProtection protection;
  GumSuspendOperation suspend_op = { 0, G_QUEUE_INIT };

  protection = rwx_supported ? GUM_PAGE_RWX : GUM_PAGE_RW;

  if (!rwx_supported)
  {
```

支持 page 读写执行，darwin 不支持，android 支持。所以下面 `!rwx_supported` 中代码安卓上不会执行。

#### 14. mprotect

源码：[`frida-gum/gum/guminterceptor.c#L1055-L1060`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1055-L1060) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1051-1070" {5-10}
  suspend_op.current_thread_id = gum_process_get_current_thread_id ();
  _gum_process_enumerate_threads (gum_maybe_suspend_thread, &suspend_op);
}

for (cur = addresses; cur != NULL; cur = cur->next)
{
  gpointer target_page = cur->data;

  gum_mprotect (target_page, page_size, protection);
}

for (cur = addresses; cur != NULL; cur = cur->next)
{
  gpointer target_page = cur->data;
  GArray * pending;
  guint i;

  pending = g_hash_table_lookup (self->pending_update_tasks,
      target_page);
  g_assert (pending != NULL);
```

修改目标页属性 `+w` 即 `rwx/rw`

#### 15. task->func()

源码：[`frida-gum/gum/guminterceptor.c#L1078-L1079`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1078-L1079) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1072-1087" {7-8}
  for (i = 0; i != pending->len; i++)
  {
    GumUpdateTask * update;

    update = &g_array_index (pending, GumUpdateTask, i);

    update->func (interceptor, update->ctx,
        _gum_interceptor_backend_get_function_address (update->ctx));
  }
}

if (!rwx_supported)
{
  for (cur = addresses; cur != NULL; cur = cur->next)
  {
    gpointer target_page = cur->data;
```

两层遍历，让所有 pending_update_tasks 中的 tasks 都执行。

#### 16. clear cache

源码：[`frida-gum/gum/guminterceptor.c#L1093-L1098`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1093-L1098) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1089-1110" {5-10}
          gum_mprotect (target_page, page_size, GUM_PAGE_RX);
        }
      }

      for (cur = addresses; cur != NULL; cur = cur->next)
      {
        gpointer target_page = cur->data;

        gum_clear_cache (target_page, page_size);
      }

      if (!rwx_supported)
      {
        gpointer raw_id;

        while (
            (raw_id = g_queue_pop_tail (&suspend_op.suspended_threads)) != NULL)
        {
          gum_thread_resume (GPOINTER_TO_SIZE (raw_id), NULL);
#ifdef HAVE_DARWIN
          mach_port_mod_refs (mach_task_self (), GPOINTER_TO_SIZE (raw_id),
              MACH_PORT_RIGHT_SEND, -1);
```

同步 memory 的改动到 icache

#### 17. update tasks destroy

源码：[`frida-gum/gum/guminterceptor.c#L1197-L1198`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1197-L1198) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1190-1203" {8-9}
      GUM_INTERCEPTOR_LOCK (interceptor);

      g_slice_free (GumDestroyTask, task);
    }
    else
    {
      interceptor->current_transaction.is_dirty = TRUE;
      g_queue_push_tail (
          interceptor->current_transaction.pending_destroy_tasks, task);
    }
  }
}

gum_interceptor_transaction_destroy (self);
```

如果 trampoline_usage_counter > 0，将 tasks 加入待销毁任务列表

#### 18. tasks destroy

源码：[`frida-gum/gum/guminterceptor.c#L1203`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1203) · `gum_interceptor_transaction_end()`

```c title="frida-gum/gum/guminterceptor.c:1199-1213" {5}
      }
    }
  }

  gum_interceptor_transaction_destroy (self);

no_changes:
  gum_interceptor_unignore_current_thread (interceptor);
}

static gboolean
gum_maybe_suspend_thread (const GumThreadDetails * details,
                          gpointer user_data)
{
  GumSuspendOperation * op = user_data;
```

free 掉待销毁任务列表中的 tasks

## interceptor_replace：函数替换流程

### gum_interceptor_replace_valist 替换核心

#### 1. interceptor instrument

源码：[`frida-gum/gum/guminterceptor.c#L577-L578`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L577-L578) · `gum_interceptor_replace_with_type()`

```c title="frida-gum/gum/guminterceptor.c:571-586" {7-8}
GUM_INTERCEPTOR_LOCK (self);
gum_interceptor_transaction_begin (&self->current_transaction);
self->current_transaction.is_dirty = TRUE;

function_address = gum_interceptor_resolve (self, function_address);

function_ctx =
    gum_interceptor_instrument (self, type, function_address, &error);

if (function_ctx == NULL)
  goto instrumentation_error;

if (function_ctx->replacement_function != NULL)
  goto already_replaced;

function_ctx->replacement_data = replacement_data;
```

和 01 几乎完全相同

#### 2. init replement in ctx

源码：[`frida-gum/gum/guminterceptor.c#L586-L590`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L586-L590) · `gum_interceptor_replace_with_type()`

```c title="frida-gum/gum/guminterceptor.c:583-600" {4-8}
  if (function_ctx->replacement_function != NULL)
    goto already_replaced;

  function_ctx->replacement_data = replacement_data;
  function_ctx->replacement_function = replacement_function;

  if (original_function != NULL)
    *original_function = function_ctx->on_invoke_trampoline;

  goto beach;

instrumentation_error:
  {
    switch (error)
    {
      case GUM_INSTRUMENTATION_ERROR_WRONG_SIGNATURE:
        result = GUM_REPLACE_WRONG_SIGNATURE;
        break;
```

设置 funtion_ctx 中的 replemant 数据和函数

#### 3. transaction end

源码：[`frida-gum/gum/guminterceptor.c#L619`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L619) · `gum_interceptor_replace_with_type()`

```c title="frida-gum/gum/guminterceptor.c:612-629" {8}
already_replaced:
  {
    result = GUM_REPLACE_ALREADY_REPLACED;
    goto beach;
  }
beach:
  {
    gum_interceptor_transaction_end (&self->current_transaction);
    GUM_INTERCEPTOR_UNLOCK (self);

    return result;
  }
}

void
gum_interceptor_revert (GumInterceptor * self,
                        gpointer function_address)
{
```

交易结束，和 01 相同

## interceptor_instrument：构建 FunctionContext 与延迟激活

### 创建上下文、延迟创建 Backend 与注册激活任务

#### 1. ctx lookup

源码：[`frida-gum/gum/guminterceptor.c#L857-L858`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L857-L858) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:847-861" {11-12}
static GumFunctionContext *
gum_interceptor_instrument (GumInterceptor * self,
                            GumInterceptorType type,
                            gpointer function_address,
                            GumInstrumentationError * error)
{
  GumFunctionContext * ctx;

  *error = GUM_INSTRUMENTATION_ERROR_NONE;

  ctx = (GumFunctionContext *) g_hash_table_lookup (self->function_by_address,
      function_address);

  if (ctx != NULL)
  {
```

在当前拦截器的 function_by_address 中查找被 hook 函数地址是否存在函数上下文

#### 2. has been hooked

源码：[`frida-gum/gum/guminterceptor.c#L860-L868`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L860-L868) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:858-873" {3-11}
    function_address);

if (ctx != NULL)
{
  if (ctx->type != type)
  {
    *error = GUM_INSTRUMENTATION_ERROR_WRONG_TYPE;
    return NULL;
  }
  return ctx;
}

if (self->backend == NULL)
{
  self->backend =
      _gum_interceptor_backend_create (&self->mutex, &self->allocator);
```

如果已被 hook 过，那直接返回函数上下文

#### 3. backend_create

源码：[`frida-gum/gum/guminterceptor.c#L872-L873`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L872-L873) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:870-876" {3-4}
if (self->backend == NULL)
{
  self->backend =
      _gum_interceptor_backend_create (&self->mutex, &self->allocator);
}

ctx = gum_function_context_new (self, function_address, type);
```

构造 thunks，可以被称作：三级跳板；

一级跳板的作用是从被 hook 位置跳转到 trampoline 上，其在 [`interceptor_activate`](#interceptor_activate一级跳板写入与入口-patch) 被写入；

trampoline 可被称为二级跳板，主要包括三部分：enter_thunk, leave_thunk, 重写的被 hook 函数的被覆盖的部分（被称作：on_invoke_trampoline），前两者的作用是在 thunk 调用中传递 function_ctx(x17)，这部分包含在：[`interceptor_trampoline`](#interceptor_trampoline二级跳板trampoline构造)

thunks 可被称为三级跳板，它通过 [`interceptor_backend #6`](#6-emit-thunks) 而被释放到内存，将在其中构造完整的 begin_invocation/end_incovation 调用；

invocation 是整个拦截器的核心，on_enter/on_leave/replacement 都在此分发。

前三个跳板主要是为了调用 invocation，通过这三级跳版，完成了控制流从被拦截函数到 frida-gum 中的 invocation 的切换。

#### 4. new func ctx

源码：[`frida-gum/gum/guminterceptor.c#L876`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L876) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:873-884" {4}
      _gum_interceptor_backend_create (&self->mutex, &self->allocator);
}

ctx = gum_function_context_new (self, function_address, type);

if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
  if (!_gum_interceptor_backend_claim_grafted_trampoline (self->backend, ctx))
    goto policy_violation;
}
else
{
```

构造完成三级跳板之后，创建被 hook 函数的上下文，函数上下文结构体是非常重要的，最终它将被传递给 invocation。

#### 5. backend create trampoline

源码：[`frida-gum/gum/guminterceptor.c#L885`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L885) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:881-889" {5}
    goto policy_violation;
}
else
{
  if (!_gum_interceptor_backend_create_trampoline (self->backend, ctx))
    goto wrong_signature;
}

g_hash_table_insert (self->function_by_address, function_address, ctx);
```

构建二级跳板，二级跳板是在三级之后，因为需要确定三级跳板的位置才能为二级跳板写入 br addr 来跳过去。

其实全部三级跳板的构建过程就是从后往前的，先构建三级，然后这里构建二级，等到后面事务结束的时候调用 [`interceptor_activate`](#interceptor_activate一级跳板写入与入口-patch) 构建一级。

#### 6. insert ctx

源码：[`frida-gum/gum/guminterceptor.c#L889`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L889) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:885-892" {5}
  if (!_gum_interceptor_backend_create_trampoline (self->backend, ctx))
    goto wrong_signature;
}

g_hash_table_insert (self->function_by_address, function_address, ctx);

gum_interceptor_transaction_schedule_update (&self->current_transaction, ctx,
    gum_interceptor_activate);
```

将 function_address 和 ctx 存入拦截器中的 funtion_by_address 哈希表中，表示现在已经存在一个还 hook 地址的函数上下文了。

#### 7. add ctx to update tasks

源码：[`frida-gum/gum/guminterceptor.c#L892`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L892) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:889-902" {4}
  g_hash_table_insert (self->function_by_address, function_address, ctx);

  gum_interceptor_transaction_schedule_update (&self->current_transaction, ctx,
      gum_interceptor_activate);

  return ctx;

policy_violation:
  {
    *error = GUM_INSTRUMENTATION_ERROR_POLICY_VIOLATION;
    goto propagate_error;
  }
wrong_signature:
  {
```

transaction 的 update tasks 是以 page 地址为 key 的，每个 page 对应一个哈希表，包含多个 ctx。使用 page 地址做 key，使得后面 transaction end 的结构更清晰。

流程为：从当前函数地址定位 page address，在交易的 update tasks 中找，找不到就新建，然后添加 ctx 和 激活函数，如果是跨 page 的，则后面的 page 在 update tasks 中对应的表也加入当前 ctx 和 激活函数。

激活函数是 [`interceptor_activate`](#interceptor_activate一级跳板写入与入口-patch)，现在不会执行，等到 transaction end 时才会和其他激活函数一块执行。

## interceptor_backend：三级跳板（Enter/Leave Thunk）汇编构造

> 函数路径：`_gum_interceptor_backend_create` → `gum_interceptor_backend_create_thunks` → `gum_interceptor_backend_destroy_thunks` → `gum_emit_thunks` → `gum_emit_enter_thunk` → `gum_arm64_writer_put_call_address_with_arguments` → `gum_emit_enter_thunk` → `gum_emit_epilog` → `gum_emit_thunks` → `gum_emit_leave_thunk`

### Backend 初始化与 Thunk 代码页分配

#### 1. init writer

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L89`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L89) · `_gum_interceptor_backend_create()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:77-92" {13}
GumInterceptorBackend *
_gum_interceptor_backend_create (GRecMutex * mutex,
                                 GumCodeAllocator * allocator)
{
  GumInterceptorBackend * backend;

  backend = g_slice_new0 (GumInterceptorBackend);
  backend->mutex = mutex;
  backend->allocator = allocator;

  if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_OPTIONAL)
  {
    gum_arm64_writer_init (&backend->writer, NULL);
    gum_arm64_relocator_init (&backend->relocator, NULL, &backend->writer);

    gum_interceptor_backend_create_thunks (backend);
```

初始化 backend 中 writer ： GumArm64Writer 用于指令的写

#### 2. init relocator

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L90`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L90) · `_gum_interceptor_backend_create()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:88-93" {3}
{
  gum_arm64_writer_init (&backend->writer, NULL);
  gum_arm64_relocator_init (&backend->relocator, NULL, &backend->writer);

  gum_interceptor_backend_create_thunks (backend);
}
```

初始化 backend 中 relocator。

GumArm64Relocator 将原始指令序列复制到新的位置，同时可能会对某些指令进行修改以满足新的环境要求，用于指令的重写，使其能够按照原函数逻辑执行，可以称其为：指令修复或者重定向（重写）器

#### 3. create thunks

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L92`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L92) · `_gum_interceptor_backend_create()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:90-102" {3}
    gum_arm64_relocator_init (&backend->relocator, NULL, &backend->writer);

    gum_interceptor_backend_create_thunks (backend);
  }

  return backend;
}

void
_gum_interceptor_backend_destroy (GumInterceptorBackend * backend)
{
  if (backend->thunks != NULL)
  {
```

将在此函数中构造三级跳板的 thunks

#### 4. thunks allocate

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1013`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1013) · `gum_interceptor_backend_create_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1005-1016" {9}
static void
gum_interceptor_backend_create_thunks (GumInterceptorBackend * self)
{
  gsize page_size, code_size;

  page_size = gum_query_page_size ();
  code_size = page_size;

  self->thunks = gum_memory_allocate (NULL, code_size, page_size, GUM_PAGE_RW);
  gum_memory_patch_code (self->thunks, 1024,
      (GumMemoryPatchApplyFunc) gum_emit_thunks, self);
}
```

申请一个 page 的空间保存 thunks，thunks 远远用不了一个 page 的空间，它只是一个跳板：`(保存上下文+完成调用+恢复上下文)*2`，仅此而已。

#### 5. patch code

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1014-L1015`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1014-L1015) · `gum_interceptor_backend_create_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1013-1022" {2-3}
  self->thunks = gum_memory_allocate (NULL, code_size, page_size, GUM_PAGE_RW);
  gum_memory_patch_code (self->thunks, 1024,
      (GumMemoryPatchApplyFunc) gum_emit_thunks, self);
}

static void
gum_interceptor_backend_destroy_thunks (GumInterceptorBackend * self)
{
  gum_memory_free (self->thunks, gum_query_page_size ());
}
```

安全的写入：
1. 先给地址所在 page 加 w 权限。
2. 然后，调用 @apply 也就是 gum_emit_thunks，入参为：一个可以写入的地址 mem 和 backend，mem 和 address 可能是不同，比如在 iOS 上。
3. 最后 clear cache，彻底清除旧代码，并给 page 以 rx 权限。

#### 6. emit thunks

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1024-L1026`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1024-L1026) · `gum_interceptor_backend_destroy_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1020-1032" {5-7}
{
  gum_memory_free (self->thunks, gum_query_page_size ());
}

static void
gum_emit_thunks (gpointer mem,
                 GumInterceptorBackend * self)
{
  GumArm64Writer * aw = &self->writer;

  self->enter_thunk = self->thunks;
  gum_arm64_writer_reset (aw, mem);
  aw->pc = GUM_ADDRESS (self->enter_thunk);
```

释放 thunks，包括三级跳板的 on_enter 和 on_leave 两部分。

### Enter Thunk：保存现场、传参调用与恢复执行

#### 7. writer reset

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1031`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1031) · `gum_emit_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1027-1034" {5}
{
  GumArm64Writer * aw = &self->writer;

  self->enter_thunk = self->thunks;
  gum_arm64_writer_reset (aw, mem);
  aw->pc = GUM_ADDRESS (self->enter_thunk);
  gum_emit_enter_thunk (aw);
  gum_arm64_writer_flush (aw);
```

把为 thunks 申请的 mem 赋给 writer 中的 code, base, pc

#### 8. enter thunk

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1033`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1033) · `gum_emit_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1031-1040" {3}
  gum_arm64_writer_reset (aw, mem);
  aw->pc = GUM_ADDRESS (self->enter_thunk);
  gum_emit_enter_thunk (aw);
  gum_arm64_writer_flush (aw);

  self->leave_thunk =
      (guint8 *) self->enter_thunk + gum_arm64_writer_offset (aw);
  gum_emit_leave_thunk (aw);
  gum_arm64_writer_flush (aw);
}
```

构造三级跳板入口

#### 9. setup our stack

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1045`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1045) · `gum_emit_enter_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1042-1048" {4}
static void
gum_emit_enter_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
```

操作栈，先申请 16b，用于保存 next_hop，然后在栈中保存完整的上下文。

next_hop 由高到低填充为 lr, fp，但现在被填充不重要，调用 begin_invocation 中将被赋予新值。

#### 10. x1, x2, x3

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1047-L1052`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1047-L1052) · `gum_emit_enter_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1045-1055" {3-8}
gum_emit_prolog (aw);

gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
    GUM_FRAME_OFFSET_CPU_CONTEXT);
gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X2, ARM64_REG_SP,
    GUM_FRAME_OFFSET_CPU_CONTEXT + G_STRUCT_OFFSET (GumCpuContext, lr));
gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X3, ARM64_REG_SP,
    GUM_FRAME_OFFSET_NEXT_HOP);

gum_arm64_writer_put_call_address_with_arguments (aw,
    GUM_ADDRESS (_gum_function_context_begin_invocation), 4,
```

x1 是 sp，即保存在栈中的上下文；

x2 保存的 **栈中的 cpuctx 内 lr 的地址**，运行到此处 lr 还未被污染，还是指向被 hook 函数的返回地址，**在 begin_invocation 中会被重新赋值，然后 emit_epilog 中从 cpuctx 内取出来，重新赋值给 lr**，这样执行完被重写或者替换的函数之后，就能返回想要的位置。正是通过这种方式完成分发。

x3 是 next_hop 的低位，也就是赋给 fp 的部分，执行完 `_gum_function_context_begin_invocation` 后赋值为接下来要跳转的地址，之后会在 emit_epilog 中被取出到 x16，然后 br x16

#### 11. call begin with args

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1054-L1059`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1054-L1059) · `gum_emit_enter_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1052-1070" {3-8}
      GUM_FRAME_OFFSET_NEXT_HOP);

  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_begin_invocation), 4,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2,
      GUM_ARG_REGISTER, ARM64_REG_X3);

  gum_emit_epilog (aw);
}

static void
gum_emit_leave_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
```

构造一个函数调用的汇编代码，也就是 invocation，是带参数的，参数由可变参数来传递，在寄存器 x17, x1, x2, x3 中，对应：
`GumFunctionContext *function_ctx, GumCpuContext *cpu_context, gpointer *caller_ret_addr, gpointer *next_hop`。

x17 保存的是 function_ctx 它是从二级跳板传来的 [`interceptor_trampoline #6`](#6-br-enter_thunk)。
next_hop 指向下一跳地址，会在 begin_invocation 中赋值。
caller_ret_address 指向执行完 br x16，之后的返回地址。
[`interceptor_begin_invocation`](#interceptor_begin_invocation进入-hook-的运行时分发)

注意：这里是 bl/blr 所以执行 begin_invocation 完毕之后，还会回来继续执行，同样之后的 leave_thunk 也是。
注意：x2/x3 都是指向栈中空间的，所以任何对 caller_ret_address/next_hop 的修改都是对栈中数据的修改，它们会被 emit_epilog 再次恢复出来。

#### 12. prepare arguments

源码：[`frida-gum/gum/arch-arm64/gumarm64writer.c#L383-L385`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64writer.c#L383-L385) · `gum_arm64_writer_put_call_address_with_arguments()`

```c title="frida-gum/gum/arch-arm64/gumarm64writer.c:375-388" {9-11}
void
gum_arm64_writer_put_call_address_with_arguments (GumArm64Writer * self,
                                                  GumAddress func,
                                                  guint n_args,
                                                  ...)
{
  va_list args;

  va_start (args, n_args);
  gum_arm64_writer_put_argument_list_setup_va (self, n_args, args);
  va_end (args);

  if (gum_arm64_writer_can_branch_directly_between (self, self->pc, func))
  {
```

args 是需要构造的函数调用的参数，使用寄存器传参，将 args（x17, x1, x2, x3） 依次 mov 到 x0, x1, x2, x3，为 br 函数调用做参数准备。

正常的函数调用（用户空间的函数调用）遵循的是 ARM64 的 cdecl 约定，函数的参数分别通过 x0-x7 传递，剩余的参数会通过栈传递。

#### 13. bl #imm/blr

源码：[`frida-gum/gum/arch-arm64/gumarm64writer.c#L387-L396`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64writer.c#L387-L396) · `gum_arm64_writer_put_call_address_with_arguments()`

```c title="frida-gum/gum/arch-arm64/gumarm64writer.c:385-408" {3-12}
  va_end (args);

  if (gum_arm64_writer_can_branch_directly_between (self, self->pc, func))
  {
    gum_arm64_writer_put_bl_imm (self, func);
  }
  else
  {
    const arm64_reg target = ARM64_REG_X0 + n_args;
    gum_arm64_writer_put_ldr_reg_address (self, target, func);
    gum_arm64_writer_put_blr_reg (self, target);
  }

  gum_arm64_writer_put_argument_list_teardown (self, n_args);
}

void
gum_arm64_writer_put_call_address_with_arguments_array (
    GumArm64Writer * self,
    GumAddress func,
    guint n_args,
    const GumArgument * args)
{
  gum_arm64_writer_put_argument_list_setup (self, n_args, args);
```

写入 bl 指令，这里是从三级跳板跳转到 invocation，其实跳板的目标都是 frida 中的函数，而且跳转之后是要返回继续执行后面的逻辑的！

如果距离比较近，直接使用 bl #imm，否则将目标函数地址放入参数之后下一个寄存器，这里参数占用 x0-x3，所以是 blr x4。

#### 14. emit epilog

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1061`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1061) · `gum_emit_enter_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1054-1072" {8}
  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_begin_invocation), 4,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2,
      GUM_ARG_REGISTER, ARM64_REG_X3);

  gum_emit_epilog (aw);
}

static void
gum_emit_leave_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X2, ARM64_REG_SP,
      GUM_FRAME_OFFSET_NEXT_HOP);
```

从保存的上下文中恢复寄存器，在调用 _gum_function_context_begin_invocation 之后，已经修改了栈中的 next_hop 和 caller_ret_address，所以在恢复的时候新的值会被恢复出来。

再来回顾一下 [`interceptor_begin_invocation`](#interceptor_begin_invocation进入-hook-的运行时分发) 时如何设置 next_hop(x16) 和 caller_ret_address(lr) 的：
1. 如果是替换函数或者监听器有 on_leave，那 lr 被设置为 on_leave_trampoline，否则，lr 不变，这样执行完重定向的的函数之后正常返回，就像没被 hook 那样。
2. 如果是替换函数，x16 设置为 replement_function；否则使用监听器，那接下来会调用重写的函数，x16 被设置为 on_invoke_trampoline。

#### 15. ret reg

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1149`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1149) · `gum_emit_epilog()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1143-1153" {7}
  /* Restore vector registers */
  for (i = 0; i != 32; i += 2)
    gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_Q0 + i, ARM64_REG_Q1 + i);

  gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_X16, ARM64_REG_X17);
#ifndef HAVE_PTRAUTH
  gum_arm64_writer_put_ret_reg (aw, ARM64_REG_X16);
#else
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);
#endif
}
```

在恢复上下文后有很多寄存器都没有变化，其中两个可能发生了改变：cpuctx 中的 lr 和 next_hop。

前者用来决定 ret x16 执行完后的返回地址；后者决定监听器 on_enter 完成后要执行的内容，可能是：被重写的函数或者替换函数。

**在这里将会调用替换后的函数或者重写后的被 hook 函数**。

### Leave Thunk：拦截返回与清理现场

#### 16. leave_thunks

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1036-L1038`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1036-L1038) · `gum_emit_thunks()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1024-1048" {13-15}
static void
gum_emit_thunks (gpointer mem,
                 GumInterceptorBackend * self)
{
  GumArm64Writer * aw = &self->writer;

  self->enter_thunk = self->thunks;
  gum_arm64_writer_reset (aw, mem);
  aw->pc = GUM_ADDRESS (self->enter_thunk);
  gum_emit_enter_thunk (aw);
  gum_arm64_writer_flush (aw);

  self->leave_thunk =
      (guint8 *) self->enter_thunk + gum_arm64_writer_offset (aw);
  gum_emit_leave_thunk (aw);
  gum_arm64_writer_flush (aw);
}

static void
gum_emit_enter_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
```

enter_thunk 构造了三级跳板入口，现在构造三级跳板出口，首先标记出口在内存中的地址，和 enter_thunk 的类似，这两个标记会被 trampoline 使用。

#### 17. emit prolog

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1067-L1072`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1067-L1072) · `gum_emit_leave_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1064-1078" {4-9}
static void
gum_emit_leave_thunk (GumArm64Writer * aw)
{
  gum_emit_prolog (aw);

  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X1, ARM64_REG_SP,
      GUM_FRAME_OFFSET_CPU_CONTEXT);
  gum_arm64_writer_put_add_reg_reg_imm (aw, ARM64_REG_X2, ARM64_REG_SP,
      GUM_FRAME_OFFSET_NEXT_HOP);

  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_end_invocation), 3,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2);
```

和 enter_thunk 类似，首先保存上下文以后后面恢复，然后让 x1 指向 cpu 上下文，x2 指向 next_hop。

#### 18. call end with address

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1074-L1078`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1074-L1078) · `gum_emit_leave_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1072-1081" {3-7}
      GUM_FRAME_OFFSET_NEXT_HOP);

  gum_arm64_writer_put_call_address_with_arguments (aw,
      GUM_ADDRESS (_gum_function_context_end_invocation), 3,
      GUM_ARG_REGISTER, ARM64_REG_X17,
      GUM_ARG_REGISTER, ARM64_REG_X1,
      GUM_ARG_REGISTER, ARM64_REG_X2);

  gum_emit_epilog (aw);
}
```

同 [第 11 步](#11-call-begin-with-args) [第 12 步](#12-prepare-arguments) 的相同，将参数移动到 x0-x2，然后调用 [`interceptor_end_invocation`](#interceptor_end_invocation离开-hook-的回调与恢复)。

#### 19. emit epilog

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L1080`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L1080) · `gum_emit_leave_thunk()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:1078-1086" {3}
      GUM_ARG_REGISTER, ARM64_REG_X2);

  gum_emit_epilog (aw);
}

static void
gum_emit_prolog (GumArm64Writer * aw)
{
  gint i;
```

返回被拦截函数的调用者

## interceptor_pre_trampoline：指令可重定位性检测

> 函数路径：`gum_interceptor_backend_prepare_trampoline` → `gum_arm64_relocator_can_relocate` → `gum_arm64_relocator_read_one` → `gum_arm64_relocator_can_relocate` → `gum_interceptor_backend_prepare_trampoline`

### can_relocate 入口与 Relocator 初始化

#### 1. relocator_can_relocate

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L629-L630`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L629-L630) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:618-639" {12-13}
static gboolean
gum_interceptor_backend_prepare_trampoline (GumInterceptorBackend * self,
                                            GumFunctionContext * ctx,
                                            gboolean * need_deflector)
{
  GumArm64FunctionContextData * data = GUM_FCDATA (ctx);
  gpointer function_address = ctx->function_address;
  guint redirect_limit;

  *need_deflector = FALSE;

  if (gum_arm64_relocator_can_relocate (function_address, 16,
      GUM_SCENARIO_ONLINE, &redirect_limit, &data->scratch_reg))
  {
    data->redirect_code_size = 16;

    ctx->trampoline_slice = gum_code_allocator_alloc_slice (self->allocator);
  }
  else
  {
    GumAddressSpec spec;
    gsize alignment;
```

重定向器能否在 function_address 上执行重定向：

function_address 就是被 hook 的函数地址，要完成跳转到 trampoline 最好可用 4 insns，于是把 min_bytes 设置成 4*4b=16b；

redirect_limit 代表的是可用空间的限制，是在被 hook 地址之后可变用途的内存数量，如果一切顺利这个值是 min_bytes 即 16，如果这 16 个位置中的四条指令有被其他跳转作为目标，那就会比 16 小，是 12、8、4 甚至 0；

data->scratch_reg 是会被污染的寄存器，通过 br 到这个寄存器来跳转到 trampoline。

#### 2. init writer/relocator

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L349-L352`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L349-L352) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:336-361" {14-17}
gboolean
gum_arm64_relocator_can_relocate (gpointer address,
                                  guint min_bytes,
                                  GumRelocationScenario scenario,
                                  guint * maximum,
                                  arm64_reg * available_scratch_reg)
{
  guint n = 0;
  guint8 * buf;
  GumArm64Writer cw;
  GumArm64Relocator rl;
  guint reloc_bytes;

  buf = g_alloca (3 * min_bytes);
  gum_arm64_writer_init (&cw, buf);

  gum_arm64_relocator_init (&rl, address, &cw);

  do
  {
    const cs_insn * insn;
    gboolean safe_to_relocate_further;

    reloc_bytes = gum_arm64_relocator_read_one (&rl, &insn);
    if (reloc_bytes == 0)
      break;
```

初始化 writer 使其向 buf 中写入

初始化 relocator，包括 capstone、input_insns；relocator 中的 input_cur,input_start 等会保存 address；output 保存 cw 的地址，同时在 cw 上增加 ref count；最后给其他成员赋值 0/false。

#### 3. read one

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L359-L363`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L359-L363) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:355-373" {5-9}
{
  const cs_insn * insn;
  gboolean safe_to_relocate_further;

  reloc_bytes = gum_arm64_relocator_read_one (&rl, &insn);
  if (reloc_bytes == 0)
    break;

  n = reloc_bytes;

  if (scenario == GUM_SCENARIO_ONLINE)
  {
    switch (insn->id)
    {
      case ARM64_INS_BL:
      case ARM64_INS_BLR:
      case ARM64_INS_SVC:
        safe_to_relocate_further = FALSE;
        break;
```

在被 hook 的地址上读取一条指令，赋给 insn，返回 reloc_bytes 是目前读取到的位置和被拦截位置的偏移。

#### 4. disasm

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L172-L183`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L172-L183) · `gum_arm64_relocator_read_one()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:160-186" {13-24}
guint
gum_arm64_relocator_read_one (GumArm64Relocator * self,
                              const cs_insn ** instruction)
{
  cs_insn ** insn_ptr, * insn;
  const uint8_t * code;
  size_t size;
  uint64_t address;

  if (self->eoi)
    return 0;

  insn_ptr = &self->input_insns[gum_arm64_relocator_inpos (self)];

  if (*insn_ptr == NULL)
    *insn_ptr = cs_malloc (self->capstone);

  code = self->input_cur;
  size = 4;
  address = self->input_pc;
  insn = *insn_ptr;

  if (!cs_disasm_iter (self->capstone, &code, &size, &address, insn))
    return 0;

  switch (insn->id)
  {
```

申请了 insn 的空间，并用 insn_ptr 指向这块空间，然后反汇编 rl->input_cur 指向的、地址为 rl->input_pc 的 4b 长度的指令，填充到 insn。input_insns 就这样从 0 开始被填充。

会更新 code size address 的地址，指向下一条指令

#### 5. eob/eoi

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L185-L221`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L185-L221) · `gum_arm64_relocator_read_one()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:183-223" {3-39}
  return 0;

switch (insn->id)
{
  case ARM64_INS_B:
    self->eob = TRUE;
    self->eoi = gum_arm64_branch_is_unconditional (insn);
    break;
  case ARM64_INS_BR:
  case ARM64_INS_BRAA:
  case ARM64_INS_BRAAZ:
  case ARM64_INS_BRAB:
  case ARM64_INS_BRABZ:
  case ARM64_INS_RET:
  case ARM64_INS_RETAA:
  case ARM64_INS_RETAB:
    self->eob = TRUE;
    self->eoi = TRUE;
    break;
  case ARM64_INS_BL:
  case ARM64_INS_BLR:
  case ARM64_INS_BLRAA:
  case ARM64_INS_BLRAAZ:
  case ARM64_INS_BLRAB:
  case ARM64_INS_BLRABZ:
    self->eob = TRUE;
    self->eoi = FALSE;
    break;
  case ARM64_INS_CBZ:
  case ARM64_INS_CBNZ:
  case ARM64_INS_TBZ:
  case ARM64_INS_TBNZ:
    self->eob = TRUE;
    self->eoi = FALSE;
    break;
  default:
    self->eob = FALSE;
    break;
}

gum_arm64_relocator_increment_inpos (self);
```

eob 表示这条指令是否为跳转指令：end of branch

eoi 表示该指令是否则一定跳转，如果一定跳转，那这里就是指令结尾：end of instructions

### 读取指令、分支目标分析与重定位限制计算

#### 6. cur - start

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L228-L231`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L228-L231) · `gum_arm64_relocator_read_one()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:225-241" {4-7}
  if (instruction != NULL)
    *instruction = insn;

  self->input_cur = code;
  self->input_pc = address;

  return self->input_cur - self->input_start;
}

cs_insn *
gum_arm64_relocator_peek_next_write_insn (GumArm64Relocator * self)
{
  if (self->outpos == self->inpos)
    return NULL;

  return self->input_insns[gum_arm64_relocator_outpos (self)];
}
```

计算当前读取位置偏移，一切正常则应该是指令长度 4

#### 7. n = reloc_bytes

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L363`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L363) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:356-368" {8}
const cs_insn * insn;
gboolean safe_to_relocate_further;

reloc_bytes = gum_arm64_relocator_read_one (&rl, &insn);
if (reloc_bytes == 0)
  break;

n = reloc_bytes;

if (scenario == GUM_SCENARIO_ONLINE)
{
  switch (insn->id)
  {
```

n 代表是的 maximum 的求值过程，如果指令重定向是安全的，那会逐渐变大到 16，后面检查，还可能因为某些指令不满足而变小。

#### 8. safe relocate

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L367-L377`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L367-L377) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:363-385" {5-15}
n = reloc_bytes;

if (scenario == GUM_SCENARIO_ONLINE)
{
  switch (insn->id)
  {
    case ARM64_INS_BL:
    case ARM64_INS_BLR:
    case ARM64_INS_SVC:
      safe_to_relocate_further = FALSE;
      break;
    default:
      safe_to_relocate_further = TRUE;
      break;
  }
}
else
{
  safe_to_relocate_further = TRUE;
}

if (!safe_to_relocate_further)
  break;
```

标记是否能够安全的恢复，当使用 LR 寄存器跳转或者 SVC (supervisor call) 指令时，标记为不安全的，因为如果对他们进行重定向，调用完成后无法回到正确的位置。

#### 9. unsafe relocate

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L384-L385`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L384-L385) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:380-387" {5-6}
  {
    safe_to_relocate_further = TRUE;
  }

  if (!safe_to_relocate_further)
    break;
}
while (reloc_bytes < min_bytes);
```

如果前四条指令包含 bl/blr/svc，表示无法继续安全的重定向，此时 n <= 16，但不影响后面的检查，因为 n 可能还会更小。

#### 10. 4 insns

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L387`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L387) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:385-390" {3}
    break;
}
while (reloc_bytes < min_bytes);

if (!rl.eoi)
{
```

正常情况下，从被 hook 地址处读取四条指令，按序保存在 input_insns 中。

如果被 hook 地址处不足四条或恰好仅有四条指令，那 rl.eoi 会被置为 true，表示指令终结了，同时 reloc_bytes 可能小于 16 则已经 break。

#### 11. !rl.eoi

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L389`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L389) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:387-397" {3}
while (reloc_bytes < min_bytes);

if (!rl.eoi)
{
  GHashTable * checked_targets, * targets_to_check;
  csh capstone;
  cs_insn * insn;
  const guint8 * current_code;
  uint64_t current_address;
  size_t current_code_size;
  gpointer target;
```

如果指令还未结束，那要检查整个函数接下来的汇编代码，主要是检查他们的跳转目标，如果跳转目标在被 hook 地址及其后的 16 个字节会返回失败。
如果遇到 b/cbz/tbz 等流程控制跳转，还需要循环检查。

#### 12. init loop

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L400-L409`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L400-L409) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:396-417" {5-14}
size_t current_code_size;
gpointer target;
GHashTableIter iter;

checked_targets = g_hash_table_new (NULL, NULL);
targets_to_check = g_hash_table_new (NULL, NULL);

cs_open (CS_ARCH_ARM64, GUM_DEFAULT_CS_ENDIAN, &capstone);
cs_option (capstone, CS_OPT_DETAIL, CS_OPT_ON);

insn = cs_malloc (capstone);
current_code = rl.input_cur;
current_address = rl.input_pc;
current_code_size = 1024;

do
{
  gboolean carry_on = TRUE;

  g_hash_table_add (checked_targets, (gpointer) current_code);

  gum_ensure_code_readable (current_code, current_code_size);
```

创建了两个哈希表，分别用来存放 已检查的目标和待检查的目标：在下面的循环的内层，遇到 b/cbz/tbz 则将目标地址放入待检查表，正在检查的地址放入已检查表，外层负责挨个处理待检查表。

初始化 capston, current_code/address 等基本信息来为接下来的循环做准备

#### 13. inner loop

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L419-L420`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L419-L420) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:415-428" {5-6}
g_hash_table_add (checked_targets, (gpointer) current_code);

gum_ensure_code_readable (current_code, current_code_size);

while (carry_on && cs_disasm_iter (capstone, &current_code,
    &current_code_size, &current_address, insn))
{
  cs_arm64 * d = &insn->detail->arm64;

  switch (insn->id)
  {
    case ARM64_INS_B:
    {
      cs_arm64_op * op = &d->operands[0];
```

carry_on 在遇到 无条件的跳转 B、BR、RET 等时会被置为 false 表示指令结束了，不用继续检查了。

反编译 current_code，指令填充到 insn，反编译之后会自动指向下一条指令。

注意没有特殊处理 BL。

#### 14. add b to check

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L432-L436`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L432-L436) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:428-441" {5-9}
  cs_arm64_op * op = &d->operands[0];

  g_assert (op->type == ARM64_OP_IMM);
  target = GSIZE_TO_POINTER (op->imm);
  if (!g_hash_table_contains (checked_targets, target))
    g_hash_table_add (targets_to_check, target);

  carry_on = d->cc != ARM64_CC_INVALID && d->cc != ARM64_CC_AL &&
      d->cc != ARM64_CC_NV;

  break;
}
case ARM64_INS_CBZ:
case ARM64_INS_CBNZ:
```

如果不是无条件跳转则加入需要检查的哈希表，当无条件跳转时，后面即使存在指令也不可达，当条件跳转时，后面的指令在条件不满足时是可达的，所以，条件跳转，需要继续循环。

这里保存的是 imm 立即数，它是一个相对于当前地址的偏移。

#### 15. add cbz/tbz to check

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L440-L463`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L440-L463) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:436-463" {5-28}
      d->cc != ARM64_CC_NV;

  break;
}
case ARM64_INS_CBZ:
case ARM64_INS_CBNZ:
{
  cs_arm64_op * op = &d->operands[1];

  g_assert (op->type == ARM64_OP_IMM);
  target = GSIZE_TO_POINTER (op->imm);
  if (!g_hash_table_contains (checked_targets, target))
    g_hash_table_add (targets_to_check, target);

  break;
}
case ARM64_INS_TBZ:
case ARM64_INS_TBNZ:
{
  cs_arm64_op * op = &d->operands[2];

  g_assert (op->type == ARM64_OP_IMM);
  target = GSIZE_TO_POINTER (op->imm);
  if (!g_hash_table_contains (checked_targets, target))
    g_hash_table_add (targets_to_check, target);

  break;
}
```

之所以添加这两个，是因为这俩都是都是往附近跳转，如果跳到要被覆盖的指令上就会导致错误。

#### 16. outer loop

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L485-L498`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L485-L498) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:478-505" {8-21}
        break;
      }
      default:
        break;
    }
  }

  g_hash_table_iter_init (&iter, targets_to_check);
  if (g_hash_table_iter_next (&iter, &target, NULL))
  {
    current_code = target;
    if (current_code > rl.input_cur)
      current_address = (current_code - rl.input_cur) + rl.input_pc;
    else
      current_address = rl.input_pc - (rl.input_cur - current_code);
    g_hash_table_iter_remove (&iter);
  }
  else
  {
    current_code = NULL;
  }
}
while (current_code != NULL);

g_hash_table_iter_init (&iter, checked_targets);
while (g_hash_table_iter_next (&iter, &target, NULL))
{
  gssize offset = (gssize) target - (gssize) address;
```

外部循环主要处理 targets_to_check 哈希表中的待检查地址，需要计算真实地址。

#### 17. minimal n

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L502-L512`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L502-L512) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:498-520" {5-15}
    }
  }
  while (current_code != NULL);

  g_hash_table_iter_init (&iter, checked_targets);
  while (g_hash_table_iter_next (&iter, &target, NULL))
  {
    gssize offset = (gssize) target - (gssize) address;
    if (offset > 0 && offset < (gssize) n)
    {
      n = offset;
      if (n == 4)
        break;
    }
  }

  cs_free (insn, 1);

  cs_close (&capstone);

  g_hash_table_unref (targets_to_check);
  g_hash_table_unref (checked_targets);
}
```

重新把所有已检查地址表拿来检查，该表中存放都是真实地址，所以可以拿来和被 hook 地址比较，找出被 hook 地址之后最靠近的跳转目标。

#### 18. available_scratch_reg

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L522`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L522) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:518-532" {5}
  g_hash_table_unref (targets_to_check);
  g_hash_table_unref (checked_targets);
}

if (available_scratch_reg != NULL)
{
  gboolean x16_used, x17_used;
  guint insn_index;

  x16_used = FALSE;
  x17_used = FALSE;

  for (insn_index = 0; insn_index != n / 4; insn_index++)
  {
    const cs_insn * insn = rl.input_insns[insn_index];
```

为了避免空指针错误

### 指令分类处理与可重定位字节判定

#### 19. x16/x17 usable

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L530-L546`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L530-L546) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:527-548" {4-20}
x16_used = FALSE;
x17_used = FALSE;

for (insn_index = 0; insn_index != n / 4; insn_index++)
{
  const cs_insn * insn = rl.input_insns[insn_index];
  const cs_arm64 * info = &insn->detail->arm64;
  uint8_t op_index;

  for (op_index = 0; op_index != info->op_count; op_index++)
  {
    const cs_arm64_op * op = &info->operands[op_index];

    if (op->type == ARM64_OP_REG)
    {
      x16_used |= op->reg == ARM64_REG_X16;
      x17_used |= op->reg == ARM64_REG_X17;
    }
  }
}

if (!x16_used)
```

检查在 input_insns 的前 n 个指令中是否使用了 x16/x17 寄存器

#### 20. available_scratch_reg

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L548-L553`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L548-L553) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:548-560" {1-6}
  if (!x16_used)
    *available_scratch_reg = ARM64_REG_X16;
  else if (!x17_used)
    *available_scratch_reg = ARM64_REG_X17;
  else
    *available_scratch_reg = ARM64_REG_INVALID;
}

gum_arm64_relocator_clear (&rl);

gum_arm64_writer_clear (&cw);

if (maximum != NULL)
```

给 available_scratch_reg 赋值，后面使用这个寄存器跳到 trampoline

#### 21. relocatable

源码：[`frida-gum/gum/arch-arm64/gumarm64relocator.c#L563`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/arch-arm64/gumarm64relocator.c#L563) · `gum_arm64_relocator_can_relocate()`

```c title="frida-gum/gum/arch-arm64/gumarm64relocator.c:560-573" {4}
  if (maximum != NULL)
    *maximum = n;

  return n >= min_bytes;
}

guint
gum_arm64_relocator_relocate (gpointer from,
                              guint min_bytes,
                              gpointer to)
{
  GumArm64Writer cw;
  GumArm64Relocator rl;
  guint reloc_bytes;
```

如果被 hook 地址的四条指令没被其他指令跳转到，则是可恢复的。

#### 22. alloc slice

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L632-L634`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L632-L634) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:625-642" {8-10}
guint redirect_limit;

*need_deflector = FALSE;

if (gum_arm64_relocator_can_relocate (function_address, 16,
    GUM_SCENARIO_ONLINE, &redirect_limit, &data->scratch_reg))
{
  data->redirect_code_size = 16;

  ctx->trampoline_slice = gum_code_allocator_alloc_slice (self->allocator);
}
else
{
  GumAddressSpec spec;
  gsize alignment;

  if (redirect_limit >= 8)
  {
```

redirect_code_size 用来表示可以安全操作

给跳板的 code slice 分配空间，如果 free_slices 中还有，就用其中的，否则申请新的。

#### 23. redirect_limit >= 8

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L643-L649`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L643-L649) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:639-653" {5-11}
gsize alignment;

if (redirect_limit >= 8)
{
  data->redirect_code_size = 8;

  spec.near_address = GSIZE_TO_POINTER (
      GPOINTER_TO_SIZE (function_address) &
      ~((gsize) (GUM_ARM64_LOGICAL_PAGE_SIZE - 1)));
  spec.max_distance = GUM_ARM64_ADRP_MAX_DISTANCE;
  alignment = GUM_ARM64_LOGICAL_PAGE_SIZE;
}
else if (redirect_limit >= 4)
{
  data->redirect_code_size = 4;
```

此时可用指令的只有两条，slice 所有内存最大只能在被 hook 地址所在 page 的 GUM_ARM64_ADRP_MAX_DISTANCE 大概 +/- 4 GB 范围之内，此时依然要求是 page 对齐的。

#### 24. redirect_limit >= 4

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L653-L657`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L653-L657) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:649-660" {5-9}
  alignment = GUM_ARM64_LOGICAL_PAGE_SIZE;
}
else if (redirect_limit >= 4)
{
  data->redirect_code_size = 4;

  spec.near_address = function_address;
  spec.max_distance = GUM_ARM64_B_MAX_DISTANCE;
  alignment = 0;
}
else
{
```

当可用指令数量来到 1，那不再要求 page 对齐了，可用范围只剩 GUM_ARM64_B_MAX_DISTANCE 大小，大概 +/-128 MB

#### 25. redirect_limit == 0

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L659-L662`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L659-L662) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:657-665" {3-6}
  alignment = 0;
}
else
{
  return FALSE;
}

ctx->trampoline_slice = gum_code_allocator_try_alloc_slice_near (
    self->allocator, &spec, alignment);
```

肯定无法容纳跳转了，[第 13 步](#13-inner-loop) 没有处理 BL，所以递归调用会视同外部调用。

#### 26. alloc slice near

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L664-L670`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L664-L670) · `gum_interceptor_backend_prepare_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:664-680" {1-7}
    ctx->trampoline_slice = gum_code_allocator_try_alloc_slice_near (
        self->allocator, &spec, alignment);
    if (ctx->trampoline_slice == NULL)
    {
      ctx->trampoline_slice = gum_code_allocator_alloc_slice (self->allocator);
      *need_deflector = TRUE;
    }
  }

  if (data->scratch_reg == ARM64_REG_INVALID)
    goto no_scratch_reg;

  return TRUE;

no_scratch_reg:
  {
    gum_code_slice_unref (ctx->trampoline_slice);
```

对可用指令数量为 1-2 申请 slice，此时要在附近寻找可用空间；如果附近找不到则在远处找，并且将 need_deflector 置为 true 表示需要导流器。

## interceptor_trampoline：二级跳板（Trampoline）构造

> 函数路径：`gum_interceptor_instrument` → `_gum_interceptor_backend_create_trampoline`

### 重定位空间检查与 Deflector/Scratch 分配

#### 1. create trampoline

源码：[`frida-gum/gum/guminterceptor.c#L885`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L885) · `gum_interceptor_instrument()`

```c title="frida-gum/gum/guminterceptor.c:878-894" {8}
if (gum_process_get_code_signing_policy () == GUM_CODE_SIGNING_REQUIRED)
{
  if (!_gum_interceptor_backend_claim_grafted_trampoline (self->backend, ctx))
    goto policy_violation;
}
else
{
  if (!_gum_interceptor_backend_create_trampoline (self->backend, ctx))
    goto wrong_signature;
}

g_hash_table_insert (self->function_by_address, function_address, ctx);

gum_interceptor_transaction_schedule_update (&self->current_transaction, ctx,
    gum_interceptor_activate);

return ctx;
```

创建二级跳板

#### 2. prepare trampoline

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L700-L701`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L700-L701) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:693-703" {8-9}
GumArm64FunctionContextData * data = GUM_FCDATA (ctx);
gboolean need_deflector;
gpointer deflector_target;
GString * signature;
gboolean is_eligible_for_lr_rewriting;
guint reloc_bytes;

if (!gum_interceptor_backend_prepare_trampoline (self, ctx, &need_deflector))
  return FALSE;

gum_arm64_writer_reset (aw, ctx->trampoline_slice->data);
```

准备跳板：申请 codeslice 空间，设置寄存器，x16 或 x17，它将被污染，被用来跳转到二级跳板 trampoline。[`interceptor_pre_trampoline`](#interceptor_pre_trampoline指令可重定位性检测)

#### 3. reset writer

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L703`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L703) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:701-711" {3}
  return FALSE;

gum_arm64_writer_reset (aw, ctx->trampoline_slice->data);

if (ctx->type == GUM_INTERCEPTOR_TYPE_FAST)
{
  deflector_target = ctx->replacement_function;
}
else
{
  ctx->on_enter_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));
```

让 writer 往在准备跳板时申请的 slice 中写入

#### 4. on_enter_trampoline

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L711-L712`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L711-L712) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:707-716" {5-6}
  deflector_target = ctx->replacement_function;
}
else
{
  ctx->on_enter_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));
  deflector_target = ctx->on_enter_trampoline;
}

if (need_deflector)
{
```

将申请到的 code slice 中的 data 也就是这里的 aw->code 赋给 on_enter_trampoline，表示现在将在 codeslice 的 data 中构造跳板

#### 5. need deflector

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L715`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L715) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:712-724" {4}
  deflector_target = ctx->on_enter_trampoline;
}

if (need_deflector)
{
  GumAddressSpec caller;
  gpointer return_address;
  gboolean dedicated;

  caller.near_address = function_address + data->redirect_code_size - 4;
  caller.max_distance = GUM_ARM64_B_MAX_DISTANCE;

  return_address = function_address + data->redirect_code_size;
```

如果在限定的空间内申请不到 slice 那就需要 deflector，导流器是一段插在 trampoline 执行之前的代码，用于解决空间无法容纳跳转问题。

[oleavr](https://t.me/fridadotre/7213): the deflector logic is used when Interceptor encounters a tiny function and the only way to hook it is to jump through a nearby Mach-O or ELF header.

#### 6. br enter_thunk

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L742-L745`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L742-L745) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:737-747" {6-9}
  gum_arm64_writer_put_pop_reg_reg (aw, ARM64_REG_X0, ARM64_REG_LR);
}

if (ctx->type != GUM_INTERCEPTOR_TYPE_FAST)
{
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
      GUM_ADDRESS (gum_sign_code_pointer (self->enter_thunk)));
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

  ctx->on_leave_trampoline = gum_arm64_writer_cur (aw);
```

写入二级跳板指令：x17 设置为 ctx 地址，注意：ctx 是 frida-gum 中创建的，在跳板中直接被使用，而跳板在 slice 中和 gum 大概率并不在一块内存。

br x16 进入三级跳板

#### 7. on_leave_trampoline

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L747`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L747) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:745-751" {3}
gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

ctx->on_leave_trampoline = gum_arm64_writer_cur (aw);

gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
    GUM_ADDRESS (gum_sign_code_pointer (self->leave_thunk)));
```

上面是 br，所以 on_leave 并不会按顺序执行，所以要标记 on_leave_trampoline 开始的位置，这个地址根据是否需要 on_leave 来判定是否执行

#### 8. br leave_thunk

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L749-L752`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L749-L752) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:747-758" {3-6}
  ctx->on_leave_trampoline = gum_arm64_writer_cur (aw);

  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X17, GUM_ADDRESS (ctx));
  gum_arm64_writer_put_ldr_reg_address (aw, ARM64_REG_X16,
      GUM_ADDRESS (gum_sign_code_pointer (self->leave_thunk)));
  gum_arm64_writer_put_br_reg (aw, ARM64_REG_X16);

  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);
}

ctx->on_invoke_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));
```

写入二级跳板指令：x17 保存 ctx，br leave_thunk

#### 9. on_invoke_trampoline

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L758`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L758) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:754-760" {5}
  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);
}

ctx->on_invoke_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));

gum_arm64_relocator_reset (ar, function_address, aw);
```

将 slice 中接下来的空间标记为 on_invoke_trampoline，它们将用来保存被 hook 函数的被覆盖的部分重写代码。

### 生成 enter/leave 跳转与原指令重定位

#### 10. relocator reset

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L760`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L760) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:758-762" {3}
ctx->on_invoke_trampoline = gum_sign_code_pointer (gum_arm64_writer_cur (aw));

gum_arm64_relocator_reset (ar, function_address, aw);

signature = g_string_sized_new (16);
```

设置重定向器的输入代码为 function_address 也就是被 hook 函数地址，写出地址为 on_invoke_trampoline

#### 11. signature

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L762-L775`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L762-L775) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:760-775" {3-16}
gum_arm64_relocator_reset (ar, function_address, aw);

signature = g_string_sized_new (16);

do
{
  const cs_insn * insn;

  reloc_bytes = gum_arm64_relocator_read_one (ar, &insn);
  g_assert (reloc_bytes != 0);

  if (signature->len != 0)
    g_string_append_c (signature, ';');
  g_string_append (signature, insn->mnemonic);
}
while (reloc_bytes < data->redirect_code_size);
```

把可变用途的汇编助记符用逗号分隔拼接到 signature

#### 12. read lr => load caller

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L795-L796`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L795-L796) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:788-804" {8-9}
 *
 * This is however a bit risky done blindly, so we try to limit the
 * scope to the bare minimum. A potentially better longer term solution
 * is to analyze the function and patch each point of return, so we don't
 * have to replace LR on entry. That is however a bit complex, so we
 * opt for this simpler solution for now.
 */
is_eligible_for_lr_rewriting = strcmp (signature->str, "mov;b") == 0 ||
    g_str_has_prefix (signature->str, "stp;mov;mov;bl");

g_string_free (signature, TRUE);

if (is_eligible_for_lr_rewriting)
{
  const cs_insn * insn;

  while ((insn = gum_arm64_relocator_peek_next_write_insn (ar)) != NULL)
```

部分函数会使用 lr：比如 dlopen 会根据被调用者来判断特定的库是否允许被调用者使用，但我们可能会修改 lr，所以我们把 lr 读替换为 load 真实的调用者。

这样盲目地做有一些风险，因此我们尽量将其范围限制在最小的情况下。一个潜在更好的长期解决方案是分析函数并修补每个返回点，以便我们不必在入口处替换 LR。然而，这样做有些复杂，因此我们目前选择了这个更简单的解决方案。

#### 13. peek next insn

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L804`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L804) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:800-812" {5}
if (is_eligible_for_lr_rewriting)
{
  const cs_insn * insn;

  while ((insn = gum_arm64_relocator_peek_next_write_insn (ar)) != NULL)
  {
    if (insn->id == ARM64_INS_MOV &&
        insn->detail->arm64.operands[1].reg == ARM64_REG_LR)
    {
      arm64_reg dst_reg = insn->detail->arm64.operands[0].reg;
      const guint reg_size = sizeof (gpointer);
      const guint reg_pair_size = 2 * reg_size;
      guint dst_reg_index, dst_reg_slot_index, dst_reg_offset_in_frame;
```

从 input_insns 中取出一条指令，因为只在开头替换

#### 14. push all x reg

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L814`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L814) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:810-818" {5}
const guint reg_size = sizeof (gpointer);
const guint reg_pair_size = 2 * reg_size;
guint dst_reg_index, dst_reg_slot_index, dst_reg_offset_in_frame;

gum_arm64_writer_put_push_all_x_registers (aw);

gum_arm64_writer_put_call_address_with_arguments (aw,
    GUM_ADDRESS (_gum_interceptor_translate_top_return_address), 1,
    GUM_ARG_REGISTER, ARM64_REG_LR);
```

保存所有 x 寄存器到堆栈

#### 15. top return addr

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L816-L818`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L816-L818) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:814-821" {3-5}
gum_arm64_writer_put_push_all_x_registers (aw);

gum_arm64_writer_put_call_address_with_arguments (aw,
    GUM_ADDRESS (_gum_interceptor_translate_top_return_address), 1,
    GUM_ARG_REGISTER, ARM64_REG_LR);

if (dst_reg >= ARM64_REG_X0 && dst_reg <= ARM64_REG_X28)
{
```

判断 on_leave_trampoline 是否和 LR 相同，不同则 x0 = lr，相同 x0 = caller_ret_addr

#### 16. dst_reg_offset_in_frame

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L820-L835`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L820-L835) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:818-838" {3-18}
    GUM_ARG_REGISTER, ARM64_REG_LR);

if (dst_reg >= ARM64_REG_X0 && dst_reg <= ARM64_REG_X28)
{
  dst_reg_index = dst_reg - ARM64_REG_X0;
}
else
{
  g_assert (dst_reg >= ARM64_REG_X29 && dst_reg <= ARM64_REG_X30);

  dst_reg_index = dst_reg - ARM64_REG_X29;
}

dst_reg_slot_index = (dst_reg_index * reg_size) / reg_pair_size;

dst_reg_offset_in_frame = (15 - dst_reg_slot_index) * reg_pair_size;
if (dst_reg_index % 2 != 0)
  dst_reg_offset_in_frame += reg_size;

gum_arm64_writer_put_str_reg_reg_offset (aw, ARM64_REG_X0, ARM64_REG_SP,
    dst_reg_offset_in_frame);
```

计算目标寄存器（mov dst_reg, lr）在内存中的偏移位置，注意在 ARM64 中，寄存器是成对组织的（即每两个一对）

#### 17. x0 -> dst_reg

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L837-L838`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L837-L838) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:835-840" {3-4}
  dst_reg_offset_in_frame += reg_size;

gum_arm64_writer_put_str_reg_reg_offset (aw, ARM64_REG_X0, ARM64_REG_SP,
    dst_reg_offset_in_frame);

gum_arm64_writer_put_pop_all_x_registers (aw);
```

将上面 [第 16 步](#16-dst_reg_offset_in_frame) 取出的 top return address，赋给目标寄存器在栈帧中的位置

#### 18. pop all x reg

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L840`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L840) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:838-843" {3}
      dst_reg_offset_in_frame);

  gum_arm64_writer_put_pop_all_x_registers (aw);

  gum_arm64_relocator_skip_one (ar);
}
```

恢复所有 x 寄存器，同时目标寄存器也被恢复了

### 写入回跳指令与保存上下文

#### 19. skip one

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L842`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L842) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:840-852" {3}
      gum_arm64_writer_put_pop_all_x_registers (aw);

      gum_arm64_relocator_skip_one (ar);
    }
    else
    {
      gum_arm64_relocator_write_one (ar);
    }
  }
}
else
{
  gum_arm64_relocator_write_all (ar);
```

跳过当前这条指令，这条应该被重写的指令已被完整替换，无需执行。

#### 20. relocator write all

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L852`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L852) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:848-856" {5}
  }
}
else
{
  gum_arm64_relocator_write_all (ar);
}

if (!ar->eoi)
{
```

重定位器全部写入，对于其中的偏移 imm，需要重写，其他的原样写入。

ldr 的重写部分参考：https://bbs.kanxue.com/thread-220794.htm

```c
__asm__ {
	"ldr x17, #0x8\n"
	"b #0xc\n"
	".long\n"
	".long\n"
	"br x17"
}
```

#### 21. resume func

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L855-L863`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L855-L863) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:852-866" {4-12}
  gum_arm64_relocator_write_all (ar);
}

if (!ar->eoi)
{
  GumAddress resume_at;

  resume_at = gum_sign_code_address (
      GUM_ADDRESS (function_address) + reloc_bytes);
  gum_arm64_writer_put_ldr_reg_address (aw, data->scratch_reg, resume_at);
  gum_arm64_writer_put_br_reg (aw, data->scratch_reg);
}

gum_arm64_writer_flush (aw);
g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);
```

resume_at 指向被覆盖指令的下一个地址，然后 br 跳转，表示让被 hook 函数在执行完重写的那部分之后继续执行。

#### 22. flush and save

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L865-L869`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L865-L869) · `_gum_interceptor_backend_create_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:865-881" {1-5}
  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= ctx->trampoline_slice->size);

  ctx->overwritten_prologue_len = reloc_bytes;
  gum_memcpy (ctx->overwritten_prologue, function_address, reloc_bytes);

  return TRUE;
}

void
_gum_interceptor_backend_destroy_trampoline (GumInterceptorBackend * self,
                                             GumFunctionContext * ctx)
{
#ifdef HAVE_DARWIN
  if (ctx->grafted_hook != NULL)
  {
    GumGraftedHook * func = ctx->grafted_hook;
```

刷新 writer，提交 Literal pool，保存被覆盖的部分即被 hook 函数的前言部分

## interceptor_activate：一级跳板写入与入口 Patch

> 函数路径：`gum_interceptor_activate` → `_gum_interceptor_backend_activate_trampoline`

### Prologue 覆写策略（Deflector / B / ADRP / LDR）

#### 1. interceptor_activate

源码：[`frida-gum/gum/guminterceptor.c#L915-L917`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L915-L917) · `gum_interceptor_activate()`

```c title="frida-gum/gum/guminterceptor.c:914-927" {2-4}
static void
gum_interceptor_activate (GumInterceptor * self,
                          GumFunctionContext * ctx,
                          gpointer prologue)
{
  if (ctx->destroyed)
    return;

  g_assert (!ctx->activated);
  ctx->activated = TRUE;

  _gum_interceptor_backend_activate_trampoline (self->backend, ctx,
      prologue);
}
```

该函数用于激活跳板，在 transaction end 中被调用 也就是 update task 中的 func

三个参数分别为：拦截器，函数上下文，被 hook 函数地址

#### 2. on_enter

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L908-L911`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L908-L911) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:899-921" {10-13}
void
_gum_interceptor_backend_activate_trampoline (GumInterceptorBackend * self,
                                              GumFunctionContext * ctx,
                                              gpointer prologue)
{
  GumArm64Writer * aw = &self->writer;
  GumArm64FunctionContextData * data = GUM_FCDATA (ctx);
  GumAddress on_enter;

  if (ctx->type == GUM_INTERCEPTOR_TYPE_FAST)
    on_enter = GUM_ADDRESS (ctx->replacement_function);
  else
    on_enter = GUM_ADDRESS (ctx->on_enter_trampoline);

#ifdef HAVE_DARWIN
  if (ctx->grafted_hook != NULL)
  {
    _gum_grafted_hook_activate (ctx->grafted_hook);
    return;
  }

  if (ctx->import_target != NULL)
  {
```

fast 模式下，直接将跳板替换为 replemant function 其他普通情况下依旧使用 trampoline 二级跳板

#### 3. write to prologue

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L927-L928`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L927-L928) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:920-933" {8-9}
  if (ctx->import_target != NULL)
  {
    gum_import_target_activate_all (ctx->import_target);
    return;
  }
#endif

  gum_arm64_writer_reset (aw, prologue);
  aw->pc = GUM_ADDRESS (ctx->function_address);

  if (ctx->trampoline_deflector != NULL)
  {
    if (data->redirect_code_size == 8)
    {
```

往被 hook 位置写入，并且设置 pc 同样指向被 hook 位置。

#### 4. 2 insns deflector

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L932-L937`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L932-L937) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:928-940" {5-10}
aw->pc = GUM_ADDRESS (ctx->function_address);

if (ctx->trampoline_deflector != NULL)
{
  if (data->redirect_code_size == 8)
  {
    gum_arm64_writer_put_push_reg_reg (aw, ARM64_REG_X0, ARM64_REG_LR);
    gum_arm64_writer_put_bl_imm (aw,
        GUM_ADDRESS (ctx->trampoline_deflector->trampoline));
  }
  else
  {
    g_assert (data->redirect_code_size == 4);
```

两条指令的导流器，首先保存 X0/LR，然后 bl trampoline

#### 5. 1 insn deflector

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L939-L943`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L939-L943) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:937-950" {3-7}
  }
  else
  {
    g_assert (data->redirect_code_size == 4);
    gum_arm64_writer_put_b_imm (aw,
        GUM_ADDRESS (ctx->trampoline_deflector->trampoline));
  }
}
else
{
  switch (data->redirect_code_size)
  {
    case 4:
      gum_arm64_writer_put_b_imm (aw, on_enter);
```

一条指令可用，直接 b trampoline

#### 6. 1 insn b

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L949-L951`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L949-L951) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:945-954" {5-7}
else
{
  switch (data->redirect_code_size)
  {
    case 4:
      gum_arm64_writer_put_b_imm (aw, on_enter);
      break;
    case 8:
      gum_arm64_writer_put_adrp_reg_address (aw, data->scratch_reg, on_enter);
      gum_arm64_writer_put_br_reg_no_auth (aw, data->scratch_reg);
```

同样一条指令的空间使用 b 跳转

#### 7. 2 insn adrp

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L952-L955`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L952-L955) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:950-958" {3-6}
  gum_arm64_writer_put_b_imm (aw, on_enter);
  break;
case 8:
  gum_arm64_writer_put_adrp_reg_address (aw, data->scratch_reg, on_enter);
  gum_arm64_writer_put_br_reg_no_auth (aw, data->scratch_reg);
  break;
case 16:
  gum_arm64_writer_put_ldr_reg_address (aw, data->scratch_reg, on_enter);
  gum_arm64_writer_put_br_reg (aw, data->scratch_reg);
```

使用 scratch 寄存器，这个寄存器是选出来的，在 redirect code size 范围内没被使用的（），当然函数体中可能会被使用，此时 hook 会导致错误，因为函数中使用了被污染的寄存器。

adrp #label: Is the program label whose 4KB page address is to be calculated. Its offset from the page address of 
this instruction, in the range +/-4GB, is encoded as "immhi:immlo" times 4096.

#### 8. 4 insn ldr

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L956-L959`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L956-L959) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:954-966" {3-6}
      gum_arm64_writer_put_br_reg_no_auth (aw, data->scratch_reg);
      break;
    case 16:
      gum_arm64_writer_put_ldr_reg_address (aw, data->scratch_reg, on_enter);
      gum_arm64_writer_put_br_reg (aw, data->scratch_reg);
      break;
    default:
      g_assert_not_reached ();
  }
}

gum_arm64_writer_flush (aw);
g_assert (gum_arm64_writer_offset (aw) <= data->redirect_code_size);
```

on_enter 地址保存到 literal pool，然后 load，最后 br 时会考虑 pointer auth。
注意：这里不能用 bl，和 x86 中 call 不同，bl 不会自动入栈，bl 做的事情是 lr 重新赋值，以便返回时使用，使用 bl 会导致被 hook 函数的 lr 信息丢失！而使用 br 保留了 lr，即使执行原函数也是可以通过调用点计算出来的。

#### 9. writer flush

源码：[`frida-gum/gum/backend-arm64/guminterceptor-arm64.c#L965`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-arm64/guminterceptor-arm64.c#L965) · `_gum_interceptor_backend_activate_trampoline()`

```c title="frida-gum/gum/backend-arm64/guminterceptor-arm64.c:961-977" {5}
        g_assert_not_reached ();
    }
  }

  gum_arm64_writer_flush (aw);
  g_assert (gum_arm64_writer_offset (aw) <= data->redirect_code_size);
}

void
_gum_interceptor_backend_deactivate_trampoline (GumInterceptorBackend * self,
                                                GumFunctionContext * ctx,
                                                gpointer prologue)
{
#ifdef HAVE_DARWIN
  if (ctx->grafted_hook != NULL)
  {
    _gum_grafted_hook_deactivate (ctx->grafted_hook);
```

## interceptor_begin_invocation：进入 Hook 的运行时分发

> 函数路径：`gum_function_context_find_taken_listener_slot` → `_gum_function_context_begin_invocation`

### TLS 防重入、线程忽略检查与调用栈入栈

#### 1. begin invocation

源码：[`frida-gum/gum/guminterceptor.c#L1470-L1474`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1470-L1474) · `gum_function_context_find_taken_listener_slot()`

```c title="frida-gum/gum/guminterceptor.c:1463-1483" {8-12}
    if (*slot != NULL)
      return slot;
  }

  return NULL;
}

void
_gum_function_context_begin_invocation (GumFunctionContext * function_ctx,
                                        GumCpuContext * cpu_context,
                                        gpointer * caller_ret_addr,
                                        gpointer * next_hop)
{
  GumInterceptor * interceptor;
  InterceptorThreadContext * interceptor_ctx;
  GumInvocationStack * stack;
  GumInvocationStackEntry * stack_entry;
  GumInvocationContext * invocation_ctx = NULL;
  gint system_error;
  gboolean invoke_listeners = TRUE;
  gboolean will_trap_on_leave;
```

控制权的转移过程为：从被 hook 的函数转移到 trampoline，然后再转移到 frida-gum 的该函数中。

#### 2. tls guard key

源码：[`frida-gum/gum/guminterceptor.c#L1493-L1498`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1493-L1498) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1487-1501" {7-12}
  interceptor = function_ctx->interceptor;

#ifdef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  if (gum_tls_key_get_value (gum_interceptor_guard_key) == interceptor)
  {
    *next_hop = function_ctx->on_invoke_trampoline;
    goto bypass;
  }
  gum_tls_key_set_value (gum_interceptor_guard_key, interceptor);

  interceptor_ctx = get_interceptor_thread_context ();
  stack = interceptor_ctx->stack;
```

它检查当前线程的 TLS（Thread Local Storage）是否有当前的拦截器（interceptor），如果有的话，还继续往下执行拦截器就会重复调用 hook，于是它将 next_hop 设置为 function_ctx 的 on_invoke_trampoline，也就是重写的被 hook 函数的开始地址，并跳转到代码末尾的 bypass 标签。

这样做的目的是防止拦截器被多次触发。

#### 3. interceptor_ctx

源码：[`frida-gum/gum/guminterceptor.c#L1500-L1503`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1500-L1503) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1498-1506" {3-6}
gum_tls_key_set_value (gum_interceptor_guard_key, interceptor);

interceptor_ctx = get_interceptor_thread_context ();
stack = interceptor_ctx->stack;

stack_entry = gum_invocation_stack_peek_top (stack);
if (stack_entry != NULL &&
    stack_entry->calling_replacement &&
    gum_strip_code_pointer (GUM_FUNCPTR_TO_POINTER (
```

stack_entry 中包括：type, function_address, function_ctx, caller_ret_address 这些重要信息。

要避免线程冲突, 所以需要使用 thread local variable, 为每一个线程中的每一个 hook-entry 添加线程栈, 同时为每一次调用添加函数栈. 所以这里存在两种栈. 1. 线程栈(保存了该 hook-entry 的所有当前函数调用栈) 2. 函数调用栈(本次函数调用时的栈)

#### 4. check stack_entry

源码：[`frida-gum/gum/guminterceptor.c#L1504-L1513`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1504-L1513) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1503-1520" {2-11}
  stack_entry = gum_invocation_stack_peek_top (stack);
  if (stack_entry != NULL &&
      stack_entry->calling_replacement &&
      gum_strip_code_pointer (GUM_FUNCPTR_TO_POINTER (
          stack_entry->invocation_context.function)) ==
          function_ctx->function_address)
  {
    gum_tls_key_set_value (gum_interceptor_guard_key, NULL);
    *next_hop = function_ctx->on_invoke_trampoline;
    goto bypass;
  }

#ifndef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  if (interceptor->selected_thread_id != 0)
  {
```

跳过，设置 next_hop 为 on_invoke_trampoline。

这样做的目的是：正在拦截的这个函数正在尝试调用一个它自己的替换版本，这种情况下为了防止进入一个无限的递归循环（被拦截的函数调用它的替换版本，然后替换版本的调用又调用被拦截的函数，如此反复），代码选择绕过拦截，直接跳转到 on_invoke_trampoline 执行原始的函数实现，避免了可能的递归调用。

#### 5. check thread id

源码：[`frida-gum/gum/guminterceptor.c#L1519-L1523`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1519-L1523) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1515-1531" {5-9}
#ifndef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  if (interceptor->selected_thread_id != 0)
  {
    invoke_listeners =
        gum_process_get_current_thread_id () == interceptor->selected_thread_id;
  }

  if (invoke_listeners)
  {
    invoke_listeners = (interceptor_ctx->ignore_level <= 0);
  }

  will_trap_on_leave = function_ctx->replacement_function != NULL ||
      (invoke_listeners && function_ctx->has_on_leave_listener);
```

如果拦截器指定了线程那仅在指定线程执行 hook 逻辑

#### 6. trap on leave

源码：[`frida-gum/gum/guminterceptor.c#L1530-L1531`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1530-L1531) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1526-1534" {5-6}
{
  invoke_listeners = (interceptor_ctx->ignore_level <= 0);
}

will_trap_on_leave = function_ctx->replacement_function != NULL ||
    (invoke_listeners && function_ctx->has_on_leave_listener);
if (will_trap_on_leave)
{
  stack_entry = gum_invocation_stack_push (stack, function_ctx,
```

如果替换掉该函数，或者监听器实现了 on_leave 函数，则设置 will_trap_on_leave。

接下来使用该标志完成两件事情：
1. 设置 stack_entry 中的 caller_ret_addr，它会被 on_leave 作为 next_hop 使用。没有 on_leave 时，stack_entry 就被 [第 14 步](#14-pop-invocation-stack) pop 出来了；如果有 on_leave/replacement_func 那一定会从其中返回被拦截函数调用点，于是设置为被拦截函数的 LR 也就是入参 caller_ret_addr。
2. 设置 next_hop，如果需要 on_leave 或者使用替换函数则回去执行 on_leave_trampoline，也就是二级跳板的离开指令，会调用 leave_thunks，然后调用 end_invocation，这样的流程。

#### 7. next_nop for on leave

源码：[`frida-gum/gum/guminterceptor.c#L1532-L1537`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1532-L1537) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1530-1541" {3-8}
will_trap_on_leave = function_ctx->replacement_function != NULL ||
    (invoke_listeners && function_ctx->has_on_leave_listener);
if (will_trap_on_leave)
{
  stack_entry = gum_invocation_stack_push (stack, function_ctx,
      *caller_ret_addr);
  invocation_ctx = &stack_entry->invocation_context;
}
else if (invoke_listeners)
{
  stack_entry = gum_invocation_stack_push (stack, function_ctx,
      function_ctx->function_address);
```

如果需要调用 on_leave，则保存被 hook 函数返回的地址值，保存的 GumInvocationStack 将被 on_leave 使用，这样来传递 next_hop 等信息

#### 8. next_hop for enter only

源码：[`frida-gum/gum/guminterceptor.c#L1538-L1543`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1538-L1543) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1536-1548" {3-8}
  invocation_ctx = &stack_entry->invocation_context;
}
else if (invoke_listeners)
{
  stack_entry = gum_invocation_stack_push (stack, function_ctx,
      function_ctx->function_address);
  invocation_ctx = &stack_entry->invocation_context;
}

if (invocation_ctx != NULL)
  invocation_ctx->system_error = system_error;

gum_function_context_fixup_cpu_context (function_ctx, cpu_context);
```

保存被 hook 函数的函数地址。

如果需要替换被 hook 函数或者监听器包含 on_leave，那将需要给这两个函数一个返回地址，所以保存被 hook 函数的 lr 即 stack 中的 caller_ret_address

但如果没被替换或者没有 on_leave，那一定是从被 hook 的函数返回到被 hook 函数的调用者的，就不再是从我们的函数返回了

### 路由 Replace/Listener 回调与更新返回地址

#### 9. fixup pc

源码：[`frida-gum/gum/guminterceptor.c#L1548`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1548) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1545-1556" {4}
if (invocation_ctx != NULL)
  invocation_ctx->system_error = system_error;

gum_function_context_fixup_cpu_context (function_ctx, cpu_context);

if (invoke_listeners)
{
  GPtrArray * listener_entries;
  guint i;

  invocation_ctx->cpu_context = cpu_context;
  invocation_ctx->backend = &interceptor_ctx->listener_backend;
```

将 cpuctx 中 pc 指向被 hook 函数的函数地址，表示当前 hook 上的地址

#### 10. init invocation ctx

源码：[`frida-gum/gum/guminterceptor.c#L1555-L1556`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1555-L1556) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1551-1559" {5-6}
{
  GPtrArray * listener_entries;
  guint i;

  invocation_ctx->cpu_context = cpu_context;
  invocation_ctx->backend = &interceptor_ctx->listener_backend;

  listener_entries =
      (GPtrArray *) g_atomic_pointer_get (&function_ctx->listener_entries);
```

初始化 invocation ctx，包括 cpu 上下文和监听器后端

#### 11. listener entries

源码：[`frida-gum/gum/guminterceptor.c#L1558-L1559`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1558-L1559) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1556-1567" {3-4}
invocation_ctx->backend = &interceptor_ctx->listener_backend;

listener_entries =
    (GPtrArray *) g_atomic_pointer_get (&function_ctx->listener_entries);
for (i = 0; i != listener_entries->len; i++)
{
  ListenerEntry * listener_entry;
  ListenerInvocationState state;

  listener_entry = g_ptr_array_index (listener_entries, i);
  if (listener_entry == NULL)
    continue;
```

从 function_ctx 取出监听列表，监听列表是在 [`interceptor_attach #6`](#6-add-listener) 中添加的。

#### 12. invocation state

源码：[`frida-gum/gum/guminterceptor.c#L1569-L1573`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1569-L1573) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1565-1577" {5-9}
      listener_entry = g_ptr_array_index (listener_entries, i);
      if (listener_entry == NULL)
        continue;

      state.point_cut = GUM_POINT_ENTER;
      state.entry = listener_entry;
      state.interceptor_ctx = interceptor_ctx;
      state.invocation_data = stack_entry->listener_invocation_data[i];
      invocation_ctx->backend->data = &state;

#ifndef GUM_DIET
      if (listener_entry->listener_interface->on_enter != NULL)
      {
```

初始化 ListenerInvocationState，让 backend->data 指向 state

#### 13. invoke listener on_enter

源码：[`frida-gum/gum/guminterceptor.c#L1576-L1580`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1576-L1580) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1573-1588" {4-8}
      invocation_ctx->backend->data = &state;

#ifndef GUM_DIET
      if (listener_entry->listener_interface->on_enter != NULL)
      {
        listener_entry->listener_interface->on_enter (
            listener_entry->listener_instance, invocation_ctx);
      }
#else
      gum_invocation_listener_on_enter (listener_entry->listener_instance,
          invocation_ctx);
#endif
    }

    system_error = invocation_ctx->system_error;
  }
```

执行监听器的 on_enter 函数

#### 14. pop invocation stack

源码：[`frida-gum/gum/guminterceptor.c#L1590-L1593`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1590-L1593) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1587-1597" {4-7}
  system_error = invocation_ctx->system_error;
}

if (!will_trap_on_leave && invoke_listeners)
{
  gum_invocation_stack_pop (interceptor_ctx->stack);
}

gum_thread_set_system_error (system_error);

gum_tls_key_set_value (gum_interceptor_guard_key, NULL);
```

如果不需要从我们的函数（replacement/on_leave）中返回到被 hook 函数的调用者，pop 出 [5] 中存入的 function_address。

#### 15. guard key to null

源码：[`frida-gum/gum/guminterceptor.c#L1597`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1597) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1595-1600" {3}
gum_thread_set_system_error (system_error);

gum_tls_key_set_value (gum_interceptor_guard_key, NULL);

if (will_trap_on_leave)
{
```

tls 值 gum_interceptor_guard_key 置为 null，已经完成了 on_enter 后面调用到 hook 函数不再阻止

#### 16. on_leave_trampoline

源码：[`frida-gum/gum/guminterceptor.c#L1599-L1602`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1599-L1602) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1597-1605" {3-6}
gum_tls_key_set_value (gum_interceptor_guard_key, NULL);

if (will_trap_on_leave)
{
  *caller_ret_addr = function_ctx->on_leave_trampoline;
}

if (function_ctx->replacement_function != NULL)
{
```

caller_ret_address(lr) 表示调用重写或替换的函数的后的返回地址，当需要 on_leave 或者 replacement 时，应该返回到 on_leave_trampoline，继续执行 on_leave；否则，无需修改 lr 因为接下来一定会执行重写被 hook 函数，并且没有 on_leave，而 lr 未修改所以可以正常返回

#### 17. replacement_function

源码：[`frida-gum/gum/guminterceptor.c#L1604-L1618`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1604-L1618) · `_gum_function_context_begin_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1604-1623" {1-15}
if (function_ctx->replacement_function != NULL)
{
  stack_entry->calling_replacement = TRUE;
  stack_entry->cpu_context = *cpu_context;
  stack_entry->original_system_error = system_error;
  invocation_ctx->cpu_context = &stack_entry->cpu_context;
  invocation_ctx->backend = &interceptor_ctx->replacement_backend;
  invocation_ctx->backend->data = function_ctx->replacement_data;

  *next_hop = function_ctx->replacement_function;
}
else
{
  *next_hop = function_ctx->on_invoke_trampoline;
}

if (!will_trap_on_leave)
{
  g_atomic_int_dec_and_test (&function_ctx->trampoline_usage_counter);
}
```

如果 replacement_function 不为 null，则将 next_hop 设为 replacement_function，此时将不再执行被 hook 函数的逻辑。

否则，下一跳将继续执行被 hook 函数的逻辑，从重写的部分开始，然后跳转到被 hook 函数的未修改部分。

next_hop 与 caller_ret_address 不同：next_hop 用来表示接下来执行哪个函数，caller_ret_address 则表示执行接下来的函数时 LR 寄存器的值

## interceptor_end_invocation：离开 Hook 的回调与恢复

### 执行 on_leave 回调并弹出调用栈

#### 1. set guard key

源码：[`frida-gum/gum/guminterceptor.c#L1647`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1647) · `_gum_function_context_end_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1640-1653" {8}
  GPtrArray * listener_entries;
  guint i;

#ifdef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  gum_tls_key_set_value (gum_interceptor_guard_key, function_ctx->interceptor);

#ifndef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  interceptor_ctx = get_interceptor_thread_context ();
```

记录当前正在工作的拦截器

#### 2. interceptor_ctx

源码：[`frida-gum/gum/guminterceptor.c#L1653-L1656`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1653-L1656) · `_gum_function_context_end_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1649-1666" {5-8}
#ifndef HAVE_WINDOWS
  system_error = gum_thread_get_system_error ();
#endif

  interceptor_ctx = get_interceptor_thread_context ();

  stack_entry = gum_invocation_stack_peek_top (interceptor_ctx->stack);
  *next_hop = gum_sign_code_pointer (stack_entry->caller_ret_addr);

  invocation_ctx = &stack_entry->invocation_context;
  invocation_ctx->cpu_context = cpu_context;
  if (stack_entry->calling_replacement &&
      invocation_ctx->system_error != stack_entry->original_system_error)
  {
    system_error = invocation_ctx->system_error;
  }
  else
  {
```

从线程中取出了 interceptor_ctx，是在 on_enter 中创建或修改后保存到 stack 表中的，然后从中取出 next_hop。

它是 on_enter 中保存到 task_entry 中的 call_ret_address，也就是 on_leave_trampoline，如此在执行 br next_hop（在 emit_epilog 中释放到内存的）才能正确返回二级跳板。

#### 3. on_leave

源码：[`frida-gum/gum/guminterceptor.c#L1691-L1695`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1691-L1695) · `_gum_function_context_end_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1684-1702" {8-12}
    state.point_cut = GUM_POINT_LEAVE;
    state.entry = listener_entry;
    state.interceptor_ctx = interceptor_ctx;
    state.invocation_data = stack_entry->listener_invocation_data[i];
    invocation_ctx->backend->data = &state;

#ifndef GUM_DIET
    if (listener_entry->listener_interface->on_leave != NULL)
    {
      listener_entry->listener_interface->on_leave (
          listener_entry->listener_instance, invocation_ctx);
    }
#else
    gum_invocation_listener_on_leave (listener_entry->listener_instance,
        invocation_ctx);
#endif
  }

  gum_thread_set_system_error (invocation_ctx->system_error);
```

中间这段和 06 非常类似，初始化了传入的两个参数，然后调用 on_leave 监听器

#### 4. pop stack

源码：[`frida-gum/gum/guminterceptor.c#L1704`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/guminterceptor.c#L1704) · `_gum_function_context_end_invocation()`

```c title="frida-gum/gum/guminterceptor.c:1702-1714" {3}
  gum_thread_set_system_error (invocation_ctx->system_error);

  gum_invocation_stack_pop (interceptor_ctx->stack);

  gum_tls_key_set_value (gum_interceptor_guard_key, NULL);

  g_atomic_int_dec_and_test (&function_ctx->trampoline_usage_counter);
}

static void
gum_function_context_fixup_cpu_context (GumFunctionContext * function_ctx,
                                        GumCpuContext * cpu_context)
{
```

pop 出来当前 stack_entry 已经处理了

## interceptor_test_listener：Android Listener 测试用例追踪

> 函数路径：`TESTCASE` → `interceptor_fixture_try_attach` → `android_listener_context_on_enter` → `android_listener_context_on_leave` → `TESTCASE`

### 测试用例注册与自定义 Listener 回调

#### 1. attach

源码：[`frida-gum/tests/core/interceptor-android.c#L50`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android.c#L50) · `TESTCASE()`

```c title="frida-gum/tests/core/interceptor-android.c:42-62" {9}
TESTCASE (can_attach_to_dlopen)
{
  void * (* dlopen_impl) (const char * filename, int flags);
  void * libc;

  dlopen_impl = GSIZE_TO_POINTER (
      gum_module_find_export_by_name (NULL, "dlopen"));

  interceptor_fixture_attach (fixture, 0, dlopen_impl, '>', '<');

  libc = dlopen ("libc.so", RTLD_LAZY | RTLD_GLOBAL);
  g_assert_nonnull (libc);

  dlclose (libc);

  g_assert_cmpstr (fixture->result->str, ==, "><");
}

TESTCASE (can_attach_to_fork)
{
  pid_t (* fork_impl) (void);
```

传入 enter_char 和 leave_char 用来构建 listener

#### 2. TestCallbackListener

源码：[`frida-gum/tests/core/interceptor-android-fixture.c#L122`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android-fixture.c#L122) · `interceptor_fixture_try_attach()`

```c title="frida-gum/tests/core/interceptor-android-fixture.c:115-126" {8}
{
  android_listener_context_free (ctx);
  h->listener_context[listener_index] = NULL;
}

ctx = g_slice_new0 (AndroidListenerContext);

ctx->listener = test_callback_listener_new ();
ctx->listener->on_enter =
    (TestCallbackListenerFunc) android_listener_context_on_enter;
ctx->listener->on_leave =
    (TestCallbackListenerFunc) android_listener_context_on_leave;
```

g_object_new 了一个 TestCallbackListener

#### 3. interceptor_test_listener #3

源码：[`frida-gum/tests/core/interceptor-android-fixture.c#L123-L127`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android-fixture.c#L123-L127) · `interceptor_fixture_try_attach()`

```c title="frida-gum/tests/core/interceptor-android-fixture.c:122-137" {2-6}
ctx->listener = test_callback_listener_new ();
ctx->listener->on_enter =
    (TestCallbackListenerFunc) android_listener_context_on_enter;
ctx->listener->on_leave =
    (TestCallbackListenerFunc) android_listener_context_on_leave;
ctx->listener->user_data = ctx;

ctx->fixture = h;
ctx->enter_char = enter_char;
ctx->leave_char = leave_char;

result = gum_interceptor_attach (h->interceptor, test_func,
    GUM_INVOCATION_LISTENER (ctx->listener), NULL);
if (result == GUM_ATTACH_OK)
{
  h->listener_context[listener_index] = ctx;
```

#### 4. init listener

源码：[`frida-gum/tests/core/interceptor-android-fixture.c#L122-L131`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android-fixture.c#L122-L131) · `interceptor_fixture_try_attach()`

```c title="frida-gum/tests/core/interceptor-android-fixture.c:115-141" {8-17}
{
  android_listener_context_free (ctx);
  h->listener_context[listener_index] = NULL;
}

ctx = g_slice_new0 (AndroidListenerContext);

ctx->listener = test_callback_listener_new ();
ctx->listener->on_enter =
    (TestCallbackListenerFunc) android_listener_context_on_enter;
ctx->listener->on_leave =
    (TestCallbackListenerFunc) android_listener_context_on_leave;
ctx->listener->user_data = ctx;

ctx->fixture = h;
ctx->enter_char = enter_char;
ctx->leave_char = leave_char;

result = gum_interceptor_attach (h->interceptor, test_func,
    GUM_INVOCATION_LISTENER (ctx->listener), NULL);
if (result == GUM_ATTACH_OK)
{
  h->listener_context[listener_index] = ctx;
}
else
{
  android_listener_context_free (ctx);
```

初始化 TestCallbackListener，on_enter/on_leave 会在 invocation 中被调用

#### 5. enter_char => result

源码：[`frida-gum/tests/core/interceptor-android-fixture.c#L180`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android-fixture.c#L180) · `android_listener_context_on_enter()`

```c title="frida-gum/tests/core/interceptor-android-fixture.c:173-190" {8}
static void
android_listener_context_on_enter (AndroidListenerContext * self,
                                   GumInvocationContext * context)
{
  g_assert_cmpuint (gum_invocation_context_get_point_cut (context), ==,
      GUM_POINT_ENTER);

  g_string_append_c (self->fixture->result, self->enter_char);

  self->last_seen_argument = (gsize)
      gum_invocation_context_get_nth_argument (context, 0);
  self->last_on_enter_cpu_context = *context->cpu_context;

  self->last_thread_id = gum_invocation_context_get_thread_id (context);
}

static void
android_listener_context_on_leave (AndroidListenerContext * self,
```

#### 6. leave_char => result

源码：[`frida-gum/tests/core/interceptor-android-fixture.c#L196`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android-fixture.c#L196) · `android_listener_context_on_leave()`

```c title="frida-gum/tests/core/interceptor-android-fixture.c:189-206" {8}
static void
android_listener_context_on_leave (AndroidListenerContext * self,
                                   GumInvocationContext * context)
{
  g_assert_cmpuint (gum_invocation_context_get_point_cut (context), ==,
      GUM_POINT_LEAVE);

  g_string_append_c (self->fixture->result, self->leave_char);

  self->last_return_value = gum_invocation_context_get_return_value (context);
}

static void
init_java_vm (JavaVM ** vm,
              JNIEnv ** env)
{
  void * vm_module, * runtime_module;
  jint (* create_java_vm) (JavaVM ** vm, JNIEnv ** env, void * vm_args);
```

#### 7. assert result

源码：[`frida-gum/tests/core/interceptor-android.c#L57`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/interceptor-android.c#L57) · `TESTCASE()`

```c title="frida-gum/tests/core/interceptor-android.c:50-66" {8}
  interceptor_fixture_attach (fixture, 0, dlopen_impl, '>', '<');

  libc = dlopen ("libc.so", RTLD_LAZY | RTLD_GLOBAL);
  g_assert_nonnull (libc);

  dlclose (libc);

  g_assert_cmpstr (fixture->result->str, ==, "><");
}

TESTCASE (can_attach_to_fork)
{
  pid_t (* fork_impl) (void);
  pid_t pid;

  fork_impl = GSIZE_TO_POINTER (
      gum_module_find_export_by_name ("libc.so", "fork"));
```
