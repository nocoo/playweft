# 02 · Rust 2024 + Bun 1.5 双核混合运行时架构

> 状态：v1.3-final（2026-12-31 · R3 终审收口）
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
   - **Coordinator 所有权登记与 FD 安全生命周期（防锁外 `write` 撞关闭复用）**：
     - Coordinator 主线程维护 `WorkerId -> PortHandle` 权威映射表；无论 Worker 正常结束还是被强杀崩溃（`worker.onerror` / `onexit` 未及在 Worker 内调关闭），Coordinator 均可**幂等代调 `pw_port_close(port_handle)`**（重复关闭安全无副作用）。
     - 端口通知管道均设 `O_NONBLOCK | FD_CLOEXEC`，严禁在 JS 主线程做任何同步阻塞等待；写端在 Rust 内封装为 `Arc<OwnedFd>`（生产者出锁写通知时克隆持有 `Arc<OwnedFd>` 直至 `write` 系统调用返回，**绝不操作裸 `RawFd` 整数**！）；
     - 完整关口顺序：① 置 `Closing` 拒绝新提交；② 向端口存活客户端先逐一结算所有未决请求为 `status = Cancelled`（注：不在协议线上另造未定义的 `PortClosed` 状态码；若本地端口已关则宿主侧直接合成 `PlayweftPortClosedError` reject）；③ 释放未领 `LargeBlob` 与 `ContextLease`；④ 撤销 Bun 侧可读监听，待全部 `Arc<OwnedFd>` 引用归零后由 `Drop` 唯一关闭底层 FD，从根源上杜绝“锁外 `write` 写到已关闭并被其他线程重用的 FD 号”！`playweftd` 模式下每个 `Port` 建立独立 UDS 连接流（1 Port = 1 UDS 连接），无需在 24B 头外混淆端口路由。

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
   - **读取与限额回收**：进程内 FFI 调 `pw_take_blob(port_handle, blob_id, blob_gen, dst_ptr, logical_len)` 一次性复制并当场释放（重复领取报 `ERR_BLOB_GONE`）；`playweftd` UDS 模式使用独立于 28 个业务 `RequestOpcode` 的**传输控制帧 `TransportControl::ReadBlob` / `UploadChunk`**（`hdr_flags` bit1 标识传输层控制消息，由 `api-manifest.json` 独立枚举校验无孤儿码）按 `64 KiB` 分片流式回传并自动销毁。每个租约未领结果 Blob 总上限 `64 MiB`，请求超时、取消或端口关闭时**立即主动回收**，不等整个进程结束。
   - **`pw_drain` 四态返回值（防取反溢出）**：`> 0` 为实际写入字节数（`DATA`）；`0` 为队列确已排空（`EMPTY`）；`isize::MIN` **优先判定**为端口已关闭（`CLOSED`）；其余负数 `r < 0`（`r != isize::MIN`）表示队头单帧大于传入 `dst_cap`（`NEED_SPACE`，所需字节数为 `(-r) as usize`）。
4. **超大请求 UTF-8 字节预算与分块上传（兼容 `@axe-core/playwright` `6e7` 字符分片）**：JS 字符串 `6e7` UTF-16 码元在最坏三字节 UTF-8 + JSON 转义下可达 ~180–220 MiB；Playweft 按**实际编码后的 UTF-8 字节数**单独设立每租约上传暂存配额（单次分块请求上限 **`256 MiB` UTF-8 字节**，独立于 `32 MiB` 普通排队缓冲与 `64 MiB` 未领响应配额，请求进入 `Runtime.evaluate` 发送至 CDP 管道后立即释放暂存块；若极端负载超过 `256 MiB`，确定性返回 `ERR_PAYLOAD_TOO_LARGE` 使外层测试立即显式失败，绝不静默跳过）。

### 2.3 锁内线性化唤醒、空间信用（WriteCredit）、三态超时与异步 Panic 监管

1. **同一短锁线性化无漏醒协议**：
   每个 `Port` 用一把极轻的 `parking_lot::Mutex<PortInbox>` 同时保护 `(completion_deque, pipe_armed: bool, need_queue_credit: bool, need_inflight_credit: bool)`：
   - 生产者：锁内 `push_back` → 若 `!pipe_armed` 则置 `pipe_armed = true` 并在**释放锁后**循环调 `write(notify_write_fd, &[1u8])`（遇 `EINTR` 重试；遇 `EAGAIN` 因缓冲已有未读字节安全忽略；遇 `EPIPE`/`EBADF` 触发端口关闭拒绝全部在途请求）。
   - 消费者（Bun 事件循环监听 `notify_read_fd` 可读；只要 `in_flight + local_queued + active_blocking_waiters > 0` 保持 `ref()`）：先排空 `notify_read_fd` 可读字节，循环调 `pw_drain`；当锁内发现 `completion_deque.is_empty()` 时，**在同一临界区内原子置 `pipe_armed = false` 并返回 `0`**——由于生产者入队与消费者判空清位在同一互斥锁内全序化，无需依赖脆弱的无锁弱内存序即可严格证明 **0 漏唤醒**。
