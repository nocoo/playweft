# 02 · Rust 2024 + Bun 1.5 双核混合运行时架构

> 状态：v1.2-draft（2026-12-31 · R2 审查修订）
> 适用范围：多 Worker 独立 Port 所有权、非对齐安全二进制帧、线性化唤醒与空间信用、异步 Panic 监管、FD3/FD4 分帧、`playweftd` 与监督者收割

## 1. 混合双核职责与仓库拓扑

- **Bun 1.5.0+ 宿主层**：主协调线程（Coordinator）管理测试收集、Suite/Project DAG 与报告汇总；每个活跃逻辑 Worker 运行在独立的轻量 **Bun `Worker` Isolate** 中（保全模块级单例与环境变量隔离），所有 Worker 共享进程内唯一的 Rust `Engine` 单例，但**每个 Worker 持有各自独立的通信端口 `PortHandle`**。
- **Rust 2024 原生内核层（`rustc >= 1.97`）**：接管 `--remote-debugging-pipe` 多路复用、五级 Session 状态机、`reqwest` 双轨客户端、四态 AIMD 调度器、2 KiB 限长黑匣子与 `playweft-watchdog` 进程组监督器。

```text
playweft/
├── Cargo.toml                  # Workspace: [profile.release] panic="unwind"; [profile.daemon-release] inherits="release", panic="abort"
├── package.json                # Bun 1.5.0 Workspace
├── THIRD_PARTY_NOTICES.md      # 仅覆盖实际内嵌的 Apache-2.0 代码归属与修改声明（MPL 包不内嵌、不改写）
├── crates/
│   ├── playweft-protocol/      # 逐字节 LE 编解码 24B 帧头、LargeBlobRef 16B 引用体、3 态超时与错误码
│   ├── playweft-cdp/           # FD3/FD4 NUL 分帧器、深度/转义感知信封路由、五级目标能力状态机
│   ├── playweft-engine/        # 有界租赁 WarmContextPool、分动作逐事件矩阵、线性化订阅屏障
│   ├── playweft-network/       # 声明式静态 route、Network.setCacheDisabled 联动、双轨 Cookie 罐
│   ├── playweft-scheduler/     # 祖先链 cgroup v2 / Mach 探针、非负饱和预算与带锁存守卫的四态 AIMD
│   ├── playweft-recorder/      # 绿路径零 I/O 黑匣子、序列化后优先级裁剪 ≤2048B 诊断编码器
│   ├── playweft-server/        # 2MB hyper 静态文件内存服 + playweft-watchdog 直接父进程监督收割器
│   ├── playweft-ffi/           # C-ABI cdylib (panic="unwind", OnceLock<Arc<Engine>> + Per-Worker Port)
│   └── playweft-daemon/        # playweftd 守护进程二进制 (--profile daemon-release 构建)
├── packages/
│   ├── playweft/               # @nocoo/playweft（optionalDependencies 声明双平台原生包）
│   ├── playweft-darwin-arm64/  # libplayweft.dylib + playweftd + playweft-watchdog
│   └── playweft-linux-x64-gnu/ # libplayweft.so + playweftd + playweft-watchdog
├── injected/                   # 页面隔离世界微内核 (<30KB IIFE) + 按需主世界 WebSocket 路由垫片
├── skills/                     # 5 套官方 AI Skills (safari-edge-guard / author / prebuilt-wiring / validity / migrate)
└── docs/
```

### 1.1 原生交付、首次自动安装与许可证分离合规

1. **浏览器自动就绪事务**：`browsers.json` 按平台硬锁定经过验证的 `chromium_headless_shell` 修订号、下载 URL 与 SHA-256。当消费仓仅换依赖首次执行 `bunx playwright test` 时，若 `PLAYWRIGHT_BROWSERS_PATH` 下未命中该精确修订号（且未设 `PLAYWEFT_SKIP_BROWSER_DOWNLOAD=1`），CLI **自动获取文件锁 `flock` 执行原子下载 → SHA-256 校验 → 临时目录原子 `rename`**（并发多进程同时触发时其余进程阻塞等待锁释放后直接复用），确保空缓存环境 `bun install && bunx playwright test` 一步通关。
2. **许可证严格分离**：内嵌裁剪自 Playwright（Apache-2.0）的选择器/时钟代码在源码头与 `THIRD_PARTY_NOTICES.md` 中完整附带 Apache-2.0 许可证文本、版权声明、原始 `NOTICE` 与修改说明；对 `@axe-core/playwright`（MPL-2.0），Playweft **不拷贝、不修改、不分发其任何代码**，仅在运行时兼容消费仓自己安装的官方原包。

---

