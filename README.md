<h1 align="center">playweft</h1>
<p align="center">面向开发者与 AI 编码工作流的零改兼容极速 Chromium 端到端测试框架，原生构建于 Rust 2024 与 Bun 1.5。</p>
<p align="center"><a href="docs/README.en.md">English</a></p>

## 这是什么

`playweft`（`@nocoo/playweft`）是一个零第三方运行时 JS 依赖、兼容 `@playwright/test` 主流 Chromium 用例的端到端浏览器测试框架。它通过单进程 `chromium_headless_shell` 的 `--remote-debugging-pipe`（FD3/FD4）在 Rust 2024 内核中多路复用隔离的 `BrowserContext`，并配合驻留热浏览器守护进程 `playweftd` 与默认进程内异步车道（`--isolate-workers` 可选隔离 Worker，`{ lock }` 自动隔离）执行 `.spec.ts` / `.test.ts` 用例。

项目面向现代 Web 应用与 AI 辅助编码闭环：测试代码无需改写即可直接运行，同时明确限定仅把 Chrome（`chromium_headless_shell`）作为唯一浏览器运行时目标；Safari 与 Edge 兼容性问题改由静态扫描命令 `playweft check-compat` 左移发现，并提供 5 套职责正交的 Agent Skills 帮助用户项目消除 `dev server`、重复导航与串行瓶颈。

## 功能

- **零改 `.spec.ts` 切换与零运行时 JS 依赖**：覆盖 `test`、`expect`、`Page`、`Frame`、`Locator`、`BrowserContext`、`Clock`（`install`/`pauseAt`/`fastForward`/`runFor`/`resume`）、`Route`、`APIRequestContext`、`Keyboard`、`Mouse` 与 `devices` 等核心公开符号，内置完整 Mozilla PSL（11,397 条规则、按需解压），零第三方 npm 运行时依赖；通过 269 条上游 Playwright 官方一致性测试与真实 45 用例 Next.js 项目（`pew` 45/45）验证。
- **单浏览器 CDP 多路复用与热守护进程**：`playweftd` 通过用户私有 UDS 管理常驻热 `chromium_headless_shell`、SHA-256 微内核指纹校验、CSPRNG 会话令牌、连接级 `RunLease` 自动回收与流水线化 `target_swap` Context 复用；在 45 用例同分母隔离浏览器基准（`N=20`）中：`w=1` 达 `544.3 ms`（`6.17x` vs PW `w=2`）且峰值内存仅 `263.4 MB`（`23.1%`），`w=2` 达 `357.8 ms`（`9.39x`，最佳 `10.01x`），`w=4` 达 `267.0 ms`（`12.58x`），`w=6` 达 `254.4 ms`（`7.31x` vs PW `w=6`、`13.20x` vs PW `w=2`，内存 `28.6%`）。
- **双极端硬件自适应调度**：基于非负饱和内存与文件描述符预算以及四态 `R_ttfb` AIMD 闭环控制器，支持 `workers: "adaptive"`（CLI `--workers=adaptive` 可覆盖固定配置），在受限 CI 容器与多核本地工作站之间自动调节并发水位。
- **隔离世界 DOM 微内核与真浏览器语义**：选择器解析运行在独立 CDP Isolated World 中以规避页面原型污染，`Locator.evaluate` 桥接回主世界执行，保留真实 Blink 布局、命中检测、兄弟动画两帧稳定性校验与逐事件输入序列。
- **AI-Native 零噪音诊断与左移守卫**：`--reporter=ai` / `--reporter=jsonl` 在全绿运行时录制器磁盘写入为 `0 B`；失败时输出严格 `<= 2,048 B`（UTF-8）且包含因果事件链（`dt_ms <= 0`）、受控词表 `heuristic_hint` 与 `test.step()` 定位的结构化诊断帧；内置 `playweft audit` 套件反模式与路由缺口分析、`playweft check-compat`（8 条 Safari/Edge 规则）、`webServer.staticDir` 零子进程静态服务、`use: { strictReadiness }` 与 `describe.configure({ lock })`。
- **5 套正交用户项目 Agent Skills**：仓库根目录 `skills/` 提供覆盖迁移、存量重构、覆盖率架构、预构建服务端接线与跨端静态守卫的 5 套专业 Skill，帮助 AI 编码助手在消费项目中实现覆盖率与速度双赢。
- **Node 入口透明重入**：`cli.js` 在被 `node` 调用时自动重入 `bun`，兼容硬编码 `node node_modules/@playwright/test/cli.js` 的既有脚本。

