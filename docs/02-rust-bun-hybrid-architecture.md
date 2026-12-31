# 02 · Rust 2024 + Bun 1.5 双核混合运行时架构

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：工作区拓扑、FFI 内存所有权与唤醒安全协议、CDP 管道分帧、`playweftd` 租约与进程组收割

## 1. 为什么采用“Bun 1.5 宿主 + Rust 2024 原生内核”？

| 维度 | 纯 JS/TS 单进程方案 | 纯 Rust + 嵌入式 JS（QuickJS / `deno_core`） | **Playweft 混合双核（Bun 1.5 + Rust 2024）** |
| --- | --- | --- | --- |
| `.spec.ts` 生态兼容 | 高 | QuickJS 缺 `node:*` 直接崩溃；嵌 V8 需重造模块解析器，产物体积 ~90 MB | **100% 原生兼容**（workspace 包、`node:fs/crypto`、`@axe-core/playwright`、TS 原生加载） |
| 模块与 Worker 隔离 | 单 realm 共享全局变量易串污 | 需自建多 Isolate 池 | **按需轻量 Bun `Worker` 线程隔离**（共享同一进程内 `libplayweft` 静态实例与单一浏览器池，单 Worker 仅 ~4 MB） |
| CDP 高频字节流处理 | JS 主线程解析数千帧 JSON，引发 GC 抖动 | Rust 多线程吸收，零 GC | **Rust `tokio` + 结构化信封预筛 + `simd-json`**，仅将订阅事件与操作终态通知 Bun |
| 宿主内存底盘 | ~45–90 MB | ~20–120 MB | **Bun 宿主 ~22 MB + Rust 核 ~10 MB ≈ 32 MB** |

---

## 2. 系统分层与仓库拓扑

```text
playweft/
├── Cargo.toml                  # Rust 2024 Workspace (rustc >= 1.97)
├── package.json                # Bun 1.5.0 Workspace 根配置
├── bunfig.toml                 # Bun 原生 fmt / lint / check / test 严格配置
├── THIRD_PARTY_NOTICES.md      # Apache-2.0 等复用代码的完整许可证、来源与修改声明
├── crates/
│   ├── playweft-protocol/      # 24 字节自然对齐 #[repr(C)] FFI 帧、四元组代际 ID 与错误码契约
│   ├── playweft-cdp/           # FD3/FD4 NUL 分帧器、转义感知信封路由、层级 Session 状态机
│   ├── playweft-engine/        # 硬限额 WarmContextPool、动作矩阵编排、多信号等待与事件序列流
│   ├── playweft-network/       # 声明式静态 route 短路、双轨 reqwest Cookie 罐、受控构建清单缓存
│   ├── playweft-scheduler/     # 层级 cgroup v2 / Mach 探针、完备四态 AIMD 与导航速率/并发双闸
│   ├── playweft-recorder/      # 绿路径零 I/O 环形黑匣子、脱敏限长 <2KB JSONL/YAML 失败帧生成
│   ├── playweft-server/        # 内置 2MB hyper SPA 静态服 + Teardown 后置确定性进程组收割器
│   ├── playweft-ffi/           # 导出 C-ABI cdylib (panic = "unwind" + catch_unwind 边界保护)
│   └── playweft-daemon/        # playweftd 独立守护进程 (panic = "abort", flock 单实例锁与租约管理)
├── packages/
│   ├── playweft/               # @nocoo/playweft 主包（optionalDependencies 绑定双平台原生包）
│   ├── playweft-darwin-arm64/  # @nocoo/playweft-darwin-arm64 (libplayweft.dylib + playweftd)
│   └── playweft-linux-x64-gnu/ # @nocoo/playweft-linux-x64-gnu (libplayweft.so + playweftd)
├── injected/                   # 页面隔离世界微内核 (<30KB IIFE，内嵌进 Rust 二进制)
├── skills/                     # 5 套官方 AI Skills：
│   ├── playweft-safari-edge-guard/
│   ├── playweft-author/
│   ├── playweft-prebuilt-wiring/
│   ├── playweft-validity/
│   └── playweft-migrate/
└── docs/                       # 中文编号架构设计文档集
```

