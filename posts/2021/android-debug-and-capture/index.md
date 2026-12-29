---
title: "Android 逆向调试与抓包工具链配置"
date: 2021-10-29
tags: ["Android", "Reverse", "Wireshark", "Frida", "IDA"]
description: "汇总 Android 逆向分析常用工具链配置：ADB 网络调试与排错、Android 7+ 系统 CA 证书安装、Frida 导出 SSL KeyLog 配合 Wireshark 解密 TLS、Fiddler WebSocket 日志与 IDA Pro 动态调试 SO。"
---

汇总日常 Android 逆向与协议分析中用到的基础工具链配置：ADB 调试、系统 CA 证书安装、Wireshark/Frida/Fiddler/Burp 抓包以及 IDA Pro 动态调试 SO。

## 一、ADB 调试与排错

### 开启调试

本节讨论开启调试的方法。

#### 手机端设置

找到 `设置 => 关于手机 => 版本号` 连续点击数次直至开启 `开发者选项`，并在 `开发者选项` 中启用 `USB 调试`。

##### 网络调试

在手机中打开 `Termux` 之类的控制台，输入命令：

```bash
su -
setprop service.adb.tcp.port 5555
stop adbd
start adbd
```

将手机与电脑连接至同一局域网。

#### 电脑端设置

