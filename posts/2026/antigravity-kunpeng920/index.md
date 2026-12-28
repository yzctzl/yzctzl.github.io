---
title: "移植 ARMv8.3+ Antigravity AI 语言服务到鲲鹏 920"
date: 2026-01-24
tags: ["ARM64", "Reverse", "IDA", "Linux", "Kunpeng"]
description: "记录解决 Google Antigravity Language Server 在鲲鹏 920（ARMv8.2）上因 ARMv8.3 RCPC 指令（LDAPRB/LDAPRH/LDAPR）导致 SIGILL 崩溃的二进制迁移过程：通过 IDA Python 语义解析批量降级为 LDAR 系列指令，并 Patch 绕过硬件特性检测与 FIPS 完整性自检，配合 graftcp 远程转发实现稳定运行。"
---

> 本文同时发表在 [吾爱破解 — 移植 ARMv8.3+ Antigravity AI 语言服务到鲲鹏 920](https://www.52pojie.cn/thread-2088429-1-1.html)。

记录一次解决 Google Antigravity Language Server 在鲲鹏 920（ARMv8.2）上因指令集不兼容导致 `SIGILL` 崩溃的迁移过程。通过 IDA Python 脚本批量降级 RCPC 指令，并手动 Patch 绕过硬件检测与 FIPS 完整性校验，最终实现跨代兼容。

## 0x01 背景与问题

最近在配置 AI 开发环境时，发现 Antigravity 的核心二进制文件 `language_server_linux_arm` 无法在鲲鹏 920 服务器上运行。因为着急要用，提交 issue 之后没看到官方跟进，就自己动手了。

环境信息：

```text
-> % lscpu
Architecture:             aarch64
  CPU op-mode(s):         64-bit
  Byte Order:             Little Endian
CPU(s):                   24
  On-line CPU(s) list:    0-23
Vendor ID:                HiSilicon
  Model name:             Kunpeng-920
    Model:                0
    Thread(s) per core:   1
    Core(s) per socket:   24
    Socket(s):            1
    Stepping:             0x1
    BogoMIPS:             200.00
    Flags:                fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid asimdrdm jscvt fcma dcpop asimddp asimdfhm ssbs
NUMA:
  NUMA node(s):           1
  NUMA node0 CPU(s):      0-23
Vulnerabilities:
  Gather data sampling:   Not affected
  Itlb multihit:          Not affected
  L1tf:                   Not affected
  Mds:                    Not affected
  Meltdown:               Not affected
  Mmio stale data:        Not affected
  Reg file data sampling: Not affected
  Retbleed:               Not affected
  Spec rstack overflow:   Not affected
  Spec store bypass:      Mitigation; Speculative Store Bypass disabled via prctl
  Spectre v1:             Mitigation; __user pointer sanitization
  Spectre v2:             Mitigation; CSV2, BHB
  Srbds:                  Not affected
  Tsa:                    Not affected
  Tsx async abort:        Not affected
```

GDB 调试现场：

```text
Program received signal SIGILL, Illegal instruction.
=> 0xaaaab2c11054:  ldaprb  w8, [x8]  <-- 罪魁祸首
```

## 0x02 原理分析

### 指令集代差 (RCPC vs LSE)

鲲鹏 920 支持 ARMv8.1 的 LSE（Large System Extensions）原子指令（如 CAS），但不支持 ARMv8.3 引入的 RCPC（Release Consistency processor consistent）指令集。报错的 `LDAPRB`（Load-Acquire RCpc Byte）正是 RCPC 扩展的一部分。

### 解决思路

RCPC 的 `LDAPR` 系列指令在语义上可以降级为 ARMv8.0 的 `LDAR`（Load-Acquire）系列。`LDAPR`（宽松的一致性）→ `LDAR`（严格的一致性），替换后功能完全兼容并且是安全的，不过性能可能有微乎其微的损耗。

二进制中存在几千条此类指令，需要精准修改机器码，保证寄存器索引（`Rt`, `Rn`）不变，还要区分不同段以免误伤。

### FIPS 完整性校验陷阱

修改二进制指令后，文件哈希改变，程序启动时会触发 FIPS 自检失败：

```text
FIPS integrity test failed.
Expected:   9094627e2bd03d962ba1d0c4420a1da9e1ae55caef8ede7b68028d7a4a71f161
Calculated: aee9530210ec58c254d616304ab760d178b1a71c0cc43c6cda4e8338a1a53e04
```

这需要定位检测逻辑并 Patch 掉跳转指令。

## 0x03 操作手册

工具准备：IDA Pro 9.x

### 绕过硬件特性检测 (Fast-Fail)

Go Runtime 会在启动时检查 CPU 特性，如果发现是 ARMv8.2 可能会直接自杀。通过搜索字符串 `rcpc enabled, but this feature is not available on this processor`，按 `X` 查找引用代码。

将跳转到如下块的分支全部修改：

```asm
.text:00000000087E081C 020 A1 F5 FE B0 21 34 1D 91 ADRL            X1, aFatalErrorThis_5 ; "FATAL ERROR: This binary was compiled w"...
.text:00000000087E0824 020 40 00 80 52             MOV             W0, #2
.text:00000000087E0828 020 A2 10 80 52             MOV             W2, #0x85
.text:00000000087E082C 020 9D 93 E8 97             BL              write
.text:00000000087E0830 020 80 00 80 52             MOV             W0, #4  ; sig
.text:00000000087E0834 020 33 A3 00 94             BL              .raise
.text:00000000087E0838 020 68 C2 45 F9             LDR             X8, [X19,#qword_ACB7B80@PAGEOFF]
.text:00000000087E083C 020 E8 03 28 2A             MVN             W8, W8
.text:00000000087E0840 020 09 60 82 52             MOV             W9, #0x1300
.text:00000000087E0844 020 1F 01 09 EA             TST             X8, X9
.text:00000000087E0848 020 60 F6 FF 54             B.EQ            loc_87E0714
```

### 批量指令降级 (自动化脚本)

编写了一个 IDA Python 脚本，基于字符串语义解析，精准识别如 `LDAPRB W8, [X8]` 并将其替换为 `LDARB W8, [X8]`，杜绝寄存器错乱风险：

```python
# =========================================================
# Script: ARM64 RCPC to LDAR Downgrader (Safe Version)
# Description: 修复鲲鹏920不支持 LDAPRB/LDAPRH/LDAPR 的问题
# =========================================================

import idc
import idautils
import ida_bytes
import re


def arm64_safe_patch():
    print("启动基于语义解析的精准修复 (Semantic Patching)...")
    patch_count = 0

    # 正则表达式：精准提取寄存器编号，支持 W/X/SP/ZR
    reg_pattern = re.compile(r"([WX])([0-9]+)|(WZR)|(XZR)|(SP)", re.IGNORECASE)

    def parse_reg_index(op_str):
        clean_str = op_str.replace("[", "").replace("]", "").strip().upper()
        match = reg_pattern.fullmatch(clean_str)
        if not match:
            return -1
        if match.group(3) or match.group(4) or match.group(5):
            return 31  # ZR/SP
        try:
            return int(match.group(2))
        except Exception:
            return -1

    for ea in idautils.Heads():
        flags = idc.get_full_flags(ea)
        if not idc.is_code(flags):
            continue

        mnem = idc.print_insn_mnem(ea).upper()
        if mnem not in ["LDAPR", "LDAPRB", "LDAPRH"]:
            continue

        # 1. 解析寄存器
        op0_str = idc.print_operand(ea, 0)
        op1_str = idc.print_operand(ea, 1)
        rt = parse_reg_index(op0_str)
        rn = parse_reg_index(op1_str)

        if rt == -1 or rn == -1:
            print(f"[!] Warning: Parse failed @ 0x{ea:X}")
            continue

        # 2. 构造 LDAR 机器码 (Force Load Bit 22=1)
        # 32-bit: 0x88DFFC00 | 64-bit: 0xC8DFFC00
        # 8-bit:  0x08DFFC00 | 16-bit: 0x48DFFC00
        base_val = 0
        if mnem == "LDAPRB":
            base_val = 0x08DFFC00
        elif mnem == "LDAPRH":
            base_val = 0x48DFFC00
        else:
            base_val = 0x88DFFC00 if "W" in op0_str.upper() else 0xC8DFFC00

        # 3. 合成并 Patch
        new_insn_val = base_val | (rn << 5) | rt
        ida_bytes.patch_dword(ea, new_insn_val)

        # 验证是否生成了错误的 Store 指令
        new_disasm = idc.generate_disasm_line(ea, 0)
        if "STLR" in new_disasm.upper():
            print(f"[!!!] CRITICAL: Generated STLR @ 0x{ea:X}, stopping!")
            return

        patch_count += 1
        # print(f"[+] Fixed 0x{ea:X}: {mnem} -> {new_disasm}")

    if patch_count > 0:
        print(f"\n[SUCCESS] 成功修复 {patch_count} 处指令。")
        print("[!] 请执行: Edit -> Patch program -> Apply patches to input file")
    else:
        print("[-] 未找到目标指令。")


arm64_safe_patch()
```

### 爆破 FIPS 完整性校验

二进制修改后，自校验必挂。类似 `fast fail` 处理方式，搜索 `FIPS integrity test failed` 定位到引用该字符串的代码块，然后修改 `cmp` 后面的跳转。

### 远程转发

为了解决服务器代理问题，我们 `ssh` 连接远程的时候使用 `-R 10809:localhost:7897` 参数开启远程转发，将流量转发到本地的 7897 端口，这样远程的 10809 端口就可以正常使用本机代理。

然后安装 [graftcp](https://github.com/hmgle/graftcp)，对于鲲鹏 920 + openEuler 需要自己编译，然后配置 `/etc/graftcp/graftcp-local.conf` 文件修改为 `socks5://127.0.0.1:10809`（graftcp 不支持 DNS 转发，不要用 `socks5h://`）。

最后将 `language_server_linux_arm` 重命名为 `language_server_linux_arm.real`，然后将如下 bash 脚本命名为 `language_server_linux_arm` 来替代原始文件，实现转发：

```bash
#!/bin/bash

REAL_FILE="$0.real"
MGRAFTCP="/usr/bin/mgraftcp"    # 修改为正确的路径

exec "$MGRAFTCP" "$REAL_FILE" "$@"
```

完成上述四步后，将修改后的文件覆盖回服务器，即可正常使用 Antigravity。至此，移植完成。本文在 Antigravity 辅助下完成。