### 2.1 原生交付、浏览器版本锁定与开源合规闭环

1. **统一平台包与零配置安装**：平台原生包名严格锁定为 `@nocoo/playweft-darwin-arm64` 与 `@nocoo/playweft-linux-x64-gnu`，写入主包 `@nocoo/playweft` 的 `optionalDependencies`（严禁用 `peerDependencies`，保证消费仓仅改 `package.json` 执行 `bun install` 即可自动装好对应平台二进制）。加载时执行 `pw_abi_handshake(EXPECTED_ABI_VERSION)`，OS/CPU/glibc 或版本失配立即报确定性安装指引。
2. **锁定 `chromium_headless_shell` 修订号与校验和**：每个 Playweft 版本在 `browsers.json` 中硬锁定经过完整契约回归测试的**单一 `chromium_headless_shell` build revision 与 SHA-256 校验和**（如 `1260`）。仅当本机/CI 的 `PLAYWRIGHT_BROWSERS_PATH` 中存在**完全匹配该 revision** 的二进制时才直接复用；版本不一致或缺失时由 `playweft install` 按锁定 URL 下载并校验 SHA-256，绝不盲用未知版本的缓存浏览器。
3. **MIT 与 Apache-2.0 合规声明**：主仓采用 MIT 协议；对任何裁剪复用的 Playwright（Apache-2.0）或 `axe-core`（MPL-2.0 原包调用或合规脚本）代码，在源码头部与发布包 `THIRD_PARTY_NOTICES.md` 中完整保留原始 Apache-2.0 License 文本、版权归属、上游 commit SHA 及修改摘要。

---

## 3. 内存安全、自然对齐且无死锁的 `bun:ffi` 异步跨界协议

针对 Bun 1.5 `bun:ffi` 的真实能力边界（`ptr(TypedArray)` 仅取裸地址不保活 JS 缓冲区、无 Node `ThreadsafeFunction` 导出、`JSCallback` 禁止跨 Tokio 工作线程随意调用），Playweft 制定以下**严格所有权与唤醒规约**。

### 3.1 零悬垂指针的同步拷贝边界与四元组所有权

1. **请求提交只借用至 C 函数返回前**：
   C 接口签名固定为 `fn pw_submit(handle: u64, buf_ptr: *const u8, buf_len: usize) -> i32`。
   - Rust 在 `pw_submit` **同步栈帧内**校验：`buf_ptr != null`、`buf_len >= 24`、`24usize.checked_add(hdr.payload_len as usize) == Some(buf_len)`、`payload_len <= 16 * 1024 * 1024`、协议魔数与 `opcode` 枚举合法；
   - 校验通过后，**在 `pw_submit` 返回前立即将 payload 复制进 Rust 自有的 `bytes::Bytes`（或从预分配 Arena 切片拷贝）**，随后才投递给 Tokio 任务。因此即便 Bun 在 `pw_submit` 返回后的下一纳秒立刻 GC、覆写或 `transfer` 原 `Uint8Array`，也**绝对不会产生悬垂指针或数据竞争**。
   - `simd-json` 原地可变解析仅在 Rust 自有的 `Vec<u8>` 副本上运行，且绝不跨越 `.await` 挂起点持有借用引用。
