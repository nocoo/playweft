# Playweft · 架构与设计文档索引

> **Playweft**（`nocoo/playweft`，MIT License）—— 专为 AI 编码时代打造的极速浏览器端到端测试框架。
> 彻底抛弃历史兼容包袱，原生构建于 **Rust 2024 + Bun 1.5** 之上：**零改兼容主流 Playwright 用例，同分母速度 4× 保底、热态冲刺 10×，资源消耗压至 ≤ 25%**。

## 核心宣言：不削足适履，用 AI Skill 左移取代运行时交税

传统浏览器测试框架为了迁就历史包袱与边缘环境，让每一次测试运行都背负着多进程 Node 转译、多套独立浏览器实例、指数退避轮询以及重型人类 GUI 报告的成本。

Playweft 确立三条鲜明的开源原则：

1. **运行时极致纯粹（Chrome 唯一运行时承诺）**：唯一锁定 **Bun 1.5.0+ 宿主（按需轻量 Bun `Worker` 车道隔离模块状态）+ Rust 2024 原生多路复用内核 + 单/双实例锁定版本 `chromium_headless_shell` 多 Context 共享**。真 Blink 渲染、真 CSS 布局、分动作物理可交互性校验与真 CDP 输入事件，**100% 等价测试有效性与覆盖率，绝不退化为假 DOM**。
2. **跨端隐患与坏味道左移给 5 套官方 AI Skills**：**运行时仅对 Chrome 提供执行保证，Edge / Safari 均不作运行时承诺**，而是由配套的 `playweft-safari-edge-guard` Skill 静态扫描源码中的跨端陷阱并给出保留业务语义的修复建议；默认兼容模式 100% 尊重原有用例边界与判定，同时提供 `playweft-prebuilt-wiring`、`playweft-author`、`playweft-validity`、`playweft-migrate` 助 Agent 写出快 10 倍的高质量代码。
3. **双极端硬件自适应**：基于层级 `cgroup v2` / Apple Silicon 硬件探针与真实 CDP `response.timing` 的完备四态 **AIMD 闭环控制器 + 导航双闸整形器**，在 4 核 GitHub Actions 弱机上自动退避防踩踏，在 18 核 / 128 GB M5 Max 工作站上结合 `playweftd` 单实例租约守护进程榨干多核吞吐。

---

## 编号设计文档目录

本目录遵循严格有序编号文档规范（`docs/NN-slug.md`），构成 Playweft 从物理性能模型、跨界内存安全协议到四轨同分母验收的完整工程蓝图：

| 编号 | 文档 | 核心解决的问题与关键契约 | 状态 |
| --- | --- | --- | --- |
| [01](./01-vision-and-performance-model.md) | **愿景、实测基线与 4×→10× 物理性能模型** | 10Hz 全进程树实测账单（区分同刻全树峰值与分桶异时峰值）、阿姆达尔定律下界、单一权威四轨同分母硬门禁表（Track A/B1/B2/C/D）、六级加速假设模型与七大“反削足适履”设计反转 | v1.1-draft |
| [02](./02-rust-bun-hybrid-architecture.md) | **Rust 2024 + Bun 1.5 双核混合运行时架构** | Cargo + Bun Monorepo 拓扑、`optionalDependencies` 双平台交付与浏览器修订号锁定、24 字节自然对齐 `pw_submit` 同步拷贝与 `socketpair` Dekker 无漏唤醒、FD3/FD4 NUL 分帧、`playweftd` 租约/DRR 调度与 Teardown 后置进程组收割 | v1.1-draft |
| [03](./03-cdp-multiplexing-and-dom-kernel.md) | **单浏览器 CDP 多路复用、层级 Session 与多信号 DOM 微内核** | 五级 `BrowserEpoch→Frame` 递归 Auto-Attach 隔离树、物理槽位+RSS 双重硬限额预热池、`projects.dependencies`/`storageState` 屏障、`executionContextName` 严格隐藏的 `__pw_wake` 多信号唤醒与分动作可交互性矩阵 | v1.1-draft |
| [04](./04-api-compatibility-and-pruning.md) | **Drop-in 兼容契约、Runner 隔离语义与网络规范** | 尊重 `workers: 1`/`serial`/`test.use` 词法栈与轻量 Bun `Worker` 模块隔离、167 个公开符号项到 28 个 Opcode 的精确映射、Strict Mode 与 `.not` 逐次求反、`OP_SUBSCRIBE` 事件序列屏障、双轨 Cookie 罐与默认关闭的构建清单缓存 | v1.1-draft |
| [05](./05-bimodal-adaptive-scheduler.md) | **双极端硬件自适应调度器** | 祖先链 `cgroup v2` 与 Apple Silicon 全覆盖分档、基于真实 CDP `response.timing` 与在途年龄的多信号反馈、含 500ms 独立恢复定时器的完备四态 AIMD 状态转移表及导航信号量+速率桶双闸 | v1.1-draft |
| [06](./06-ai-native-diagnostics-and-skills.md) | **AI-Native 零噪音诊断协议与五套 Skills 左移体系** | 绿路径记录器零磁盘 I/O、2048B 硬限长脱敏且经 `Bun.YAML.parse` 校验合法的诊断帧 Schema，以及 `safari-edge-guard` / `author` / `prebuilt-wiring` / `validity` / `migrate` 五套官方 Skills 语义安全边界 | v1.1-draft |
| [07](./07-roadmap-and-verification-gates.md) | **分阶段实施路线图、同分母门禁与对账验收** | M0–M3 交付物与硬性止损门禁（严禁跳检刷分或混算收益）、`pew` 双引擎故障差分与源码覆盖率对账、≥50 仓兼容清单及仓库自身 Rust 2024 + Bun 1.5 质量门禁 | v1.1-draft |

---

## 阅读建议

- **先看性能账单、四轨同分母门禁与设计哲学**：读 [01](./01-vision-and-performance-model.md) 与 [06](./06-ai-native-diagnostics-and-skills.md)。
- **审视跨界安全协议、CDP 隔离与调度算法**：按顺序读 [02](./02-rust-bun-hybrid-architecture.md) → [03](./03-cdp-multiplexing-and-dom-kernel.md) → [04](./04-api-compatibility-and-pruning.md) → [05](./05-bimodal-adaptive-scheduler.md)。
- **核对里程碑止损线与双引擎对账方案**：读 [07](./07-roadmap-and-verification-gates.md)。
