# Playweft · 架构与设计文档索引

> **Playweft**（`nocoo/playweft`，MIT License）—— 专为 AI 编码时代打造的极速浏览器端到端测试框架。
> 彻底抛弃历史兼容包袱，原生构建于 **Rust 2024 + Bun 1.5** 之上：**零改兼容主流 Playwright 用例，同分母速度 4× 保底、热态冲刺 10×，资源消耗压至 ≤ 25%**。

## 核心宣言：不削足适履，用 AI Skill 左移取代运行时交税

Playweft 确立三条鲜明的开源原则：

1. **运行时极致纯粹（Chrome 唯一运行时承诺）**：唯一锁定 **Bun 1.5.0+ 宿主（多 Bun `Worker` 独立 `Port` 隔离车道）+ Rust 2024 原生多路复用内核 + 锁定修订号 `chromium_headless_shell` 多 Context 共享**。真 Blink 渲染、真 CSS 布局、逐事件对齐的分动作可交互性校验（含真实 `TouchEvent` / `KeyEvent` / `MouseEvent`），**100% 等价测试有效性与同源覆盖集合，绝不退化为假 DOM**。
2. **跨端隐患与坏味道左移给 5 套官方 AI Skills**：**运行时仅对 Chrome 提供执行保证，Edge / Safari 均不作运行时承诺**，改由 `playweft-safari-edge-guard` Skill 静态扫描跨端陷阱并给出保留业务语义的修复建议；默认兼容模式 100% 尊重原有用例边界与判定，配套 `playweft-prebuilt-wiring`、`playweft-author`、`playweft-validity`、`playweft-migrate` 助 Agent 写出快 10 倍的高质量代码。
3. **双极端硬件自适应与零噪音 AI 诊断**：基于层级 `cgroup v2` / Apple Silicon 非负饱和硬预算与带在态锁存守卫的四态 **AIMD 闭环控制器**，在 4 核 GitHub Actions 弱机与 18 核 / 128 GB M5 Max 强机两端自适应寻优；失败直出严格 **`≤ 2,048 B（2 KiB UTF-8，含 `\n`）`** 的机器可解析诊断帧。

---

## 编号设计文档目录

| 编号 | 文档 | 核心解决的问题与关键契约 | 状态 |
| --- | --- | --- | --- |
| [01](./01-vision-and-performance-model.md) | **愿景、实测基线与 4×→10× 物理性能模型** | 10Hz 同刻子树/全树峰值与分桶异时峰值严格分离、单轮联合得分 $s_i \le 1.0$ 门禁判据、单一权威四轨基准表（Track A/B1/B2/C/D 统一 ≥4.00× & ≤25%）与七大设计反转 | v1.3-final |
| [02](./02-rust-bun-hybrid-architecture.md) | **Rust 2024 + Bun 1.5 双核混合运行时架构** | Per-Worker 独立 `Port` 与 `Arc<OwnedFd>` 关口、24B 逐字节帧与 16B `LargeBlobRef`、入队/在途分离 `WriteCredit`、三态超时、单层 `JoinSet` Panic 监管、`playweftd` 单实例租约与 `playweft-watchdog` 仅持读端 EOF 收割 | v1.3-final |
| [03](./03-cdp-multiplexing-and-dom-kernel.md) | **单浏览器 CDP 多路复用、目标类型能力矩阵与 DOM 微内核** | 四元组全局上下文键、按 Target 类型分化初始化、有界租赁熔断、正常销毁与崩溃分离、一次性引导页 IndexedDB 状态还原、`dblclick`/`tap`/`fill`/`type` 逐事件对齐与 Axe 子帧 `256 MiB` 分块契约 | v1.3-final |
| [04](./04-api-compatibility-and-pruning.md) | **Drop-in 兼容契约、精确符号清单与线性化网络规范** | 全局×项目双 `workers` 硬上限、188 个公开符号到 28 个主 Opcode 精确映射、重载级 Strict/`.not` 真值表、跨子帧归并 `page_event_seq` 水位、双轨 Cookie 罐、Page 级路由缓存隔离与服务端静态文件内存服 | v1.3-final |
| [05](./05-bimodal-adaptive-scheduler.md) | **双极端硬件自适应调度器** | 动态非负饱和硬预算、互斥三档画像、`response.timing` 互斥四分支归并、前置 `DRAIN` 30s 截止检查与防连砍的四态 AIMD 单步总函数及跨文档 HTTP(S) 导航终局归还双闸 | v1.3-final |
| [06](./06-ai-native-diagnostics-and-skills.md) | **AI-Native 零噪音诊断协议与五套 Skills 左移体系** | 定长 ASCII 核心归属头、统一 `untrusted_evidence` 容器、含预证明 `< 280 B` Stage-5 紧急兜底帧的 `≤ 2,048 B（2 KiB，含 \n）` 五级裁剪算法与五套官方 Skills | v1.3-final |
| [07](./07-roadmap-and-verification-gates.md) | **分阶段实施路线图、同分母联合门禁与全量对账验收** | M0 协议前置必过单测、50Hz 单轮联合得分 $s_i \le 1.0$ 门禁（含 Track D 全仓 ≥4.00×）、≥50 仓逐例结果与同源覆盖集合对账、Axe 子帧违规注入与空缓存一步通关验收 | v1.3-final |

---

## 阅读建议

- **先看性能账单、联合得分门禁与设计哲学**：读 [01](./01-vision-and-performance-model.md) 与 [06](./06-ai-native-diagnostics-and-skills.md)。
- **审视跨界安全协议、CDP 隔离与调度总函数**：按顺序读 [02](./02-rust-bun-hybrid-architecture.md) → [03](./03-cdp-multiplexing-and-dom-kernel.md) → [04](./04-api-compatibility-and-pruning.md) → [05](./05-bimodal-adaptive-scheduler.md)。
- **核对里程碑前置契约单测与全量对账方案**：读 [07](./07-roadmap-and-verification-gates.md)。
