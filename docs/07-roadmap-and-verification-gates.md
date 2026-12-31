# 07 · 分阶段实施路线图、基准门禁与生死线验收

> 状态：v1.0-draft（2026-12-31）
> 适用范围：里程碑划分、硬性量化止损线（Kill Criteria）、自举质量体系与开源发布规范

## 1. 总体推进策略：以 `pew` 为磨刀石，设硬性生死线

Playweft 不做漫无目的的大而全铺摊子开发，而是采用**“实测基准驱动、不达标即停机重构”**的四阶段推进路线。全盘用例最多、架构最典型的 **`pew`（45 个全栈浏览器用例）** 作为全程一号验收标杆。

```text
M0 内核尖刀原型 (第 1 周)
  │ 生死线：纯框架层 ≥ 4.5× 提速、内存 ≤ 20%、真 CDP 6 步可交互校验跑通 pew 首个 spec
  ▼
M1 pew 45 用例零改全通与 10× 热态冲刺 (第 2–3 周)
  │ 生死线：pew 45/45 零改全绿；冷态 ≤ 8.5s (>4.3×)，playweftd 热态+预构建 ≤ 3.7s (10×)，RSS < 850MB
  ▼
M2 全盘 50 仓兼容扩展与双极端 AIMD 调度 (第 4–5 周)
  │ 生死线：GHA 4 核 L4 P50 ≤ 20s 零抖动；内置 Rust SPA 服、WebSocket 路由与 @axe-core 垫片就绪
  ▼
M3 AI 因果诊断协议、5 套官方 Skills 与 MIT v0.1 开源发布 (第 6 周)
  │ 生死线：check-compat Safari/Edge 静态审查器 < 80ms；双平台预编译二进制发布 + base-ci 集成
```

---

## 2. 四大里程碑详细交付物与验收标准

### 2.1 M0 · 内核尖刀原型（Kernel Spike）

- **核心交付**：
  1. 初始化 Cargo Workspace（Rust 1.97+，`edition = "2024"`）与 Bun 1.5 Workspace。
  2. 实现 `playweft-cdp`（`--remote-debugging-pipe` 裸管道 + `simd-json` 零拷贝分发）与 `WarmContextPool` 预热环形池。
  3. 裁剪打包 `< 30 KB` 的 `injected/` 页面微内核（含 Apache-2.0 ARIA Role/Name 计算核、6 步物理可交互性检查、`MutationObserver` + `__pw_wake` 零睡眠推送唤醒）。
  4. 打通 `bun:ffi` 二进制指令帧，跑通 `goto`、`getByRole`、`click`、`fill`、`toBeVisible`、`toContainText`。
- **硬性止损门禁（Kill Gate）**：
  - 在包含完整 6 步可交互性校验与真实 CDP `Input.dispatchMouseEvent` 的前提下，45 用例标准基准耗时必须 **≤ 750 ms**（即相对 Playwright 默认 `w=2` 3,359 ms 提速 **≥ 4.48×**），全树峰值内存 **≤ 380 MB**。若加入完整校验后退化至 `< 3.5×`，必须先优化 FFI 批处理与静态元素稳定性快速跳过逻辑，严禁带病进入 M1。

### 2.2 M1 · `pew` 全量 45 用例 Drop-in 通关与 10× 冲刺

- **核心交付**：
  1. 补齐 Tier-1 核心 API（`page.route` 静态短路与动态回调、`APIRequestContext` Rust `reqwest` Cookie 同步、`page.clock` 虚拟时钟、19 个异步 DOM 断言 + `bun:test` 同步断言透传）。
  2. 实现 `playweft-network` 跨无痕 Context 的不可变静态资源 RAM 缓存（`/_next/static/**` 零拷贝秒回）。
  3. 实现 `playweft-server` 确定性进程组收割器（`< 20 ms` `killpg`）与 `playweftd` 本机热驻留守护进程。
