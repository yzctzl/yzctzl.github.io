---
title: "Frida Gum MemoryAccessMonitor 与 Exceptor 异常处理机制"
date: 2024-01-13
tags: ["Frida", "Reverse", "Linux", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码精读笔记，完整追踪 MemoryAccessMonitor 监控内存读写的实现：从 /proc/self/maps 枚举监控页、通过 Exceptor 接管 POSIX 信号处理函数，到触发 SIGSEGV 后的权限恢复与回调通知。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [frida-gum 16.1.10 (`53bf303`)](https://github.com/frida/frida-gum/tree/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f)，按 `test_read` 触发链路串联 `MemoryAccessMonitor` 与 POSIX `Exceptor` 源码。

**阅读脉络**：[`mem_monitor_test_read`](#mem_monitor_test_read内存读监控启用与触发流程) → [`mem_monitor_enum_page`](#mem_monitor_enum_page解析-maps-与枚举受控内存页) → [`mem_monitor_obtain_exceptor`](#mem_monitor_obtain_exceptorexceptor-初始化与信号接管) → [`mem_monitor_signal_action`](#mem_monitor_signal_action信号捕获权限恢复与通知回调)

## mem_monitor_test_read：内存读监控启用与触发流程

> 函数路径：`test_memory_access_monitor_fixture_setup` → `TESTCASE` → `memory_access_notify_cb` → `gum_memory_access_monitor_new` → `memory_access_notify_cb` → `gum_memory_access_monitor_enable` → `gum_collect_range_stats` → `gum_memory_access_monitor_enable` → `gum_collect_range_stats` → `gum_monitor_range` → … → `memory_access_notify_cb` → `TESTCASE`

### 测试准备与创建 MemoryAccessMonitor

#### 1. notify read

源码：[`frida-gum/tests/core/memoryaccessmonitor.c#L10`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor.c#L10)

```c title="frida-gum/tests/core/memoryaccessmonitor.c:3-20" {8}
 *
 * Licence: wxWindows Library Licence, Version 3.1
 */

#include "memoryaccessmonitor-fixture.c"

TESTLIST_BEGIN (memoryaccessmonitor)
  TESTENTRY (notify_on_read_access)
  TESTENTRY (notify_on_write_access)
  TESTENTRY (notify_on_execute_access)
  TESTENTRY (notify_should_include_progress)
  TESTENTRY (disable)
TESTLIST_END ()

TESTCASE (notify_on_read_access)
{
  volatile guint8 * bytes = GSIZE_TO_POINTER (fixture->range.base_address);
  guint8 val;
```

展开为，TestMAMonitorFixture 便是在这其中申请的空间
```c
    add_vtable(path, sizeof(TestMAMonitorFixture), fixture_data,
               test_memory_access_monitor_fixture_setup,
               test_memory_access_monitor_notify_on_read_access,
               test_memory_access_monitor_fixture_teardown);
```

#### 2. slab -> range

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L40-L46`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L40-L46) · `test_memory_access_monitor_fixture_setup()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:33-49" {8-14}
static void
test_memory_access_monitor_fixture_setup (TestMAMonitorFixture * fixture,
                                          gconstpointer data)
{
  guint page_size, slab_size;
  gpointer slab, nop_func;

  page_size = gum_query_page_size ();

  slab_size = 3 * page_size;
  slab = gum_memory_allocate (NULL, slab_size, page_size, GUM_PAGE_RW);

  fixture->range.base_address = GUM_ADDRESS (slab);
  fixture->range.size = slab_size;

  fixture->offset_in_first_page = page_size / 2;
  fixture->offset_in_second_page = fixture->offset_in_first_page + page_size;
```

创建了一块可读写的三个 page 大小的空间，复制到 fixture 中的 range 上

#### 3. page offset

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L48-L54`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L48-L54) · `test_memory_access_monitor_fixture_setup()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:46-64" {3-9}
  fixture->range.size = slab_size;

  fixture->offset_in_first_page = page_size / 2;
  fixture->offset_in_second_page = fixture->offset_in_first_page + page_size;

  nop_func = (guint8 *) slab + (2 * page_size);
  gum_memory_patch_code (nop_func, 4, put_return_instruction, NULL);
  fixture->nop_function_in_third_page = GUM_POINTER_TO_FUNCPTR (GCallback,
      gum_sign_code_pointer (nop_func));

  fixture->number_of_notifies = 0;

  fixture->monitor = NULL;
}

static void
test_memory_access_monitor_fixture_teardown (TestMAMonitorFixture * fixture,
                                             gconstpointer data)
{
```

标记的第一二个 page 偏移并非 page 对齐的，后面在对齐的第三个 page 的开头放入了 ret 指令。

#### 4. set bytes

源码：[`frida-gum/tests/core/memoryaccessmonitor.c#L19-L24`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor.c#L19-L24) · `TESTCASE()`

```c title="frida-gum/tests/core/memoryaccessmonitor.c:17-33" {3-8}
TESTCASE (notify_on_read_access)
{
  volatile guint8 * bytes = GSIZE_TO_POINTER (fixture->range.base_address);
  guint8 val;
  volatile GumMemoryAccessDetails * d = &fixture->last_details;

  bytes[fixture->offset_in_first_page] = 0x13;
  bytes[fixture->offset_in_second_page] = 0x37;

  ENABLE_MONITOR ();

  val = bytes[fixture->offset_in_first_page];
  g_assert_cmpuint (fixture->number_of_notifies, ==, 1);
  g_assert_cmpint (d->operation, ==, GUM_MEMOP_READ);
  g_assert_true (d->from != NULL && d->from != d->address);
  g_assert_true (d->address == bytes + fixture->offset_in_first_page);
  g_assert_cmpuint (val, ==, 0x13);
```

为前两个位于 page 中间的 offset 设置值

#### 5. new monitor

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L103-L104`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L103-L104) · `memory_access_notify_cb()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:90-109" {14-15}
static void
memory_access_notify_cb (GumMemoryAccessMonitor * monitor,
                         const GumMemoryAccessDetails * details,
                         gpointer user_data)
{
  TestMAMonitorFixture * fixture = (TestMAMonitorFixture *) user_data;

  fixture->number_of_notifies++;
  fixture->last_details = *details;
}

#define ENABLE_MONITOR() \
    g_assert_null (fixture->monitor); \
    fixture->monitor = gum_memory_access_monitor_new (&fixture->range, 1, \
        GUM_PAGE_RWX, TRUE, memory_access_notify_cb, fixture, NULL); \
    g_assert_nonnull (fixture->monitor); \
    g_assert_true (gum_memory_access_monitor_enable (fixture->monitor, NULL)); \
    g_assert_cmpuint (fixture->number_of_notifies, ==, 0)
#define DISABLE_MONITOR() \
    gum_memory_access_monitor_disable (fixture->monitor)
```

新建内存访问监控对象，并将其赋值到 fixture->monitor

#### 6. new init monitor

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L150-L155`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L150-L155) · `gum_memory_access_monitor_new()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:138-163" {13-18}
GumMemoryAccessMonitor *
gum_memory_access_monitor_new (const GumMemoryRange * ranges,
                               guint num_ranges,
                               GumPageProtection access_mask,
                               gboolean auto_reset,
                               GumMemoryAccessNotify func,
                               gpointer data,
                               GDestroyNotify data_destroy)
{
  GumMemoryAccessMonitor * monitor;
  guint i;

  monitor = g_object_new (GUM_TYPE_MEMORY_ACCESS_MONITOR, NULL);
  monitor->ranges = g_memdup (ranges, num_ranges * sizeof (GumMemoryRange));
  monitor->num_ranges = num_ranges;
  monitor->access_mask = access_mask;
  monitor->auto_reset = auto_reset;
  monitor->pages_total = 0;

  for (i = 0; i != num_ranges; i++)
  {
    GumMemoryRange * r = &monitor->ranges[i];
    gsize aligned_start, aligned_end;
    guint num_pages;

    aligned_start = r->base_address & ~((gsize) monitor->page_size - 1);
```

使用 g_object_new 了一个 monitor，并为其初始化，对于 test_read 这里 ranges 是从 fixture 里面拷贝过来的

#### 7. aligned range

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L163-L167`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L163-L167) · `gum_memory_access_monitor_new()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:159-170" {5-9}
GumMemoryRange * r = &monitor->ranges[i];
gsize aligned_start, aligned_end;
guint num_pages;

aligned_start = r->base_address & ~((gsize) monitor->page_size - 1);
aligned_end = (r->base_address + r->size + monitor->page_size - 1) &
    ~((gsize) monitor->page_size - 1);
r->base_address = aligned_start;
r->size = aligned_end - aligned_start;

num_pages = r->size / monitor->page_size;
g_atomic_int_add (&monitor->pages_remaining, num_pages);
```

计算对齐的起始和结尾，设置到 range 内

#### 8. page num

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L169-L171`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L169-L171) · `gum_memory_access_monitor_new()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:167-175" {3-5}
  r->size = aligned_end - aligned_start;

  num_pages = r->size / monitor->page_size;
  g_atomic_int_add (&monitor->pages_remaining, num_pages);
  monitor->pages_total += num_pages;
}

monitor->notify_func = func;
monitor->notify_data = data;
```

设置 monitor 的 page 数量，对于 test_read 是固定的

#### 9. notify

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L174-L176`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L174-L176) · `gum_memory_access_monitor_new()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:171-185" {4-6}
    monitor->pages_total += num_pages;
  }

  monitor->notify_func = func;
  monitor->notify_data = data;
  monitor->notify_data_destroy = data_destroy;

  return monitor;
}

gboolean
gum_memory_access_monitor_enable (GumMemoryAccessMonitor * self,
                                  GError ** error)
{
  GumRangeStats stats;
```

设置了 notify 函数，数据，和数据销毁的调用函数，notify_func 是：memory_access_notify_cb，也就是当被通知时会调用该函数

#### 10. notifies ++

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L95-L98`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L95-L98) · `memory_access_notify_cb()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:90-106" {6-9}
static void
memory_access_notify_cb (GumMemoryAccessMonitor * monitor,
                         const GumMemoryAccessDetails * details,
                         gpointer user_data)
{
  TestMAMonitorFixture * fixture = (TestMAMonitorFixture *) user_data;

  fixture->number_of_notifies++;
  fixture->last_details = *details;
}

#define ENABLE_MONITOR() \
    g_assert_null (fixture->monitor); \
    fixture->monitor = gum_memory_access_monitor_new (&fixture->range, 1, \
        GUM_PAGE_RWX, TRUE, memory_access_notify_cb, fixture, NULL); \
    g_assert_nonnull (fixture->monitor); \
    g_assert_true (gum_memory_access_monitor_enable (fixture->monitor, NULL)); \
```

当触发访问时会调用该函数，那 notifies 会增加 1，fixture 中的 details 也会更新。

### 启用监控、注册 Exceptor 与修改页保护属性

#### 11. monitor enable

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L106`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L106) · `memory_access_notify_cb()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:102-109" {5}
    g_assert_null (fixture->monitor); \
    fixture->monitor = gum_memory_access_monitor_new (&fixture->range, 1, \
        GUM_PAGE_RWX, TRUE, memory_access_notify_cb, fixture, NULL); \
    g_assert_nonnull (fixture->monitor); \
    g_assert_true (gum_memory_access_monitor_enable (fixture->monitor, NULL)); \
    g_assert_cmpuint (fixture->number_of_notifies, ==, 0)
#define DISABLE_MONITOR() \
    gum_memory_access_monitor_disable (fixture->monitor)
```

开始监控，传入前面刚刚构造的监控

#### 12. enabled

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L187-L188`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L187-L188) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:181-191" {7-8}
gboolean
gum_memory_access_monitor_enable (GumMemoryAccessMonitor * self,
                                  GError ** error)
{
  GumRangeStats stats;

  if (self->enabled)
    return TRUE;

  stats.live_count = 0;
  stats.guarded_count = 0;
```

如果内存访问监视器已经启用，函数就直接返回 TRUE

#### 13. range states

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L190-L193`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L190-L193) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:188-202" {3-6}
  return TRUE;

