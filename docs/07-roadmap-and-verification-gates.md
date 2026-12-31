# 07 · 分阶段实施路线图、同分母门禁与对账验收

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：M0–M3 里程碑、与 `docs/01` 严格同源的四轨硬门禁、≥50 仓兼容矩阵与代码覆盖率对账

## 1. 总体推进策略：同分母硬阻断，严禁混测或跳检充数

Playweft 按 **M0 → M1 → M2 → M3** 四阶段推进，所有性能与资源验收严格引用 **`docs/01` §3 单一权威四轨基准表**（同一运行必须同时通过速度与全树峰值 RSS 门禁，同时上报累计 CPU 核·秒与进程/FD 峰值；任一硬门禁未过立即阻断进入下一阶段，**严禁通过跳过可交互性校验或混入未声明的服务改造来虚增跑分**）。

```text
M0 内核与安全协议尖刀原型 (第 1 周)
  │ 硬门禁：FFI 压力零内存错误 + 完整分动作校验下同时过 Track B1 (≤839ms & ≤285MB) 与 Track B2 (≤740ms & ≤688MB)
  ▼
M1 pew 45 用例分轨对账与 10× 热态冲刺 (第 2–3 周)
  │ 硬门禁：Track A 纯换芯 100% 行为/覆盖集合一致；Track C 冷态 ≤8.50s & ≤1050MB，热态冲刺 ≤3.70s (10×) & ≤850MB
  ▼
M2 全盘 ≥50 仓兼容矩阵与双极端 AIMD 调度 (第 4–5 周)
  │ 硬门禁：≥50 仓清单逐仓跑通对账；10 代表仓 GHA Track D 测试步骤净提速 ≥3.0×、全作业 P50 ≤22s、0 重试雪崩
  ▼
M3 AI 诊断 Schema、5 套官方 Skills 与 MIT v0.1 双平台发布 (第 6 周)
  │ 硬门禁：失败帧 ≤2048B 100% 解析通过；check-compat P95 <80ms；空缓存仅换依赖双平台安装运行全绿
```

---

## 2. 四大里程碑交付物与硬性验收门禁

### 2.1 M0 · 内核与安全协议尖刀原型（Kernel & Safety Spike）

- **核心交付**：
  1. 初始化 Cargo Workspace（Rust 1.97+，`edition = "2024"`）与 Bun 1.5.0 Workspace，落地 24 字节自然对齐 `#[repr(C)]` FFI 协议、同步拷贝 `pw_submit`、`socketpair` Dekker 无漏唤醒与 `panic = "unwind"` `catch_unwind` 边界保护。
  2. 实现 `playweft-cdp`（FD3/FD4 NUL 分帧器、转义与层级感知信封扫描器、五级 `BrowserEpoch → ContextLease → Target → FlattenedSession → Frame` 递归 Auto-Attach 状态机）及双重硬限额 `WarmContextPool`。
  3. 交付 `< 30 KB` 隔离世界微内核（`executionContextName` 严格隐藏 `__pw_wake`、分动作完整可交互性矩阵、多信号唤醒 + 50ms 兜底节拍）。
- **硬性止损门禁（Kill Gate）**：
  - **协议安全与反例回归**：通过强制 GC + 提交后立即覆写 `Uint8Array`、容量 1 背压、并发取消与槽位重租代际碰撞、管道拆帧/粘包/嵌套同名字段、主世界 `window.__pw_wake === undefined`、旧帧迟到唤醒作废、Shadow DOM 遮挡与 `hover` 禁用态等全部契约测试；
  - **同分母性能与资源硬门禁（N=20 轮 P50，含完整双帧稳定性检查与真 CDP `Input`）**：
    - **Track B1（对标 PW `w=2`: 3,359ms / 1,140.5MB）**：单次运行同时达成 **耗时 ≤ 839 ms（≥ 4.00×）且全树峰值 RSS ≤ 285 MB（≤ 25.0%）**；
    - **Track B2（对标 PW `w=6`: 1,861ms / 2,753.5MB）**：单次运行同时达成 **耗时 ≤ 740 ms（≥ 2.51×）且全树峰值 RSS ≤ 688 MB（≤ 25.0%）**。

### 2.2 M1 · `pew` 全量 45 用例分轨对账与预构建/热池 10× 冲刺

- **核心交付**：
  1. 补齐 Tier-1 核心 API（18 个异步 DOM 断言 + `toBeOK`、Strict Mode 与 `.not` 逐次求反、单调序列 `OP_SUBSCRIBE` 事件屏障、双轨 `request` vs `page.request` Cookie 罐、`page.route` 函数回调完整语义与声明式静态短路、`page.clock`、`projects.dependencies` + `storageState` DAG 屏障、轻量 Bun `Worker` 模块隔离车道）。
  2. 交付 `playweft-server`（Teardown 后置确定性进程组收割器）、受控构建清单静态资源加速模式、`playweftd` 本机单实例锁租约守护进程，以及 **M1 先行版最小预构建接线配方**（不推迟到 M3）。