2. **分离“入队缓冲配额”与“执行并发额度”的空间信用协议（根治容量 1 互等死锁）**：
   - 严格区分两类独立预算：① **入队传输缓冲（`SubmissionQueue`）**：仅约束**尚未被 Tokio 路由器取走的待处理帧**（上限 `1024` 条 / `32 MiB`）；请求一旦被 Tokio 路由器 `pop` 分发进入异步状态机（如 `waitForResponse` 挂入订阅表进入在途等待），**立即释放其 `SubmissionQueue` 条数与字节配额**！② **异步在途挂起表（`InFlightTable`）**：承载已受理的等待/动作（每 Port 上限 `4096` 个轻量状态槽，使得“请求 A 已受理挂起等待请求 B 触发”时，A 占 `InFlightTable` 而不占 `SubmissionQueue`，B 永远有入队空间推进 A 完成！）。
   - **同锁分项线性化信用发放**：若 `pw_submit` 在锁内发现 `SubmissionQueue` 已满，原子置 `need_queue_credit = true` 并返回 `ERR_BACKPRESSURE`；若发现 `InFlightTable` 已达 4096 上限，原子置 `need_inflight_credit = true` 并返回 `ERR_BACKPRESSURE`。当且仅当对应受阻资源真正释放出可容纳新提交的额度时（队列 `pop` 释放缓冲检出 `need_queue_credit`，或在途请求完结释放槽位检出 `need_inflight_credit`），在同一把锁内清零对应标志并推入 `frame_kind = WriteCredit` 唤醒 Bun——无论“先 dequeue 后 B 提交”还是“先 B 被拒后 dequeue”，信用通知均精确匹配、严格线性化无遗漏。
   - **1:1 预留控制槽位零饥饿保证**：每个 `InFlightTable` 槽位预先一对一绑定一个专属控制槽（`4096 × 64 B = 256 KiB` 固定有界内存），取消请求（`OP_CANCEL`）与路由放行决定（`OP_ROUTE_DECISION`）无论在 FFI 还是 UDS 模式下均写入该 1:1 预留控制通道并 `O(1)` 原地标记目标条目触发 `Notify`，完全不受 `SubmissionQueue` 满载阻塞，**100% 保证无无限扩容且随时可取消请求、随时可解除 `Fetch.requestPaused` 暂停**。
3. **三态超时与调用时刻起算预算**：
   - `timeout_ms = 0xFFFF_FFFF`（继承当前作用域默认超时）、`0`（显式禁用单步操作超时，仅受外层 Test/Run 总截止时间与取消信号约束，100% 对齐 Playwright `timeout: 0`）、`1..0xFFFF_FFFE`（有限毫秒预算）。
   - 截止时间戳 `deadline_mono = call_site_now + budget` **在 JS 调用发起瞬间即锁定**；本地背压排队或 UDS 传输消耗的时间如实扣减剩余预算，若扣减后剩余预算 `<= 0` 则**直接以 `Timeout` 失败结算（严禁把耗尽的 `0` 重新编码成 `timeout_ms = 0` 禁用超时！）**。
4. **同步 `catch_unwind` + 单层 `JoinSet` `is_panic` 全覆盖监管**：
   - 同步 FFI 函数体由 `std::panic::catch_unwind` 封口；
   - 异步 Tokio 任务在 `spawn` **之前**先将 `task_id -> owned_req_ids / session_id` 注册进一次结算表，且**不额外包裹内层 `FutureExt::catch_unwind`**，统一只由外层 `JoinSet::join_next` 单层捕获 `Err(join_err)`：若 `join_err.is_panic()` 则将该任务关联的全部未决请求唯一结算为 `status = InternalPanic`；若 `join_err.is_cancelled()` 则结算为 `status = Cancelled`；正常 `Ok(())` 退出时若仍有遗留未结算关联请求也兜底报 `InternalPanic`——双路径零遗漏！
   - Cargo 构建显式分离：库目标 `cargo build --release -p playweft-ffi` 采用默认 `panic = "unwind"`，独立守护进程 `cargo build --profile daemon-release -p playweft-daemon` 采用 `panic = "abort"`（崩溃时客户端通过 UDS `EOF` 立即感知并清理全部本地 waiter）。