stats.live_count = 0;
stats.guarded_count = 0;
gum_memory_access_monitor_enumerate_live_pages (self,
    gum_collect_range_stats, &stats);

if (stats.live_count != self->pages_total)
  goto error_invalid_pages;
else if (stats.guarded_count != 0)
  goto error_inaccessible_pages;

self->exceptor = gum_exceptor_obtain ();
gum_exceptor_add (self->exceptor, gum_memory_access_monitor_on_exception,
    self);
```

[`mem_monitor_enum_page`](#mem_monitor_enum_page解析-maps-与枚举受控内存页)

这个函数会遍历所有被监控的活跃的内存页，并将它们的统计信息（存活的页数和有保护的页数）保存在变量 stats 中

#### 14. count++

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L252-L254`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L252-L254) · `gum_collect_range_stats()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:246-264" {7-9}
static gboolean
gum_collect_range_stats (const GumLivePageDetails * details,
                         gpointer user_data)
{
  GumRangeStats * stats = user_data;

  stats->live_count++;
  if (details->protection == GUM_PAGE_NO_ACCESS)
    stats->guarded_count++;

  return TRUE;
}

static gboolean
gum_monitor_range (const GumLivePageDetails * details,
                   gpointer user_data)
{
  GumMemoryAccessMonitor * self = user_data;
  GumPageProtection old_prot, new_prot;
```

修改 stats 中的存活页和监控页的数量

#### 15. goto error

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L195-L198`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L195-L198) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:188-202" {8-11}
  return TRUE;

stats.live_count = 0;
stats.guarded_count = 0;
gum_memory_access_monitor_enumerate_live_pages (self,
    gum_collect_range_stats, &stats);

if (stats.live_count != self->pages_total)
  goto error_invalid_pages;
else if (stats.guarded_count != 0)
  goto error_inaccessible_pages;

self->exceptor = gum_exceptor_obtain ();
gum_exceptor_add (self->exceptor, gum_memory_access_monitor_on_exception,
    self);
```

如果活跃页数量不等于总数量，或者监控的页面数量是 0，那做错误处理

#### 16. add exceptor

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L200-L202`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L200-L202) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:198-206" {3-5}
  goto error_inaccessible_pages;

self->exceptor = gum_exceptor_obtain ();
gum_exceptor_add (self->exceptor, gum_memory_access_monitor_on_exception,
    self);

self->pages = g_array_new (FALSE, FALSE, sizeof (GumPageState));
gum_memory_access_monitor_enumerate_live_pages (self, gum_monitor_range,
    self);
```

函数将获取一个异常处理器 exceptor：如果已经存在一个了，便直接使用，否则 g_object_new 了一个新的 GUM_TYPE_EXCEPTOR。

添加异常处理函数 gum_memory_access_monitor_on_exception：构造一个 entry 包括异常处理函数和 monitor，放到 monitor handlers 中

