# 01 · 愿景、实测基线与 4×→10× 物理性能模型

> 状态：v1.0-draft（2026-12-31）
> 适用范围：`nocoo/playweft` 全栈性能预算、阿姆达尔边界与立项生死线

## 1. 立项背景与核心使命

Playwright（截至 v1.66.1）已发展为包罗万象的跨内核、跨语言自动化巨兽：主仓含 20 个子包，`node_modules` 安装体积逾 18.4 MB（196 个文件），覆盖 58 项大型特性。然而在对个人 93 个工程仓（其中 53 个已接入 Playwright、含 264 个测试文件与 667 个用例）做全量实测审计后，暴露出三个尖锐矛盾：

1. **能力利用率悬殊**：53 个仓库仅使用了 Playwright 约 85 个核心 API（约占其代码体量的 20%），Firefox、WebKit 补丁版、Electron、Android、Babel 转译缓存、CT 打包器、像素差分、FFmpeg 录屏、HAR 归档与重型 React HTML 报告器在日常研发中几乎零收益，却让每次启动背负沉重的进程与内存税。
2. **多进程乘法模型导致资源爆炸**：Playwright 采用 `1 协调器 + W 个独立 Node Worker 进程 + W 套独立 Chromium 浏览器实例` 的架构。在 `pew`（45 个全栈浏览器用例）6 并发实测中，仅框架与浏览器层就拉起 **31 个操作系统进程**，吞噬 **4,449 MB 内存**（Chromium 3,104 MB + Node Runner 1,345 MB）。
3. **双极端环境失配**：在 GitHub Actions `ubuntu-latest`（4 vCPU / 16 GB）上，L4 E2E 在 **81.0%（34/42）** 的仓库中是第一慢槽位（中位数 54s，偶发重试放大至 261s）；而在本机 Apple M5 Max（18 核 / 128 GB）上，受限于静态 `workers: 2` 配置与单服务争抢，硬件平均算力利用率仅 **16%–28.5%**，内存利用率仅 **3.6%–5.3%**。

**Playweft**（Play + Weft，意为像织机梭子一样在单浏览器多纤程间高速穿引）的目标不是重造另一个全能型跨浏览器自动化库，而是打造一个**彻底抛弃历史包袱、原生扎根 Bun 1.5 与 Rust 2024 生态的极速 AI-Native 浏览器测试引擎**：

- **零改用例兼容（Drop-in）**：现有 `.spec.ts`（如 `pew` 的 45 个全栈用例及全盘 50+ 仓核心套件）无需改写业务逻辑，仅通过 `package.json` 依赖替换即可运行。
- **速度 4× 起步，目标 10×**：冷态/CI 稳态提速 ≥ 4×，本机热驻留（Daemon）+ 预构建服务模式下冲刺 **10×**。
- **资源消耗 ≤ 25%**：框架与浏览器层并发峰值内存压降至同等并发 Playwright 的 **15%–25%** 以内。
- **有效性 100% 一致**：坚持真实 Blink（`chromium_headless_shell`）渲染、真实 CSS 布局与真实 CDP 物理输入命中校验，严禁使用 `jsdom` / `happy-dom` 制造假绿。
- **双极端硬件自适应**：同一份无参数配置，在 4 核受限 CI 容器内自动防踩踏零抖动，在 18 核 M5 Max 工作站上自动拉满并发吞吐。
- **AI 原生与 Skills 驱动**：测试通过零噪音，失败秒级直出 `< 2 KB` 的结构化 Aria + 网络 + 控制台诊断帧，并附带指导 Agent 编写高信噪比用例与跨浏览器安全代码的官方 Skills。

### 1.1 核心设计哲学：拒绝削足适履，用 AI Skill 左移取代运行时妥协

传统开源框架诞生于“前 AI 时代”：默认人类开发者不会改坏习惯，因此框架必须在**运行时**背负沉重的兼容与容错包袱（每次 CI 拉起补丁版 WebKit 防 Safari 样式错位、把超时拉到 45 秒容忍 `next dev` 冷编译、用固定睡眠轮询容忍脆弱选择器、为了 2 个共享状态用例把整仓锁死在 `workers: 1`）。这本质上是**让 100% 的测试运行为 1% 的坏写法永久交税**。