## 2. 多 Worker 独立 Port 所有权与非对齐安全 FFI 协议

### 2.1 唯一生命周期 Owner 与 Per-Worker Port 隔离（消除跨 Worker 抢帧与 `dlclose` 风险）

1. **禁止 `dlclose`，主线程唯一持有引擎生命周期**：主协调线程启动时调用 `pw_engine_init(config_bytes) -> engine_id` 初始化全局 `OnceLock<Arc<Engine>>`（固定单一库路径与 ABI 版本校验）；测试全流程结束、所有 Bun `Worker` 退出后，由主线程唯一调用 `pw_engine_shutdown(engine_id)` 等待内部全部 `JoinSet` 任务排空退出并关闭浏览器管道，**全程绝不调用 `dlclose`**。
2. **每 Bun `Worker` 独立通信端口（Port）**：
   - 每个 Bun `Worker` 线程启动时调用 `pw_port_open(engine_id, run_id) -> port_handle: u64`（高 32 位为自增 `port_gen: u32`，低 32 位为 `port_id: u32`）。
   - **完全独立的收件箱**：每个 `Port` 拥有各自专属的 `socketpair` 通知描述符 `notify_read_fd`、专属完成队列、专属 `req_id` 表、专属 `LargeBlob` 表与专属 `slot` 租约集合。Worker A 绝不可能读取或误删 Worker B 的完成帧！
   - **安全关口顺序（`pw_port_close`）**：当某个 Worker 因用例失败需销毁重建时，调用 `pw_port_close(port_handle)`：① 原子置端口状态为 `Closing` 拒绝新 `pw_submit`；② 向该端口名下所有未决请求与租约发出取消信号并生成唯一 `Cancelled`/`PortClosed` 终态；③ 销毁该端口未领取的 `LargeBlob` 并把 `ContextLease` 归还引擎回收队列；④ 由端口唯一持有者关闭 `notify_fd` 并递增 `port_gen`。迟到的旧后台任务看到 `(port_id, old_port_gen)` 已失配，直接静默回收资源，绝不污染新建的替代 Worker，也绝不影响兄弟 Worker B 的正常运行。

### 2.2 逐字节 LE 编解码、固定线上长度与 `LargeBlobRef` 布局

1. **严禁裸指针强转 `&Header`（免疫任意非对齐偏移）**：
   JS `Uint8Array(ab, 1, len)` 子视图首地址或多帧打包中奇数负载后的下一帧起始地址均可能非 4 字节对齐。双端**严禁将字节切片直接转型为 `&RequestHeader` 引用**，一律通过定长字节数组逐字段执行 `u16::from_le_bytes` / `u32::from_le_bytes`（JS 侧 `DataView` `littleEndian = true`）编解码！`pw_submit`、`pw_drain`、`pw_take_blob` 在同步栈帧内校验缓冲区非空、长度无溢出且立即拷贝至/自 Rust `Bytes`（拒绝并发可变共享 `SharedArrayBuffer` 或在返回前一次性完成快照复制）。
2. **线上帧头精确字节规范与十六进制 Golden Vector**：
   ```text
   RequestHeader (24 bytes, Little-Endian byte stream):
   bytes 0..2:   magic      = [0x50, 0x57] ('P', 'W' 固定双字节 ASCII，LE u16 值为 0x5750)
   byte  2:      proto_ver  = 0x01
   byte  3:      hdr_flags  = 0x00 (bit0: chunked_large_req)
   bytes 4..6:   opcode     (u16 LE)
   bytes 6..8:   subcode    (u16 LE)
   bytes 8..12:  req_id     (u32 LE, 单 Port 内禁止与未决请求重用；抵达 u32::MAX 时轮转 Port)
   bytes 12..14: slot_id    (u16 LE)
   bytes 14..16: slot_gen   (u16 LE, 抵达 u16::MAX 时永久退役该 slot_id 换新号，严禁回绕复用)
   bytes 16..20: timeout_ms (u32 LE: 0xFFFF_FFFF=继承默认, 0=显式禁用操作超时, 1..0xFFFF_FFFE=毫秒预算)
   bytes 20..24: wire_len   (u32 LE, 紧随其后的线上负载字节数，普通帧 <= 16 MiB)

   Golden Vector (OP_NAV=0x0010, subcode=0x0001 goto, req_id=1, slot=2, gen=1, timeout=继承, wire_len=5 "a://b"):
   50 57 01 00  10 00 01 00  01 00 00 00  02 00 01 00  FF FF FF FF  05 00 00 00  61 3A 2F 2F 62

   CompletionOrEventHeader (24 bytes, Little-Endian byte stream):
   byte  0:      frame_kind   (u8: 1=CommandResult, 2=SubscriptionEvent, 3=WriteCredit)
   byte  1:      storage_mode (u8: 0=Inline, 1=LargeBlobRef)
   bytes 2..4:   status       (u16 LE: 0=OK, 1=AssertFail, 2=Timeout, 3=Cancelled, 4=TargetClosed, 5=InputErr, 6=InternalPanic)
   bytes 4..8:   req_id       (u32 LE: CommandResult 对应 req_id；SubscriptionEvent 对应 sub_id)
   bytes 8..10:  slot_id      (u16 LE)
   bytes 10..12: slot_gen     (u16 LE)
   bytes 12..16: target_seq   (u32 LE: 单 Session 事件序号；抵达 u32::MAX 前主动平滑轮转 Session 代际)
   bytes 16..20: elapsed_us   (u32 LE: 饱和微秒耗时)
   bytes 20..24: wire_len     (u32 LE: **永远等于紧随此 24B 头之后的真实线上内联字节数！**)
   ```