2. **24 字节自然对齐 `#[repr(C)]` 帧头（消除未对齐 UB）**：
   所有 `u16` 位于 2 字节倍数偏移，所有 `u32` 位于 4 字节倍数偏移，双端通过编译期 `static_assertions::const_assert_eq!(size_of::<Header>(), 24)` 与字节级 Golden Vectors 对齐：
   ```text
   RequestHeader (24 bytes, #[repr(C)], Little-Endian):
   offset 0:  magic_ver  (u16)  // 0x5057 ('PW') ^ proto_ver
   offset 2:  opcode     (u16)  // 主操作码
   offset 4:  req_id     (u32)  // 单连接内禁止与活跃请求冲突的唯一 ID
   offset 8:  slot_id    (u16)  // Context 槽位号
   offset 10: slot_gen   (u16)  // 槽位代际号（每次重租自增，防 ABA 串单）
   offset 12: subcode    (u16)  // 子操作码 / matcher 类型
   offset 14: flags      (u16)  // strict / negate / force / trial 位掩码
   offset 16: timeout_ms (u32)  // 0 表示继承默认预算
   offset 20: payload_len(u32)  // 紧随其后的 UTF-8/二进制 AST 字节长度

   CompletionOrEventHeader (24 bytes, #[repr(C)], Little-Endian):
   offset 0:  frame_kind (u16)  // 1=CommandResult, 2=SubscriptionEvent, 3=LargeBlobRef
   offset 2:  status     (u16)  // 0=OK, 1=AssertFail, 2=Timeout, 3=Cancelled, 4=TargetClosed, 5=InputErr, 6=InternalPanic
   offset 4:  req_id     (u32)  // 对应请求 ID 或订阅 sub_id
   offset 8:  slot_id    (u16)  // 产生该帧的槽位号
   offset 10: slot_gen   (u16)  // 产生该帧时的槽位代际（不匹配当前活跃租约则直接丢弃）
   offset 12: target_seq (u32)  // 单页单调递增事件序号（用于 waitFor* 严格时序过滤）
   offset 16: elapsed_us (u32)  // Rust 侧实测微秒耗时
   offset 20: data_len   (u32)  // 内联负载长度（<= 64 KiB），或 LargeBlob 的真实字节数
   ```
3. **完成端内存回收与超大负载旁路**：
   - Rust 持有有界完成队列；Bun 被唤醒后传入自有接收缓冲区调用 `pw_drain(handle, dst_ptr, dst_cap) -> isize`，Rust 按完整帧打包拷贝进 `dst_ptr` 并立即释放 Rust 队列节点。
   - 若单帧结果 `> 64 KiB`（如 `page.screenshot()` 或大型 `evaluate` 返回值），Rust 返回 `frame_kind = LargeBlobRef`（携带 `blob_id: u32` 与精确 `data_len`），Bun 按 `data_len` 分配精确大小 `Uint8Array` 后调 `pw_take_blob(handle, blob_id, dst_ptr, data_len)` 一次性拷走并在 Rust 侧即时 `remove` 释放（连接关闭时自动清扫未取走的残留 blob）。
   - `playweftd` 守护模式复用完全相同的 24 字节头 + 变长字节流跑在 Unix Domain Socket 上，绝不跨进程传递任何内存地址。

### 3.2 基于非阻塞 `socketpair` 的无丢失唤醒、背压与防死锁状态机

1. **跨线程唤醒通路（完全不依赖 `JSCallback` 跨线程调用）**：
   - `pw_open()` 初始化时在 Rust 侧创建一对非阻塞 `socketpair(AF_UNIX, SOCK_STREAM)`（均设 `O_NONBLOCK | FD_CLOEXEC`），把读端 `notify_read_fd` 交给 Bun，通过 Bun 原生事件循环监听可读事件。
   - **生命周期保活（ref / unref）**：只要 `pending_requests.size > 0 || active_blocking_waiters > 0`，Bun 保持该句柄 `ref()` 防止事件循环提前退出；归零时自动 `unref()`。
   - **无竞态通知协议（Dekker 顺序一致屏障）**：
     - Rust 入队完成帧后执行 `if !notified.swap(true, Ordering::AcqRel) { let _ = write(notify_write_fd, &[1u8]); }`（忽略 `WouldBlock`）；
     - Bun 收到可读事件后：先清空 pipe 字节，循环调用 `pw_drain` 直至返回 `0`；`pw_drain` 见队列为空时执行 `notified.store(false, Ordering::Release)`，紧接着**二次复查队列是否非空**——若复查发现并发新入队元素，当场重新置 `true` 并补写 1 字节通知，**从数学上杜绝“漏唤醒（Lost Wakeup）”**。