内存访问异常时（例如，访问了一个不可读写的内存），就会触发我们设定的回调函数：[`mem_monitor_signal_action #10`](#10-init-access-detail)

#### 17. monit page

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L204-L206`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L204-L206) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:202-216" {3-5}
      self);

  self->pages = g_array_new (FALSE, FALSE, sizeof (GumPageState));
  gum_memory_access_monitor_enumerate_live_pages (self, gum_monitor_range,
      self);

  self->enabled = TRUE;

  return TRUE;

error_invalid_pages:
  {
    g_set_error (error, GUM_ERROR, GUM_ERROR_INVALID_ARGUMENT,
        "One or more pages are unallocated");
    return FALSE;
```

[`mem_monitor_enum_page`](#mem_monitor_enum_page解析-maps-与枚举受控内存页)

函数创建一个新的 GArray 来存储所有被监视的页，并再次遍历活跃的内存页，不过这次是为了将它们加入到监视器中。

#### 18. monitor range

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L259-L261`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L259-L261) · `gum_collect_range_stats()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:246-268" {14-16}
static gboolean
gum_collect_range_stats (const GumLivePageDetails * details,
                         gpointer user_data)
{
  GumRangeStats * stats = user_data;

  stats->live_count++;
  if (details->protection == GUM_PAGE_NO_ACCESS)
    stats->guarded_count++;

  return TRUE;
}

static gboolean
gum_monitor_range (const GumLivePageDetails * details,
                   gpointer user_data)
{
  GumMemoryAccessMonitor * self = user_data;
  GumPageProtection old_prot, new_prot;
  GumPageState page;

  old_prot = details->protection;
  new_prot = (old_prot ^ self->access_mask) & old_prot;
```

和 [第 13 步](#13-range-states) 中情况类似，不同的是这里 user_data 是 GumMemoryAccessMonitor

#### 19. new prot

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L267-L268`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L267-L268) · `gum_monitor_range()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:263-271" {5-6}
GumMemoryAccessMonitor * self = user_data;
GumPageProtection old_prot, new_prot;
GumPageState page;

old_prot = details->protection;
new_prot = (old_prot ^ self->access_mask) & old_prot;

page.base = details->base;
page.protection = old_prot;
```

access_mask 表示要去掉某个属性，如果是 1 表示目标页面不能只读，如果是 7 表示目标不能有任何属性，这样才能触发异常处理

这里 access_mask 是 7 对应 0x111，任何小于 0x111 的值与其异或然后与上自身都是 0，所以新的也是 0

#### 20. append to pages

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L270-L275`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L270-L275) · `gum_monitor_range()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:268-277" {3-8}
new_prot = (old_prot ^ self->access_mask) & old_prot;

page.base = details->base;
page.protection = old_prot;
page.range_index = details->range_index;
page.completed = 0;

g_array_append_val (self->pages, page);

gum_try_mprotect (page.base, self->page_size, new_prot);
```

把当前处理的 page 添加到 monitor->pages

#### 21. protect page

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L277`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L277) · `gum_monitor_range()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:275-287" {3}
  g_array_append_val (self->pages, page);

  gum_try_mprotect (page.base, self->page_size, new_prot);

  return TRUE;
}

static gboolean
gum_demonitor_range (const GumLivePageDetails * details,
                     gpointer user_data)
{
  GumMemoryAccessMonitor * self = user_data;
  guint i;
```

修改 page 属性，新的属性一定是不满足预期的访问需求的，这样才能触发异常而被捕获处理

### 触发读取与回调计数验证

#### 22. enabled

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L208`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L208) · `gum_memory_access_monitor_enable()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:201-218" {8}
  gum_exceptor_add (self->exceptor, gum_memory_access_monitor_on_exception,
      self);

  self->pages = g_array_new (FALSE, FALSE, sizeof (GumPageState));
  gum_memory_access_monitor_enumerate_live_pages (self, gum_monitor_range,
      self);

  self->enabled = TRUE;

  return TRUE;

error_invalid_pages:
  {
    g_set_error (error, GUM_ERROR, GUM_ERROR_INVALID_ARGUMENT,
        "One or more pages are unallocated");
    return FALSE;
  }
error_inaccessible_pages:
```

激活了内存访问监视，然后函数返回 TRUE

#### 23. notifies == 0

源码：[`frida-gum/tests/core/memoryaccessmonitor-fixture.c#L107`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor-fixture.c#L107) · `memory_access_notify_cb()`

```c title="frida-gum/tests/core/memoryaccessmonitor-fixture.c:101-109" {7}
#define ENABLE_MONITOR() \
    g_assert_null (fixture->monitor); \
    fixture->monitor = gum_memory_access_monitor_new (&fixture->range, 1, \
        GUM_PAGE_RWX, TRUE, memory_access_notify_cb, fixture, NULL); \
    g_assert_nonnull (fixture->monitor); \
    g_assert_true (gum_memory_access_monitor_enable (fixture->monitor, NULL)); \
    g_assert_cmpuint (fixture->number_of_notifies, ==, 0)
#define DISABLE_MONITOR() \
    gum_memory_access_monitor_disable (fixture->monitor)
```

此时刚刚注册监控完成，还未读取过，number_of_notifies 应该是 0

#### 24. try read

源码：[`frida-gum/tests/core/memoryaccessmonitor.c#L28-L37`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/tests/core/memoryaccessmonitor.c#L28-L37) · `TESTCASE()`

```c title="frida-gum/tests/core/memoryaccessmonitor.c:17-44" {12-21}
TESTCASE (notify_on_read_access)
{
  volatile guint8 * bytes = GSIZE_TO_POINTER (fixture->range.base_address);
  guint8 val;
  volatile GumMemoryAccessDetails * d = &fixture->last_details;

  bytes[fixture->offset_in_first_page] = 0x13;
  bytes[fixture->offset_in_second_page] = 0x37;

  ENABLE_MONITOR ();

  val = bytes[fixture->offset_in_first_page];
  g_assert_cmpuint (fixture->number_of_notifies, ==, 1);
  g_assert_cmpint (d->operation, ==, GUM_MEMOP_READ);
  g_assert_true (d->from != NULL && d->from != d->address);
  g_assert_true (d->address == bytes + fixture->offset_in_first_page);
  g_assert_cmpuint (val, ==, 0x13);

  val = bytes[fixture->offset_in_first_page];
  g_assert_cmpuint (fixture->number_of_notifies, ==, 1);
  g_assert_cmpuint (val, ==, 0x13);

  val = bytes[fixture->offset_in_second_page];
  g_assert_cmpuint (fixture->number_of_notifies, ==, 2);
  g_assert_cmpint (d->operation, ==, GUM_MEMOP_READ);
  g_assert_true (d->from != NULL && d->from != d->address);
  g_assert_true (d->address == bytes + fixture->offset_in_second_page);
  g_assert_cmpuint (val, ==, 0x37);
```

尝试读取，会触发注册的异常处理。

通过尝试两次读取 fixture->offset_in_first_page 的内存地址，并验证期间对应的通知数。期望是，第一次和第二次读取这个地址时，由于已经进行了一次访问，因此通知数不变仍然为 1。

## mem_monitor_enum_page：解析 maps 与枚举受控内存页

> 函数路径：`gum_demonitor_range` → `gum_memory_access_monitor_enumerate_live_pages` → `gum_process_enumerate_ranges` → `gum_linux_enumerate_ranges` → `gum_process_enumerate_ranges` → `gum_emit_range_if_not_cloaked` → `gum_emit_live_range_if_monitored`

### 解析 /proc/self/maps 与剔除 Cloak 区间

#### 1. enumerate live page

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L303-L306`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L303-L306) · `gum_demonitor_range()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:296-313" {8-11}
      return TRUE;
    }
  }

  return TRUE;
}

static void
gum_memory_access_monitor_enumerate_live_pages (GumMemoryAccessMonitor * self,
                                                GumFoundLivePageFunc func,
                                                gpointer user_data)
{
  GumEnumerateLivePagesContext ctx;

  ctx.func = func;
  ctx.user_data = user_data;

  ctx.monitor = self;
```

函数的作用是：遍历当前进程中对应的所有 maps，然后对于 not cloaked 的切片为 range，对这些 range 和被监控的 range 判断有无交集，存在交集则对交集调用这里传入的 func

#### 2. enumerate No_ACCESS

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L315-L316`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L315-L316) · `gum_memory_access_monitor_enumerate_live_pages()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:311-326" {5-6}
  ctx.user_data = user_data;

  ctx.monitor = self;

  gum_process_enumerate_ranges (GUM_PAGE_NO_ACCESS,
      gum_emit_live_range_if_monitored, &ctx);
}

static gboolean
gum_emit_live_range_if_monitored (const GumRangeDetails * details,
                                  gpointer user_data)
{
  gboolean carry_on;
  GumEnumerateLivePagesContext * ctx = user_data;
  GumMemoryAccessMonitor * self = ctx->monitor;
  const guint page_size = self->page_size;
```

遍历 ranges，这里 GUM_PAGE_NO_ACCESS 是当作一个默认值使用的，使用该默认值不会因此而产生属性的过滤作用。

此时 ctx 也就是 GumEnumerateLivePagesContext 的 user_data 是 stats

#### 3. _enumerate_ranges

源码：[`frida-gum/gum/gumprocess.c#L281`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L281) · `gum_process_enumerate_ranges()`

```c title="frida-gum/gum/gumprocess.c:272-291" {10}
void
gum_process_enumerate_ranges (GumPageProtection prot,
                              GumFoundRangeFunc func,
                              gpointer user_data)
{
  GumEmitRangesContext ctx;

  ctx.func = func;
  ctx.user_data = user_data;
  _gum_process_enumerate_ranges (prot, gum_emit_range_if_not_cloaked, &ctx);
}

static gboolean
gum_emit_range_if_not_cloaked (const GumRangeDetails * details,
                               gpointer user_data)
{
  GumEmitRangesContext * ctx = user_data;
  GArray * sub_ranges;

  sub_ranges = gum_cloak_clip_range (details->range);
```

ctx 也就是 GumEmitRangesContext 的 user_data 是 GumEnumerateLivePagesContext，func 对应 gum_emit_live_range_if_monitored

