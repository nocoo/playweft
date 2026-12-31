# 07 · 分阶段实施路线图、同分母联合门禁与全量对账验收

> 状态：v1.2-draft（2026-12-31 · R2 审查修订）
> 适用范围：M0–M3 里程碑、单一权威四轨联合得分门禁、逐仓结果与同源覆盖集合对账、空缓存一步安装验证

## 1. 总体推进策略：单一门禁源驱动，严禁分列假过或跳检刷分

所有里程碑的性能与资源签核均由同一份机器可读门禁配置（与 **`docs/01` §3.2–3.3** 严格同源）驱动 `scripts/verify-gates.ts` 按未四舍五入原始值计算**单轮联合得分 $s_i = \max(T_i / T_{\text{limit}}, M_i / M_{\text{limit}})$**，要求连续样本 **0 次失败/超时、$P_{50}(s_i) \le 1.0$ 且 $\Pr(s_i \le 1.0) \ge 80\%$**。M0 协议与并发安全验收严格先于性能跑分签核。

```text
M0 协议安全与内核尖刀原型 (第 1 周)
  │ 硬门禁：多 Worker Port/非对齐/容量1 WriteCredit/Panic 契约全绿 + 50Hz 联合通过 Track B1 (≤839ms & ≤285MB) 与 B2 (≤740ms & ≤688MB)
  ▼
M1 pew 45 用例分轨对账与预构建交付 (第 2–3 周)
  │ 硬门禁：Track A 纯换芯 (≤12.00s & 框架子树 ≤458MB + 行为/同源覆盖 100% 对齐)；Track C 冷态硬门禁 (≤8.50s & ≤1050MB)；热态冲刺目标 (≤3.70s & ≤850MB)
  ▼
M2 全盘 ≥50 仓逐例覆盖对账与双极端 AIMD 调度 (第 4–5 周)
  │ 硬门禁：≥50 仓逐 test_id 结果与同源覆盖集合对账；10 代表仓 GHA Track D 净步骤提速 3.03×–4.00× & 子树 RSS ≤min(550MB, 25% PW)
  ▼
M3 ≤2048B 诊断编码器、5 套官方 Skills 与空缓存一步发布 (第 6 周)
  │ 硬门禁：2620B 极端反例裁剪后 ≤2048B 且 100% 解析；check-compat P95 <80ms；双平台空缓存仅换依赖一步跑通
```

---

## 2. 四大里程碑交付物与闭环验收清单

### 2.1 M0 · 跨界协议安全与内核尖刀原型

- **协议与浏览器语义前置必过单测（先于性能签核）**：
  1. **多 Worker Port 与生命周期**：两 Bun `Worker` 使用相同本地 `req_id` 并发点击与动态路由；强杀 Worker A 并重建复用车道号，Worker B 无中断正常完成，旧 A 迟到结果与未领 Blob 零串入新 A，最终 `pw_engine_shutdown` 零线程/FD 泄漏（不调 `dlclose`）。
  2. **非对齐、回绕与 `LargeBlobRef` 线长**：`Uint8Array(buf, 1..3)` 非对齐提交、多帧奇数负载连续解码、`65536/65537` 字节边界、大事件紧跟小结果、短 `dst_cap` 返回负数 `NEED_SPACE`、`slot_gen = 65535` 退役不回绕、提交后立刻覆写缓冲 + 强制 GC。
  3. **线性化唤醒、空间信用与 Panic**：队列容量设为 `1` 时“请求 A 等待请求 B 触发”经 `WriteCredit` 帧无死锁完成；最后一次清位并发入队、`EINTR`/`EPIPE`、三态超时（默认 `1s` / 显式 `timeout: 0` / `100ms` 预算在本地排队 `120ms` 后立即超时）、同步 FFI panic 与 Tokio 异步任务 `JoinSet` panic 均唯一结算不挂起。
  4. **真实浏览器事件与隔离世界**：主世界 `window.__pw_wake === undefined`；已有 `about:blank` 显式激活微内核；`tap` 发射真实 `TouchEvent`（校验 `pointerType === 'touch'` 与 `hasTouch` 门禁）、普通文本 `fill` 空串/非空串不伪造提前 `change`、`press` 不误拒非显式 enabled 焦点、`selectOption`、鼠标移动触发遮罩浮层拦截与开放 Shadow DOM 命中。
- **同分母性能与资源硬门禁（50Hz 采样，$N=20$ 轮联合得分 $s_i$）**：
  - **Track B1（对标 PW `w=2`: 3,359ms / 1,140.5MB）**：$T_{\text{limit}} = 839.0\text{ ms}$（$\ge 4.00\times$），$M_{\text{limit}} = 285.0\text{ MB}$（$\le 25.0\%$）；
  - **Track B2（对标 PW `w=6`: 1,861ms / 2,753.5MB）**：$T_{\text{limit}} = 740.0\text{ ms}$（$\ge 2.51\times$），$M_{\text{limit}} = 688.0\text{ MB}$（$\le 25.0\%$）。

### 2.2 M1 · `pew` 45 用例分轨对账与预构建/热池验收