2. **双通道背压与动态回调防死锁**：
   - 请求分设**普通数据通道**（有界容量 4096，满时 `pw_submit` 立即同步返回 `ERR_BACKPRESSURE`，由 Bun 侧异步排队待下次 `drain` 后重投，**严禁在 JS 线程阻塞等待**）与**高优控制通道**（专供 `OP_CANCEL`、`OP_ROUTE_DECISION`、`OP_CLOSE`，独立无阻塞保底容量，确保取消与动态路由回包永远不会因数据队列满而死锁！）。
   - 动态 `page.route` 回调作为 `frame_kind = SubscriptionEvent` 经由同一个 `pw_drain` 异步推给 Bun，Bun 执行完用户回调后通过高优控制通道异步发回 `OP_ROUTE_DECISION`——双端全异步非阻塞，彻底消除同步重入死锁。
3. **唯一终态与 Panic 隔离**：
   - 嵌入式 `playweft-ffi` 强制以 **`panic = "unwind"`** 编译，所有 `extern "C"` 入口外包 `std::panic::catch_unwind`；一旦内部发生意外 panic，捕获并向所有在途请求推送 `status = InternalPanic` 错误帧后优雅熔断当前实例，**绝不调用 `abort()` 炸毁宿主进程**。
   - 每个已受理 `req_id` 在 Rust 侧由 `AtomicBool` / 单次移除表保护，绑定 Rust 单调时钟 `tokio::time::Instant` 绝对截止期；无论正常返回、断言超时、主动取消还是管道 EOF，**保证且仅触发一次终态结算**，并将结构化错误码还原为带原始 JS 调用栈的 `PlayweftError` / `AssertionError`。

---

## 4. `--remote-debugging-pipe` 完整分帧与转义感知信封路由

1. **FD3 / FD4 字节流封帧器**：
   - 启动 `chromium_headless_shell --remote-debugging-pipe` 时精确映射 `FD 3`（Rust 单写者任务 → Chrome，处理 partial write 循环写满）与 `FD 4`（Chrome → Rust 增量读取器），其余所有父进程文件描述符一律 `FD_CLOEXEC`。
   - 读取器在循环缓冲区上按 `\0`（NUL 字节）切分完整消息帧（处理跨 `read()` 拆包与单次 `read()` 多帧粘包），单帧上限 `64 MiB`（超限记协议错误并熔断重连）；管道 `EOF` 时立即原子遍历 `in_flight_cdp_calls` 全部以 `TargetClosed` 拒绝，绝不悬挂任何等待。
2. **层级感知的轻量 JSON 信封扫描器**：
   - 严禁用裸 `memchr` 盲搜 `"id"`（否则嵌套在 `Runtime.consoleAPICalled` 参数或页面数据里的 `"id"` / `"method"` 会造成误路由！）。
   - `playweft-cdp` 实现一个 ~80 行状态机的**花括号深度与字符串转义感知顶层扫描器**，仅提取**顶层（depth == 1）**的 `"id"`、`"error"`、`"method"`、`"sessionId"` 四个切片：
     - 凡顶层含 `"id"`（无论成功或含 `"error"`）必路由至对应命令等待槽；
     - 凡 `Target.*`、`Page.*`、`Runtime.executionContext*`、`Runtime.bindingCalled`、`Fetch.requestPaused`、`Network.*`、`Inspector.targetCrashed` 等内核状态与用户已订阅事件进入 `simd-json` 解析；
     - 仅当明确识别为顶层未订阅噪声事件（如未开启录制时的冗余渲染指标事件）时才零分配跳过；任何扫描歧义一律回退完整 `simd-json` 解析。