#### 4. maps iter

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1407`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1407) · `gum_linux_enumerate_ranges()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1397-1415" {11}
void
gum_linux_enumerate_ranges (pid_t pid,
                            GumPageProtection prot,
                            GumFoundRangeFunc func,
                            gpointer user_data)
{
  GumProcMapsIter iter;
  gboolean carry_on = TRUE;
  const gchar * line;

  gum_proc_maps_iter_init_for_pid (&iter, pid);

  while (carry_on && gum_proc_maps_iter_next (&iter, &line))
  {
    GumRangeDetails details;
    GumMemoryRange range;
    GumFileMapping file;
    GumAddress end;
    gchar perms[5] = { 0, };
```

构造和初始化一个迭代器，用来遍历 /proc/pid/maps

#### 5. maps sscanf

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1419-L1427`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1419-L1427) · `gum_linux_enumerate_ranges()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1415-1433" {5-13}
gchar perms[5] = { 0, };
guint64 inode;
gint length;

sscanf (line,
    "%" G_GINT64_MODIFIER "x-%" G_GINT64_MODIFIER "x "
    "%4c "
    "%" G_GINT64_MODIFIER "x %*s %" G_GINT64_MODIFIER "d"
    "%n",
    &range.base_address, &end,
    perms,
    &file.offset, &inode,
    &length);

range.size = end - range.base_address;

details.file = NULL;
if (inode != 0)
{
```

解析 maps 文件

#### 6. valgrind

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1432-L1443`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1432-L1443) · `gum_linux_enumerate_ranges()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1429-1449" {4-15}
range.size = end - range.base_address;

details.file = NULL;
if (inode != 0)
{
  file.path = strchr (line + length, '/');
  if (file.path != NULL)
  {
    details.file = &file;
    file.size = 0; /* TODO */

    if (RUNNING_ON_VALGRIND && strstr (file.path, "/valgrind/") != NULL)
      continue;
  }
}

details.range = &range;
details.protection = gum_page_protection_from_proc_perms_string (perms);

if ((details.protection & prot) == prot)
{
```

Linux系统中，/proc/pid/maps文件用于保存有关进程地址空间的信息，每一行代表一段内存区域的信息，其中一部分数据也包含了这段内存区域对应的文件信息，包括文件的inode号，如果inode不为0，那么说明这段内存区域是被映射到某个文件的。

在这段代码中，当inode != 0时，会寻找对应文件路径，如果存在（file.path != NULL），则给对应文件信息赋值，并将文件大小初始化为0（这部分在后续可能会被填充真实的值）。特别地，如果运行环境是valgrind(一种常见的内存调试、内存泄漏检测工具)，并且文件路径中包含“/valgrind/”，则会跳过这段内存区域，不进行后续处理。

#### 7. carry_on

源码：[`frida-gum/gum/backend-linux/gumprocess-linux.c#L1448-L1451`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-linux/gumprocess-linux.c#L1448-L1451) · `gum_linux_enumerate_ranges()`

```c title="frida-gum/gum/backend-linux/gumprocess-linux.c:1445-1460" {4-7}
    details.range = &range;
    details.protection = gum_page_protection_from_proc_perms_string (perms);

    if ((details.protection & prot) == prot)
    {
      carry_on = func (&details, user_data);
    }
  }

  gum_proc_maps_iter_destroy (&iter);
}

void
gum_process_enumerate_malloc_ranges (GumFoundMallocRangeFunc func,
                                     gpointer user_data)
{
```

如果属性 & NO_ACCESS == GUM_PAGE_NO_ACCESS，其实任何属性都满足。

调用链为： _gum_emit_range_if_not_clocked -> gum_emit_live_range_if_monitored -> 传入的参数

#### 8. emit_range_uncloaked

源码：[`frida-gum/gum/gumprocess.c#L284-L286`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L284-L286) · `gum_process_enumerate_ranges()`

```c title="frida-gum/gum/gumprocess.c:272-294" {13-15}
void
gum_process_enumerate_ranges (GumPageProtection prot,
                              GumFoundRangeFunc func,
                              gpointer user_data)
{
  GumEmitRangesContext ctx;

  ctx.func = func;
  ctx.user_data = user_data;
  _gum_process_enumerate_ranges (prot, gum_emit_range_if_not_cloaked, &ctx);
}

static gboolean
gum_emit_range_if_not_cloaked (const GumRangeDetails * details,
                               gpointer user_data)
{
  GumEmitRangesContext * ctx = user_data;
  GArray * sub_ranges;

  sub_ranges = gum_cloak_clip_range (details->range);
  if (sub_ranges != NULL)
  {
    gboolean carry_on = TRUE;
```

入参有两个：第一个对应 maps 中的一条数据，第二个是 GumEmitRangesContext

#### 9. clip uncloak range

源码：[`frida-gum/gum/gumprocess.c#L291`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L291) · `gum_emit_range_if_not_cloaked()`

```c title="frida-gum/gum/gumprocess.c:287-299" {5}
{
  GumEmitRangesContext * ctx = user_data;
  GArray * sub_ranges;

  sub_ranges = gum_cloak_clip_range (details->range);
  if (sub_ranges != NULL)
  {
    gboolean carry_on = TRUE;
    GumRangeDetails sub_details;
    guint i;

    sub_details.protection = details->protection;
    sub_details.file = details->file;
```

Determines how much of the given memory `range` is currently visible.
May return an empty array if the entire range is cloaked.

### 计算交集并按页下发监控回调

#### 10. emit monitored range

源码：[`frida-gum/gum/gumprocess.c#L305`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumprocess.c#L305) · `gum_emit_range_if_not_cloaked()`

```c title="frida-gum/gum/gumprocess.c:301-314" {5}
    for (i = 0; i != sub_ranges->len && carry_on; i++)
    {
      sub_details.range = &g_array_index (sub_ranges, GumMemoryRange, i);

      carry_on = ctx->func (&sub_details, ctx->user_data);
    }

    g_array_free (sub_ranges, TRUE);

    return carry_on;
  }

  return ctx->func (details, ctx->user_data);
}
```

首先构造了 sub_details 然后和 GumEnumerateLivePagesContext 一同传入 gum_emit_live_range_if_monitored()

#### 11. get monitored range

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L323-L329`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L323-L329) · `gum_emit_live_range_if_monitored()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:319-332" {5-11}
static gboolean
gum_emit_live_range_if_monitored (const GumRangeDetails * details,
                                  gpointer user_data)
{
  gboolean carry_on;
  GumEnumerateLivePagesContext * ctx = user_data;
  GumMemoryAccessMonitor * self = ctx->monitor;
  const guint page_size = self->page_size;
  const GumMemoryRange * range = details->range;
  gpointer range_start, range_end;
  guint i;

  range_start = GSIZE_TO_POINTER (range->base_address);
  range_end = range_start + range->size;
```

重新取出了目前正在处理的 details 中的 range，也从 ctx 中取出了被监控的 range

#### 12. intersect

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L331-L349`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L331-L349) · `gum_emit_live_range_if_monitored()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:329-352" {3-21}
guint i;

range_start = GSIZE_TO_POINTER (range->base_address);
range_end = range_start + range->size;

carry_on = TRUE;

for (i = 0; i != self->num_ranges && carry_on; i++)
{
  const GumMemoryRange * r = &self->ranges[i];
  gpointer candidate_start, candidate_end;
  gpointer intersect_start, intersect_end;
  gpointer cur;

  candidate_start = GSIZE_TO_POINTER (r->base_address);
  candidate_end = candidate_start + r->size;

  intersect_start = MAX (range_start, candidate_start);
  intersect_end = MIN (range_end, candidate_end);
  if (intersect_end <= intersect_start)
    continue;

  for (cur = intersect_start;
      cur != intersect_end && carry_on;
```

读取到当前处理的 range 以及 被监控的 range，然后求出这两者的交集：开始地址求 MAX，结束地址求 MIN

#### 13. loop page in intersect

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L351-L362`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L351-L362) · `gum_emit_live_range_if_monitored()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:349-366" {3-14}
      continue;

    for (cur = intersect_start;
        cur != intersect_end && carry_on;
        cur += page_size)
    {
      GumLivePageDetails d;

      d.base = cur;
      d.protection = details->protection;
      d.range_index = i;

      carry_on = ctx->func (&d, ctx->user_data);
    }
  }

  return carry_on;
}
```

使用调用 gum_memory_access_monitor_enumerate_live_pages 时传入的函数参数，处理交集中的每一个 page

## mem_monitor_obtain_exceptor：Exceptor 初始化与信号接管

> 函数路径：`gum_exceptor_obtain` → `gum_exceptor_class_init` → `gum_exceptor_init` → `gum_exceptor_reset` → `gum_exceptor_backend_new` → `gum_exceptor_backend_class_init` → `gum_exceptor_backend_init` → `gum_exceptor_backend_new` → `gum_exceptor_backend_attach` → `gum_exceptor_backend_replacement_signal` → `gum_exceptor_backend_attach` → `gum_exceptor_backend_replacement_sigaction`

### GumExceptor 单例与 Scope 异常机制

#### 1. exceptor ref

源码：[`frida-gum/gum/gumexceptor.c#L117-L120`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L117-L120) · `gum_exceptor_obtain()`

```c title="frida-gum/gum/gumexceptor.c:110-123" {8-11}
GumExceptor *
gum_exceptor_obtain (void)
{
  GumExceptor * exceptor;

  G_LOCK (the_exceptor);

  if (the_exceptor != NULL)
  {
    exceptor = g_object_ref (the_exceptor);
  }
  else
  {
    the_exceptor = g_object_new (GUM_TYPE_EXCEPTOR, NULL);
```

如果本来就有，那使用原来的

#### 2. new exceptor

源码：[`frida-gum/gum/gumexceptor.c#L121-L127`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L121-L127) · `gum_exceptor_obtain()`

```c title="frida-gum/gum/gumexceptor.c:119-137" {3-9}
    exceptor = g_object_ref (the_exceptor);
  }
  else
  {
    the_exceptor = g_object_new (GUM_TYPE_EXCEPTOR, NULL);
    g_object_weak_ref (G_OBJECT (the_exceptor), the_exceptor_weak_notify, NULL);

    exceptor = the_exceptor;
  }

  G_UNLOCK (the_exceptor);

  return exceptor;
}

static void
the_exceptor_weak_notify (gpointer data,
                          GObject * where_the_object_was)
{
```

如果本来没有，那使用 g_object_new 创建一个新的，然后添加一个 weak ref，在需要被销毁的时候会调用：the_exceptor_weak_notify

根据 [`g_object_new`](/posts/2024/frida-gum-foundation/#g_object_newgobject-类型声明注册与实例化) 中的流程，下面会调用 class_init 和 init 两个函数

#### 3. Exceptor definition

源码：[`frida-gum/gum/gumexceptor.c#L51`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L51)

```c title="frida-gum/gum/gumexceptor.c:44-59" {8}
static gboolean gum_exceptor_handle_exception (GumExceptionDetails * details,
    GumExceptor * self);
static gboolean gum_exceptor_handle_scope_exception (
    GumExceptionDetails * details, gpointer user_data);

static void gum_exceptor_scope_perform_longjmp (GumExceptorScope * scope);

G_DEFINE_TYPE (GumExceptor, gum_exceptor, G_TYPE_OBJECT)

G_LOCK_DEFINE_STATIC (the_exceptor);
static GumExceptor * the_exceptor = NULL;
static gboolean gum_exceptor_is_available = TRUE;

static void
gum_exceptor_class_init (GumExceptorClass * klass)
{
```

GumExceptor 的函数定义在此处

#### 4. dispose, finalize

源码：[`frida-gum/gum/gumexceptor.c#L62-L63`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L62-L63) · `gum_exceptor_class_init()`

```c title="frida-gum/gum/gumexceptor.c:58-71" {5-6}
gum_exceptor_class_init (GumExceptorClass * klass)
{
  GObjectClass * object_class = G_OBJECT_CLASS (klass);

  object_class->dispose = gum_exceptor_dispose;
  object_class->finalize = gum_exceptor_finalize;
}

static void
gum_exceptor_init (GumExceptor * self)
{
  g_mutex_init (&self->mutex);

  self->scopes = g_hash_table_new (NULL, NULL);
```

设置了两个函数，分别用于释放对象包含的其它 GObject 引用，和清理与释放所有其它资源（如动态分配的内存、文件描述符等）。

#### 5. scopes

源码：[`frida-gum/gum/gumexceptor.c#L71`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L71) · `gum_exceptor_init()`

```c title="frida-gum/gum/gumexceptor.c:67-73" {5}
gum_exceptor_init (GumExceptor * self)
{
  g_mutex_init (&self->mutex);

  self->scopes = g_hash_table_new (NULL, NULL);

  gum_exceptor_add (self, gum_exceptor_handle_scope_exception, self);
```

scopes 是 hash table

#### 6. handle scope exception

源码：[`frida-gum/gum/gumexceptor.c#L73`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L73) · `gum_exceptor_init()`

```c title="frida-gum/gum/gumexceptor.c:71-76" {3}
  self->scopes = g_hash_table_new (NULL, NULL);

  gum_exceptor_add (self, gum_exceptor_handle_scope_exception, self);

  gum_exceptor_reset (self);
}
```

首先在 handlers 中添加了 gum_exceptor_handle_scope_exception，是用来处理 frida 本身触发的信号的，所以它会被 binding 使用。

#### 7. exceptor reset

源码：[`frida-gum/gum/gumexceptor.c#L75`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L75) · `gum_exceptor_init()`

```c title="frida-gum/gum/gumexceptor.c:73-85" {3}
  gum_exceptor_add (self, gum_exceptor_handle_scope_exception, self);

  gum_exceptor_reset (self);
}

static void
gum_exceptor_dispose (GObject * object)
{
  GumExceptor * self = GUM_EXCEPTOR (object);

  g_clear_object (&self->backend);

  G_OBJECT_CLASS (gum_exceptor_parent_class)->dispose (object);
```

重置 exceptor 这里面做了很多工作，包括创建和初始化 backend

### POSIX Backend 解析 signal/sigaction 并挂载

#### 8. new backend

源码：[`frida-gum/gum/gumexceptor.c#L153-L154`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L153-L154) · `gum_exceptor_reset()`

```c title="frida-gum/gum/gumexceptor.c:146-163" {8-9}
void
gum_exceptor_reset (GumExceptor * self)
{
  g_clear_object (&self->backend);

  if (gum_exceptor_is_available)
  {
    self->backend = gum_exceptor_backend_new (
        (GumExceptionHandler) gum_exceptor_handle_exception, self);
  }
}

void
gum_exceptor_add (GumExceptor * self,
                  GumExceptionHandler func,
                  gpointer user_data)
{
  GumExceptionHandlerEntry * entry;
```

创建了新的 backend

#### 9. new/init backend

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L221-L223`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L221-L223) · `gum_exceptor_backend_new()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:215-233" {7-9}
GumExceptorBackend *
gum_exceptor_backend_new (GumExceptionHandler handler,
                          gpointer user_data)
{
  GumExceptorBackend * backend;

  backend = g_object_new (GUM_TYPE_EXCEPTOR_BACKEND, NULL);
  backend->handler = handler;
  backend->handler_data = user_data;

  gum_exceptor_backend_attach (backend);

  return backend;
}

static void
gum_exceptor_backend_attach (GumExceptorBackend * self)
{
  GumInterceptor * interceptor = self->interceptor;
```

使用 g_object_new 创建 backend，然后再设置 handler 为 gum_exceptor_handle_exception，user_data 是 the_expector

#### 10. query libc

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L151`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L151) · `gum_exceptor_backend_class_init()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:140-159" {12}
static void
gum_exceptor_backend_class_init (GumExceptorBackendClass * klass)
{
  GObjectClass * object_class = G_OBJECT_CLASS (klass);
  const gchar * libc;
  gchar * libdir = NULL;
  gchar * pthread = NULL;
  const gchar * module_candidates[3];

  object_class->dispose = gum_exceptor_backend_dispose;

  libc = gum_process_query_libc_name ();

#if defined (HAVE_DARWIN)
  module_candidates[0] = libc;
  module_candidates[1] = NULL;

  gum_original_signal = gum_resolve_symbol ("signal", module_candidates);
#elif defined (HAVE_ANDROID)
  module_candidates[0] = libc;
```

获取 libc 的完整路径

#### 11. resolve signal

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L162-L164`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L162-L164) · `gum_exceptor_backend_class_init()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:158-174" {5-7}
#elif defined (HAVE_ANDROID)
  module_candidates[0] = libc;
  module_candidates[1] = NULL;

  gum_original_signal = gum_try_resolve_symbol ("signal", module_candidates);
  if (gum_original_signal == NULL)
    gum_original_signal = gum_resolve_symbol ("bsd_signal", module_candidates);
#elif defined (HAVE_QNX)
  module_candidates[0] = libc;
  module_candidates[1] = NULL;

  gum_original_signal = gum_resolve_symbol ("signal", module_candidates);
#else
  libdir = g_path_get_dirname (libc);
  pthread = g_build_filename (libdir, "libpthread.so.0", NULL);

  module_candidates[0] = pthread;
```

尝试解析其中的 signal 符号，主要由：gum_module_find_export_by_name 来实现；这个函数会被取出来被 interceptor replace。

#### 12. resolve sigaction

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L181`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L181) · `gum_exceptor_backend_class_init()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:174-189" {8}
  module_candidates[0] = pthread;
  module_candidates[1] = libc;
  module_candidates[2] = NULL;

  gum_original_signal = gum_resolve_symbol ("signal", module_candidates);
#endif

  gum_original_sigaction = gum_resolve_symbol ("sigaction", module_candidates);

  g_free (pthread);
  g_free (libdir);
}

static void
gum_exceptor_backend_init (GumExceptorBackend * self)
{
```

再解析 sigaction，和上一个 signal 类似。从 libc 的导出表中找到该函数。

The sigaction() system call is used to change the action taken by a process on receipt of a specific signal.

#### 13. backend->interceptor

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L190-L192`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L190-L192) · `gum_exceptor_backend_init()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:187-202" {4-6}
static void
gum_exceptor_backend_init (GumExceptorBackend * self)
{
  self->interceptor = gum_interceptor_obtain ();

  the_backend = self;
}

static void
gum_exceptor_backend_dispose (GObject * object)
{
  GumExceptorBackend * self = GUM_EXCEPTOR_BACKEND (object);

  if (!self->disposed)
  {
    self->disposed = TRUE;
```

获取一个 interceptor（拦截器），主要在其中使用 g_object_new 创建了 interceptor

#### 14. backend attach

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L225`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L225) · `gum_exceptor_backend_new()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:215-233" {11}
GumExceptorBackend *
gum_exceptor_backend_new (GumExceptionHandler handler,
                          gpointer user_data)
{
  GumExceptorBackend * backend;

  backend = g_object_new (GUM_TYPE_EXCEPTOR_BACKEND, NULL);
  backend->handler = handler;
  backend->handler_data = user_data;

  gum_exceptor_backend_attach (backend);

  return backend;
}

static void
gum_exceptor_backend_attach (GumExceptorBackend * self)
{
  GumInterceptor * interceptor = self->interceptor;
```

将拦截器 attach 到 libc 的 signal, sigaction 两个函数之上，使用 interceptor replace 信号与处理

#### 15. signals array

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L234-L242`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L234-L242) · `gum_exceptor_backend_attach()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:230-248" {5-13}
static void
gum_exceptor_backend_attach (GumExceptorBackend * self)
{
  GumInterceptor * interceptor = self->interceptor;
  const gint handled_signals[] = {
    SIGABRT,
    SIGSEGV,
    SIGBUS,
    SIGILL,
    SIGFPE,
    SIGTRAP,
    SIGSYS,
  };
  gint highest, i;
  struct sigaction action;

  highest = 0;
  for (i = 0; i != G_N_ELEMENTS (handled_signals); i++)
    highest = MAX (handled_signals[i], highest);
```

需要处理的信号的数组，都是能够导致进程终止的，其中 SIGSEGV 代表无效的内存引用

#### 16. alloc old handlers

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L246-L251`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L246-L251) · `gum_exceptor_backend_attach()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:242-254" {5-10}
};
gint highest, i;
struct sigaction action;

highest = 0;
for (i = 0; i != G_N_ELEMENTS (handled_signals); i++)
  highest = MAX (handled_signals[i], highest);
g_assert (highest > 0);
self->num_old_handlers = highest + 1;
self->old_handlers = g_new0 (struct sigaction *, self->num_old_handlers);

action.sa_sigaction = gum_exceptor_backend_on_signal;
sigemptyset (&action.sa_mask);
```

Allocates num_old_handlers elements of type sigaction, initialized to 0’s, 存放原有的信号处理函数

#### 17. call sigaction

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L253-L264`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L253-L264) · `gum_exceptor_backend_attach()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:251-269" {3-14}
self->old_handlers = g_new0 (struct sigaction *, self->num_old_handlers);

action.sa_sigaction = gum_exceptor_backend_on_signal;
sigemptyset (&action.sa_mask);
action.sa_flags = SA_SIGINFO | SA_NODEFER;
for (i = 0; i != G_N_ELEMENTS (handled_signals); i++)
{
  gint sig = handled_signals[i];
  struct sigaction * old_handler;

  old_handler = g_slice_new0 (struct sigaction);
  self->old_handlers[sig] = old_handler;
  gum_original_sigaction (sig, &action, old_handler);
}

gum_interceptor_begin_transaction (interceptor);

gum_interceptor_replace (interceptor, gum_original_signal,
    gum_exceptor_backend_replacement_signal, self, NULL);
```

构造新的信号处理函数为 gum_exceptor_backend_on_signal 的 sigaction 结构。

SA_SIGINFO 表示调用的是 sa_sigaction 而不是 sa_handler；SA_NODEFER 表示在执行此信号的处理函数期间，如果再次收到此信号，系统不会阻塞它。

将指定的信号 sig 的处理函数（old_handler）改为 action 指定的新处理函数，并同时将改信号原本的处理函数信息保存在 old_handlers[] 中，保存起来的 old_handler 可能还会在 gum_exceptor_backend_on_signal 中被使用

修改之后会导致：当信号发生时，触发的是 gum_exceptor_backend_on_signal

### Interceptor 替换 signal/sigaction 防止覆盖

#### 18. replace signal

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L268-L270`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L268-L270) · `gum_exceptor_backend_attach()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:266-280" {3-5}
  gum_interceptor_begin_transaction (interceptor);

  gum_interceptor_replace (interceptor, gum_original_signal,
      gum_exceptor_backend_replacement_signal, self, NULL);
  gum_interceptor_replace (interceptor, gum_original_sigaction,
      gum_exceptor_backend_replacement_sigaction, self, NULL);

  gum_interceptor_end_transaction (interceptor);
}

static void
gum_exceptor_backend_detach (GumExceptorBackend * self)
{
  GumInterceptor * interceptor = self->interceptor;
  gint i;
```

使用 Interceptor 替换掉这 signal() 函数的实现。具体细节参考 [`interceptor`](/posts/2024/frida-gum-interceptor/#interceptor三级跳板与完整控制流总览)

注意 [第 17 步](#17-call-sigaction) 中是注册新的信号处理函数，而这里是替换掉 libc 中的函数，两者是不同，前者处理信号的过程，后者是为了在信号触发前后做一些处理。

#### 19. signal replacement

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L336-L338`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L336-L338) · `gum_exceptor_backend_replacement_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:330-342" {7-9}
ctx = gum_interceptor_get_current_invocation ();
g_assert (ctx != NULL);

self = GUM_EXCEPTOR_BACKEND (
    gum_invocation_context_get_replacement_data (ctx));

old_handler = gum_exceptor_backend_get_old_handler (self, sig);
if (old_handler == NULL)
  return gum_original_signal (sig, handler);

result = ((old_handler->sa_flags & SA_SIGINFO) == 0)
    ? old_handler->sa_handler
    : SIG_DFL;
```

signal 的替换函数，当 没有 old_handler 时，会直接调用原来的 signal 函数

#### 20. return handler

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L340-L345`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L340-L345) · `gum_exceptor_backend_replacement_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:338-355" {3-8}
    return gum_original_signal (sig, handler);

  result = ((old_handler->sa_flags & SA_SIGINFO) == 0)
      ? old_handler->sa_handler
      : SIG_DFL;

  old_handler->sa_handler = handler;
  old_handler->sa_flags &= ~SA_SIGINFO;

  return result;
}

static int
gum_exceptor_backend_replacement_sigaction (int sig,
                                            const struct sigaction * act,
                                            struct sigaction * oact)
{
  GumExceptorBackend * self;
```

前面设置了 flags，所以这里一定为 true，返回的一定的 old_handler->sa_handler 也就是函数传入的 handler，再深究一下，其实就是注册的新的信号处理函数：gum_exceptor_handle_exception

#### 21. replace sigaction

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L270-L272`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L270-L272) · `gum_exceptor_backend_attach()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:263-282" {8-10}
    gum_original_sigaction (sig, &action, old_handler);
  }

  gum_interceptor_begin_transaction (interceptor);

  gum_interceptor_replace (interceptor, gum_original_signal,
      gum_exceptor_backend_replacement_signal, self, NULL);
  gum_interceptor_replace (interceptor, gum_original_sigaction,
      gum_exceptor_backend_replacement_sigaction, self, NULL);

  gum_interceptor_end_transaction (interceptor);
}