Playweft 立项确立**“运行时纯粹极速 × AI Skill 静态左移”**的鲜明开源个性：

| 传统框架的“削足适履”（运行时交税） | Playweft 的“AI 时代反转”（左移根治，拿 10×+ 收益） |
| --- | --- |
| 每次测试启动 WebKit / Firefox 跑 3 遍用例，CI 暴涨 3–10 倍 | **运行时仅跑极速 Chrome**；由 `playweft-safari-edge-guard` Skill 静态审查 CSS/WebAPI 跨端隐患，让 Agent 直接写出 Safari/Edge 安全代码 |
| 容忍 E2E 连 `next dev`，靠放大 `timeout: 45s` 掩盖 3GB 内存与 JIT 卡顿 | **强制预构建产物运行**（Rust 内置 2MB 静态服或 `next start`）；由 `playweft-prebuilt-wiring` Skill 自动改造启动链路，立省 60% CPU |
| 容忍测试里写 `waitForTimeout(2000)`，3 秒防抖就真等 3 秒 | **严禁硬睡眠**；运行时提供零开销 `page.clock` 虚拟时钟，Skill 指导 Agent 将 3000ms 定时器快进为 **2ms**（单项提速 1000×） |
| 45 个微用例执行 45 次冷 `goto('/dashboard')`，重复水合 React 45 遍 | **倡导连贯旅程（Journey Coalescing）**；Skill 指导 Agent 用 `test.step` 串联同路由交互，冷加载次数减少 70% |
| 因少数写操作污染全局库，全仓被迫设 `fullyParallel: false` | **默认满血并行**；运行时提供轻量 `{ lock }`，Skill 指导 Agent 按租户前缀隔离测试数据，解锁 16 路并发 |
| 录制几十 MB 的 `trace.zip` 与视频供人类肉眼拖拽排查 | **通过零落盘，失败直出 `<2KB` 因果诊断帧**；专为 LLM 上下文设计，让 Agent 一次推理直接修好 Bug |

---

## 2. 实测物理基线（Apple M5 Max 与 GitHub Actions）

所有架构设计均建立在以下两套真实测量数据之上，拒绝拍脑袋估算。

### 2.1 `pew` 全量 45 个全栈用例本机实测（18C / 128GB）

| 指标 | `@playwright/test 1.66.1` (`w=2` 默认) | `@playwright/test 1.66.1` (`w=6`) | 物理拆解结论 |
| --- | --- | --- | --- |
| 整次总墙钟 | 37.00 s | 22.77 s | 含前置启动、纯测试执行与退出回收三段 |
| 阶段 1：绑定 + Next.js 启动 | 3.99 s | 2.91 s | D1/KV 本地迁移 + `next dev` 就绪 |
| 阶段 2：纯浏览器测试执行 | 27.95 s (1.61 case/s) | 14.86 s (3.02 case/s) | 预热后单用例仅 327–608 ms；冷编译路由高达 5.6–7.1 s |
| 阶段 3：子进程回收与清理 | 5.06 s | 5.00 s | 0% CPU 空等子进程退出，占 6 并发总时长 **22.0%** |
| 全树并发峰值 RSS | 4,678 MB (23 进程) | 6,978 MB (42 进程) | 固定底盘 ~3.3 GB + 每增 1 Worker 边际 **+638 MB** |
| 其中：`next-server` (开发服) | 2,860 MB / 64.7 核·秒 | 2,965 MB / 66.2 核·秒 | **独占 56.6%–60.7% 总 CPU 与近 3 GB 固定内存** |
| 其中：`chromium` (无头浏览器) | 1,310 MB / 32.8 核·秒 | 3,104 MB / 41.9 核·秒 | 每增 1 Worker 边际 **+449 MB**（约 4 进程/实例） |
| 其中：`pw_runner` (Node 宿主) | 590 MB / 4.5 核·秒 | 1,345 MB / 6.7 核·秒 | 每增 1 Worker 边际 **+189 MB**（7 个独立 V8 堆） |

### 2.2 同源 45 用例纯框架层对比原型实测

在同一台 M5 Max 上，剥离 `next dev` 编译干扰，对 45 个含异步 DOM 状态变更的隔离 Context 用例实测：