---

## 5. `playweftd` 守护进程租约、端口治理、FD 预算与公平调度

1. **单实例锁与安全握手**：Socket 置于权限 `0700` 的用户私有运行时目录（Linux `$XDG_RUNTIME_DIR/playweft/`，macOS `~/Library/Caches/playweft/run/`），通过 `flock(daemon.lock, LOCK_EX | LOCK_NB)` 保证并发启动时全局唯一实例；连接时校验本地对端 UID（`LOCAL_PEERCRED` / `SO_PEERCRED`）并核对 `(playweft_version, abi_version, browser_revision)`，不匹配则拒绝复用或平滑滚动重启新版本守护进程。
2. **连接级租约（Lease）与断联自动清场**：每次 `playweft test` 建立独立 UDS 连接并分配唯一 `run_id` 租约；客户端正常结束、心跳超时或被 `SIGKILL` 导致 UDS `EOF` 时，`playweftd` 立即回收该 `run_id` 名下全部 `BrowserContext`、内存缓存条目与临时下载目录，并按进程 `RLIMIT_NOFILE` 的 75% 实施全局 FD 准入限流。
3. **端口归属隔离**：`playweftd` **仅共享浏览器与全局并发配额，绝不跨仓混用被测 `webServer`**。推荐消费仓使用 `port: 0` 动态原子绑定回传 `baseURL`；若两个并发仓库均显式声明同一固定端口（如 `127.0.0.1:27020`），由用户锁目录下的端口命名锁排队串行或立即报端口占用归属诊断；仅当该仓库显式配置 `reuseExistingServer: true` 且健康探针通过时才连接外部已有服务。
4. **防饥饿公平调度（DRR + 保底槽位）**：跨仓并发时采用**赤字轮询（Deficit Round-Robin）+ 每活跃租户最低保底 1 个并发槽 + 等待时长老化加权**，取代需要预知执行时长的理想化 SRPT，确保重型 45 用例仓与轻量 5 用例仓混跑时双向无饥饿。

---

## 6. Teardown 后置的确定性进程组收割器

1. **严格释放时机**：托管 `webServer` 的终止点**必须在所有测试、所有 `deferred` 重试、全部 `afterEach`/`afterAll`、自定义 fixture 清理以及依赖项目 Teardown 100% 执行完毕之后**（绝不在最后一次断言完成时提前杀服务！）；若服务来自 `reuseExistingServer: true` 附着的外部已有进程，Playweft **绝不发送任何终止信号**。
2. **跨平台无孤儿监管**：启动自有 `webServer` 时统一执行 `setpgid(0, 0)` 建立独立进程组，并注入一根只读哨兵管道（`PLAYWEFT_LIFETIME_FD`）配合轻量级看门狗子进程——一旦宿主遭遇 `SIGKILL` 意外死亡导致管道 `EOF`，看门狗在 macOS 与 Linux 上均立即向 `-pgid` 发送清理信号（规避 Linux `PR_SET_PDEATHSIG` 绑定在 Tokio 短命工作线程上误触发的缺陷）。
3. **有序回收与 `waitpid` 收尸**：标准流程为 `killpg(pgid, SIGTERM)` → 在宽限期内（默认无状态测试服 `500 ms`，可通过 `gracefulShutdown.timeout` 上调；仅显式声明 `fastShutdown: true` 的纯内存临时服才直接 `SIGKILL`）轮询进程组存活并调 `waitpid` 回收退出码 → 超期仍有残留则补发 `killpg(pgid, SIGKILL)` 直至 `waitpid` 确认组内进程清零，同时记录 `signal_sent_ms` 与 `fully_reaped_ms` 两项指标，杜绝僵尸进程。