static void
gum_exceptor_backend_detach (GumExceptorBackend * self)
{
  GumInterceptor * interceptor = self->interceptor;
  gint i;

  gum_interceptor_begin_transaction (interceptor);
```

也替换掉了 sigaction() 函数

#### 22. return original

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L366-L368`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L366-L368) · `gum_exceptor_backend_replacement_sigaction()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:360-371" {7-9}
ctx = gum_interceptor_get_current_invocation ();
g_assert (ctx != NULL);

self = GUM_EXCEPTOR_BACKEND (
    gum_invocation_context_get_replacement_data (ctx));

old_handler = gum_exceptor_backend_get_old_handler (self, sig);
if (old_handler == NULL)
  return gum_original_sigaction (sig, act, oact);

previous_old_handler = *old_handler;
if (act != NULL)
```

同上，如果没有 old_handler 也就是并非需要拦截的信号，调用原函数

#### 23. set act

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L370-L374`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L370-L374) · `gum_exceptor_backend_replacement_sigaction()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:368-384" {3-7}
    return gum_original_sigaction (sig, act, oact);

  previous_old_handler = *old_handler;
  if (act != NULL)
    *old_handler = *act;
  if (oact != NULL)
    *oact = previous_old_handler;

  return 0;
}

static void
gum_exceptor_backend_on_signal (int sig,
                                siginfo_t * siginfo,
                                void * context)
{
  GumExceptorBackend * self = the_backend;
```

把传进来的新 sigaction 放入 old_handler，把原来旧的放入 oldact 中，该函数原本的处理逻辑：
1. If act is non-NULL, the new action for signal signum is installed from act.  
2. If oldact is non-NULL, the previous action is saved in oldact.

这里做了相同的实现，不同的是使用了保存的 old_handler 作为 old act

## mem_monitor_signal_action：信号捕获、权限恢复与通知回调

> 函数路径：`gum_exceptor_backend_replacement_sigaction` → `gum_exceptor_backend_on_signal` → `gum_exceptor_handle_exception` → `gum_exceptor_handle_scope_exception` → `gum_memory_access_monitor_on_exception`

### on_signal 构造异常详情并分发 Handler

#### 1. on_signal

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L379-L382`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L379-L382) · `gum_exceptor_backend_replacement_sigaction()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:372-390" {8-11}
    *old_handler = *act;
  if (oact != NULL)
    *oact = previous_old_handler;

  return 0;
}

static void
gum_exceptor_backend_on_signal (int sig,
                                siginfo_t * siginfo,
                                void * context)
{
  GumExceptorBackend * self = the_backend;
  GumExceptionDetails ed;
  GumExceptionMemoryDetails * md = &ed.memory;
  GumCpuContext * cpu_context = &ed.context;
  struct sigaction * action;

  action = self->old_handlers[sig];
```

