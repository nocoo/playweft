# 02 · Rust 2024 + Bun 1.5 双核混合运行时架构

> 状态：v1.0-draft（2026-12-31）
> 适用范围：工作区拓扑、语言职责边界、`bun:ffi` 二进制通信协议、`playweftd` 常驻守护模型

## 1. 为什么采用“单进程 Bun 1.5 宿主 + Rust 2024 原生内核”？

在保持现有 `.spec.ts` **100% 零代码修改**的前提下，我们对比了三种底层执行路线：

| 维度 | 纯 JS/TS 单进程方案 | 纯 Rust + 嵌入式 JS（QuickJS / `deno_core`） | **Playweft 混合双核（Bun 1.5 + Rust 2024）** |
| --- | --- | --- | --- |
| `.spec.ts` 生态兼容 | 高 | QuickJS 缺 `node:*` 直接崩溃；嵌 V8 需重造模块解析器，产物体积 ~90 MB | **100% 原生兼容**（workspace 包、`node:fs/crypto`、`@axe-core`、TS 零配置加载） |
| CDP 高频 JSON 流开销 | 单 JS 线程解析每秒数千帧事件，引发 GC 抖动与延迟毛刺 | Rust 多线程零拷贝吸收，零 GC | **Rust `tokio` + `simd-json` 多线程吸收**，仅把断言/动作最终结果通知 Bun |
| 内存底盘（Runner 层） | ~45–90 MB | ~20–120 MB | **Bun 宿主 ~22 MB + Rust 核 ~10 MB ≈ 32 MB**（仅为 PW 6-worker 1345 MB 的 **2.4%**） |
| 系统级硬件/进程操控 | 受限于 JS 运行时 API | 原生调用 Linux `cgroup v2`、macOS Mach API、`killpg` | **Rust 原生系统调用**，毫秒级硬件感知与进程组收割 |
| 同步断言性能 | 快 | 需重造 `expect` 匹配器库 | **直接透传 `bun:test` 内置 Zig 原生 `expect`**，仅拦截异步 DOM 断言 |

**核心架构原则：让 Bun 做它最擅长的“极速 TypeScript 协程宿主”，让 Rust 做所有“高并发协议 I/O、零拷贝解析、网络代理、静态托管、自适应调度与飞行记录”。**

---

## 2. 系统分层与数据流拓扑

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│                   User Test Suite (*.spec.ts, unmodified)                     │
│        import { test, expect, devices, defineConfig } from "@playwright/test" │
└──────────────────────────────────────┬────────────────────────────────────────┘
                                       │ npm alias -> @nocoo/playweft
┌──────────────────────────────────────▼────────────────────────────────────────┐
│               Layer 1: Bun 1.5 Single-Process Test Host (TS)                  │
│  • Native TS/ESM Loader (<5ms)       • Concurrent Fiber Scheduler (test/hooks)│
│  • Thin Proxy Objects (Page/Locator) • Zig-native bun:test sync expect()      │
└───────────────────┬───────────────────────────────────────┬───────────────────┘
                    │ bun:ffi (Zero-JSON Flat Binary Arena) │ Direct Unix Socket
                    ▼                                       ▼ (when Daemon mode)
┌───────────────────────────────────────────────────────────────────────────────┐
│               Layer 2: Playweft Rust 2024 Core (libplayweft / playweftd)      │
│  ┌─────────────────────────┐  ┌─────────────────────────┐  ┌────────────────┐ │
│  │ CDP Session Multiplexer │  │ Bimodal AIMD Scheduler  │  │ Ring-Buffer    │ │
│  │ tokio + simd-json       │  │ cgroup v2 / Mach / TTFB │  │ Flight Recorder│ │
│  └────────────┬────────────┘  └────────────┬────────────┘  └───────┬────────┘ │
│  ┌────────────▼────────────┐  ┌────────────▼────────────┐  ┌───────▼────────┐ │
│  │ Native Network & Asset  │  │ Hyper Zero-Copy SPA     │  │ Process-Group  │ │
│  │ Cache + reqwest Client  │  │ Static Server (dist/)   │  │ Reaper (killpg)│ │
│  └────────────┬────────────┘  └─────────────────────────┘  └────────────────┘ │
└───────────────┼───────────────────────────────────────────────────────────────┘
                │ Persistent Raw CDP Pipe / WebSocket (--remote-debugging-pipe)