- **验收门禁**：
  - `pew` 仓库业务测试代码 **0 行修改**（仅切换依赖 + 用 `playweft-prebuilt-wiring` 将开发态 `next dev` 切为预构建服务），**45/45 连续跑 20 轮 100% 全绿零 Flaky**；
  - 有效性与故障注入对账：故意注入 5 处业务破坏（弹窗遮罩挡住按钮、API 返 500、列表少渲染 1 项、按钮设 `disabled`、路由重定向错误），Playweft 必须 **5/5 100% 精准标红拦截**（与 Playwright 有效性完全一致）；
  - 本机冷启动全命令总墙钟 **≤ 8.5 s**（相对 37.0s 达 **4.35×+**），`playweftd` 热池模式总墙钟 **≤ 3.7 s（达成 10.0× 目标！）**，全树总内存 **≤ 850 MB**（≤ 原 4,678 MB 的 **18.2%**）。

### 2.3 M2 · 双极端自适应调度与 50 仓批量验证

- **核心交付**：
  1. 实现 `playweft-scheduler`（Linux `cgroup v2` / PSI 与 macOS Mach 内存探针 + TTFB/RTT 四态 AIMD 控制器 + 导航洪峰整形令牌桶 + 智能故障分类 `deferred` 重试 + `{ lock }` 命名锁）。
  2. 实现 `playweft-server` 内置 2 MB Rust `hyper` 极速 SPA 静态服务器（直接替代 30+ 个 Vite/React 仓的 `vite preview`）。
  3. 补齐 `routeWebSocket`（覆盖 `eagle` / `mico` / `roso`）与内置 `@axe-core/playwright` 零拷贝字节码注入垫片（覆盖 8 个无障碍审计仓）。
- **验收门禁**：
  - 选取 10 个代表性个人仓（重型 Next.js `pew`/`zhe`/`ai-arsenal`、重型 Worker+SPA `otter`/`roso`/`xray`、组件库/静态站 `lizheng.dev`/`mao`、无障碍审计仓 `archy`/`geekhub`）在 GitHub Actions `ubuntu-latest` 实跑：L4 净执行耗时中位数 **下降 ≥ 60%**，连续 10 次触发 **0 次超时重试放大**。

### 2.4 M3 · AI 诊断协议、5 套官方 Skills 与开源发布

- **核心交付**：
  1. 落地 `playweft-recorder` 内存环形黑匣子与 `< 2 KB` YAML/JSONL 因果失败帧。
  2. 交付 `playweft check-compat` 极速跨浏览器（Safari/WebKit/Edge）静态扫描命令及全部 **5 套官方 Skills**（`safari-edge-guard`、`author`、`prebuilt-wiring`、`validity`、`migrate`）。
  3. 完成双平台原生包构建与发布流水线（`@nocoo/playweft` + `@nocoo/playweft-darwin-arm64` + `@nocoo/playweft-linux-x64-gnu`），接入 `base-ci` `setup-playweft` 薄动作。

---

## 3. Playweft 自身仓库的质量与工程标准

作为一个测试框架开源项目，`nocoo/playweft` 自身必须执行最严苛的现代工具链标准：

1. **纯血工具链**：
   - TypeScript 侧 100% 采用 **Bun 1.5.0+** 原生 `bun fmt`、`bun lint --max-warnings=0`、`bun check`、`bun test --coverage` 与 `bun build --library`（零 ESLint、零 Prettier、零 tsc 运行时转译依赖）。
   - Rust 侧 100% 采用 **Rust 2024 Edition**（`rustc >= 1.97`），开启 `#![deny(clippy::all, unsafe_op_in_unsafe_fn)]`（仅 `playweft-ffi` 边界允许经 `miri` / 契约测试核验的最小 `unsafe extern "C"` 块），`cargo nextest` / `cargo test` 核心状态机覆盖率 ≥ 90%。
2. **性能回归硬门禁（Benchmark Gate）**：
   - 仓库内置 `benches/` 45 用例标准微基准套件；任何 PR 若导致单 Context 调度开销回退 `> 10%` 或空闲内存增长 `> 15 MB`，CI 直接阻断合并。
3. **浏览器二进制零重复下载**：
   - 默认直接识别并复用本机及 CI 现有的 `PLAYWRIGHT_BROWSERS_PATH`（macOS `~/Library/Caches/ms-playwright`、Linux `~/.cache/ms-playwright`）中的 `chromium_headless_shell-*`；缺失时由 `playweft install` 仅拉取单一精简版 `chromium_headless_shell`（体积比完整 Chrome + FFmpeg 小 50%+，彻底不装 WebKit/Firefox）。