当信号触发时，如果不是需要被拦截处理的已经调用原来的 sigaction 来处理了；如果是需要被处理的，使用的是该函数。

#### 2. exceptor details init

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L392-L429`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L392-L429) · `gum_exceptor_backend_on_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:388-429" {5-42}
  struct sigaction * action;

  action = self->old_handlers[sig];

  ed.thread_id = gum_process_get_current_thread_id ();

  switch (sig)
  {
    case SIGABRT:
      ed.type = GUM_EXCEPTION_ABORT;
      break;
    case SIGSEGV:
    case SIGBUS:
      ed.type = GUM_EXCEPTION_ACCESS_VIOLATION;
      break;
    case SIGILL:
      ed.type = GUM_EXCEPTION_ILLEGAL_INSTRUCTION;
      break;
    case SIGFPE:
      ed.type = GUM_EXCEPTION_ARITHMETIC;
      break;
    case SIGTRAP:
      ed.type = GUM_EXCEPTION_BREAKPOINT;
      break;
    default:
      ed.type = GUM_EXCEPTION_SYSTEM;
      break;
  }

  gum_parse_context (context, cpu_context);
  ed.native_context = context;

#if defined (HAVE_I386)
  ed.address = GSIZE_TO_POINTER (GUM_CPU_CONTEXT_XIP (cpu_context));
