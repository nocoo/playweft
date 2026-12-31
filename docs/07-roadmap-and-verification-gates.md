# 07 · 分阶段实施路线图、同分母联合门禁与全量对账验收

> 状态：v1.3-final（2026-12-31 · R3 终审收口）
> 适用范围：M0–M3 里程碑、单一权威四轨联合得分门禁、逐仓结果与同源覆盖集合对账、空缓存一步安装验证

## 1. 总体推进策略：单一门禁源驱动，严禁分列假过或跳检刷分

所有里程碑的性能与资源签核均由同一份机器可读门禁配置（与 **`docs/01` §3.2–3.3** 严格同源）驱动 `scripts/verify-gates.ts` 按未四舍五入原始值计算**单轮联合得分 $s_i = \max(T_i / T_{\text{limit}}, M_i / M_{\text{limit}})$**，要求连续样本 **0 次失败/超时、$P_{50}(s_i) \le 1.0$ 且 $\Pr(s_i \le 1.0) \ge 80\%$**。M0 协议与并发安全验收严格先于性能跑分签核。

```text
M0 协议安全与内核尖刀原型 (第 1 周)
  │ 硬门禁：多 Worker Port/非对齐/容量1 WriteCredit/Panic 契约全绿 + 50Hz 联合通过 M0 冷态 Track B2 (≤740ms & ≤740MB，6 并发租约 + 6 独立 Bun Worker) 与 Track CI (≤1200ms & ≤380MB，2 并发)；Track B1 (≤839ms & ≤285MB) 与 Track B2 ≤688MB (≤25%) 归属 M1 `playweftd` 热态门禁
  ▼
M1 pew 45 用例分轨对账与预构建交付 (第 2–3 周)
  │ 硬门禁：Track A 纯换芯 (≤12.00s & 框架子树 ≤458MB + 行为/同源覆盖 100% 对齐)；Track C 冷态硬门禁 (≤8.50s & ≤1050MB)；热态冲刺目标 (≤3.70s & ≤850MB)
  ▼
M2 全盘 ≥50 仓逐例覆盖对账与双极端 AIMD 调度 (第 4–5 周)
  │ 硬门禁：≥50 仓逐 test_id 结果与同源覆盖集合对账；10 代表仓 GHA Track D 净步骤统一提速 ≥4.00× & 子树 RSS ≤min(550MB, 25% PW)
  ▼
M3 ≤2048B 五级兜底编码器、5 套官方 Skills 与空缓存一步发布 (第 6 周)
  │ 硬门禁：2620B 与 1600B 超长名反例裁剪后 ≤2048B 且 100% 解析；check-compat P95 <80ms；双平台空缓存仅换依赖一步跑通
```

---

## 2. 四大里程碑交付物与闭环验收清单

### 2.1 M0 · 跨界协议安全与内核尖刀原型

- **协议与浏览器语义前置必过单测（先于性能签核）**：
  1. **多 Worker Port 与 `Arc<OwnedFd>` 关闭竞态**：Coordinator 登记 `WorkerId -> PortHandle`；在生产者置 `pipe_armed` 与出锁 `write` 之间强杀 Worker A、复用 FD 号与车道号，Worker B 无中断完成，旧 A 迟到结果零串入新 A，最终 `pw_engine_shutdown` 零线程/FD 泄漏（不调 `dlclose`）。
  2. **非对齐、回绕、FD3/FD4 管道拆粘包与 `LargeBlobRef`**：`Uint8Array(buf, 1..3)` 非对齐提交、多帧奇数负载、`65536/65537` 字节边界、`isize::MIN` 优先判 `CLOSED` 防取反溢出、`slot_gen = 65535` 退役不回绕、FD3/FD4 管道拆包/粘包/嵌套同名字段/EOF 批量拒绝全部在途 CDP 调用。
  3. **入队/在途分离空间信用与单层 `JoinSet` Panic**：`SubmissionQueue` 容量设为 `1` 时，“先 dequeue A 后 B 提交”与“先 B 被拒后 dequeue A”及“A 在途挂起等待 B 触发”三序列均经 `WriteCredit` 无死锁完成；`OP_CANCEL`/`OP_ROUTE_DECISION` 在队列满时原地 `O(1)` 放行；三态超时（耗尽不误编码为 `0`）；同步 FFI panic 与单层 `JoinSet` `is_panic`/取消全覆盖唯一结算。
  4. **真实浏览器逐事件对齐与隔离世界**：主世界 `window.__pw_wake === undefined`；已有 `about:blank` 显式激活微内核；`dblclick` 触发两次按下释放且 `clickCount: 1→2`、`tap` 发真实 `TouchEvent`、`fill("")` 发 `Delete` 键且普通文本不提前发 `change`、`type` 对中文/Emoji 走 `insertText`、`selectOption` 选项启用等待及开放 Shadow DOM 命中。