| 方案 | 并发度 | 冷启动 | 总耗时（单用例均值） | 浏览器 RSS | 宿主 RSS | 总峰值 RSS（总进程数） | 相对默认 PW (`w=2`) | 相对同并发 PW (`w=6`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `@playwright/test 1.66.1` | 2 workers | — | 3,359 ms (74.6 ms) | ~830 MB | ~310 MB | **1,140.5 MB** (13p) | 1.00× / 100% | — |
| `@playwright/test 1.66.1` | 6 workers | — | 1,861 ms (41.3 ms) | ~1,920 MB | ~834 MB | **2,753.5 MB** (34p) | 1.80× / 241% | 1.00× / 100% |
| 单 Chrome CDP 多路复用原型 | 2 contexts | 86 ms | 1,480 ms (32.9 ms) | 359.4 MB | 16.3 MB | **375.7 MB** (7p) | **2.27× / 32.9%** | — |
| 单 Chrome CDP 多路复用原型 | 6 contexts | 84 ms | **769 ms** (17.1 ms) | 387.0 MB | 15.9 MB | **402.9 MB** (11p) | **4.37× / 35.3%** | **2.42× / 14.6%** |
| 单 Chrome CDP 多路复用原型 | 12 contexts | 87 ms | **647 ms** (14.4 ms) | 819.8 MB | 16.3 MB | **836.1 MB** (17p) | **5.19× / 73.3%** | **2.88× / 30.4%** |

---

## 3. 阿姆达尔定律边界与双层性能目标

从 §2.1 数据可直接推导出**阿姆达尔定律（Amdahl's Law）铁律**：

$$T_{\text{total}} = T_{\text{boot}} + T_{\text{server\_jit}} + T_{\text{browser\_exec}} + T_{\text{teardown}}$$

$$M_{\text{peak}} \approx M_{\text{server}} + M_{\text{bindings}} + M_{\text{browser}} + M_{\text{runner}}$$

如果被测项目在 E2E 中继续启动 `next dev`（$M_{\text{server}} \approx 2965\text{ MB}$，$T_{\text{boot}} + T_{\text{server\_jit}} + T_{\text{teardown}} \approx 12.4\text{ s}$），即便测试框架把 $T_{\text{browser\_exec}}$ 压缩到 **0 秒**、把 $M_{\text{browser}} + M_{\text{runner}}$ 压缩到 **0 MB**，全命令总耗时也无法低于 12.4s（封顶 2.98×），总内存也无法低于 3.2 GB（封顶 68%）。

因此，Playweft 必须在**框架内核层**与**全链路服务监管层**同时发力，设立分级硬指标：

| 层级与场景 | 基线（Playwright 现状） | 保底红线（4× / 25%） | 冲刺目标（10× / 15%） | 核心达成手段 |
| --- | --- | --- | --- | --- |
| **L-Core 纯框架层**（45 隔离用例，静态/快服） | `w=2`: 3,359 ms / 1,141 MB<br>`w=6`: 1,861 ms / 2,754 MB | **≤ 800 ms** (≥ 4.2×)<br>**≤ 380 MB** (≤ 25%) | **≤ 330 ms** (≥ 10.1×)<br>**≤ 280 MB** (~10% of `w=6`) | `playweftd` 热驻留省去 85ms 冷启动 + 预热 Context 环形池 + 事件驱动 DOM 唤醒 |
| **L-Full 全栈本机开发**（对标 `pew` 45 用例 37.0s / 4,678 MB） | 37.00 s / 4,678 MB | **≤ 8.8 s** (≥ 4.2×)<br>**≤ 1,050 MB** (≤ 22.5%) | **≤ 3.7 s** (10.0× 热态)<br>**≤ 750 MB** (16.0%) | 预构建生产服（`next start` / Rust 内置 SPA 服）+ 静态不可变资源内存缓存 + `playweftd` 热池 + `<20ms` `killpg` 瞬时回收 |
| **L-CI GitHub Actions 4 核容器**（对标全盘 42 仓 P50 54s） | L4 P50 54 s（含装包/启动/测试） | **P50 ≤ 22 s**（纯测试段提速 ≥ 3–4×，重试尖峰清零） | **P50 ≤ 14 s**（复用 B1 产物 + Rust 内置服） | 单 Chrome 受控渲染池 + AIMD 背压限流消灭超时重试 + 0 磁盘 I/O 环形黑匣子 |

---

## 4. 从 4× 迈向 10× 的六级加速瀑布模型

原型脚本仅靠“单 Chrome 多 Context”一项改造就拿到了 4.37×–5.19×。要从 **4× 稳步推向 10×**，Playweft 叠加以下六级物理优化，每一级均消除了 Playwright 架构中的一项真实毫秒级税负：

```text
Playwright 默认基线 (pew 37.0s / 纯框架 3.36s)
  │
  ├─ [级 1] 消灭多进程乘法：单 Bun 宿主 + 单 Chromium 多 Context 共享
  │         省去 W×Node 启动、Babel 编译缓存与 W×Chromium 主进程初始化  ──▶ 达 4.3×
  │
  ├─ [级 2] Context 预热环形池 + 异步后台销毁（Off-Critical-Path Lifecycle）
  │         后台提前备好已 attach 的空白 Context；用例结束立即返回，后台异步 dispose ──▶ 达 5.5×
  │
  ├─ [级 3] 事件驱动 DOM 唤醒取代指数退避轮询（Push over Poll）
  │         淘汰 Playwright [20, 50, 100, 250, 500, 1000ms] 固定睡眠阶梯；
  │         用 MutationObserver + rAF + CDP Runtime.addBinding 实现 <0.3ms 精确唤醒 ──▶ 达 7.0×
  │
  ├─ [级 4] Rust 零拷贝 CDP 状态机 + FFI 融合指令（Fused Action Op）
  │         单次 FFI 调用在 Rust + 页面微内核内闭环完成“定位→6项校验→滚动→CDP 物理点击”，
  │         静态 page.route 在 Rust 层 <50µs 直接短路回包，零 JS 跨界序列化 ──▶ 达 8.2×
  │
  ├─ [级 5] 跨隔离 Context 的不可变静态资源 RAM 缓存（Immutable Asset Cache）
  │         严格隔离 Cookie/Storage/API，但在 Rust 网络层对 /_next/static/*、*.js、*.css、*.woff2
  │         提供零拷贝内存直出，消除 45 个无痕 Context 重复拉取与解析数 MB 前端产物的损耗 ──▶ 达 9.3×
  │
  └─ [级 6] 本机 playweftd 热驻留守护进程 + Rust 极速静态服与 <20ms 进程组瞬时回收
            消灭 85ms 浏览器冷启动、消灭 Node vite preview、消灭 5.0s 收尾空等 ──▶ 突破 10.0×
```

---

## 5. 断舍离技术宪章（Non-Goals）

为换取极致的架构纯度、4×–10× 速度与 ≤25% 内存，Playweft 明确宣布**永久放弃**以下兼容包袱：

1. **零 Node.js 运行时兼容**：宿主最低且唯一锁定 **Bun 1.5.0+**。不使用 Node `child_process` IPC 派发器，不携带 Babel / Pirates / `ts-node` / CommonJS 转换层。
2. **零边缘与跨内核运行时包袱（Chrome-Only Runtime, Multi-Browser via Skill）**：运行时唯一支持 **Chromium（`chromium_headless_shell` / CDP 内核）**；Edge（同为 Chromium）天然共享引擎红利，Safari / WebKit 则**明确不提供运行时浏览器执行保证**，彻底放弃 Firefox Juggler 与 WebKit 补丁分支。跨浏览器兼容性不再靠“每次测试烧十几分钟拉起 WebKit 慢跑”，而是交给配套的 `playweft-safari-edge-guard` Skill 在代码审查阶段静态拦截不兼容的 CSS/JS 写法并交由 Agent 直接修复。
3. **零重型 GUI 与多媒体附属流水线**：不内置 React 版 Trace Viewer、HTML Reporter SPA、Codegen 录制器窗口、FFmpeg 视频编码器、PDF 渲染导出与像素级图像对比（`toHaveScreenshot`）。
4. **零多语言客户端绑定**：不为 Python、Java、.NET、Go 生成跨进程 RPC 驱动包；Rust 内核仅服务于本仓原生 CLI 与 Bun 1.5 测试宿主。
5. **不退化为假 DOM 模拟器**：绝不为了刷跑分而采用 `jsdom`、`happy-dom` 或无真实布局计算的残缺引擎；一切测试必须在真实 Blink 渲染管线上完成。