#elif defined (HAVE_ARM) || defined (HAVE_ARM64)
  ed.address = GSIZE_TO_POINTER (cpu_context->pc);
#elif defined (HAVE_MIPS)
  ed.address = GSIZE_TO_POINTER (cpu_context->pc);
#else
# error Unsupported architecture
#endif

```

完成对 ed 的初始化，其中包括：线程 id，signal 类型，当前 cpu 上下文，pc 地址 等等。

#### 3. memory detail init

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L430-L444`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L430-L444) · `gum_exceptor_backend_on_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:428-450" {3-17}
#endif

  switch (sig)
  {
    case SIGSEGV:
    case SIGBUS:
      if (siginfo->si_addr == ed.address)
        md->operation = GUM_MEMOP_EXECUTE;
      else
        md->operation = gum_infer_memory_operation (ed.address, cpu_context);
      md->address = siginfo->si_addr;
      break;
    default:
      md->operation = GUM_MEMOP_INVALID;
      md->address = NULL;
      break;
  }

  if (action == NULL)
    gum_exceptor_backend_abort (self, &ed);

  if (self->handler (&ed, self->handler_data))
  {
```

初始化了 md，首先判断了操作类型，然后设置操作的地址。

如果信号触发的地址和当前信号处理函数入参 context 中的 pc 地址是相同的那说明是正在执行的位置触发了该信号，对应操作应该是 x。

否则就需要推测，推测是需要反编译的，根据指令类型来判断是那种操作：
```c
  switch (insn->id)
  {
    case ARM64_INS_STRB:
    case ARM64_INS_STURB:
    case ARM64_INS_STUR:
    case ARM64_INS_STR:
    case ARM64_INS_STP:
    case ARM64_INS_STNP:
    case ARM64_INS_STXR:
    case ARM64_INS_STXRH:
    case ARM64_INS_STLXRH:
    case ARM64_INS_STXRB:
      return GUM_MEMOP_WRITE;
    default:
      return GUM_MEMOP_READ;
  }
```

#### 4. call backend handler

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L449`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L449) · `gum_exceptor_backend_on_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:446-457" {4}
if (action == NULL)
  gum_exceptor_backend_abort (self, &ed);

if (self->handler (&ed, self->handler_data))
{
  gum_unparse_context (cpu_context, context);
  return;
}

