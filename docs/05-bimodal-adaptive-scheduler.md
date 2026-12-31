# 05 · 双极端硬件自适应调度器（GHA 弱机防崩与 M5 Max 强机榨干）

> 状态：v1.0-draft（2026-12-31）
> 适用范围：`playweft-scheduler` 硬件探针、AIMD 闭环并发控制、弱机防踩踏与强机跨仓池化

## 1. 静态 `workers: N` 为什么在两端同时失效？

现役 53 个个人仓库几乎全部在 `playwright.config.ts` 中写死静态并发数（如 `workers: process.env.CI ? 2 : 4`），导致在两个极端环境双双失配：

1. **弱机极端（GitHub Actions `ubuntu-latest`：4 vCPU / 16 GB RAM，共享宿主机、无硬件 GPU、磁盘 I/O 抖动大）**：
   - 同一台 4 核虚拟机内往往同时运行着被测 Web 服务（Next.js / Worker）、本地数据库（SQLite / Miniflare）与浏览器。
   - 一旦静态并发偏高，所有 Context 同时发起首屏请求，被测服务 CPU 瞬间打满至 100%，接口 TTFB 从 30ms 恶化到 5000ms，触发连锁断言超时与固定 `retries: 2` 重试雪崩（实测 `otter` 单次异常即可从 42s 暴涨 4.3× 至 180s）。
2. **强机极端（本机 Apple M5 Max：18 核 [6 Super + 12 Performance] / 128 GB 统一内存 / 超高速 NVMe）**：
   - 静态 `workers: 2..4` 让 **70%–85% 的 CPU 核心与 94%+ 的物理内存彻底闲置**。
   - 而如果粗暴手改 `workers: 16`，传统多进程模型又会瞬间拉起 16 套独立浏览器（近 70 个进程）同时轰击单实例被测服务器，造成服务端事件循环饥饿。

**Playweft 的核心主张：`workers` 不应是一个人类拍脑袋填写的静态常数，而应是由 Rust 内核按 200ms 周期实时闭环求解的动态控制变量 $C(t)$。**

---

## 2. Rust 原生跨平台硬件探针（Hardware Topology Probe）

`playweft-scheduler` 在启动后 `< 1 ms` 内直接读取操作系统底层配额，绝不盲信在容器内失真的 `std::thread::available_parallelism()`：

| 平台环境 | Rust 采集的系统信号 | 派生出的初始物理画像 |
| --- | --- | --- |
| **Linux / 容器（GHA / Docker）** | 1. `/sys/fs/cgroup/cpu.max`（精确换算容器真实 CPU 核配额 `quota / period`）<br>2. `/sys/fs/cgroup/memory.max` 与 `memory.current`<br>3. `/proc/pressure/cpu` 与 `/proc/pressure/memory`（Linux PSI 阻塞失速指标） | 若有效核数 $\le 4$ 或可用内存 $\le 8\text{ GB}$，自动判定为 **`ConstrainedCI` 档** |
| **macOS（Apple Silicon 工作站）** | 1. `sysctl hw.perflevel0.logicalcpu`（Super/P 核数）与 `hw.perflevel1.logicalcpu`（Perf/E 核数）<br>2. `host_statistics64`（Mach 实时可用页与 `kern.memorystatus_vm_pressure_level`）<br>3. `NSProcessInfo` 热节流状态与当前系统 `loadavg` | 识别出如 `18C / 128GB` 且内存压力正常时，自动判定为 **`WorkstationBeast` 档** |

### 2.1 三档初始资源拓扑

| 硬件分档 | Chromium 实例数 $B$ | `--renderer-process-limit` | 初始并发槽 $C_0$ | 最大并发上限 $C_{\max}$ | 内存硬水位警戒线 |
| --- | --- | --- | --- | --- | --- |
| **`ConstrainedCI`** (≤ 4 vCPU) | **1** | **2**（或纯静态服 3） | **2** | **4** | 可用内存的 70% |
| **`StandardDev`** (6–10 核 / 16–32 GB) | **1** | **4** | **4** | **8** | 可用内存的 75% |
| **`WorkstationBeast`** (≥ 12 核 / ≥ 64 GB) | **1**（$C \le 12$）或 **2**（$C > 12$） | **8 / 实例** | **8** | **20** | 可用内存的 80% |

---

## 3. 基于服务端 TTFB 与 CDP 延迟的 AIMD 闭环控制器

借鉴 TCP BBR / Vegas 拥塞控制思想，Playweft 不靠猜机器快慢，而是直接观测**被测系统与浏览器渲染管线的真实排队延迟**。

### 3.1 三个实时遥测反馈量（每 200ms 滑动窗口更新）