- **分轨独立验收门禁（拒绝混算收益）**：
  - **Track A（纯换芯，原 `pew` 脚本 + 原 `next dev` 0 修改）**：核对用例发现数（45/45）、执行顺序、跳过数、退出码以及**相同源码映射下的前端/服务端代码覆盖集合**与原装 Playwright **100% 一致**；框架+浏览器子树峰值 RSS `≤ 475 MB（≤ 25%）`；连续 20 轮 0 Flaky；
  - **双引擎故障差分对账**：注入 5 类破坏（弹窗遮罩挡按钮、接口 500、列表少渲染 1 项、按钮 `disabled`、重定向目标错误）及合法负向用例（404/403 边界页），在 Playwright 与 Playweft 下逐例核对**同一用例、在同一步骤、以相同断言类别失败/通过**（证明不是靠粗暴全局守卫顶替断言！）；
  - **Track C（预构建生产服 + Playweft 全链路）**：同时报告同预构建下的 Playwright 配对耗时，并验证 Playweft 冷态 **≤ 8.50 s & 全树峰值 RSS ≤ 1,050 MB（≤ 22.4%）**，冲刺 `playweftd` 热态（含常驻 daemon 全树 RSS）**≤ 3.70 s（10.0×）& ≤ 850 MB（18.2%）**。

### 2.3 M2 · 全盘 ≥50 仓兼容矩阵与双极端 AIMD 调度验收

- **核心交付**：
  1. 落地 `playweft-scheduler`（祖先链 `cgroup v2` / Apple Silicon 探针、`response.timing` 校准采样、完备四态 AIMD 状态机、500ms 独立定时器防停摆 `DRAIN`、导航并发信号量+速率令牌桶双闸、DRR 多租户防饥饿公平调度）。
  2. 交付内置 2MB Rust `hyper` SPA 静态服、`routeWebSocket` 帧级代理，并验证上游 `@axe-core/playwright`（`4.10.x–4.13.x`）原包直跑。
- **验收门禁**：
  - **≥50 仓显式兼容清单（`compat-matrix.json`）**：逐仓列出仓库名、锁定 commit、项目/分片结构、排除的纯非 Chrome 项（如 `sleepy` 的 `webkit-mobile` project 明确记为范围外排除，绝不计入已覆盖分母），逐仓实跑核对发现用例 ID 集合与通过率；
  - **Track D（10 代表仓 GitHub Actions `ubuntu-latest` 同 commit 双引擎配对验收）**：测试步骤净耗时 **≥ 3.0× 提速**，全作业 P50 **≤ 22 s**，峰值 RSS **≤ 550 MB**，连续 10 轮 **0 次超时重试放大**；并在本机 M5 Max 上通过 8 仓同时并发启动、同固定端口冲突排队、强杀客户端断联回收与低 `RLIMIT_NOFILE` 压力测试，验证结束后守护进程资源 100% 回归空闲基线。

### 2.4 M3 · AI 诊断协议、5 套官方 Skills 与开源合规发布

- **核心交付**：
  1. 交付 `playweft-recorder`（2,048 字节硬限长、凭据脱敏、50ms 采树超时降级、JSONL 原子单行 + 合法 YAML 终端摘要）。
  2. 交付 `playweft check-compat` 与全部 **5 套官方 Skills**（`playweft-safari-edge-guard`、`playweft-author`、`playweft-prebuilt-wiring`、`playweft-validity`、`playweft-migrate`）。
  3. 发布 `@nocoo/playweft` 及 `optionalDependencies` 原生包（`@nocoo/playweft-darwin-arm64`、`@nocoo/playweft-linux-x64-gnu`），附完整 `THIRD_PARTY_NOTICES.md` 与锁定 SHA-256 的 `browsers.json`。
- **验收门禁**：
  - 多字节超长文本、含冒号/引号特殊字符、并行失败与渲染崩溃场景下，输出的 YAML/JSONL **100% 通过 `Bun.YAML.parse` / `JSON.parse` 往返解析且字节数 `<= 2048`**；
  - `playweft check-compat` 在 M5 Max 热缓存 ≤500 源文件基准上 **P95 < 80 ms**，正反例语料库（含无时区日期、异步剪贴板、`sticky` 滚动容器等语义陷阱）零错误改写建议；
  - 在 macOS arm64 与 Linux x64 干净空缓存及旧版异构缓存环境下，仅替换 `package.json` 依赖执行 `bun install && bunx playwright test --shard=1/2` 一次通关。

---

## 3. Playweft 自身仓库的质量门禁

1. **纯血工具链**：TypeScript 侧统一使用 Bun 1.5.0+ 原生 `bun fmt --check --no-script`、`bun lint --no-script --max-warnings=0`、`bun check --no-script`、`bun test --coverage`（单测覆盖率 ≥ 90%，含全套同步/异步 `expect` 边缘差异单测）；Rust 侧统一使用 Rust 2024 Edition（`rustc >= 1.97`），`cargo clippy --all-targets -- -D warnings`，Rust 纯算法与二进制编解码层跑 `cargo miri test`，跨界层跑真实 Bun 1.5 + `libplayweft` 集成压力测试。
2. **自动基准校验脚本**：所有门禁指标由 `scripts/verify-gates.ts` 读取原始采样 JSON 自动验算比值，任何硬门禁越界直接返回非 0 阻断 CI。