3. **`LargeBlobRef` 无歧义解码与双模式读取**：
   - 当结果或事件负载 `<= 64 KiB` 时：`storage_mode = 0 (Inline)`，`wire_len = 实际字节数`，解析器固定前进 `24 + wire_len`。
   - 当结果或事件负载 `> 64 KiB` 时：`frame_kind` **保留原值 `1` 或 `2` 不丢失**，`storage_mode = 1 (LargeBlobRef)`，**`wire_len` 固定等于 `16`**！紧随其后的 16 字节引用体固定为 `{ blob_id: u64 LE, logical_len: u32 LE, blob_gen: u32 LE }`，解析器固定前进 `24 + 16 = 40` 字节，绝不吃掉后续帧！
   - **读取与限额回收**：进程内 FFI 调 `pw_take_blob(port_handle, blob_id, blob_gen, dst_ptr, logical_len)` 一次性复制并当场释放（重复领取报 `ERR_BLOB_GONE`）；`playweftd` UDS 模式发送 `OP_READ_BLOB(blob_id, blob_gen)` 按 `64 KiB` 分片流式回传并自动销毁。每个租约未领 Blob 总上限 `64 MiB`，请求超时、取消或端口关闭时**立即主动回收**，不等整个进程结束。
   - **`pw_drain` 三态返回值**：`> 0` 为实际写入字节数；`0` 为队列确已排空（`EMPTY`）；`< 0`（返回 `-required_bytes`）表示队头单帧大于传入 `dst_cap`（`NEED_SPACE`），提示调用方扩容缓冲重调；`isize::MIN` 表示端口已关闭（`CLOSED`）。
4. **超大请求分块上传（支持 `@axe-core/playwright` 60MB 结果聚合）**：当 `evaluate` 参数 `> 16 MiB`（上限 `128 MiB`）时，JS 侧先调 `pw_alloc_req_blob` 分块写入或 UDS 分片流上传，再在 `RequestHeader` 置 `hdr_flags = bit0` 传 16 字节引用体提交。

### 2.3 锁内线性化唤醒、空间信用（WriteCredit）、三态超时与异步 Panic 监管

1. **同一短锁线性化无漏醒协议**：
   每个 `Port` 用一把极轻的 `parking_lot::Mutex<PortInbox>` 同时保护 `(completion_deque, pipe_armed: bool, need_write_credit: bool)`：
   - 生产者：锁内 `push_back` → 若 `!pipe_armed` 则置 `pipe_armed = true` 并在**释放锁后**循环调 `write(notify_write_fd, &[1u8])`（遇 `EINTR` 重试；遇 `EAGAIN` 因缓冲已有未读字节安全忽略；遇 `EPIPE`/`EBADF` 触发端口关闭拒绝全部在途请求）。
   - 消费者（Bun 事件循环监听 `notify_read_fd` 可读；只要 `in_flight + local_queued + active_blocking_waiters > 0` 保持 `ref()`）：先排空 `notify_read_fd` 可读字节，循环调 `pw_drain`；当锁内发现 `completion_deque.is_empty()` 时，**在同一临界区内原子置 `pipe_armed = false` 并返回 `0`**——由于生产者入队与消费者判空清位在同一互斥锁内全序化，无需依赖脆弱的无锁弱内存序即可严格证明 **0 漏唤醒**。