1. **服务端首字节延迟膨胀比 $R_{\text{ttfb}}$**：
   Rust 在 `playweft-cdp` 网络层无损记录所有同源导航与 `/api/*` 请求的 `responseHeadersReceived - requestWillBeSent`（即真实服务端 TTFB），维护基准最小值 $\text{TTFB}_{\text{base}}$（前 5 次轻载请求 P25，下限夹紧为 10ms）与当前窗口 P90 $\text{TTFB}_{p90}$：
   $$R_{\text{ttfb}} = \frac{\text{TTFB}_{p90}}{\max(\text{TTFB}_{\text{base}}, 15\text{ ms})}$$
2. **浏览器主线程/CDP 响应延迟 $\text{RTT}_{\text{cdp}}$**：
   统计轻量 CDP 指令从写入管道到收到响应的微秒耗时 P95。若 $\text{RTT}_{\text{cdp}} > 25\text{ ms}$，说明 Chromium 主进程或渲染进程已出现调度拥塞。
3. **系统失速与内存水位信号 $P_{\text{sys}}$**：
   Linux PSI `cpu.some.avg10 > 25%` 或全树内存逼近警戒线。

### 3.2 四态 AIMD（加性增、乘性减）状态机

```text
                  ┌──────────────────────────────────────┐
                  │             1. PROBE (慢启动/探测)    │
                  │  每完成 C 个用例且 R_ttfb < 1.8,      │
                  │  RTT_cdp < 10ms ──▶ C = min(C+2, Cmax)│
                  └──────────────────┬───────────────────┘
                                     │ R_ttfb ∈ [1.8, 3.5] (进入最佳带宽延迟积甜蜜点)
                                     ▼
┌─────────────────┐       ┌──────────────────────────────┐
│  3. BACKOFF     │◀──────│     2. CRUISE (巡航稳态)      │
│  R_ttfb > 3.5   │       │  维持当前 C；每 500ms 微调 ±1 │
│  或 RTT > 25ms  │──────▶│  最大化有效吞吐 cases/sec     │
│  C = max(1,     │ 恢复  └──────────────────────────────┘
│    floor(0.6*C))│
└────────┬────────┘
         │ 内存超警戒线 或 连续 5xx / TargetCrashed
         ▼
┌────────────────────────────────────────────────────────┐
│  4. DRAIN (排空保护)：暂停派发新 Context，仅等待在途完成 │
└────────────────────────────────────────────────────────┘
```

### 3.3 导航洪峰整形器（Navigation Pacer）

实测表明，6 个 Context 在同一毫秒同时调用 `page.goto()` 的冲击力远大于 6 个已在页面内点击交互的 Context。`playweft-scheduler` 内置**导航令牌桶（Navigation Token Bucket）**：

- 在 `ConstrainedCI` 模式下，限制重型 HTML 文档首屏并发在途导航数 `in_flight_navigations <= 2`（而已完成导航、正处于 DOM 交互或断言阶段的 Context 不受限，可继续并发运行），从物理上杜绝弱机首屏雪崩！

---

## 4. 智能故障分类重试与 `deferred` 队列

彻底废除“无脑 `retries: 2` 把确定性代码 Bug 重跑 3 遍浪费数分钟 CI”的反模式。Playweft 默认执行**基于故障根因分类的智能重试**：

| 故障类别 | 判定指纹 | 重试策略 | 工程原理 |
| --- | --- | --- | --- |
| **确定性应用/断言错误** | HTTP 500/404 契约违例、未捕获业务 `TypeError`、明确的元素属性值不匹配且服务端 TTFB 正常 | **0 次重试，立即标红** | 代码真坏了，重跑只会掩盖问题并浪费算力 |
| **瞬态基础设施抖动** | `Inspector.targetCrashed`、`ECONNRESET`、CDP 管道断开、或超时瞬间恰好伴随系统 PSI / $R_{\text{ttfb}} > 5.0$ 拥塞标记 | **最多重试 2 次，且压入 `deferred` 队尾** | 等全套其余测试跑完、负载回落后再在干净低负载槽位复验，一次区分“真 Flaky”与“机器瞬时卡顿” |
| **Flaky 门禁** | 初次失败、重试通过 | 默认开启 **`failOnFlakyTests: true`**（CI 严格模式） | 杜绝偶发抖动静默混入主干 |

---

## 5. 本机 M5 Max 跨仓库并发舰队模式（Fleet Multiplexing）

得益于 `playweftd` 常驻守护进程与全局 `playweft-scheduler`：

- 当你在本机通过脚本或 Agent 同时触发 8 个微服务/前端仓的 L4 验收时，各仓的 `playweft test` 自动连接到同一个 `playweftd` 调度中心；
- `playweftd` 在 M5 Max 上全局统筹 `2` 个热 `chromium_headless_shell` 实例与 `16` 个全局并发 Context 令牌，按最短剩余作业优先（SRPT）动态分配给 8 个仓库；
- 原本串行跑 8 个仓需要 `8 × 30s = 4 分钟`，或盲目并行拉起 32 个浏览器吃光 40 GB 内存；现在共享池化下仅用 **< 1.5 GB 浏览器内存、25 秒内全部跑完**。