- **同分母性能与资源硬门禁（50Hz 采样，$N=20$ 轮联合得分 $s_i$）**：
  - **Track B2（M0 冷态锁 6 并发，对标 PW `w=6`: 1,861ms / 2,753.5MB，6 个真实并发租约 + 6 个独立可终结 Bun `Worker` 线程）**：$T_{\text{limit}} = 740.0\text{ ms}$（$\ge 2.51\times$，相对 PW `w=2` $\ge 4.54\times$），$M_{\text{limit}} = 740.0\text{ MB}$（$\le 26.9\%$，含 6 个独立 JSC `Worker` 线程 `+28 MB` 开销；M1 `playweftd` 热态收紧至 $\le 688.0\text{ MB}$ / $\le 25.0\%$）；
  - **Track B1（M1 `playweftd` 热态，对标 PW `w=2`: 3,359ms / 1,140.5MB）**：$T_{\text{limit}} = 839.0\text{ ms}$（$\ge 4.00\times$），$M_{\text{limit}} = 285.0\text{ MB}$（$\le 25.0\%$）；
  - **Track CI（受限 2–4 核 GHA 容器，`ubuntu-latest` 配对 `w=2`）**：由 `scripts/verify-gates.ts --track=ci` 独立验证，避免与受限容器硬件上限矛盾（`R3-P2-07`）。

### 2.2 M1 · `pew` 45 用例分轨对账与预构建/热池验收

- **核心交付**：补齐 188 个公开符号主体（按重载区分的 Strict/`.not` 真值表含 `.not.toBeInViewport` 与 `toContainClass` 类型边界、全局×项目双 `workers` 硬上限、跨 OOPIF 归并单调 `page_event_seq` 订阅水位、500ms 帧树 `networkidle`、双轨 `{ request }` vs `page.request` Cookie 罐、按 Page 作用域隔离的 `Network.setCacheDisabled` 路由联动、一次性引导页 IndexedDB `oncomplete` 状态还原、`playweft-watchdog` 仅持读端监测宿主死亡收割器、`playweftd` 单实例锁+连接租约守护进程与 M1 预构建接线配方）。
- **硬门禁与冲刺目标**：
  - **Track A（纯换芯，原 `pew` 脚本 + `next dev` 0 修改）**：纯测试段 $T_{\text{limit}} = \mathbf{12.00\text{ s}}$，同刻框架子树 RSS $M_{\text{limit}} = \mathbf{458.0\text{ MB}}$（相对实测同刻分母 `1,832.9 MB` 严格 **$\le 25.0\%$**）；45/45 用例结果、跳过原因、退出码及独立覆盖率轮次下的**同源码映射覆盖集合 100% 一致**；5 类故障注入与合法 404/403 负向用例双引擎同步骤同原因失败/通过；`playweft-watchdog` 通过 `afterAll` 访服、孙进程忽略 `SIGTERM`、宿主被 `SIGKILL` 与外部 `reuseExistingServer` 不误杀四项测试。
  - **Track C（`pew` + 预构建生产服，同时并报同预构建 PW `w=2` 配对基线）**：**冷态硬门禁** $T_{\text{limit}} = \mathbf{8.50\text{ s}}$ & 全树 $M_{\text{limit}} = \mathbf{1,050.0\text{ MB}}$；**热态冲刺目标**（计入 `playweftd` 常驻进程树）`≤ 3.70 s（10.0×）` & `≤ 850.0 MB`。

