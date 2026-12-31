# Playweft · 架构与设计文档索引

> **Playweft**（`nocoo/playweft`，MIT License）—— 专为 AI 编码时代打造的极速浏览器端到端测试框架。
> 彻底抛弃历史兼容包袱，原生构建于 **Rust 2024 + Bun 1.5** 之上：**零改兼容主流 Playwright 用例，速度 4× 起步、冲刺 10×，资源消耗压至 ≤ 25%**。

## 核心宣言：不削足适履，用 AI Skill 左移取代运行时交税

传统浏览器测试框架为了迁就人类的坏习惯与边缘浏览器，让**每一次**测试运行都背负着多进程 Node 转译、多套浏览器实例并发启动、WebKit/Firefox 跨内核慢跑、指数退避空睡以及数十 MB 人类 GUI 报告的沉重税负。

Playweft 反其道而行之：

1. **运行时极致纯粹**：唯一锁定 **Bun 1.5 单进程宿主 + Rust 2024 原生多路复用内核 + 单实例无头 Chrome（`chromium_headless_shell`）多 Context 共享**。真 Blink 渲染、真 CSS 布局、真 CDP 物理输入命中，**100% 等价有效性，拒绝假 DOM**。
2. **兼容与坏味道左移给 AI Skills**：不跑 WebKit/Safari（Edge 同源天然兼容），但配套 `playweft-safari-edge-guard` Skill 静态揪出 Safari/Edge 不兼容的 CSS/WebAPI 写法让 Agent 顺手根治；不纵容 `next dev` 与 `waitForTimeout`，配套 Skills 指导 Agent 接预构建服务、用虚拟时钟与内聚旅程，直接拿走 **10× 以上**的研发提速收益。
3. **双极端硬件自适应**：基于 Linux `cgroup v2` / macOS Mach 探针与服务端 TTFB 的 **AIMD 闭环控制器**，在 4 核 GitHub Actions 弱机上自动限流防踩踏，在 18 核 / 128 GB M5 Max 工作站上结合 `playweftd` 常驻热浏览器池自动榨干多核吞吐。

---

## 编号设计文档目录

本目录采用严格有序编号文档规范（`docs/NN-slug.md`），构成 Playweft 从物理性能模型到落地验收的完整工程蓝图：

| 编号 | 文档 | 核心解决的问题与关键指标 | 状态 |
| --- | --- | --- | --- |
| [01](./01-vision-and-performance-model.md) | **愿景、实测基线与 4×→10× 物理性能模型** | 基于 53 仓与 `pew` 45 全栈用例的 10Hz 实测账单、阿姆达尔定律边界、六级加速瀑布模型与七大“反削足适履”设计反转 | v1.0-draft |
| [02](./02-rust-bun-hybrid-architecture.md) | **Rust 2024 + Bun 1.5 双核混合运行时架构** | Cargo + Bun Monorepo 拓扑、`--remote-debugging-pipe` + `simd-json` 零拷贝传输、零 JSON `bun:ffi` 二进制融合指令帧、`playweftd` 常驻热守护与 `<20ms` 进程组瞬时收割 | v1.0-draft |
| [03](./03-cdp-multiplexing-and-dom-kernel.md) | **单浏览器 CDP 多路复用、预热池与事件驱动 DOM 微内核** | `BrowserContext` 无痕隔离等价性、`<0.05ms` 预热环形池、`MutationObserver` + `__pw_wake` 零睡眠事件推送（消灭退避轮询税）、Apache-2.0 ARIA 语义核与 6 步真物理输入校验 | v1.0-draft |
| [04](./04-api-compatibility-and-pruning.md) | **Drop-in 兼容契约、80% 激进裁剪与网络加速规范** | `npm:@nocoo/playweft` 零改代码接入、覆盖 50/53 仓的 ~85 个一等 API 契约、明确裁剪清单、Rust `<50µs` 静态 `page.route` 短路与跨 Context 不可变静态资源 RAM 缓存 | v1.0-draft |
| [05](./05-bimodal-adaptive-scheduler.md) | **双极端硬件自适应调度器** | `cgroup v2` / PSI 与 Apple Silicon 探针、基于服务端 TTFB 的四态 AIMD 动态并发算法、导航洪峰令牌桶、智能故障分类 `deferred` 重试与跨仓共享舰队模式 | v1.0-draft |
| [06](./06-ai-native-diagnostics-and-skills.md) | **AI-Native 零噪音诊断协议与个性的 Skills 左移体系** | 通过零磁盘 I/O 环形黑匣子、`<2 KB` YAML 因果失败帧，以及 `safari-edge-guard` / `author` / `prebuilt-wiring` / `validity` / `migrate` 五套官方 AI Skills 详设 | v1.0-draft |
| [07](./07-roadmap-and-verification-gates.md) | **分阶段实施路线图、基准门禁与生死线验收** | M0–M3 四阶段交付计划、硬性量化止损门禁（Kill Criteria）、`pew` 20 轮零抖动与故障注入对账验收，以及仓库自身 Rust 2024 + Bun 1.5 质量规范 | v1.0-draft |

---

## 阅读建议

- **先看性能账单与取舍逻辑**：读 [01](./01-vision-and-performance-model.md) 与 [06](./06-ai-native-diagnostics-and-skills.md)。
- **审视内核实现与边界**：按顺序读 [02](./02-rust-bun-hybrid-architecture.md) → [03](./03-cdp-multiplexing-and-dom-kernel.md) → [04](./04-api-compatibility-and-pruning.md) → [05](./05-bimodal-adaptive-scheduler.md)。
- **确认里程碑与开工门禁**：读 [07](./07-roadmap-and-verification-gates.md)。