- **核心交付**：补齐 188 个公开符号主体（按重载区分的 Strict/`.not` 真值表、单 `slot_id` 入流 FIFO 线性化 `OP_SUBSCRIBE` 水位屏障、500ms 帧树 `networkidle`、双轨 Cookie 罐、`Network.setCacheDisabled` 路由联动、一次性引导页 IndexedDB `oncomplete` 状态还原、`playweft-watchdog` 直接父进程收割器、`playweftd` 与 M1 预构建接线配方）。
- **硬门禁与冲刺目标**：
  - **Track A（纯换芯，原 `pew` 脚本 + `next dev` 0 修改）**：纯测试段 $T_{\text{limit}} = \mathbf{12.00\text{ s}}$，同刻框架子树 RSS $M_{\text{limit}} = \mathbf{458.0\text{ MB}}$（相对实测同刻分母 `1,832.9 MB` 严格 **$\le 25.0\%$**）；45/45 用例结果、跳过原因、退出码及独立覆盖率轮次下的**同源码映射覆盖集合 100% 一致**；5 类故障注入与合法 404/403 负向用例双引擎同步骤同原因失败/通过；`playweft-watchdog` 通过 `afterAll` 访服、孙进程忽略 `SIGTERM`、宿主被 `SIGKILL` 与外部 `reuseExistingServer` 不误杀四项测试。
  - **Track C（`pew` + 预构建生产服，同时并报同预构建 PW `w=2` 配对基线）**：**冷态硬门禁** $T_{\text{limit}} = \mathbf{8.50\text{ s}}$ & 全树 $M_{\text{limit}} = \mathbf{1,050.0\text{ MB}}$；**热态冲刺目标**（计入 `playweftd` 常驻进程树）`≤ 3.70 s（10.0×）` & `≤ 850.0 MB`。

### 2.3 M2 · 全盘 ≥50 仓逐例覆盖对账、Axe 子帧与双极端 AIMD 验收

- **核心交付**：落地带锁存守卫的四态 AIMD 调度器、仅跨文档 HTTP(S) 导航双闸、内置 2MB Rust `hyper` 服务端静态文件内存服、按需主世界 `routeWebSocket` 代理、以及完整 `JSHandle`/`ElementHandle.contentFrame()` + `128 MiB` 分块求值。
- **硬门禁**：
  - **≥50 仓逐例与同源覆盖全量对账（`compat-matrix.json`）**：对全部 ≥50 个 Chrome 目标仓（显式排除非 Chrome 范围外 Project），**逐仓按 `(project, shard, test_id)` 核对执行状态、跳过原因、失败/断言类别、重试次数、依赖偏序关系（而非并发完成全序）及退出码，并在同源映射下核对各仓应用代码覆盖集合一致**；
  - **`@axe-core/playwright` 子帧防漏审硬验证**：在嵌套 iframe 内单独注入无障碍违规节点，与原装 Playwright 对照验证审计覆盖的 Frame 数、规则集、`violations` 与 `incomplete` 节点路径 100% 一致，零子帧静默吞错；
  - **AIMD 确定性轨迹与零预算单测**：回放 R2 全部 5 条边界轨迹（`DRAIN` 锁存防抢占、3-Tick 退避防连砍、`PROBE` 未校准过渡、`R=None` 老龄在途防误扩、`C_hard=0` 硬阻断与 30s 终止）以及连续两次 `#hash` 跳转后接正常 `goto` 的许可释放测试；
  - **Track D（10 代表仓 GHA `ubuntu-latest` 配对 $N=10$ 轮性能 + 稳定性窗口）**：逐仓测试步骤净耗时满足 `docs/01` §3.3 限值（纯静态/分离服仓 `≤ 0.25 × T_pw_step` 即 ≥4.00×，同机重型 SSR/D1 仓 `≤ 0.33 × T_pw_step` 即 ≥3.03×），且同刻框架子树峰值 RSS **`≤ min(550 MB, 0.25 × M_pw_fw)`（严格 ≤ 25%）**，0 次超时重试放大。

### 2.4 M3 · `≤ 2,048 B` 诊断编码器、5 套官方 Skills 与一步安装发布

- **硬门禁**：
  - **2,620 B 超限反例与边界往返测试**：对全字段打满的 2,620 B 极端输入、多字节 UTF-8 截断边界、`2047 / 2048 / 2049 B` 临界值、并行双运行归因（`run_id/project/shard/test_id/attempt`）及渲染进程崩溃场景，输出 JSONL 与 YAML **含 `\n` 严格 `≤ 2,048 B（2 KiB）`** 且 100% 通过 `JSON.parse` / `Bun.YAML.parse` 往返校验；
  - **`check-compat` 与空缓存一步通关**：M5 Max 热缓存 ≤500 源文件扫描 P95 `< 80 ms`；在 macOS arm64 与 Linux x64 **全新空浏览器缓存**及旧版异构缓存容器内，仅替换 `package.json` 依赖执行 `bun install && bunx playwright test --shard=1/2`（自动触发锁保护浏览器原子下载校验）一次全绿通过。

---

## 3. 仓库自举质量规范

全仓锁定 Bun 1.5.0+ 原生检查链（`bun fmt/lint/check/test --coverage` ≥ 90%）与 Rust 2024（`cargo clippy -D warnings`、纯算法与编解码层 `cargo miri test`、跨界层真实多 Bun Worker 压力回归），由 `scripts/verify-gates.ts` 统一生成并校验文档与 CI 门禁表。