## 使用

环境前提：已安装 **Bun 1.5.0+**，且本机 Playwright 浏览器缓存（默认 macOS `~/Library/Caches/ms-playwright`、Linux `~/.cache/ms-playwright`，或由 `PLAYWRIGHT_BROWSERS_PATH` 指定）中存在 `chromium_headless_shell`（缺失时引擎会自动加锁拉取）。

在消费项目中把 `@playwright/test` 指向 `@nocoo/playweft` 即可保持原有 `import { test, expect } from "@playwright/test"` 不变：

```json
{
  "devDependencies": {
    "@playwright/test": "npm:@nocoo/playweft@^0.2.0"
  }
}
```

最小用例示例（`e2e/smoke.spec.ts`）：

```ts
import { expect, test } from "@playwright/test";

test("renders interactive counter", async ({ page }) => {
  await page.setContent(`
    <main>
      <button type="button" onclick="this.nextElementSibling.textContent = '1'">Increment</button>
      <output aria-label="Count">0</output>
    </main>
  `);
  await page.getByRole("button", { name: "Increment" }).click();
  await expect(page.getByLabel("Count")).toHaveText("1");
});
```

常用 CLI 命令：

```bash
# 运行测试套件（支持 --config、--workers=adaptive、--reporter=ai、--isolate-workers、--grep、--shard、--list 等）
bunx playwright test --reporter=ai

# 扫描既有测试套件的速度反模式与路由覆盖缺口
bunx playweft audit . --json

# 静态扫描源码中的 Safari / Edge 兼容性隐患（支持 .ts/.tsx/.js/.jsx/.css/.vue/.svelte/.astro）
bunx playweft check-compat src --json

# 查看或停止本机常驻热浏览器守护进程 playweftd
bunx playweft daemon status
bunx playweft daemon stop
```

用户项目 Agent Skills（位于 `skills/`）：

- [playweft-migrate](skills/playweft-migrate/SKILL.md)：零改依赖切换、Chromium 逐用例对账基线与 `--reporter=ai` 诊断排障。
- [playweft-refactor-orthogonal](skills/playweft-refactor-orthogonal/SKILL.md)：存量套件去重、失败边界拆分、自动重试断言、`{ lock }` 与 `page.clock` 重构。
- [playweft-coverage-architect](skills/playweft-coverage-architect/SKILL.md)：从零启动或扩充覆盖率、风险分层路由（Tier 1 单元 / Tier 2 `{ request }` / Tier 3 `{ page }`）与 `strictReadiness`。
- [playweft-prebuilt-wiring](skills/playweft-prebuilt-wiring/SKILL.md)：`webServer.staticDir` 零子进程静态服务与预构建 SSR/Standalone 服务端接线。
- [playweft-safari-edge-guard](skills/playweft-safari-edge-guard/SKILL.md)：8 条 Safari/Edge 静态兼容性守卫规则、保语义修复与 CI 门禁。

## 开发

本仓库为 Rust + Bun 混合工作区，首次克隆需构建原生动态库与守护进程二进制，并启用仓库 Git hooks：

```bash
git config core.hooksPath .githooks
bun install --frozen-lockfile
bun run build:rust
```

常用开发与发布脚本：