2. **双维度背压与空间释放信用（防止容量 1 互等死锁）**：
   - 每个 `Port` 的普通在途请求同时受**条数（`<= 1024`）与累计负载字节数（`<= 32 MiB`）**双重限额；高优控制通道也有明确硬上限（`<= 256` 条 / `<= 1 MiB`，覆盖 Bun→Rust 的 `OP_CANCEL`/`OP_ROUTE_DECISION`/`OP_CLOSE` 及 Rust→Bun 的路由暂停事件与取消终态）。
   - 当 `pw_submit` 因满额返回 `ERR_BACKPRESSURE` 时，锁内同时标记 `need_write_credit = true`（Bun 侧本地待重投队列同样限制最大等待字节 `32 MiB` 与截止时间）；**一旦 Tokio 工作任务取走请求使队列水位回落到阈值以下，即便尚无任何业务请求完成，Rust 也立即推入一条 24 字节 `frame_kind = WriteCredit` 帧并唤醒 `notify_fd`**，驱动 Bun 立即重投后续请求，彻底消除“A 等 B 触发、B 等 A 完才重投”的死锁！
3. **三态超时与调用时刻起算预算**：
   - `timeout_ms = 0xFFFF_FFFF`（继承当前作用域默认超时）、`0`（显式禁用单步操作超时，仅受外层 Test/Run 总截止时间与取消信号约束，100% 对齐 Playwright `timeout: 0`）、`1..0xFFFF_FFFE`（有限毫秒预算）。
   - 截止时间戳 `deadline_mono = call_site_now + budget` **在 JS 调用发起瞬间即锁定**；本地背压排队或 UDS 传输消耗的时间如实扣减剩余预算，送达 Rust 前若已过期则直接以 `Timeout` 结算，绝不因重投变相延长等待。
4. **同步 `catch_unwind` + 异步 `JoinSet` 全覆盖 Panic 监管**：
   - 同步 FFI 函数体由 `std::panic::catch_unwind` 封口；
   - 所有 Tokio 异步任务统一派生于受监管的 `tokio::task::JoinSet`（配合任务级 `FutureExt::catch_unwind` 包装）：任何异步任务一旦 panic，监管循环立即捕获 `JoinError::is_panic()`，将该任务关联的请求/Session/Lease 唯一结算为 `status = InternalPanic`，绝不遗留无人完成的悬挂 Promise；
   - Cargo 构建显式分离：库目标 `cargo build --release -p playweft-ffi` 采用默认 `panic = "unwind"`，独立守护进程 `cargo build --profile daemon-release -p playweft-daemon` 采用 `panic = "abort"`（崩溃时客户端通过 UDS `EOF` 立即感知并清理全部本地 waiter）。

---

## 3. `playweftd` 准入轮转、端口归属与 `playweft-watchdog` 真实父进程收割

1. **`playweftd` 多租户准入与端口核验**：
   - 当全局可用并发槽 $C_{\text{avail}}$ 小于活跃连接仓库数（如 `DRAIN` 态仅剩 0–1 槽而有 8 个仓库在线）时，不再承诺不可能同时成立的“每户同时保底 1 槽”，而是执行**活跃租户准入队列 + 按单次租赁有界时间片轮转（DRR + 老化提升）**，确保无任何仓库饥饿。
   - 动态端口回传（`port: 0`）仅针对 `playweft-server` 内置静态服或支持 `--port=0` stdout 正则捕获（`webServer.wait.stdout`）的服务启用；`reuseExistingServer: true` 除检查 HTTP 探针外，在受控隔离模式下还校验响应中的服务标识头或本地锁文件归属，防止误连无关残留进程。
2. **`playweft-watchdog` 作为服务直接父进程（Supervisor）**：
   - 为彻底解决 POSIX `waitpid` 只能等待自身直接子进程、以及宿主被 `SIGKILL` 后无法收割服务的问题，托管 `webServer` 统一由轻量二进制 **`playweft-watchdog` 作为直接父进程（Supervisor）派生并持有**：
     - 宿主仅向 `playweft-watchdog` 传递唯一一根 `FD_CLOEXEC` 生命周期管道写端（绝不被任何其他子进程继承）；`playweft-watchdog` 自身位于服务进程组之外，对派生出的 `webServer` 子进程执行 `setpgid(0, 0)` 并阻塞监听生命周期管道与自身 `waitpid(server_pid)`；
     - 无论全部 Teardown 正常完成后宿主发出优雅关闭指令，还是宿主遭遇 `SIGKILL` 导致管道瞬间 `EOF`，`playweft-watchdog` 均按序向 `-server_pgid` 发送 `SIGTERM` → 等待直接子进程 `waitpid` 退出并轮询 `kill(-server_pgid, 0) == -1 && errno == ESRCH` 确认整组清空 → 超时（有界 2s）则补发单次 `SIGKILL` 并再次复核，最终分开上报 `direct_child_reaped_ms`、`pgid_empty_verified` 与脱组残留告警（绝不把 `ECHILD` 等同于整组无残留，也绝不进入无限 `SIGKILL` 循环）。