---

## 3. FD3/FD4 NUL 管道协议、`playweftd` 完整租约与 `playweft-watchdog` 读端 EOF 收割

1. **CDP `--remote-debugging-pipe` 完整分帧与在途失败结算**：
   - 启动浏览器时精确映射 `FD 3`（Rust 单写者循环处理 partial write → Chrome）与 `FD 4`（Chrome → Rust 循环缓冲按 `\0` NUL 字节切分拆包/粘包，单帧上限 `64 MiB`，其余父进程 FD 一律 `FD_CLOEXEC`）。
   - 顶层花括号深度与字符串转义感知扫描器仅跳过明确未订阅的非内核噪声事件：凡含顶层 `"id"` 或 `"error"` 的命令响应、内核白名单状态事件及任何存在歧义的帧，100% 送入 `simd-json` 完整解析；一旦管道发生 `EOF`、写入 `EPIPE` 或帧超限熔断，**立即递增 `BrowserEpoch` 并原子遍历 `in_flight_cdp_calls` 表将每一条挂起调用唯一结算为 `TargetClosed`**，绝不靠外层任务超时才结束。
2. **`playweftd` 单实例锁、连接租约、端口协调与准入轮转**：
   - **单实例与版本握手**：在 `0700` 用户私有目录通过独立的 `flock(daemon.lock, LOCK_EX | LOCK_NB)` 保证全局唯一守护进程（与浏览器下载锁分离）；连接时校验 `LOCAL_PEERCRED`/`SO_PEERCRED` 同 UID 并握手核对 `(playweft_version, abi_version, browser_revision)`。
   - **连接级 `run_id` 租约与断联清场**：客户端正常关闭、心跳超时或被 `SIGKILL` 触发 UDS `EOF` 时，`playweftd` 立即回收该租约名下全部 `BrowserContext`、Blob、临时目录与 FD 配额（总 FD 按 `RLIMIT_NOFILE` 75% 硬限流）。
   - **端口归属与公平轮转**：同固定端口并发冲突由端口命名锁排队串行或报占用归属；`reuseExistingServer: true` 校验服务标识或锁归属；当全局可用槽少于活跃仓库数时，按**新租赁准入队列 DRR + 等待老化**轮转分配槽位（仅控制**新测试用例租赁准入**，绝不中途强停已在执行中的测试用例）。
3. **`playweft-watchdog` 仅持管道读端监测宿主死亡（严格后置收割）**：
   - **严格释放时机与外部豁免**：仅在全部测试、`deferred` 重试、`afterEach`/`afterAll`、Fixture 清理与依赖项目 Teardown 100% 完成后才释放自有 `webServer`；对 `reuseExistingServer: true` 外部服务绝不发任何信号。
   - **精确管道端点方向**：宿主创建匿名管道 `(pipe_read_fd, pipe_write_fd)`：**唯一写端 `pipe_write_fd` 设为 `FD_CLOEXEC` 仅保留在宿主进程内**（任何子进程包括服务进程均不得继承写端！）；派生 `playweft-watchdog` 时**仅将读端 `pipe_read_fd` 显式映射给 `playweft-watchdog`**（宿主随即关闭自身持有的 `pipe_read_fd` 副本，且 `playweft-watchdog` 派生 `webServer` 前对 `pipe_read_fd` 设 `FD_CLOEXEC` 防止服务继承）。
   - **并行非阻塞事件循环**：`playweft-watchdog` 位于服务进程组外，对 `webServer` 子进程设 `setpgid(0, 0)` 后，使用 `poll`/`kqueue`/`epoll` + `SIGCHLD`（配合非阻塞 `waitpid(server_pid, WNOHANG)`）**同时并行监听“管道读端 `EOF`/关闭指令”与“服务提前退出”**（绝不先同步阻塞 `waitpid`！）。一旦读端收到 `EOF`（宿主被 `SIGKILL` 操作系统自动关闭唯一写端）或收到优雅停机字节，立即向 `-server_pgid` 发 `SIGTERM` → 在有界宽限期内非阻塞收割 `server_pid` 并轮询 `kill(-server_pgid, 0) == -1 (ESRCH)` → 超期未空则发单次 `SIGKILL` 复核，分开上报 `direct_child_reaped_ms`、`pgid_empty_verified` 与脱组残留告警。