### 2.3 M2 · 全盘 ≥50 仓逐例覆盖对账、Axe 子帧与双极端 AIMD 验收

- **核心交付**：落地带锁存守卫的四态 AIMD 调度器、仅跨文档 HTTP(S) 导航双闸、内置 2MB Rust `hyper` 服务端静态文件内存服、按需主世界 `routeWebSocket` 代理、以及完整 `JSHandle`/`ElementHandle.contentFrame()` + `256 MiB` UTF-8 字节分块求值。
- **硬门禁**：
  - **≥50 仓逐例与同源覆盖全量对账（`compat-matrix.json`）**：对全部 ≥50 个 Chrome 目标仓（显式排除非 Chrome 范围外 Project），**逐仓按 `(project, shard, test_id)` 核对执行状态、跳过原因、失败/断言类别、重试次数、依赖偏序关系（而非并发完成全序）及退出码，并在同源映射下核对各仓应用代码覆盖集合一致**；
  - **`@axe-core/playwright` 子帧防漏审硬验证**：在嵌套 iframe 内单独注入无障碍违规节点，与原装 Playwright 对照验证审计覆盖的 Frame 数、规则集、`violations` 与 `incomplete` 节点路径 100% 一致，零子帧静默吞错；
  - **AIMD 确定性轨迹、双上限与多租户压力单测**：回放持续硬触发 `31s` 必报 `ResourceExhaustedError`、“健康 2 + 故障 1 + 健康 1”清零防误退、全程 `R_ttfb = None` 有界 `PROBE→CRUISE`、运行期 FD 骤降归零阻断、`global=1/project=4` 与 `CLI=8/project=1` 双上限不越界、终局无 `Location` `3xx` 与 `#hash` 导航许可归还，以及 `playweftd` 8 仓同时启动、同固定端口排队、强杀客户端 EOF 清场与低 `RLIMIT_NOFILE` 回归基线测试；
  - **Track D（10 代表仓 GHA `ubuntu-latest` 同预构建配对 $N=10$ 轮性能 + 稳定性窗口）**：逐仓测试步骤净耗时统一满足 **$T_{\text{limit}} = 0.25 \times T_{\text{pw\_step}}$（严格 ≥ 4.00×，无放宽例外）**，且同刻框架子树峰值 RSS **`≤ min(550 MB, 0.25 × M_pw_fw)`（严格 ≤ 25.0%，全树 RSS 同时 ≤ 同预构建 PW 全树的 50%）**，0 次超时重试放大。

### 2.4 M3 · `≤ 2,048 B` 五级兜底编码器、5 套官方 Skills 与一步安装发布

- **硬门禁**：
  - **2,620 B 极端输入 + 1,600 B 超长项目/用例名 + Stage-5 `< 280 B` 兜底往返测试**：对全字段打满的 2,620 B 输入、1,600 B 超长 `project_name`/`test_title`、最坏转义膨胀、多字节 UTF-8 边界、`2047 / 2048 / 2049 B` 临界值、50ms 采树超时 `ax_timeout` 与渲染崩溃 `target_crashed` 区分，输出 JSONL 与 YAML **含 `\n` 严格 `≤ 2,048 B（2 KiB）`** 且 100% 通过 `JSON.parse` / `Bun.YAML.parse` 往返校验；
  - **`check-compat` 与空缓存一步通关**：M5 Max 热缓存 ≤500 源文件扫描 P95 `< 80 ms`；在 macOS arm64 与 Linux x64 **全新空浏览器缓存**及旧版异构缓存容器内，仅替换 `package.json` 依赖执行 `bun install && bunx playwright test --shard=1/2`（自动触发锁保护浏览器原子下载校验）一次全绿通过。

---

## 3. 仓库自举质量规范

全仓锁定 Bun 1.5.0+ 原生检查链（`bun fmt/lint/check/test --coverage` ≥ 90%）与 Rust 2024（`cargo clippy -D warnings`、纯算法与编解码层 `cargo miri test`、跨界层真实多 Bun Worker 压力回归），由 `scripts/verify-gates.ts` 统一生成并校验文档与 CI 门禁表。