```bash
# 代码格式化与全量静态检查（bun fmt + bun lint + tsc + cargo fmt + clippy）
bun run format:write
bun run check

# 预览或执行自动版本递增与 GitHub Release 发布（patch 默认 / minor / major）
bun run release -- --dry-run
```

影响运行行为的常用环境变量：

- `PLAYWRIGHT_BROWSERS_PATH`：自定义 `chromium_headless_shell` 缓存目录。
- `PLAYWEFT_CHROMIUM_EXECUTABLE`：显式指定 `chromium_headless_shell` 可执行文件路径。
- `PLAYWEFT_NO_DAEMON=1`：跳过 `playweftd` UDS 守护进程，强制使用进程内 FFI 直连模式。
- `PLAYWEFT_ISOLATE_WORKERS=1`：强制所有非锁用例使用独立 Bun `Worker` 线程隔离执行。
- `PLAYWEFT_DAEMON_DIR`：自定义 `playweftd` 套接字与锁文件目录（须为当前用户私有 `0700` 目录）。

## 测试

运行测试前请先执行 `bun run build:rust`，确保 `packages/playweft/native/` 下包含最新编译的 `libplayweft`、`playweftd` 与 `playweft-watchdog`：

```bash
# Rust 工作区单元测试（含真实 chromium_headless_shell 管道与多路复用测试）
bun run test:rust

# Bun 单元测试与 LCOV 覆盖率校验
bun run test
bun run test:coverage

# 自举端到端测试与 269 条上游 Playwright 官方一致性测试
bun run test:e2e
bun run test:upstream

# 独立临时目录打包（.tgz）消费者安装冒烟与同分母基准门禁
bun run verify:pack
bun run bench:b1
```

## 技术栈

- **Rust 2024（MSRV 1.97）**：`playweft-protocol`（24B 定长二进制帧与 `LargeBlobRef`）、`playweft-cdp`（FD3/FD4 CDP 多路复用与目标隔离）、`playweft-scheduler`（四态 `R_ttfb` AIMD 调度器）、`playweft-recorder`（`<= 2,048 B` 五级裁剪诊断帧）、`playweft-ffi`（`cdylib` C ABI）、`playweft-daemon`（`playweftd` 热守护进程）与 `playweft-watchdog`（孤儿浏览器进程 EOF 收割器）。
- **Bun 1.5.0+**：TypeScript 运行时、`bun:ffi` 原生绑定、进程内异步车道与可选 `Worker` 并行运行器、内置 `Bun.serve` 静态服务、`bun:test` 单测与打包验证。
- **Chromium Headless Shell**：唯一浏览器目标，通过 `--remote-debugging-pipe` 提供真实 Blink 渲染与输入分发。

## 文档

- [架构与设计文档索引](docs/README.md)
  - [01 · 愿景、实测基线与 4x->10x 物理性能模型](docs/01-vision-and-performance-model.md)
  - [02 · Rust 2024 + Bun 1.5 双核混合运行时架构](docs/02-rust-bun-hybrid-architecture.md)
  - [03 · 单浏览器 CDP 多路复用与 DOM 微内核](docs/03-cdp-multiplexing-and-dom-kernel.md)
  - [04 · Drop-in 兼容契约、精确符号清单与线性化网络规范](docs/04-api-compatibility-and-pruning.md)
  - [05 · 双极端硬件自适应调度器](docs/05-bimodal-adaptive-scheduler.md)
  - [06 · AI-Native 零噪音诊断协议与五套 Skills 左移体系](docs/06-ai-native-diagnostics-and-skills.md)
  - [07 · 分阶段实施路线图与全量对账验收](docs/07-roadmap-and-verification-gates.md)
- [仓库工程手册（AGENTS.md）](AGENTS.md) · [变更日志（CHANGELOG.md）](CHANGELOG.md) · [事故复盘（Retrospective.md）](Retrospective.md)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。第三方依赖与上游一致性测试资产声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [e2e/upstream/NOTICE.md](e2e/upstream/NOTICE.md)。