┌───────────────▼───────────────────────────────────────────────────────────────┐
│         Layer 3: Shared chromium_headless_shell Pool (1..2 Instances)         │
│  [Context #1 + MicroKernel] [Context #2 + MicroKernel] ... [Pre-Warmed Pool]  │
└───────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 仓库 Monorepo 目录结构（Bun 1.5 + Cargo Workspace）

遵循极简依赖原则，整个仓库统一由根目录 Cargo Workspace（Rust 1.97+，`edition = "2024"`）与 Bun 1.5 Workspace 协同构建：

```text
playweft/
├── Cargo.toml                  # Rust 2024 Workspace 根配置 (profile.release: lto="thin", codegen-units=1, panic="abort")
├── package.json                # Bun 1.5.0 Workspace 根配置
├── bunfig.toml                 # Bun 原生 fmt / lint / test / compile 严格配置
├── crates/
│   ├── playweft-protocol/      # 零拷贝 FFI 二进制帧定义、选择器 AST 与错误码契约
│   ├── playweft-cdp/           # 基于 tokio + Pipe/WS + simd-json 的极速异步 CDP 多路复用传输层
│   ├── playweft-engine/        # Context 预热环形池、Frame 树状态机、融合动作执行与事件唤醒调度
│   ├── playweft-network/       # 静态 route 短路匹配器、不可变资源 RAM 缓存、reqwest 共享 Cookie 客户端
│   ├── playweft-scheduler/     # Linux cgroup v2 / macOS Mach 硬件探针与 AIMD 动态并发控制器
│   ├── playweft-recorder/      # 无锁内存环形黑匣子与 <2KB AI-Native 诊断帧生成器
│   ├── playweft-server/        # 内置超轻 SPA 静态文件服务器 + webServer 进程组生命周期监管器
│   ├── playweft-ffi/           # 导出 C-ABI cdylib 供 bun:ffi 零开销直调
│   └── playweft-daemon/        # playweftd 本机热驻留守护进程二进制（Unix Domain Socket 控制面）
├── packages/
│   └── playweft/               # 发布包 @nocoo/playweft（Drop-in 导出 test/expect/devices/defineConfig + CLI）
├── injected/                   # 页面端极简微内核（TypeScript -> bun build 单文件 IIFE <30KB，内嵌进 Rust 二进制）
├── skills/                     # 官方配套 AI Skills（playweft-author / migrate / validity / cli）
└── docs/                       # 中文编号架构设计文档集
```

### 3.1 Rust 生态选型准则（拒绝臃肿依赖树）

- **异步运行时**：`tokio`（仅开启 `rt-multi-thread`、`net`、`process`、`sync`、`time`、`io-util` 最小 feature 集）。
- **JSON 解析**：`simd-json` + `serde`（利用 Apple Silicon NEON 与 x86 AVX2 SIMD 指令解析大型 AXTree 与网络事件，吞吐超 `serde_json` 2.5×–4×）；高频 CDP 路由分发先用 `memchr` 扫描顶层 `"id"` / `"sessionId"` / `"method"` 字节偏移，**无关事件直接零反序列化丢弃**！
- **CDP 传输通道**：优先采用 Chromium `--remote-debugging-pipe`（FD 3 / FD 4 裸字节管道，`\0` 分隔帧），**彻底省去 WebSocket 握手、帧掩码（Masking）与 TCP Loopback 协议栈开销**；仅在连接外部已运行浏览器（或 `playweftd` 跨进程桥接）时回退至 `tokio-tungstenite`。
- **HTTP 客户端与静态服**：`hyper` v1 + `http-body-util` + `bytes::Bytes`（零拷贝内存块复用），避免引入重型 Web 框架。
- **并发容器**：`dashmap`、`parking_lot`、`crossbeam-queue::ArrayQueue`（无锁预热 Context 队列）。
- **编译配置**：`panic = "abort"`、`lto = "thin"`、`strip = "symbols"`，确保 `libplayweft.dylib` / `.so` 产物体积控制在 **3–5 MB** 以内。

### 3.2 Bun 1.5 原生特性榨取准则

- **`bun:ffi` C-ABI 直连而非 Node N-API 兼容层**：既然彻底抛弃 Node.js，`packages/playweft` 直接使用 Bun 1.5 原生 JIT 加速的 `bun:ffi`（`dlopen` + `ptr` + `JSCallback` / 共享环形完成队列），规避 `napi_value` 装箱拆箱开销。
- **零外部 JS 运行时依赖**：`@nocoo/playweft` 的 `dependencies` 目标为 **0 个第三方 JS 包**（仅可选 peer 平台二进制包 `@nocoo/playweft-darwin-arm64` / `linux-x64`）。CLI 参数解析、Glob 扫描（`Bun.Glob`）、文件读写（`Bun.file`）、颜色格式化、配置加载（Bun 原生 `import(configPath)`）100% 由 Bun 1.5 内置能力承担。
- **`bun:test` 同步断言零成本借力**：当用户调用 `expect(value).toEqual(...)`（非 `Page` / `Locator` / `APIResponse` 句柄）时，直接转发给 `bun:test` 的 Zig 原生 `expect`，零重复实现、极致性能。

---

## 4. 零 JSON 跨界的 `bun:ffi` 二进制指令协议

在 Playwright 中，每次 `await page.getByRole('button', { name: 'Save' }).click()` 会经历多次 JS 对象构造 → JSON 序列化 → 跨进程管道 → JSON 反序列化。

Playweft 在 Bun 宿主与 Rust 内核之间设计**紧凑二进制指令帧（Flat Command Frame）**：

### 4.1 惰性句柄（Lazy Handle）设计

在 Bun 侧，`page.getByRole('button', { name: 'Save' }).filter({ visible: true }).first()` **不触发任何 FFI 或 CDP 调用**——它仅在 JS 栈上构造一棵极轻的不可变选择器链表节点（`SelectorChain`，单节点 4 个字段，无闭包捕获）。只有遇到终端动作（`.click()`、`.fill()`、`.innerText()`）或终端异步断言（`expect(loc).toBeVisible()`）时，才打包为**单条融合指令（Fused Op）**一次性发往 Rust！

### 4.2 请求与完成帧布局（Little-Endian）

```text
Request Buffer (Bun -> Rust via ptr):
┌──────────┬──────────┬────────────┬────────────┬────────────┬──────────────────┐
│ req_id   │ opcode   │ ctx_slot   │ flags      │ timeout_ms │ payload_len +    │
│ (u32)    │ (u16)    │ (u16)      │ (u32)      │ (u32)      │ UTF-8/Binary AST │
└──────────┴──────────┴────────────┴────────────┴────────────┴──────────────────┘
  4 bytes    2 bytes    2 bytes      4 bytes      4 bytes      4 + N bytes

Completion Ring (Rust -> Bun Shared Wakeup):
┌──────────┬──────────┬────────────┬────────────┬───────────────────────────────┐
│ req_id   │ status   │ elapsed_us │ data_len   │ result / AI diagnostic slice  │
│ (u32)    │ (u16)    │ (u32)      │ (u32)      │ (UTF-8 / numeric scalar)      │
└──────────┴──────────┴────────────┴────────────┴───────────────────────────────┘
```

- **高频融合 Opcode 集（共 < 35 个）**：
  - 生命周期：`OP_ACQUIRE_CONTEXT`、`OP_RELEASE_CONTEXT`、`OP_GOTO`、`OP_RELOAD`、`OP_HISTORY_NAV`
  - 融合交互：`OP_LOCATOR_CLICK`、`OP_LOCATOR_FILL`、`OP_LOCATOR_PRESS`、`OP_LOCATOR_SELECT`、`OP_LOCATOR_CHECK`、`OP_LOCATOR_HOVER`、`OP_LOCATOR_SET_FILES`
  - 融合断言：`OP_ASSERT_VISIBLE`、`OP_ASSERT_TEXT`、`OP_ASSERT_ATTR`、`OP_ASSERT_VALUE`、`OP_ASSERT_COUNT`、`OP_ASSERT_CSS`、`OP_ASSERT_URL`、`OP_ASSERT_ARIA_SNAPSHOT`
  - 读取与求值：`OP_LOCATOR_READ`、`OP_EVALUATE`、`OP_SCREENSHOT`
  - 网络与时钟：`OP_REGISTER_STATIC_ROUTE`、`OP_REGISTER_DYNAMIC_ROUTE`、`OP_API_FETCH`、`OP_CLOCK_CONTROL`
- **零轮询完成唤醒**：Rust 完成一批异步 CDP 操作后，将结果写入预分配环形缓冲区并通过单个轻量 pipe fd / `ThreadsafeFunction` 批量唤醒 Bun 事件循环中挂起的 `Promise` 表，摊薄跨界唤醒成本。

---

## 5. `playweftd` 本机常驻热守护模式（冲刺 10× 的关键拼图）

在 GitHub Actions CI 中，容器是一次性的，Playweft 以嵌入式库（In-Process `libplayweft`）模式直接拉起 `chromium_headless_shell --remote-debugging-pipe`，跑完即退。

在本机开发与 `pre-push` 门禁场景下，开发者一天会反复运行数十次 E2E。为此，Playweft 提供自动按需唤醒的 **`playweftd` 本机热守护进程**：

1. **按需秒起与空闲自毁**：`bun playweft test` 启动时检测 `$TMPDIR/playweft-<uid>.sock`。若存在且版本哈希一致，**0.4 ms 内直接复用已预热的浏览器与 Context 池**；若不存在，自动后台拉起 `playweftd`；连续空闲 15 分钟（或内存压力告警）自动优雅退出回收全部内存。
2. **跨仓库浏览器共享池**：当本机同时对 5 个个人仓执行 `pre-push` 或批量巡检时，5 个仓库的测试宿主共享同一个 `playweftd` 管理的 1–2 个 Chromium 实例与全局 AIMD 并发配额（例如全局锁定 16 个活跃 Context），彻底杜绝 5 个仓库同时各自拉起 4 个浏览器把机器打满的失控现象。
3. **严格租户隔离**：不同仓库/不同测试运行的每次 `OP_ACQUIRE_CONTEXT` 均绑定全新 `BrowserContextId`、独立临时下载目录、独立 `baseURL` 与独立内存资源缓存命名空间，绝不跨测试串漏任何 Cookie、Storage 或 Mock 路由。

---

## 6. 确定性进程组收割器（消灭 5.0 秒退出空等）

针对 `pew` 实测中暴露出的“测试已跑完，外层脚本却在 0% CPU 空等 5.0 秒回收 `next dev` 与 `workerd`”顽疾，`playweft-server` 在 Rust 层实现确定性进程组监管：

1. 启动任何 `webServer` 子进程时，统一调用 `setsid()` / `setpgid(0, 0)` 建立独立进程组（PGID），并在 Linux 上附加 `PR_SET_PDEATHSIG(SIGKILL)` 防孤儿进程泄漏。
2. 最后一个测试用例断言完成的同一毫秒，Rust 并行向所有托管 `webServer` 进程组发送 `SIGTERM`，并以 **5 ms 间隔**探测监听套接字关闭状态；对纯测试临时服务器（无持久化状态待刷盘）支持配置 `fastShutdown: true` 直接 `killpg(pgid, SIGKILL)`，将收尾阶段从 **5,000 ms 压缩至 < 15 ms**。