if ((action->sa_flags & SA_SIGINFO) != 0)
{
  void (* old_sigaction) (int, siginfo_t *, void *) = action->sa_sigaction;
```

这个处理函数是 [`mem_monitor_obtain_exceptor #9`](#9-newinit-backend) 中设置的：gum_exceptor_handle_exception；如果成功处理了，unparse 上下文，然后返回，标志正确处理的信号。

#### 5. old_sigaction

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L460`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L460) · `gum_exceptor_backend_on_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:456-466" {5}
{
  void (* old_sigaction) (int, siginfo_t *, void *) = action->sa_sigaction;

  if (old_sigaction != NULL)
    old_sigaction (sig, siginfo, context);
  else
    goto panic;
}
else
{
  void (* old_handler) (int) = action->sa_handler;
```

根据 flag，如果包括 siginfo 那么一定没有调用 [`mem_monitor_obtain_exceptor #20`](#20-return-handler)，于是取出 [`mem_monitor_obtain_exceptor #17`](#17-call-sigaction) 保存的处理函数 gum_exceptor_backend_on_signal，直接调用。

#### 6. old_handler

源码：[`frida-gum/gum/backend-posix/gumexceptor-posix.c#L466-L469`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gumexceptor-posix.c#L466-L469) · `gum_exceptor_backend_on_signal()`

```c title="frida-gum/gum/backend-posix/gumexceptor-posix.c:462-477" {5-8}
    goto panic;
}
else
{
  void (* old_handler) (int) = action->sa_handler;

  if (gum_is_signal_handler_chainable (old_handler))
    old_handler (sig);
  else if (action->sa_handler != SIG_IGN)
    goto panic;
}

if (sig == SIGABRT)
  goto panic;

return;
```

此时已经执行过 [`mem_monitor_obtain_exceptor #20`](#20-return-handler)，于是调用存放如 old_handlers 中的 old_handler

#### 7. for each handler

源码：[`frida-gum/gum/gumexceptor.c#L219-L228`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L219-L228) · `gum_exceptor_handle_exception()`

```c title="frida-gum/gum/gumexceptor.c:212-232" {8-17}
{
  GSList * cur;

  e.func = NULL;
  e.user_data = NULL;

  GUM_EXCEPTOR_LOCK ();
  for (cur = self->handlers; e.func == NULL && cur != NULL; cur = cur->next)
  {
    GumExceptionHandlerEntry * entry = (GumExceptionHandlerEntry *) cur->data;

    if (g_slist_find (invoked, entry) == NULL)
    {
      invoked = g_slist_prepend (invoked, entry);
      e = *entry;
    }
  }
  GUM_EXCEPTOR_UNLOCK ();

  if (e.func != NULL)
    handled = e.func (details, e.user_data);
```

如果一个 handler 还没有被处理，也就是对应的 entry 没有被保存到 invoked 中，那就处理对应 entry。

此时应该至少有两个 handler：
1. 首先是 exceptor 初始化时放入的：gum_exceptor_handle_scope_exception，[`mem_monitor_obtain_exceptor #6`](#6-handle-scope-exception)
2. 然后是手动添加的异常处理函数：gum_memory_access_monitor_on_exception，[`mem_monitor_test_read #16`](#16-add-exceptor)

#### 8. call entry func

源码：[`frida-gum/gum/gumexceptor.c#L231-L232`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L231-L232) · `gum_exceptor_handle_exception()`

```c title="frida-gum/gum/gumexceptor.c:228-245" {4-5}
    }
    GUM_EXCEPTOR_UNLOCK ();

    if (e.func != NULL)
      handled = e.func (details, e.user_data);
  }
  while (!handled && e.func != NULL);

  g_slist_free (invoked);

  return handled;
}

void
_gum_exceptor_prepare_try (GumExceptor * self,
                           GumExceptorScope * scope)
{
  gpointer thread_id_key;
```

通过循环，调用 handlers 中的每个 handler 函数

#### 9. handle scope exception

源码：[`frida-gum/gum/gumexceptor.c#L346-L347`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/gumexceptor.c#L346-L347) · `gum_exceptor_handle_scope_exception()`

```c title="frida-gum/gum/gumexceptor.c:337-357" {10-11}
static gboolean
gum_exceptor_handle_scope_exception (GumExceptionDetails * details,
                                     gpointer user_data)
{
  GumExceptor * self = GUM_EXCEPTOR (user_data);
  GumExceptorScope * scope;
  GumCpuContext * context = &details->context;

  GUM_EXCEPTOR_LOCK ();
  scope = g_hash_table_lookup (self->scopes,
      GSIZE_TO_POINTER (details->thread_id));
  GUM_EXCEPTOR_UNLOCK ();
  if (scope == NULL)
    return FALSE;

  if (scope->exception_occurred)
    return FALSE;

  scope->exception_occurred = TRUE;
  memcpy (&scope->exception, details, sizeof (GumExceptionDetails));
  scope->exception.native_context = NULL;
```

### 命中监控页、恢复原保护属性与触发 Notify

#### 10. init access detail

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L380-L382`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L380-L382) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:368-385" {13-15}
static gboolean
gum_memory_access_monitor_on_exception (GumExceptionDetails * details,
                                        gpointer user_data)
{
  GumMemoryAccessMonitor * self = user_data;
  const guint page_size = self->page_size;
  GumMemoryAccessDetails d;
  guint i;

  if (details->type != GUM_EXCEPTION_ACCESS_VIOLATION)
    return FALSE;

  d.operation = details->memory.operation;
  d.from = details->address;
  d.address = details->memory.address;

  for (i = 0; i != self->pages->len; i++)
  {
```

初始化 GumMemoryAccessDetails

#### 11. for each page

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L384-L393`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L384-L393) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:382-396" {3-12}
d.address = details->memory.address;

for (i = 0; i != self->pages->len; i++)
{
  GumPageState * page;
  const GumMemoryRange * r;
  guint operation_mask;
  guint operations_reported;
  guint pages_remaining;

  page = &g_array_index (self->pages, GumPageState, i);
  r = &self->ranges[page->range_index];

  if (d.address >= page->base && d.address < page->base + page_size)
  {
```

对于监控的每一个 page，执行遍历

#### 12. hit monitored page

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L395`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L395) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:393-397" {3}
r = &self->ranges[page->range_index];

if (d.address >= page->base && d.address < page->base + page_size)
{
  GumPageProtection original_prot = page->protection;
```

如果当前范围跟的区域恰好在监控的范围之内

#### 13. check original prot

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L397-L415`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L397-L415) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:395-418" {3-21}
if (d.address >= page->base && d.address < page->base + page_size)
{
  GumPageProtection original_prot = page->protection;

  switch (d.operation)
  {
    case GUM_MEMOP_READ:
      if ((original_prot & GUM_PAGE_READ) == 0)
        return FALSE;
      break;
    case GUM_MEMOP_WRITE:
      if ((original_prot & GUM_PAGE_WRITE) == 0)
        return FALSE;
      break;
    case GUM_MEMOP_EXECUTE:
      if ((original_prot & GUM_PAGE_EXECUTE) == 0)
        return FALSE;
      break;
    default:
      g_assert_not_reached ();
  }

  if (self->auto_reset)
    gum_try_mprotect (page->base, page_size, page->protection);
```

检查原来的属性是否能够满足这次访问的要求，例如：如果原来的属性是 rx，现在的访问时 w，那就不买满足，直接返回 false

#### 14. recover protection

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L417-L418`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L417-L418) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:417-421" {1-2}
if (self->auto_reset)
  gum_try_mprotect (page->base, page_size, page->protection);

operation_mask = 1 << d.operation;
operations_reported = g_atomic_int_or (&page->completed, operation_mask);
```

在当前 page 上恢复原来的属性

#### 15. pages completed

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L420-L428`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L420-L428) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:418-432" {3-11}
  gum_try_mprotect (page->base, page_size, page->protection);

operation_mask = 1 << d.operation;
operations_reported = g_atomic_int_or (&page->completed, operation_mask);
if (operations_reported != 0 && self->auto_reset)
  return FALSE;
if (operations_reported == 0)
  pages_remaining = g_atomic_int_add (&self->pages_remaining, -1) - 1;
else
  pages_remaining = g_atomic_int_get (&self->pages_remaining);
d.pages_completed = self->pages_total - pages_remaining;

d.range_index = page->range_index;
d.page_index =
    (d.address - GSIZE_TO_POINTER (r->base_address)) / page_size;
```

用总页数 self->pages_total 减去剩余页数 pages_remaining 可以得到已经完成操作的页数

#### 16. notify_func

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L430-L435`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L430-L435) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:428-438" {3-8}
  d.pages_completed = self->pages_total - pages_remaining;

  d.range_index = page->range_index;
  d.page_index =
      (d.address - GSIZE_TO_POINTER (r->base_address)) / page_size;
  d.pages_total = self->pages_total;

  self->notify_func (self, &d, self->notify_data);

  return TRUE;
}
```

继续完成 mem access deatil 的初始化；触发 notify 函数，这该函数在 enable 的时候被注册 [第 10 步](#10-init-access-detail)

#### 17. return

源码：[`frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c#L437`](https://github.com/frida/frida-gum/blob/53bf303b9814d1ca41a08df0db1a9b4ae276ff5f/gum/backend-posix/gummemoryaccessmonitor-posix.c#L437) · `gum_memory_access_monitor_on_exception()`

```c title="frida-gum/gum/backend-posix/gummemoryaccessmonitor-posix.c:435-442" {3}
      self->notify_func (self, &d, self->notify_data);

      return TRUE;
    }
  }

  return FALSE;
}
```

在信号处理函数执行完成后，会再次执行引发异常的那条指令，如果这条指令是访问内存的操作，那么就相当于进行了再次的内存读取或写入。

这个过程是自动进行的，不需要程序员显式编写代码来调用读取操作。