首先要下载 [platform-tools](https://developer.android.com/studio/releases/platform-tools)，并加入 `PATH`。

##### 连接手机

```bash
# 查看设备 ID
adb devices -l
# 使用网络连接到手机
adb connect ip:port
# 指定操作设备
adb -s device_id [options]
```

以上操作需要手机端确认调试指纹。

#### 找不到设备

1. 检查是否安装设备驱动
2. 关闭后台残留的 `adb`
3. 关闭其他相关软件，如 `AnLink` 或各类模拟器
4. 在 `~/.android/adb_usb.ini` 中添加设备的硬件 ID：
   1. 创建 `~/.android/adb_usb.ini` 文件
   2. 在 `设备管理器` 中找到设备硬件 ID 中的 `VID`
   3. 将 `VID` 后的 HEX 填入，前面补上 `0x`（如 `0x2A70`）

### 常用命令帮助速查

#### 全局选项

```text
global options:
 -a         listen on all network interfaces, not just localhost
 -d         use USB device (error if multiple devices connected)
 -e         use TCP/IP device (error if multiple TCP/IP devices available)
 -s SERIAL  use device with given serial (overrides $ANDROID_SERIAL)
 -t ID      use device with given transport id
 -H         name of adb server host [default=localhost]
 -P         port of adb server [default=5037]
 -L SOCKET  listen on given socket for adb server [default=tcp:localhost:5037]
```

#### 常规命令

```text
general commands:
 devices [-l]             list connected devices (-l for long output)
 help                     show this help message
 version                  show version num
```

#### 网络

```text
networking:
 connect HOST[:PORT]      connect to a device via TCP/IP [default port=5555]
 disconnect [HOST[:PORT]]
     disconnect from given TCP/IP device [default port=5555], or all
 pair HOST[:PORT] [PAIRING CODE]
     pair with a device for secure TCP/IP communication
 forward --list           list all forward socket connections
 forward [--no-rebind] LOCAL REMOTE
     forward socket connection using:
       tcp:<port> (<local> may be "tcp:0" to pick any open port)
       localabstract:<unix domain socket name>
       localreserved:<unix domain socket name>
       localfilesystem:<unix domain socket name>
       dev:<character device name>
       jdwp:<process pid> (remote only)
       acceptfd:<fd> (listen only)
 forward --remove LOCAL   remove specific forward socket connection
 forward --remove-all     remove all forward socket connections
 ppp TTY [PARAMETER...]   run PPP over USB
 reverse --list           list all reverse socket connections from device
 reverse [--no-rebind] REMOTE LOCAL
     reverse socket connection using:
       tcp:<port> (<remote> may be "tcp:0" to pick any open port)
       localabstract:<unix domain socket name>
       localreserved:<unix domain socket name>
       localfilesystem:<unix domain socket name>
 reverse --remove REMOTE  remove specific reverse socket connection
 reverse --remove-all     remove all reverse socket connections from device
 mdns check               check if mdns discovery is available
 mdns services            list all discovered services
```

#### 文件传输

```text
file transfer:
 push [--sync] [-z ALGORITHM] [-Z] LOCAL... REMOTE
     copy local files/directories to device
     --sync: only push files that are newer on the host than the device
     -n: dry run: push files to device without storing to the filesystem
     -z: enable compression with a specified algorithm (any, none, brotli)
     -Z: disable compression
 pull [-a] [-z ALGORITHM] [-Z] REMOTE... LOCAL
     copy files/dirs from device
     -a: preserve file timestamp and mode
     -z: enable compression with a specified algorithm (any, none, brotli)
     -Z: disable compression
 sync [-l] [-z ALGORITHM] [-Z] [all|data|odm|oem|product|system|system_ext|vendor]
     sync a local build from $ANDROID_PRODUCT_OUT to the device (default all)
     -n: dry run: push files to device without storing to the filesystem
     -l: list files that would be copied, but don't copy them
     -z: enable compression with a specified algorithm (any, none, brotli)
     -Z: disable compression
```

#### Shell

```text
shell:
 shell [-e ESCAPE] [-n] [-Tt] [-x] [COMMAND...]
     run remote shell command (interactive shell if no command given)
     -e: choose escape character, or "none"; default '~'
     -n: don't read from stdin
     -T: disable pty allocation
     -t: allocate a pty if on a tty (-tt: force pty allocation)
     -x: disable remote exit codes and stdout/stderr separation
 emu COMMAND              run emulator console command
```

#### 应用管理

```text
app installation (see also `adb shell cmd package help`):
 install [-lrtsdg] [--instant] PACKAGE
     push a single package to the device and install it
 install-multiple [-lrtsdpg] [--instant] PACKAGE...
     push multiple APKs to the device for a single package and install them
 install-multi-package [-lrtsdpg] [--instant] PACKAGE...
     push one or more packages to the device and install them atomically
     -r: replace existing application
     -t: allow test packages
     -d: allow version code downgrade (debuggable packages only)
     -p: partial application install (install-multiple only)
     -g: grant all runtime permissions
     --abi ABI: override platform's default ABI
     --instant: cause the app to be installed as an ephemeral install app
     --no-streaming: always push APK to device and invoke Package Manager as separate steps
     --streaming: force streaming APK directly into Package Manager
     --fastdeploy: use fast deploy
     --no-fastdeploy: prevent use of fast deploy
     --force-agent: force update of deployment agent when using fast deploy
     --date-check-agent: update deployment agent when local version is newer and using fast deploy
     --version-check-agent: update deployment agent when local version has different version code and using fast deploy
     (See also `adb shell pm help` for more options.)
 uninstall [-k] PACKAGE
     remove this app package from the device
     '-k': keep the data and cache directories
```

#### Package Manager

```text
Package manager (package) commands:
  help
    Print this help text.

  compile [-m MODE | -r REASON] [-f] [-c]
          [--reset] [--check-prof (true | false)] (-a | TARGET-PACKAGE)
    Trigger compilation of TARGET-PACKAGE or all packages if "-a".
    Options:
      -a: compile all packages
      -c: clear profile data before compiling
      -f: force compilation even if not needed
      -m: select compilation mode
          MODE is one of the dex2oat compiler filters:
            assume-verified
            extract
            verify
            quicken
            space-profile
            space
            speed-profile
            speed
            everything
      -r: select compilation reason
          REASON is one of:
            first-boot
            boot
            install
            bg-dexopt
            ab-ota
      --reset: restore package to its post-install state
      --check-prof (true | false): look at profiles when doing dexopt?
      --secondary-dex: compile app secondary dex files
  bg-dexopt-job
    Execute the background optimizations immediately.
    Note that the command only runs the background optimizer logic. It may
    overlap with the actual job but the job scheduler will not be able to
    cancel it. It will also run even if the device is not in the idle
    maintenance mode.
  list features
    Prints all features of the system.
  list instrumentation [-f] [TARGET-PACKAGE]
    Prints all test packages; optionally only those targeting TARGET-PACKAGE
    Options:
      -f: dump the name of the .apk file containing the test package
  list libraries
    Prints all system libraries.
  list packages [-f] [-d] [-e] [-s] [-3] [-i] [-l] [-u] [-U] [--uid UID] [--user USER_ID] [FILTER]
    Prints all packages; optionally only those whose name contains
    the text in FILTER.
    Options:
      -f: see their associated file
      -d: filter to only show disabled packages
      -e: filter to only show enabled packages
      -s: filter to only show system packages
      -3: filter to only show third party packages
      -i: see the installer for the packages
      -l: ignored (used for compatibility with older releases)
      -U: also show the package UID
      -u: also include uninstalled packages
      --uid UID: filter to only show packages with the given UID
      --user USER_ID: only list packages belonging to the given user
  reconcile-secondary-dex-files TARGET-PACKAGE
    Reconciles the package secondary dex files with the generated oat files.
  list permission-groups
    Prints all known permission groups.
  list permissions [-g] [-f] [-d] [-u] [GROUP]
    Prints all known permissions; optionally only those in GROUP.
    Options:
      -g: organize by group
      -f: print all information
      -s: short summary
      -d: only list dangerous permissions
      -u: list only the permissions users will see
  dump-profiles TARGET-PACKAGE
    Dumps method/class profile files to
    /data/misc/profman/TARGET-PACKAGE.txt
  resolve-activity [--brief] [--components] [--user USER_ID] INTENT
    Prints the activity that resolves to the given Intent.
  query-activities [--brief] [--components] [--user USER_ID] INTENT
    Prints all activities that can handle the given Intent.
  query-services [--brief] [--components] [--user USER_ID] INTENT
    Prints all services that can handle the given Intent.
  query-receivers [--brief] [--components] [--user USER_ID] INTENT
    Prints all broadcast receivers that can handle the given Intent.
  suspend [--user USER_ID] TARGET-PACKAGE
    Suspends the specified package (as user).
  unsuspend [--user USER_ID] TARGET-PACKAGE
    Unsuspends the specified package (as user).
  set-home-activity [--user USER_ID] TARGET-COMPONENT
    set the default home activity (aka launcher).
  has-feature FEATURE_NAME [version]
   prints true and returns exit status 0 when system has a FEATURE_NAME,
   otherwise prints false and returns exit status 1

<INTENT> specifications include these flags and arguments:
    [-a <ACTION>] [-d <DATA_URI>] [-t <MIME_TYPE>]
    [-c <CATEGORY> [-c <CATEGORY>] ...]
    [-e|--es <EXTRA_KEY> <EXTRA_STRING_VALUE> ...]
    [--esn <EXTRA_KEY> ...]
    [--ez <EXTRA_KEY> <EXTRA_BOOLEAN_VALUE> ...]
    [--ei <EXTRA_KEY> <EXTRA_INT_VALUE> ...]
    [--el <EXTRA_KEY> <EXTRA_LONG_VALUE> ...]
    [--ef <EXTRA_KEY> <EXTRA_FLOAT_VALUE> ...]
    [--eu <EXTRA_KEY> <EXTRA_URI_VALUE> ...]
    [--ecn <EXTRA_KEY> <EXTRA_COMPONENT_NAME_VALUE>]
    [--eia <EXTRA_KEY> <EXTRA_INT_VALUE>[,<EXTRA_INT_VALUE...]]
        (mutiple extras passed as Integer[])
    [--eial <EXTRA_KEY> <EXTRA_INT_VALUE>[,<EXTRA_INT_VALUE...]]
        (mutiple extras passed as List<Integer>)
    [--ela <EXTRA_KEY> <EXTRA_LONG_VALUE>[,<EXTRA_LONG_VALUE...]]
        (mutiple extras passed as Long[])
    [--elal <EXTRA_KEY> <EXTRA_LONG_VALUE>[,<EXTRA_LONG_VALUE...]]
        (mutiple extras passed as List<Long>)
    [--efa <EXTRA_KEY> <EXTRA_FLOAT_VALUE>[,<EXTRA_FLOAT_VALUE...]]
        (mutiple extras passed as Float[])
    [--efal <EXTRA_KEY> <EXTRA_FLOAT_VALUE>[,<EXTRA_FLOAT_VALUE...]]
        (mutiple extras passed as List<Float>)
    [--esa <EXTRA_KEY> <EXTRA_STRING_VALUE>[,<EXTRA_STRING_VALUE...]]
        (mutiple extras passed as String[]; to embed a comma into a string,
         escape it using "\,")
    [--esal <EXTRA_KEY> <EXTRA_STRING_VALUE>[,<EXTRA_STRING_VALUE...]]
        (mutiple extras passed as List<String>; to embed a comma into a string,
         escape it using "\,")
    [-f <FLAG>]
    [--grant-read-uri-permission] [--grant-write-uri-permission]
    [--grant-persistable-uri-permission] [--grant-prefix-uri-permission]
    [--debug-log-resolution] [--exclude-stopped-packages]
    [--include-stopped-packages]
    [--activity-brought-to-front] [--activity-clear-top]
    [--activity-clear-when-task-reset] [--activity-exclude-from-recents]
    [--activity-launched-from-history] [--activity-multiple-task]
    [--activity-no-animation] [--activity-no-history]
    [--activity-no-user-action] [--activity-previous-is-top]
    [--activity-reorder-to-front] [--activity-reset-task-if-needed]
    [--activity-single-top] [--activity-clear-task]
    [--activity-task-on-home]
    [--receiver-registered-only] [--receiver-replace-pending]
    [--receiver-foreground] [--receiver-no-abort]
    [--receiver-include-background]
    [--selector]
    [<URI> | <PACKAGE> | <COMPONENT>]
```

#### 调试

```text
debugging:
 bugreport [PATH]
     write bugreport to given PATH [default=bugreport.zip];
     if PATH is a directory, the bug report is saved in that directory.
     devices that don't support zipped bug reports output to stdout.
 jdwp                     list pids of processes hosting a JDWP transport
 logcat                   show device log (logcat --help for more)
```

#### 安全选项

```text
security:
 disable-verity           disable dm-verity checking on userdebug builds
 enable-verity            re-enable dm-verity checking on userdebug builds
 keygen FILE
     generate adb public/private key; private key stored in FILE,
```

#### 脚本与设备控制

```text
scripting:
 wait-for[-TRANSPORT]-STATE...
     wait for device to be in a given state
     STATE: device, recovery, rescue, sideload, bootloader, or disconnect
     TRANSPORT: usb, local, or any [default=any]
 get-state                print offline | bootloader | device
 get-serialno             print <serial-number>
 get-devpath              print <device-path>
 remount [-R]
      remount partitions read-write. if a reboot is required, -R will
      will automatically reboot the device.
 reboot [bootloader|recovery|sideload|sideload-auto-reboot]
     reboot the device; defaults to booting system image but
     supports bootloader and recovery too. sideload reboots
     into recovery and automatically starts sideload mode,
     sideload-auto-reboot is the same but reboots after sideloading.
 sideload OTAPACKAGE      sideload the given full OTA package
 root                     restart adbd with root permissions
 unroot                   restart adbd without root permissions
 usb                      restart adbd listening on USB
 tcpip PORT               restart adbd listening on TCP on PORT
```

#### 内部调试

```text
internal debugging:
 start-server             ensure that there is a server running
 kill-server              kill the server if it is running
 reconnect                kick connection from host side to force reconnect
 reconnect device         kick connection from device side to force reconnect
 reconnect offline        reset offline/unauthorized devices to force reconnect
```

#### 环境变量

```text
environment variables:
 $ADB_TRACE
     comma-separated list of debug info to log:
     all,adb,sockets,packets,rwx,usb,sync,sysdeps,transport,jdwp
 $ADB_VENDOR_KEYS         colon-separated list of keys (files or directories)
 $ANDROID_SERIAL          serial number to connect to (see -s)
 $ANDROID_LOG_TAGS        tags to be used by logcat (see logcat --help)
 $ADB_LOCAL_TRANSPORT_MAX_PORT max emulator scan port (default 5585, 16 emus)
 $ADB_MDNS_AUTO_CONNECT   comma-separated list of mdns services to allow auto-connect (default adb-tls-connect)
```

### 错误处理

#### version doesn't match

```bash
adb server version (32) doesn't match this client (36); killing...
# 解决方法为重启 adb 服务
adb kill-server
adb start-server
```

## 二、Android CA 证书与 HSTS 处理

### 安装证书

#### Android 7以下版本

在 `设置 => 安全 => 凭据存储` 中选择 `从SD卡安装`，选择 `.crt/.cer/.pem` 格式的证书安装即可。

#### Android 7及以上版本

##### Rooted

首先需要安装 [openssl](https://www.openssl.org/source/)

然后导出需要的证书，以 Fiddler 为例，会在桌面上生成一个 `FiddlerRoot.cer` 的证书文件：

```bash
# 因为安卓设备中的证书存储文件名的规则都是 hash.序号 的方式，所以生成 hash
openssl x509 -inform DER -subject_hash_old -in FiddlerRoot.cer | head -1
# 然后输出为 text
openssl x509 -inform DER -in FiddlerRoot.cer -text > hash.0
```

并用文本编辑器将 `Certificate:` 部分移动到证书最后，否则设备将无法识别。这里还要注意编码一定要为 UTF-8（PowerShell 默认输出 UTF-16LE，需要转换编码）。

下面将证书传入设备中：

```bash
# 发送到指定目录
adb push hash.0 /sdcard
adb shell
su -
mount -o rw,remount /system
mv /sdcard/hash.0 /system/etc/security/cacerts/
```

此时再到 `设置 => 安全 => 凭据存储 => 信任的凭据 => 系统` 中查看， `DO_NOT_TRUST`或某个奇怪的名字的证书已经生效。

##### unRooted

安装虚拟机，使用 `VMOS Pro` 安装一个 Android 5.1 ROM 或者 其他定制 ROM 后使用上面的方法将证书放入 `/sdcard`。

安装 `MT 管理器`，将证书移动至 `/system/etc/security/cacerts/`

### 抓包工具中的证书

#### Fiddler

- 安装 [CertMaker](https://www.telerik.com/fiddler/add-ons) 因为自带的证书生成器不兼容移动设备
- 导出证书至桌面
- 参考上文「安装证书」步骤

#### burp suite

- 导出为 DER 格式的证书，不要私钥
- 参考上文「安装证书」步骤

#### HttpCanary

- 应用内直接安装，需要 root
- 可直接导出安卓识别的格式，然后参考上文「安装证书」步骤

### HSTS

HTTP Strict Transport Security (HSTS) is an opt-in security enhancement that is specified by a web application
through the use of a special response header. Once a supported browser receives this header that browser will
prevent any communications from being sent over HTTP to the specified domain and will instead send all
communications over HTTPS. It also prevents HTTPS click through prompts on browsers.

#### Safari

完全关闭 Safari

删除 ~/Library/Cookies/HSTS.plist 这个文件

重新打开 Safari 即可

极少数情况下，需要重启系统

#### Firefox

关闭所有已打开的页面

清空历史记录和缓存

地址栏输入 about:permissions

搜索项目域名，并点击 Forget About This Site

#### Chrome/Opera

在页面输入 `thisisunsafe` 或者 `badidea`

地址栏中输入 `chrome://net-internals/#hsts`
在 Delete domain 中输入项目的域名，并 Delete 删除

可以在 Query domain 测试是否删除成功


## 三、多平台抓包与 SSL 密钥导出

根据最近几天的抓包过程，汇总一下各个软件抓包的设置。

### Wireshark 与 Frida 导出 TLS KeyLog

下载 [Wireshark](https://www.wireshark.org/#download) 并安装，选择合适的网卡抓包即可。由于 `Wireshark` 抓取了 OSI 各层协议，使用适当的显示筛选器非常重要，筛选器帮助文档见 <https://www.wireshark.org/docs/dfref/>。

当抓取 RTMP 流时，重点关注建立连接命令 `connect` 和拉流命令 `play`：

```text
((rtmpt contains play) and (rtmpt.header.typeid == 0x14)) or (rtmpt contains connect)
```

#### 绕过自定义 SSL 分析安卓包

参考：[意外发现的 Android 硬核 HTTPS 抓包，在多个 App 亲测 OK，自定义 SSL 也无用哦](https://www.52pojie.cn/thread-1405917-1-1.html)

##### 1. 配置 Frida

```bash
# 0. 配置 pip 镜像源
pip config --user set global.index-url https://mirrors.aliyun.com/pypi/simple/
pip config --user set global.trusted-host mirrors.aliyun.com
# 1. 电脑安装 frida
pip install frida frida-tools
# 2. 连接 USB，启动 adb，查看手机架构
adb shell getprop ro.product.cpu.abi
# 3. 下载对应版本的 frida-server 传输到 Android 设备并启动
# 下载地址：https://github.com/frida/frida/releases
adb push frida-server /data/local/tmp
adb shell
su -
cd /data/local/tmp
chmod 777 frida-server
./frida-server &
# 4. 开启端口转发，查看设备与进程
adb devices
adb connect 192.168.1.xxx
adb forward tcp:27042 tcp:27042
adb forward tcp:27043 tcp:27043
frida-ls-devices
frida-ps -U | grep frida-server
```

##### 2. 配置 tcpdump

`Termux` 并不自带 `tcpdump`，可从 <https://www.androidtcpdump.com/android-tcpdump/downloads> 下载，帮助文档见 <https://www.tcpdump.org/manpages/tcpdump.1.html>。

```bash
adb push tcpdump /data/local/tmp
adb shell
su
cd /data/local/tmp
chmod +x ./tcpdump
./tcpdump -i any -s 0 -w /sdcard/Download/capture.pcap
```

##### 3. Frida Hook 导出 TLS 密钥

```javascript title="tls-keylogger.js"
/*
 * Start logging TLS keys. Should be called before resuming the binary or
 * from a script.
 *
 * @param SSL_CTX_new The resolved address of `SSL_CTX_new` for example using
 * Module.findExportByName.
 * @param SSL_CTX_set_keylog_callback The resolved address of `SSL_CTX_set_keylog_callback`
 * for example using `Module.findExportByName`.
 *
 * @example 
 * 
 *     startTLSKeyLogger(
 *         Module.findExportByName('libssl.so', 'SSL_CTX_new'),
 *         Module.findExportByName('libssl.so', 'SSL_CTX_set_keylog_callback')
 *     )
 */
function startTLSKeyLogger(SSL_CTX_new, SSL_CTX_set_keylog_callback) {
    function keyLogger(ssl, line) {
        console.log(new NativePointer(line).readCString());
    }
    const keyLogCallback = new NativeCallback(keyLogger, 'void', ['pointer', 'pointer']);

    Interceptor.attach(SSL_CTX_new, {
        onLeave: function(retval) {
            const ssl = new NativePointer(retval);

            if (!ssl.isNull()) {
                const SSL_CTX_set_keylog_callbackFn = new NativeFunction(SSL_CTX_set_keylog_callback, 'void', ['pointer', 'pointer']);
                SSL_CTX_set_keylog_callbackFn(ssl, keyLogCallback);
            }
        }
    });
}
startTLSKeyLogger(
    Module.findExportByName('libssl.so', 'SSL_CTX_new'),
    Module.findExportByName('libssl.so', 'SSL_CTX_set_keylog_callback')
)
// https://codeshare.frida.re/@k0nserv/tls-keylogger/
```

##### 4. 开启 Frida 并解密抓包

首先打开需要抓包的 App，再开启 `tls-keylogger`：

```bash
# 1. 列出进程，找到目标 App 包名
frida-ps -U | grep example
# 2. 开始记录密钥日志
frida -U -f com.example.app -l tls-keylogger.js --no-pause > tlslog.txt
```

这里需要注意，是否开启代理或 VPN 并没有影响。模拟操作完成后终止进程，将抓包文件拉回本地：

```bash
adb pull /sdcard/Download/capture.pcap ./
```

用 Wireshark 打开后，在 TLS 协议设置中指定 `tlslog.txt` 作为 Pre-Master-Secret 日志文件，即可解密自定义 SSL 流量：

![Wireshark 配置 TLS KeyLog](./tlslog.png)

更多 Frida Hook 证书校验思路可参考：[APP 抓包大法（最全总结）](https://mp.weixin.qq.com/s/XoHb9uRHEgxeIs1laKuo1Q)。

### Fiddler WebSocket 抓包

基础代理配置略过，这里重点记录 WebSocket 抓包与证书排错。

~~*注：早期直接用 Fiddler 抓 Android 7.1+ 很容易失败，原因是默认证书生成器不兼容移动设备。*~~

安装 CertMaker 插件后问题解决（参考上文「Android CA 证书」章节），仍有疑问可参考：[Fiddler 抓不了 HTTPS 包解决办法](https://blog.csdn.net/d1240673769/article/details/74298429)。

WebSocket 日志记录参考：<https://www.cnblogs.com/songwenjie/p/8575579.html>

![FiddlerScript OnWebSocketMessage](./onwebsocketmessage.png)

```javascript
static function OnWebSocketMessage(oMsg: WebSocketMessage) {
    // Log Message to the LOG tab
    FiddlerApplication.Log.LogString(oMsg.ToString());
}
```

![Fiddler WebSocket 日志输出](./fidlerwslog.png)

### Burp Suite

- 安装证书是首先要做的，参考上文「Android CA 证书」章节。
- 手机使用代理端口 `8080`。
- 关闭拦截器（Intercept），将不必要的拦截选项关掉，并编辑代理绑定地址。
- 若需配置上游代理，在 `User options` → `Connections` 中的 `Upstream Proxy Servers` 配置即可。

设置完成后即可稳定抓包，唯一的缺点是内置响应体可读格式不如 Fiddler 丰富：

![Burp Suite HTTP History](./burphttphistory.png)

### Android 端 GUI 工具（HttpCanary）

命令行抓包上文已介绍 `tcpdump`，带 GUI 的工具可使用 `HttpCanary`：

- 手机需安装 Magisk 获取 Root 权限。
- 安装 HttpCanary 及系统 CA 证书。
- 开始抓包后操作目标页面，结束后在记录中搜索 `rtmp:` 等协议关键词即可定位流地址，也可进一步配置静态注入。

## 四、IDA Pro 动态调试 Android SO

1. 准备好系统 Java 环境（Oracle/Sun JDK）。
2. 打开目标 App，执行 `adb shell ps | grep example` 查看包名与 PID。
3. 打开 DDMS（Android Device Monitor），路径：`D:\Android\SDK\tools\lib\monitor-x86_64`。
4. 修改全局可调试属性：`magisk resetprop ro.debuggable 1 && stop; start`。
5. 将 IDA `dbgsrv/` 目录下的 `android_server64` 推送到手机并赋予执行权限。
6. 启动 `android_server64`：`IDA_LIBC_PATH=/apex/com.android.runtime/lib/bionic/libc.so /data/local/tmp/android_server64`。
7. 转发调试端口到本机：`adb forward tcp:23946 tcp:23946`。
8. IDA 打开目标动态库 `libtarget.so`，选择 `Remote Android Debugger`，配置主机为 `127.0.0.1`。
9. 以调试模式启动目标 App：`am start -D -n com.example.app/.MainActivity`。
10. IDA 中点击 `Debugger -> Attach Process`，选择 `com.example.app`。
11. IDA 中勾选三项中断：`Debugger -> Debugger Options` → 勾选 `process` / `thread` / `library`。
12. 在 DDMS 中查看调试端口，执行：`jdb -connect com.sun.jdi.SocketAttach:hostname=localhost,port=8666`。

发现的问题：64 位真机只能使用 64 位 IDA 附加调试，但 64 位 IDA 无法反编译 32 位 `.so`；尝试切换 32 位 `android_server` 时可能遇到 `Failed to find data segment of /system/bin/linker` 报错。

参考资料：

- [IDA 7.5 安卓 10 动态调试](https://bbs.pediy.com/thread-269320.htm)
- [使用 IDA 动态调试中的那些坑](https://luckyfuture.top/ida-learning)
- [Android 修改 `ro.debuggable` 的四种方法](https://blog.csdn.net/jinmie0193/article/details/111355867)
- <https://cloud.tencent.com/developer/inventory/9499>
- <https://www.anquanke.com/member.html?memberId=131652>
