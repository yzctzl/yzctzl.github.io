---
title: "Frida Core 简析：Server、Gadget、Agent 与 SELinux Patch"
date: 2024-02-11
tags: ["Frida", "Reverse", "Android", "SourceCode"]
description: "基于 Frida 16.1.10 的 CodeTour 源码阅读简记，覆盖 frida-core 中 frida-server 启动/Spawn/ptrace 注入、frida-gadget 配置加载与脚本执行、frida-agent 入口，以及 Android SELinux 策略补丁流程。"
---

> 本文整理自原 [CodeTour](https://github.com/yzctzl/codetours) 阅读笔记，对应源码版本为 [frida-core 16.1.10 (`a593852`)](https://github.com/frida/frida-core/tree/a5938525ee6c39dbed44f49592b1b2f9f59cbaca)。原笔记对 `frida-core` 侧记录较为简略，主要保留核心调用链节点与对应源码位置。

**阅读脉络**：[`frida_server`](#frida_server服务端启动spawn-与-ptrace-注入) → [`frida_gadget`](#frida_gadget配置解析与脚本模式启动) → [`frida_agent`](#frida_agentagent-注入入口简记) → [`patch_selinux_policy`](#patch_selinux_policyandroid-selinux-策略热修补)

## frida_server：服务端启动、Spawn 与 ptrace 注入

> 函数路径：`main` → `run_application` → `start` → `do_start` → `on_websocket_opened` → `ControlService` → `handle_server_connection` → `ControlChannel` → `spawn` → `start_package` → … → `inject` → `attach`

### 应用启动与 WebService / DBus 控制通道

#### 1. env init

源码：[`frida-core/server/server.vala#L53`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/server/server.vala#L53) · `main()`

```vala title="frida-core/server/server.vala:52-63" {2}
  private static int main (string[] args) {
    Environment.init ();

#if DARWIN
    if (Path.get_basename (args[0]) == "frida-policyd") {
      return Policyd._main ();
    }
#endif

    try {
      var ctx = new OptionContext ();
      ctx.set_help_enabled (true);
```

初始化 glib 和 gum

#### 2. run application

源码：[`frida-core/server/server.vala#L193`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/server/server.vala#L193) · `main()`

```vala title="frida-core/server/server.vala:186-201" {8}
    });
    _start_run_loop ();

    var exit_code = worker.join ();

    return exit_code;
#else
    return run_application (endpoint_params, options, on_ready);
#endif
  }

  private static int run_application (EndpointParameters endpoint_params, ControlServiceOptions options, ReadyHandler on_ready) {
    TemporaryDirectory.always_use ((directory != null) ? directory : DEFAULT_DIRECTORY);
    TemporaryDirectory.use_sysroot (options.sysroot);

    application = new Application (new ControlService (endpoint_params, options));
```

运行 application，在其中创建 Application，并运行

#### 3. new application

源码：[`frida-core/server/server.vala#L201`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/server/server.vala#L201) · `run_application()`

```vala title="frida-core/server/server.vala:197-211" {5}
private static int run_application (EndpointParameters endpoint_params, ControlServiceOptions options, ReadyHandler on_ready) {
  TemporaryDirectory.always_use ((directory != null) ? directory : DEFAULT_DIRECTORY);
  TemporaryDirectory.use_sysroot (options.sysroot);

  application = new Application (new ControlService (endpoint_params, options));

  Posix.signal (Posix.Signal.INT, (sig) => {
    application.stop ();
  });
  Posix.signal (Posix.Signal.TERM, (sig) => {
    application.stop ();
  });

  if (on_ready != null) {
    application.ready.connect (success => {
```

使用 g_object_new 创建了 FRIDA_SERVER_TYPE_APPLICATION

#### 4. application run

源码：[`frida-core/server/server.vala#L217`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/server/server.vala#L217) · `run_application()`

```vala title="frida-core/server/server.vala:210-227" {8}
    if (on_ready != null) {
      application.ready.connect (success => {
        on_ready (success);
        on_ready = null;
      });
    }

    return application.run ();
  }

  namespace Environment {
    public extern void init ();
    public extern void set_verbose_logging_enabled (bool enabled);
    public extern void configure ();
  }

#if DARWIN
  public extern void _start_run_loop ();
```

这里调用的其实是 start
```vala
public int run () {
  Idle.add (() => {
    start.begin ();
    return false;
  });

  exit_code = 0;

  loop.run ();

  return exit_code;
}
```

#### 5. service.start

源码：[`frida-core/server/server.vala#L268`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/server/server.vala#L268) · `start()`

```vala title="frida-core/server/server.vala:266-277" {3}
private async void start () {
  try {
    yield service.start (io_cancellable);
  } catch (GLib.Error e) {
    if (e is IOError.CANCELLED)
      return;
    printerr ("Unable to start: %s\n", e.message);
    exit_code = 5;
    loop.quit ();
    ready (false);
    return;
  }
```

#### 6. webservice start

源码：[`frida-core/src/control-service.vala#L103`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L103) · `start()`

```vala title="frida-core/src/control-service.vala:97-114" {7}
public async void start (Cancellable? cancellable = null) throws Error, IOError {
  if (state != STOPPED)
    throw new Error.INVALID_OPERATION ("Invalid operation");
  state = STARTING;

  try {
    yield service.start (cancellable);

    if (options.enable_preload) {
      var base_host_session = host_session as BaseDBusHostSession;
      if (base_host_session != null)
        base_host_session.preload.begin (io_cancellable);
    }

    state = STARTED;
  } finally {
    if (state != STARTED)
      state = STOPPED;
```

启动 webservice

#### 7. handle_start_request begin

源码：[`frida-core/lib/base/socket.vala#L228-L231`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/base/socket.vala#L228-L231) · `start()`

```vala title="frida-core/lib/base/socket.vala:221-241" {8-11}
public async void start (Cancellable? cancellable) throws Error, IOError {
  frida_context = MainContext.ref_thread_default ();
  dbus_context = yield get_dbus_context ();

  cancellable.set_error_if_cancelled ();

  var start_request = new Promise<SocketAddress> ();
  schedule_on_dbus_thread (() => {
    handle_start_request.begin (start_request, cancellable);
    return false;
  });

  _listen_address = yield start_request.future.wait_async (cancellable);
}

private async void handle_start_request (Promise<SocketAddress> start_request, Cancellable? cancellable) {
  try {
    SocketAddress effective_address = yield do_start (cancellable);
    schedule_on_frida_thread (() => {
      start_request.resolve (effective_address);
      return false;
```

#### 8. add ws handler

源码：[`frida-core/lib/base/socket.vala#L256`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/base/socket.vala#L256) · `do_start()`

```vala title="frida-core/lib/base/socket.vala:252-267" {5}
private async SocketAddress do_start (Cancellable? cancellable) throws Error, IOError {
  server = (Soup.Server) Object.new (typeof (Soup.Server),
    "tls-certificate", endpoint_params.certificate);

  server.add_websocket_handler ("/ws", endpoint_params.origin, null, on_websocket_opened);

  if (endpoint_params.asset_root != null)
    server.add_handler (null, on_asset_request);

  SocketConnectable connectable = (flavor == CONTROL)
    ? parse_control_address (endpoint_params.address, endpoint_params.port)
    : parse_cluster_address (endpoint_params.address, endpoint_params.port);

  Soup.ServerListenOptions listen_options = (endpoint_params.certificate != null)
    ? Soup.ServerListenOptions.HTTPS
    : 0;
```

设置 websocket_handler，callback 是 on_websocket_opened

#### 9. server.listen

源码：[`frida-core/lib/base/socket.vala#L288`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/base/socket.vala#L288) · `do_start()`

```vala title="frida-core/lib/base/socket.vala:281-298" {8}
SocketAddress? effective_address = null;
InetSocketAddress? inet_address = address as InetSocketAddress;
if (inet_address != null) {
  uint16 start_port = inet_address.get_port ();
  uint16 candidate_port = start_port;
  do {
    try {
      server.listen (inet_address, listen_options);
      effective_address = inet_address;
    } catch (GLib.Error e) {
      if (e is IOError.ADDRESS_IN_USE && on_port_conflict == PICK_NEXT) {
        candidate_port++;
        if (candidate_port == start_port)
          throw new Error.ADDRESS_IN_USE ("Unable to bind to any port");
        if (candidate_port == 0)
          candidate_port = 1024;
        inet_address = new InetSocketAddress (inet_address.get_address (),
          candidate_port);
```

#### 10. incoming signal

源码：[`frida-core/lib/base/socket.vala#L370-L373`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/base/socket.vala#L370-L373) · `on_websocket_opened()`

```vala title="frida-core/lib/base/socket.vala:363-383" {8-11}
  SocketAddress remote_address;
  try {
    remote_address = socket_stream.get_remote_address ();
  } catch (GLib.Error e) {
    assert_not_reached ();
  }

  schedule_on_frida_thread (() => {
    incoming (peer, remote_address);
    return false;
  });
}

private void on_asset_request (Soup.Server server, Soup.ServerMessage msg, string path, HashTable<string, string>? query) {
  msg.get_response_headers ().replace ("Server", "Frida/" + _version_string ());

  unowned string method = msg.get_method ();
  if (method != "GET" && method != "HEAD") {
    msg.set_status (Soup.Status.METHOD_NOT_ALLOWED, null);
    return;
  }
```

#### 11. on_server_connection

源码：[`frida-core/src/control-service.vala#L92`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L92) · `ControlService()`

```vala title="frida-core/src/control-service.vala:85-102" {8}
  host_session.child_removed.connect (notify_child_removed);
  host_session.process_crashed.connect (notify_process_crashed);
  host_session.output.connect (notify_output);
  host_session.agent_session_detached.connect (on_agent_session_detached);
  host_session.uninjected.connect (notify_uninjected);

  service = new WebService (endpoint_params, CONTROL);
  service.incoming.connect (on_server_connection);

  broker_service.incoming.connect (on_broker_service_connection);
}

public async void start (Cancellable? cancellable = null) throws Error, IOError {
  if (state != STOPPED)
    throw new Error.INVALID_OPERATION ("Invalid operation");
  state = STARTING;

  try {
```

#### 12. new DBusConnection

源码：[`frida-core/src/control-service.vala#L192`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L192) · `handle_server_connection()`

```vala title="frida-core/src/control-service.vala:191-200" {2}
private async void handle_server_connection (IOStream raw_connection) throws GLib.Error {
  var connection = yield new DBusConnection (raw_connection, null, DELAY_MESSAGE_PROCESSING, null, io_cancellable);
  connection.on_closed.connect (on_connection_closed);

  Peer peer;
  AuthenticationService? auth_service = endpoint_params.auth_service;
  if (auth_service != null)
    peer = new AuthenticationChannel (this, connection, auth_service);
  else
    peer = setup_control_channel (connection);
```

#### 13. setup_control_channel

源码：[`frida-core/src/control-service.vala#L200`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L200) · `handle_server_connection()`

```vala title="frida-core/src/control-service.vala:196-210" {5}
  AuthenticationService? auth_service = endpoint_params.auth_service;
  if (auth_service != null)
    peer = new AuthenticationChannel (this, connection, auth_service);
  else
    peer = setup_control_channel (connection);
  peers[connection] = peer;

  connection.start_message_processing ();
}

private void on_connection_closed (DBusConnection connection, bool remote_peer_vanished, GLib.Error? error) {
  Peer peer;
  if (peers.unset (connection, out peer))
    peer.close.begin (io_cancellable);
}
```

#### 14. ControlChannel construct

源码：[`frida-core/src/control-service.vala#L605`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L605) · `ControlChannel()`

```vala title="frida-core/src/control-service.vala:601-615" {5}
public ControlChannel (ControlService parent, DBusConnection connection) {
  Object (parent: parent, connection: connection);
}

construct {
  try {
    HostSession session = this;
    registrations.add (connection.register_object (ObjectPath.HOST_SESSION, session));

    AuthenticationService null_auth = new NullAuthenticationService ();
    registrations.add (connection.register_object (Frida.ObjectPath.AUTHENTICATION_SERVICE, null_auth));

    TransportBroker broker = this;
    registrations.add (connection.register_object (Frida.ObjectPath.TRANSPORT_BROKER, broker));
  } catch (IOError e) {
```

会把 HostSession 、AuthenticationService 和 TransportBroker 都注册到 Dbus 对象中

### Spawn 流程（Android Activity 启动与 fork/TRACEME）

#### 15. host_session.spawn

源码：[`frida-core/src/control-service.vala#L688`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L688) · `spawn()`

```vala title="frida-core/src/control-service.vala:687-697" {2}
public async uint spawn (string program, HostSpawnOptions options, Cancellable? cancellable) throws GLib.Error {
  return yield parent.host_session.spawn (program, options, cancellable);
}

public async void input (uint pid, uint8[] data, Cancellable? cancellable) throws GLib.Error {
  yield parent.host_session.input (pid, data, cancellable);
}

public async void resume (uint pid, Cancellable? cancellable) throws GLib.Error {
  yield parent.resume (pid, this);
}
```

#### 16. robo_launcher.spawn

源码：[`frida-core/src/linux/linux-host-session.vala#L367`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L367) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:363-377" {5}
    public override async uint spawn (string program, HostSpawnOptions options, Cancellable? cancellable)
        throws Error, IOError {
#if ANDROID
      if (!program.has_prefix ("/"))
        return yield robo_launcher.spawn (program, options, cancellable);
#endif

      return yield helper.spawn (program, options, cancellable);
    }

    protected override bool try_handle_child (HostChildInfo info) {
#if ANDROID
      return robo_launcher.try_handle_child (info);
#else
      return false;
```

#### 17. spawn

源码：[`frida-core/src/linux/linux-host-session.vala#L589`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L589) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:589-599" {1}
public async uint spawn (string program, HostSpawnOptions options, Cancellable? cancellable) throws Error, IOError {
  string package = program;

  if (options.has_argv)
    throw new Error.NOT_SUPPORTED ("The 'argv' option is not supported when spawning Android apps");

  if (options.has_envp)
    throw new Error.NOT_SUPPORTED ("The 'envp' option is not supported when spawning Android apps");

  if (options.has_env)
    throw new Error.NOT_SUPPORTED ("The 'env' option is not supported when spawning Android apps");
```

#### 18. package entrypoint

源码：[`frida-core/src/linux/linux-host-session.vala#L607`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L607) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:601-611" {7}
if (options.cwd.length > 0)
  throw new Error.NOT_SUPPORTED ("The 'cwd' option is not supported when spawning Android apps");

if (options.stdio != INHERIT)
  throw new Error.NOT_SUPPORTED ("Redirected stdio is not supported when spawning Android apps");

var entrypoint = PackageEntrypoint.parse (package, options);

yield ensure_loaded (cancellable);

var system_server_agent = host_session.system_server_agent;
```

解析包名和入口点

#### 19. spawn in progress

源码：[`frida-core/src/linux/linux-host-session.vala#L611-L616`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L611-L616) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:607-624" {5-10}
var entrypoint = PackageEntrypoint.parse (package, options);

yield ensure_loaded (cancellable);

var system_server_agent = host_session.system_server_agent;

var process_name = yield system_server_agent.get_process_name (package, entrypoint.uid, cancellable);

if (spawn_requests.has_key (process_name))
  throw new Error.INVALID_OPERATION ("Spawn already in progress for the specified package name");

var request = new Promise<uint> ();
spawn_requests[process_name] = request;

uint pid = 0;
try {
  yield system_server_agent.stop_package (package, entrypoint.uid, cancellable);
  yield system_server_agent.start_package (package, entrypoint, cancellable);
```

获取进程名，如果 spawn_requests 存在 process_name 则返回正在 spawn 当前包

#### 20. start package

源码：[`frida-core/src/linux/linux-host-session.vala#L623-L624`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L623-L624) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:619-634" {5-6}
spawn_requests[process_name] = request;

uint pid = 0;
try {
  yield system_server_agent.stop_package (package, entrypoint.uid, cancellable);
  yield system_server_agent.start_package (package, entrypoint, cancellable);

  var timeout = new TimeoutSource.seconds (20);
  timeout.set_callback (() => {
    request.reject (new Error.TIMED_OUT ("Unexpectedly timed out while waiting for app to launch"));
    return false;
  });
  timeout.attach (MainContext.get_thread_default ());
  try {
    pid = yield request.future.wait_async (cancellable);
  } finally {
```

尝试停止已运行的应用进程并从头开始启动应用

#### 21. startActivity

源码：[`frida-core/src/linux/linux-host-session.vala#L985`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L985) · `start_package()`

```vala title="frida-core/src/linux/linux-host-session.vala:977-995" {9}
public async void start_package (string package, PackageEntrypoint entrypoint, Cancellable? cancellable)
    throws Error, IOError {
  var package_node = new Json.Node.alloc ().init_string (package);
  var uid_node = new Json.Node.alloc ().init_int (entrypoint.uid);

  if (entrypoint is DefaultActivityEntrypoint) {
    var activity_node = new Json.Node.alloc ().init_null ();

    yield call ("startActivity", new Json.Node[] { package_node, activity_node, uid_node }, cancellable);
  } else if (entrypoint is ActivityEntrypoint) {
    var e = entrypoint as ActivityEntrypoint;

    var activity_node = new Json.Node.alloc ().init_string (e.activity);

    yield call ("startActivity", new Json.Node[] { package_node, activity_node, uid_node }, cancellable);
  } else if (entrypoint is BroadcastReceiverEntrypoint) {
    var e = entrypoint as BroadcastReceiverEntrypoint;

    var receiver_node = new Json.Node.alloc ().init_string (e.receiver);
```

#### 22. agent startActivity

源码：[`frida-core/src/linux/agent/system-server.js#L181`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/agent/system-server.js#L181) · `init()`

```js title="frida-core/src/linux/agent/system-server.js:174-191" {8}
    if (Object.keys(parameters).length !== 0) {
      result[pid] = parameters;
    }
  }

  return result;
},
startActivity(pkgName, activity, uid) {
  checkUidOptionSupported(uid);

  return performOnJavaVM(() => {
    let user, ctx, pm;
    if (uid !== 0) {
      user = UserHandle.of(uid);
      ctx = context.createPackageContextAsUser(pkgName, 0, user);
      pm = ctx.getPackageManager();
    } else {
      user = null;
```

#### 23. backend helper spawn

源码：[`frida-core/src/linux/linux-host-session.vala#L370`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L370) · `spawn()`

```vala title="frida-core/src/linux/linux-host-session.vala:363-379" {8}
    public override async uint spawn (string program, HostSpawnOptions options, Cancellable? cancellable)
        throws Error, IOError {
#if ANDROID
      if (!program.has_prefix ("/"))
        return yield robo_launcher.spawn (program, options, cancellable);
#endif

      return yield helper.spawn (program, options, cancellable);
    }

    protected override bool try_handle_child (HostChildInfo info) {
#if ANDROID
      return robo_launcher.try_handle_child (info);
#else
      return false;
#endif
    }
```

#### 24. Posix.fork

源码：[`frida-core/src/linux/frida-helper-backend.vala#L64`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L64) · `spawn()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:57-69" {8}
  old_cwd = Environment.get_current_dir ();
  if (Environment.set_current_dir (options.cwd) != 0)
    throw new Error.INVALID_ARGUMENT ("Unable to change directory to '%s'", options.cwd);
}

Posix.pid_t pid;
try {
  pid = Posix.fork ();
  if (pid == -1)
    throw new Error.NOT_SUPPORTED ("Unable to fork(): %s", strerror (errno));

  if (pid == 0) {
    Posix.setsid ();
```

将当前进程复制生成一个新的进程

#### 25. TRACEME

源码：[`frida-core/src/linux/frida-helper-backend.vala#L68-L87`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L68-L87) · `spawn()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:64-91" {5-24}
  pid = Posix.fork ();
  if (pid == -1)
    throw new Error.NOT_SUPPORTED ("Unable to fork(): %s", strerror (errno));

  if (pid == 0) {
    Posix.setsid ();

    if (options.stdio == PIPE) {
      Posix.dup2 (stdin_read.handle, 0);
      Posix.dup2 (stdout_write.handle, 1);
      Posix.dup2 (stderr_write.handle, 2);
    }

    if (_ptrace (TRACEME) == -1) {
      stderr.printf ("Unexpected error while spawning process (ptrace failed: %s)\n", Posix.strerror (errno));
      Posix._exit (1);
    }
    Posix.raise (Posix.Signal.STOP);

    if (execve (path, argv, envp) == -1) {
      stderr.printf ("Unexpected error while spawning process (execve failed: %s)\n", Posix.strerror (errno));
      Posix._exit (2);
    }
  }
} finally {
  if (old_cwd != null)
    Environment.set_current_dir (old_cwd);
}
```

如果新生成的子进程pid等于0，表示这是子进程，那么程序会设置一个新的会话setsid，然后将上面创建的 stdin、stdout 和 stderr 复制到子进程，并设置子进程为被追踪的状态 ptrace (TRACEME)。

然后，发出一个 STOP 信号让进程暂停，接着尝试使用 execve 替换当前运行的程序。

#### 26. CONT

源码：[`frida-core/src/linux/frida-helper-backend.vala#L95-L98`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L95-L98) · `spawn()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:93-106" {3-6}
bool ready = false;
try {
  yield ChildProcess.wait_for_early_signal (pid, STOP, cancellable);
  ptrace (CONT, pid);
  yield ChildProcess.wait_for_early_signal (pid, TRAP, cancellable);
  ready = true;
} finally {
  if (!ready)
    Posix.kill (pid, Posix.Signal.KILL);
}

var p = new SpawnedProcess (pid, pipes);
p.terminated.connect (on_spawned_process_terminated);
p.output.connect (on_spawned_process_output);
```

控制流会回到父进程中，然后等待子进程产生的STOP信号，然后再发出一个CONT信号让子进程继续运行，然后再等待一个TRAP信号。

因为ptrace系统调用（特别是PTRACE_TRACEME选项）的作用，在PTRACE_TRACEME模式下的任何新的exec调用都会在第一条指令执行前导致子进程产生SIGTRAP信号以暂停。

在父进程侧，它会通过ChildProcess.wait_for_early_signal(pid, TRAP, cancellable)来等待子进程的SIGTRAP信号，这样就能确保在execve加载新程序并准备运行第一条指令前获取到完整控制权，从而允许父进程在子进程开始执行任何新代码前，进行进一步的操作，例如设置断点，修改内存地址等。

#### 27. add to spawned_processes

源码：[`frida-core/src/linux/frida-helper-backend.vala#L107`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L107) · `spawn()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:104-117" {4}
  var p = new SpawnedProcess (pid, pipes);
  p.terminated.connect (on_spawned_process_terminated);
  p.output.connect (on_spawned_process_output);
  spawned_processes[pid] = p;

  return pid;
}

private void on_spawned_process_terminated (SpawnedProcess process) {
  spawned_processes.unset (process.pid);
}

private void on_spawned_process_output (SpawnedProcess process, int fd, uint8[] data) {
  output (process.pid, fd, data);
```

#### 28. gadget spawn

源码：[`frida-core/lib/gadget/gadget.vala#L1883`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1883) · `spawn()`

```vala title="frida-core/lib/gadget/gadget.vala:1883-1893" {1}
public async uint spawn (string program, HostSpawnOptions options, Cancellable? cancellable) throws Error, IOError {
  if (program != this_app.identifier)
    throw new Error.NOT_SUPPORTED ("Unable to spawn other apps when embedded");

  resume_on_attach = false;

  return this_process.pid;
}

public async void input (uint pid, uint8[] data, Cancellable? cancellable) throws Error, IOError {
  throw new Error.NOT_SUPPORTED ("Not possible when embedded");
```

对于 gadget 已经在进程中，那直接返回进程 id

### Attach 与 ptrace 注入（PTRACE_SEIZE / launch_loader）

#### 29. control_service.attach

源码：[`frida-core/src/control-service.vala#L705`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/control-service.vala#L705) · `attach()`

```vala title="frida-core/src/control-service.vala:703-715" {3}
public async AgentSessionId attach (uint pid, HashTable<string, Variant> options,
    Cancellable? cancellable) throws GLib.Error {
  return yield parent.attach (pid, options, this, cancellable);
}

public async void reattach (AgentSessionId id, Cancellable? cancellable) throws Error, IOError {
  yield parent.reattach (id, this, cancellable);
}

public async InjectorPayloadId inject_library_file (uint pid, string path, string entrypoint, string data,
    Cancellable? cancellable) throws GLib.Error {
  return yield parent.host_session.inject_library_file (pid, path, entrypoint, data, cancellable);
}
```

#### 30. perform_attach_to

源码：[`frida-core/src/linux/linux-host-session.vala#L426`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L426) · `perform_attach_to()`

```vala title="frida-core/src/linux/linux-host-session.vala:426-434" {1}
    protected override async Future<IOStream> perform_attach_to (uint pid, HashTable<string, Variant> options,
        Cancellable? cancellable, out Object? transport) throws Error, IOError {
      uint id;
      string entrypoint = "frida_agent_main";
      string parameters = make_agent_parameters (pid, "", options);
      AgentFeatures features = CONTROL_CHANNEL;
      var linjector = (Linjector) injector;
#if HAVE_EMBEDDED_ASSETS
      id = yield linjector.inject_library_resource (pid, agent, entrypoint, parameters, features, cancellable);
```

attach 最终会由该函数实现

#### 31. linject.inject

源码：[`frida-core/src/linux/linux-host-session.vala#L434`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linux-host-session.vala#L434) · `perform_attach_to()`

```vala title="frida-core/src/linux/linux-host-session.vala:430-443" {5}
      string parameters = make_agent_parameters (pid, "", options);
      AgentFeatures features = CONTROL_CHANNEL;
      var linjector = (Linjector) injector;
#if HAVE_EMBEDDED_ASSETS
      id = yield linjector.inject_library_resource (pid, agent, entrypoint, parameters, features, cancellable);
#else
      id = yield linjector.inject_library_file_with_template (pid, PathTemplate (Config.FRIDA_AGENT_PATH), entrypoint,
        parameters, features, cancellable);
#endif
      injectee_by_pid[pid] = id;

      var stream_request = new Promise<IOStream> ();
      IOStream stream = yield linjector.request_control_channel (id, cancellable);
      stream_request.resolve (stream);
```

#### 32. inject_library_fd

源码：[`frida-core/src/linux/linjector.vala#L93`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linjector.vala#L93) · `inject_library_resource()`

```vala title="frida-core/src/linux/linjector.vala:83-103" {11}
public async uint inject_library_resource (uint pid, AgentDescriptor agent, string entrypoint, string data,
    AgentFeatures features, Cancellable? cancellable) throws Error, IOError {
  if (MemoryFileDescriptor.is_supported ()) {
    unowned string arch_name = arch_name_from_pid (pid);
    string name = agent.name_template.expand (arch_name);
    AgentResource? resource = agent.resources.first_match (r => r.name == name);
    if (resource == null) {
      throw new Error.NOT_SUPPORTED ("Unable to handle %s-bit processes due to build configuration",
        arch_name);
    }
    return yield inject_library_fd (pid, resource.get_memfd (), entrypoint, data, features, cancellable);
  }

  ensure_tempdir_prepared ();
  return yield inject_library_file_with_template (pid, agent.get_path_template (), entrypoint, data, features,
    cancellable);
}

public async uint inject_library_fd (uint pid, UnixInputStream library_so, string entrypoint, string data,
    AgentFeatures features, Cancellable? cancellable) throws Error, IOError {
  uint id = next_injectee_id++;
```

#### 33. backend helper inject_library

源码：[`frida-core/src/linux/linjector.vala#L104`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/linjector.vala#L104) · `inject_library_fd()`

```vala title="frida-core/src/linux/linjector.vala:101-113" {4}
public async uint inject_library_fd (uint pid, UnixInputStream library_so, string entrypoint, string data,
    AgentFeatures features, Cancellable? cancellable) throws Error, IOError {
  uint id = next_injectee_id++;
  yield helper.inject_library (pid, library_so, entrypoint, data, features, id, cancellable);

  pid_by_id[id] = pid;

  return id;
}

public async IOStream request_control_channel (uint id, Cancellable? cancellable) throws Error, IOError {
  return yield helper.request_control_channel (id, cancellable);
}
```

#### 34. session open

源码：[`frida-core/src/linux/frida-helper-backend.vala#L327`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L327) · `run()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:323-337" {5}
  public async RemoteAgent run (uint pid, Cancellable? cancellable) throws Error, IOError {
    PausedSyscallSession? pss = backend.paused_syscalls[pid];
    if (pss != null)
      yield pss.interrupt (cancellable);
    var session = yield InjectSession.open (pid, cancellable);
    RemoteAgent agent = yield session.inject (spec, cancellable);
    session.close ();
    return agent;
  }
}

public async IOStream request_control_channel (uint id, Cancellable? cancellable) throws Error, IOError {
  RemoteAgent agent = agents[id];
  if (agent == null)
    throw new Error.INVALID_ARGUMENT ("Invalid ID");
```

#### 35. session init async

源码：[`frida-core/src/linux/frida-helper-backend.vala#L890`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L890) · `open()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:886-900" {5}
public static async InjectSession open (uint pid, Cancellable? cancellable) throws Error, IOError {
  var session = new InjectSession (pid);

  try {
    yield session.init_async (Priority.DEFAULT, cancellable);
  } catch (GLib.Error e) {
    throw_api_error (e);
  }

  return session;
}

public async RemoteAgent inject (InjectSpec spec, Cancellable? cancellable) throws Error, IOError {
  string fallback_address = make_fallback_address ();
  LoaderLayout loader_layout = compute_loader_layout (spec, fallback_address);
```

#### 36. PTRACE_SEIZE

源码：[`frida-core/src/linux/frida-helper-backend.vala#L1841`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L1841) · `init_async()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:1834-1851" {8}
private async bool init_async (int io_priority, Cancellable? cancellable) throws Error, IOError {
  PtraceOptions options = PtraceOptions.TRACESYSGOOD | PtraceOptions.TRACEEXEC;

  PtraceRequest req;
  long res;
  if (seize_supported) {
    req = SEIZE;
    res = _ptrace (req, tid, null, (void *) options);
  } else {
    req = ATTACH;
    res = _ptrace (req, tid);
  }
  int errsv = errno;

  switch (on_init) {
    case INTERRUPT: {
      bool maybe_already_attached = res == -1 && errsv == Posix.EPERM;
      if (maybe_already_attached) {
```

#### 37. get regs

源码：[`frida-core/src/linux/frida-helper-backend.vala#L1869`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L1869) · `init_async()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:1862-1878" {8}
      ptrace (INTERRUPT, tid);
      yield wait_for_signal (TRAP, cancellable);
    } else {
      yield wait_for_signal (STOP, cancellable);
      ptrace (SETOPTIONS, tid, null, (void *) options);
    }

    get_regs (&saved_regs);
  }

  break;
}
case CONTINUE:
  if (res == -1)
    throw_ptrace_error (req, pid, errsv);

  attach_state = ATTACHED;
```

#### 38. session inject

源码：[`frida-core/src/linux/frida-helper-backend.vala#L328`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L328) · `run()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:323-337" {6}
  public async RemoteAgent run (uint pid, Cancellable? cancellable) throws Error, IOError {
    PausedSyscallSession? pss = backend.paused_syscalls[pid];
    if (pss != null)
      yield pss.interrupt (cancellable);
    var session = yield InjectSession.open (pid, cancellable);
    RemoteAgent agent = yield session.inject (spec, cancellable);
    session.close ();
    return agent;
  }
}

public async IOStream request_control_channel (uint id, Cancellable? cancellable) throws Error, IOError {
  RemoteAgent agent = agents[id];
  if (agent == null)
    throw new Error.INVALID_ARGUMENT ("Invalid ID");
```

#### 39. InjectSession inject

源码：[`frida-core/src/linux/frida-helper-backend.vala#L898`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L898) · `inject()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:898-908" {1}
public async RemoteAgent inject (InjectSpec spec, Cancellable? cancellable) throws Error, IOError {
  string fallback_address = make_fallback_address ();
  LoaderLayout loader_layout = compute_loader_layout (spec, fallback_address);

  BootstrapResult bootstrap_result = yield bootstrap (loader_layout.size, cancellable);
  var loader_base = (uint64) bootstrap_result.context.loader_base;

  try {
    unowned uint8[] loader_code = Frida.Data.HelperBackend.get_loader_bin_blob ().data;
    write_memory (loader_base, loader_code);
    maybe_fixup_helper_code (loader_base, loader_code);
```

Frida在目标进程中分配内存，并将加载器（loader）和agent代码写入这块内存。同时，也会写入一些重要的信息，如libc的地址和agent代码的入口点等。

#### 40. launch_loader

源码：[`frida-core/src/linux/frida-helper-backend.vala#L922`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/src/linux/frida-helper-backend.vala#L922) · `inject()`

```vala title="frida-core/src/linux/frida-helper-backend.vala:915-932" {8}
  loader_ctx.libc = (HelperLibcApi *) (loader_base + loader_layout.libc_api_offset);
  write_memory (loader_base + loader_layout.ctx_offset, (uint8[]) &loader_ctx);
  write_memory (loader_base + loader_layout.libc_api_offset, (uint8[]) &bootstrap_result.libc);
  write_memory (loader_base + loader_layout.agent_entrypoint_offset, spec.entrypoint.data);
  write_memory (loader_base + loader_layout.agent_data_offset, spec.data.data);
  write_memory (loader_base + loader_layout.fallback_address_offset, fallback_address.data);

  return yield launch_loader (FROM_SCRATCH, spec, bootstrap_result, null, fallback_address, loader_layout,
    cancellable);
} catch (GLib.Error error) {
  try {
    yield deallocate_memory ((uint64) bootstrap_result.libc.munmap, loader_base, loader_layout.size,
      null);
  } catch (GLib.Error e) {
  }

  if (error is IOError)
    throw (IOError) error;
```

#### 41. gadget attach

源码：[`frida-core/lib/gadget/gadget.vala#L1915`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1915) · `attach()`

```vala title="frida-core/lib/gadget/gadget.vala:1908-1925" {8}
public async AgentSessionId attach (uint pid, HashTable<string, Variant> options,
    Cancellable? cancellable) throws Error, IOError {
  validate_pid (pid);

  if (resume_on_attach)
    Frida.Gadget.resume ();

  return yield parent.attach (options, this, cancellable);
}

public async void reattach (AgentSessionId id, Cancellable? cancellable) throws Error, IOError {
  yield parent.reattach (id, this, cancellable);
}

public async InjectorPayloadId inject_library_file (uint pid, string path, string entrypoint, string data,
    Cancellable? cancellable) throws Error, IOError {
  throw new Error.NOT_SUPPORTED ("Unable to inject libraries when embedded");
}
```

## frida_gadget：配置解析与脚本模式启动

> 函数路径：`load` → `perform_start` → `on_start` → `start` → `load` → `call_init` → `perform_start`

### 加载配置、初始化 Controller 与拦截点

#### 1. load

源码：[`frida-core/lib/gadget/gadget.vala#L460`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L460) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:460-469" {1}
public void load (Gum.MemoryRange? mapped_range, string? config_data, int * result) {
  if (loaded)
    return;
  loaded = true;

  Environment.init ();

  Gee.Promise<int>? request = null;
  if (result != null)
    request = new Gee.Promise<int> ();
```

#### 2. load/parse config

源码：[`frida-core/lib/gadget/gadget.vala#L476`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L476) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:469-484" {8}
  request = new Gee.Promise<int> ();

location = detect_location (mapped_range);

try {
  config = (config_data != null)
    ? parse_config (config_data)
    : load_config (location);
} catch (Error e) {
  log_warning (e.message);
  return;
}

Gum.Process.set_code_signing_policy (config.code_signing);

Gum.Cloak.add_range (location.range);
```

#### 3. obtain interceptor

源码：[`frida-core/lib/gadget/gadget.vala#L488`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L488) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:484-492" {5}
Gum.Cloak.add_range (location.range);

interceptor = Gum.Interceptor.obtain ();
interceptor.begin_transaction ();
exceptor = Gum.Exceptor.obtain ();

try {
  var interaction = config.interaction;
  if (interaction is ScriptInteraction) {
```

#### 4. Controller

源码：[`frida-core/lib/gadget/gadget.vala#L491-L502`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L491-L502) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:488-510" {4-15}
exceptor = Gum.Exceptor.obtain ();

try {
  var interaction = config.interaction;
  if (interaction is ScriptInteraction) {
    controller = new ScriptRunner (config, location);
  } else if (interaction is ScriptDirectoryInteraction) {
    controller = new ScriptDirectoryRunner (config, location);
  } else if (interaction is ListenInteraction) {
    controller = new ControlServer (config, location);
  } else if (interaction is ConnectInteraction) {
    controller = new ClusterClient (config, location);
  } else {
    throw new Error.NOT_SUPPORTED ("Invalid interaction specified");
  }
} catch (Error e) {
  resume ();

  if (request != null) {
    request.set_exception (e);
  } else {
    log_warning ("Failed to start: " + e.message);
  }
```

frida 启动方式

#### 5. interceptor end transaction

源码：[`frida-core/lib/gadget/gadget.vala#L513`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L513) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:509-521" {5}
    log_warning ("Failed to start: " + e.message);
  }
}

interceptor.end_transaction ();

if (controller == null)
  return;

wait_for_resume_needed = true;

var listen_interaction = config.interaction as ListenInteraction;
if (listen_interaction != null && listen_interaction.on_load == ListenInteraction.LoadBehavior.RESUME) {
```

拦截器会在 end_transaction 中开启

#### 6. wait_for_resume

源码：[`frida-core/lib/gadget/gadget.vala#L520-L523`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L520-L523) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:516-529" {5-8}
  return;

wait_for_resume_needed = true;

var listen_interaction = config.interaction as ListenInteraction;
if (listen_interaction != null && listen_interaction.on_load == ListenInteraction.LoadBehavior.RESUME) {
  wait_for_resume_needed = false;
}

if (!wait_for_resume_needed)
  resume ();

if (wait_for_resume_needed && Environment.can_block_at_load_time ()) {
  var scheduler = Gum.ScriptBackend.get_scheduler ();
```

### 启动脚本引擎、加载脚本与 RPC 初始化

#### 7. start

源码：[`frida-core/lib/gadget/gadget.vala#L528-L551`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L528-L551) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:525-551" {4-27}
if (!wait_for_resume_needed)
  resume ();

if (wait_for_resume_needed && Environment.can_block_at_load_time ()) {
  var scheduler = Gum.ScriptBackend.get_scheduler ();

  scheduler.disable_background_thread ();

  wait_for_resume_context = scheduler.get_js_context ();

  var ignore_scope = new ThreadIgnoreScope (APPLICATION_THREAD);

  start (request);

  var loop = new MainLoop (wait_for_resume_context, true);
  wait_for_resume_loop = loop;

  wait_for_resume_context.push_thread_default ();
  loop.run ();
  wait_for_resume_context.pop_thread_default ();

  scheduler.enable_background_thread ();

  ignore_scope = null;
} else {
  start (request);
}
```

完成初始化并加载脚本进入 main_loop

#### 8. controller.start

源码：[`frida-core/lib/gadget/gadget.vala#L649`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L649) · `perform_start()`

```vala title="frida-core/lib/gadget/gadget.vala:645-659" {5}
private async void perform_start (Gee.Promise<int>? request) {
  worker_ignore_scope = new ThreadIgnoreScope (FRIDA_THREAD);

  try {
    yield controller.start ();

    var server = controller as ControlServer;
    if (server != null) {
      var listen_address = server.listen_address;
      var inet_address = listen_address as InetSocketAddress;
      if (inet_address != null) {
        uint16 listen_port = inet_address.get_port ();
        Environment.set_thread_name ("frida-gadget-tcp-%u".printf (listen_port));
        if (request != null) {
          request.set_value (listen_port);
```

以 ScriptRunner Controller 为例

#### 9. on_start

源码：[`frida-core/lib/gadget/gadget.vala#L1009`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1009) · `on_start()`

```vala title="frida-core/lib/gadget/gadget.vala:1009-1012" {1}
protected override async void on_start () throws Error, IOError {
  yield script.start ();

  Frida.Gadget.resume ();
```

#### 10. script.start

源码：[`frida-core/lib/gadget/gadget.vala#L1010`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1010) · `on_start()`

```vala title="frida-core/lib/gadget/gadget.vala:1009-1020" {2}
protected override async void on_start () throws Error, IOError {
  yield script.start ();

  Frida.Gadget.resume ();
}

protected override async void on_terminate (TerminationReason reason) {
  yield script.prepare_for_termination (reason);
}

protected override async void on_stop () {
  yield script.stop ();
```

#### 11. script load

源码：[`frida-core/lib/gadget/gadget.vala#L1310`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1310) · `start()`

```vala title="frida-core/lib/gadget/gadget.vala:1303-1320" {8}
    } catch (GLib.Error e) {
      log_warning ("Failed to watch %s: %s".printf (path, e.message));
    }

    yield try_reload ();
  } else {
    try {
      yield load ();
    } catch (Error e) {
      engine.message_from_script.disconnect (on_message);
      throw e;
    }
  }
}

public async void prepare_for_termination (TerminationReason reason) {
  yield engine.prepare_for_termination (reason);
}
```

#### 12. script content/path

源码：[`frida-core/lib/gadget/gadget.vala#L1352-L1362`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1352-L1362) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:1348-1367" {5-15}
private async void load () throws Error {
  load_in_progress = true;

  try {
    var path = this.path;

    uint8[] contents;
    try {
      FileUtils.get_data (path, out contents);
    } catch (FileError e) {
      throw new Error.INVALID_ARGUMENT ("%s", e.message);
    }

    var options = new ScriptOptions ();
    options.name = Path.get_basename (path).split (".", 2)[0];

    ScriptEngine.ScriptInstance instance;
    if (contents.length > 0 && contents[0] == QUICKJS_BYTECODE_MAGIC) {
      instance = yield engine.create_script (null, new Bytes (contents), options);
    } else {
```

读取脚本的内容和路径

#### 13. create_script

源码：[`frida-core/lib/gadget/gadget.vala#L1366`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1366) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:1362-1373" {5}
options.name = Path.get_basename (path).split (".", 2)[0];

ScriptEngine.ScriptInstance instance;
if (contents.length > 0 && contents[0] == QUICKJS_BYTECODE_MAGIC) {
  instance = yield engine.create_script (null, new Bytes (contents), options);
} else {
  instance = yield engine.create_script ((string) contents, null, options);
}

if (id.handle != 0)
  yield engine.destroy_script (id);
id = instance.script_id;
```

通过 vala 调用 gum_script_backend_create

#### 14. load_script

源码：[`frida-core/lib/gadget/gadget.vala#L1375`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1375) · `load()`

```vala title="frida-core/lib/gadget/gadget.vala:1371-1383" {5}
    if (id.handle != 0)
      yield engine.destroy_script (id);
    id = instance.script_id;

    yield engine.load_script (id);
    yield call_init ();
  } finally {
    load_in_progress = false;
  }
}

private async void call_init () {
  var stage = new Json.Node.alloc ().init_string ((peek_state () == State.CREATED) ? "early" : "late");
```

通过 vala 调用 gum_script_backend_load_script，加载脚本到进程中，具体参考：[`v8_test_interceptor #25`](/posts/2024/frida-gumjs-v8/#25-script-load-sync)

#### 15. rpc call init

源码：[`frida-core/lib/gadget/gadget.vala#L1386`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L1386) · `call_init()`

```vala title="frida-core/lib/gadget/gadget.vala:1382-1396" {5}
private async void call_init () {
  var stage = new Json.Node.alloc ().init_string ((peek_state () == State.CREATED) ? "early" : "late");

  try {
    yield rpc_client.call ("init", new Json.Node[] { stage, parameters }, null);
  } catch (GLib.Error e) {
  }
}

private void on_file_changed (File file, File? other_file, FileMonitorEvent event_type) {
  if (event_type == FileMonitorEvent.CHANGES_DONE_HINT)
    return;

  var source = new TimeoutSource (50);
  source.set_callback (() => {
```

rpc 调用名为"init"的远程函数，并传递参数

#### 16. as server

源码：[`frida-core/lib/gadget/gadget.vala#L651`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/gadget/gadget.vala#L651) · `perform_start()`

```vala title="frida-core/lib/gadget/gadget.vala:645-663" {7}
private async void perform_start (Gee.Promise<int>? request) {
  worker_ignore_scope = new ThreadIgnoreScope (FRIDA_THREAD);

  try {
    yield controller.start ();

    var server = controller as ControlServer;
    if (server != null) {
      var listen_address = server.listen_address;
      var inet_address = listen_address as InetSocketAddress;
      if (inet_address != null) {
        uint16 listen_port = inet_address.get_port ();
        Environment.set_thread_name ("frida-gadget-tcp-%u".printf (listen_port));
        if (request != null) {
          request.set_value (listen_port);
        } else {
          log_info ("Listening on %s TCP port %u".printf (
            inet_address.get_address ().to_string (),
            listen_port));
```

如果是服务端，那设置线程名和监听方式

## frida_agent：Agent 注入入口简记

> 函数路径：`main` → `create_and_run` → `run` → `start`

### Runner 启动与 Interceptor/ScriptBackend 初始化

#### 1. create and run

源码：[`frida-core/lib/agent/agent.vala#L4`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/agent/agent.vala#L4) · `main()`

```vala title="frida-core/lib/agent/agent.vala:2-14" {3}
public void main (string agent_parameters, ref Frida.UnloadPolicy unload_policy, void * injector_state) {
  if (Runner.shared_instance == null)
    Runner.create_and_run (agent_parameters, ref unload_policy, injector_state);
  else
    Runner.resume_after_transition (ref unload_policy, injector_state);
}

private enum StopReason {
  UNLOAD,
  PROCESS_TRANSITION
}

private class Runner : Object, ProcessInvader, AgentSessionProvider, ExitHandler, ForkHandler, SpawnHandler {
```

#### 2. Runner

源码：[`frida-core/lib/agent/agent.vala#L162`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/agent/agent.vala#L162) · `create_and_run()`

```vala title="frida-core/lib/agent/agent.vala:155-172" {8}
#endif

        var ignore_scope = new ThreadIgnoreScope (FRIDA_THREAD);

        shared_instance = new Runner (agent_parameters, cached_agent_path, cached_agent_range);

        try {
          shared_instance.run ((owned) fdt_padder);
        } catch (Error e) {
          GLib.info ("Unable to start agent: %s", e.message);
        }

        if (shared_instance.stop_reason == PROCESS_TRANSITION) {
#if LINUX || FREEBSD
          if (injector_state != null)
            Gum.Cloak.remove_file_descriptor (injector_state.fifo_fd);
#endif
          unload_policy = DEFERRED;
```

#### 3. start

源码：[`frida-core/lib/agent/agent.vala#L270`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/agent/agent.vala#L270) · `run()`

```vala title="frida-core/lib/agent/agent.vala:267-280" {4}
private void run (owned FileDescriptorTablePadder padder) throws Error {
  main_context.push_thread_default ();

  start.begin ((owned) padder);

  main_loop.run ();

  main_context.pop_thread_default ();

  if (start_error != null)
    throw start_error;
}

private async void start (owned FileDescriptorTablePadder padder) {
```

#### 4. Interceptor

源码：[`frida-core/lib/agent/agent.vala#L306`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/agent/agent.vala#L306) · `start()`

```vala title="frida-core/lib/agent/agent.vala:299-316" {8}
    enable_thread_suspend_monitor = false;
}

if (!enable_exceptor)
  Gum.Exceptor.disable ();

{
  var interceptor = Gum.Interceptor.obtain ();
  interceptor.begin_transaction ();

  if (enable_exit_monitor)
    exit_monitor = new ExitMonitor (this, main_context);

  if (enable_thread_suspend_monitor)
    thread_suspend_monitor = new ThreadSuspendMonitor (this);

  this.interceptor = interceptor;
  this.exceptor = Gum.Exceptor.obtain ();
```

#### 5. ScriptBackend

源码：[`frida-core/lib/agent/agent.vala#L329`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/agent/agent.vala#L329) · `start()`

```vala title="frida-core/lib/agent/agent.vala:322-339" {8}
    yield setup_connection_with_transport_uri (transport_uri);
  } catch (Error e) {
    start_error = e;
    main_loop.quit ();
    return;
  }

  Gum.ScriptBackend.get_scheduler ().push_job_on_js_thread (Priority.DEFAULT, () => {
    schedule_idle (start.callback);
  });
  yield;

  padder = null;
}

private void keep_running_eternalized () {
  agent_gthread = new Thread<bool> ("frida-eternal-agent", () => {
    var ignore_scope = new ThreadIgnoreScope (FRIDA_THREAD);
```

## patch_selinux_policy：Android SELinux 策略热修补

### 加载 policydb、注入规则与写回策略

#### 1. load policy

源码：[`frida-core/lib/selinux/patch.c#L75`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/selinux/patch.c#L75) · `frida_selinux_patch_policy()`

```c title="frida-core/lib/selinux/patch.c:69-83" {7}
sepol_set_policydb (&db);
sepol_set_sidtab (&sidtab);

if (!g_file_test (system_policy, G_FILE_TEST_EXISTS))
  return;

if (!frida_load_policy (system_policy, &db, &db_data, &error))
{
  g_printerr ("Unable to load SELinux policy from the kernel: %s\n", error->message);
  g_error_free (error);
  return;
}

res = policydb_load_isids (&db, &sidtab);
g_assert (res == 0);
```

加载现在的 policy：`policy_file_init, policydb_init, policydb_read`

#### 2. insert to policydb

源码：[`frida-core/lib/selinux/patch.c#L85-L97`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/selinux/patch.c#L85-L97) · `frida_selinux_patch_policy()`

```c title="frida-core/lib/selinux/patch.c:82-103" {4-16}
res = policydb_load_isids (&db, &sidtab);
g_assert (res == 0);

if (frida_ensure_type (&db, "frida_file", 2, "file_type", "mlstrustedobject", &error) == NULL)
{
  g_printerr ("Unable to add SELinux type: %s\n", error->message);
  g_clear_error (&error);
  goto beach;
}

if (frida_ensure_type (&db, "frida_memfd", 2, "file_type", "mlstrustedobject", &error) == NULL)
{
  g_printerr ("Unable to add SELinux type: %s\n", error->message);
  g_clear_error (&error);
  goto beach;
}

for (rule_index = 0; rule_index != G_N_ELEMENTS (frida_selinux_rules); rule_index++)
{
  const FridaSELinuxRule * rule = &frida_selinux_rules[rule_index];
  const gchar * target = rule->target;
  const gchar * const * source_cursor;
```

hashtab_insert (db->p_types.table, name, type);

#### 3. ensure rule

源码：[`frida-core/lib/selinux/patch.c#L137`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/selinux/patch.c#L137) · `frida_selinux_patch_policy()`

```c title="frida-core/lib/selinux/patch.c:131-145" {7}
      if (perm[0] == '?')
      {
        is_important = FALSE;
        perm++;
      }

      if (frida_ensure_rule (&db, source, target, rule->klass, perm, &error) == NULL)
      {
        if (!g_error_matches (error, FRIDA_SELINUX_ERROR, FRIDA_SELINUX_ERROR_PERMISSION_NOT_FOUND) || is_important)
          g_printerr ("Unable to add SELinux rule: %s\n", error->message);
        g_clear_error (&error);
      }
    }
  }
}
```

插入 frida_selinux_rules 中的每条规则

#### 4. save policy

源码：[`frida-core/lib/selinux/patch.c#L147`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/selinux/patch.c#L147) · `frida_selinux_patch_policy()`

```c title="frida-core/lib/selinux/patch.c:143-154" {5}
    }
  }
}

if (!frida_save_policy ("/sys/fs/selinux/load", &db, &error))
{
  gboolean success = FALSE, probably_in_emulator;

  probably_in_emulator = security_getenforce () == 1 && security_setenforce (0) == 0;
  if (probably_in_emulator)
  {
    g_clear_error (&error);
```

写入 /sys/fs/selinux.load 来应用规则

#### 5. save again

源码：[`frida-core/lib/selinux/patch.c#L151-L161`](https://github.com/frida/frida-core/blob/a5938525ee6c39dbed44f49592b1b2f9f59cbaca/lib/selinux/patch.c#L151-L161) · `frida_selinux_patch_policy()`

```c title="frida-core/lib/selinux/patch.c:147-171" {5-15}
  if (!frida_save_policy ("/sys/fs/selinux/load", &db, &error))
  {
    gboolean success = FALSE, probably_in_emulator;

    probably_in_emulator = security_getenforce () == 1 && security_setenforce (0) == 0;
    if (probably_in_emulator)
    {
      g_clear_error (&error);

      success = frida_ensure_permissive (&db, "shell", &error);
      if (success)
        success = frida_save_policy ("/sys/fs/selinux/load", &db, &error);

      security_setenforce (1);
    }

    if (!success)
    {
      g_printerr ("Unable to save SELinux policy to the kernel: %s\n", error->message);
      g_clear_error (&error);
    }
  }

beach:
  policydb_destroy (&db);
```

临时将 SELinux 设置为 permissive，重新保存，之后恢复 enforce
