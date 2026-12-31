# 05 · 双极端硬件自适应调度器（GHA 弱机防崩与 M5 Max 强机榨干）

> 状态：v1.3-final（2026-12-31 · R3 终审收口）
> 适用范围：非负饱和硬预算、互斥分档、真实 CDP 信号归并、带在态锁存守卫的确定性四态 AIMD 总函数与仅跨文档网络导航双闸

## 1. 非负饱和硬预算与用户配置解析（绝不越过物理硬闸）

`playweft-scheduler` 仅调度已满足 `projects.dependencies`、未受 `{ lock }` 阻塞且允许并行的就绪单元。

### 1.1 全局/项目双重 `workers` 上限与非负饱和动态预算

1. **全局与项目双上限同时生效（严禁互相覆盖，对齐 Playwright `testConfig.workers` × `testProject.workers`）**：
   - **全局用户上限 $U_{\text{global}}$**：若传了 CLI `--workers`，则仅覆盖全局 `testConfig.workers`；整数 $k \ge 1 \Rightarrow k$，百分比 `'P%'` $\Rightarrow \max(1, \lfloor (P / 100.0) \times N_{\text{cpu}} \rfloor)$，未指定或 `'auto'` $\Rightarrow 20$。
   - **项目独立上限 $U_{\text{proj}}(p)$**：每个 `testProject.workers` 独立解析（未设则等于 $U_{\text{global}}$）。**派发属于项目 $p$ 的任一就绪单元时，必须原子同时满足** `active_total < C(t)` **且** `active_in_project[p] < U_proj(p)`（例如全局 `1`/项目 `4` 时总并发永不超 `1`；CLI `8`/项目 `1` 时该项目永不超 `1`！）。
2. **硬资源配额先扣基线、非负饱和向下取整，并在每次派发前做动态余额复核**：
   - 有效核上限：同机托管动态 `webServer` 时 $C_{\text{cpu}} = \max(1, \lfloor 0.75 \times N_{\text{cpu}} \rfloor)$，纯静态/外部服时 $C_{\text{cpu}} = \max(1, \lfloor N_{\text{cpu}} \rfloor)$；
   - 启动内存硬槽数：$C_{\text{mem}} = \lfloor \max(0.0, \; 0.75 \times M_{\text{limit}} - M_{\text{base}} - M_{\text{server\_resv}}) / 85\text{ MB} \rfloor$；
   - 文件描述符硬槽数（同时用于启动准入与运行期每 Tick 动态复算 $C_{\text{fd}}(t)$）：
     $$C_{\text{fd}}(t) = \left\lfloor \frac{\max(0, \; \lfloor 0.75 \times \text{RLIMIT\_NOFILE} \rfloor - \text{FD}_{\text{used}}(t) - 32)}{32} \right\rfloor$$
   - **启动物理硬上限**：$C_{\text{hard}} = \min(C_{\text{cpu}}, \; C_{\text{mem}}, \; C_{\text{fd}}(0), \; C_{\text{tenant}}, \; C_{\text{global}}, \; 20)$。若启动期 $C_{\text{hard}} == 0$，**立即报 `InsufficientResourceError` 阻断启动**。
   - **运行期动态硬顶 $C_{\text{dyn\_hard}}(t)$**：每 Tick 结合实时 FD 存量与内存余量计算**总允许活跃槽上限** `total_allowed(t) = min(U_global, C_hard, active_total + C_fd(t))`（若当前已打开 FD 逼近上限导致 `C_fd(t) == 0` 且无活跃槽可退，新派发余额严格为 **`0`**，绝不用 `max(1, ...)` 强行派发突破系统限制）。当 $C_{\text{hard}} \ge 1$ 时，$C_{\text{cap}} = \min(U_{\text{global}}, C_{\text{hard}})$。

---

## 2. 严格互斥的跨平台硬件探针分档

1. **Linux 祖先链 `cgroup v2` 与 `cpuset` 交集**：自 `/proc/self/cgroup` 向上遍历全部祖先层取最小非 `"max"` 的 `cpu.max` 与 `memory.max`，再与 `sched_getaffinity` 及 `/proc/meminfo` `MemTotal` 取最小值；PSI 优先读当前 cgroup `cpu.pressure` / `memory.pressure`，缺失则保守降级。
2. **严格 `if / else if / else` 互斥三档判定**（消除高核低内存归属歧义；分母 $M_{\text{ratio}} = \text{RSS}_{\text{tree}} / M_{\text{budget}}$ 固定锚定在启动预算 $M_{\text{budget}} = 0.75 \times M_{\text{limit}}$ 上）：
   - **分支 1 `if` $N_{\text{cpu}} \le 4.0 \lor M_{\text{limit}} \le 10\text{ GiB}$ → `ConstrainedCI`**（例如 4 核 16 GiB 的 GHA，或 **16 核但容器限额 8 GiB** 的高核低内存环境一律归入此受限档！）：1 个浏览器实例，`--renderer-process-limit=2`，$C_0 = \min(2, C_{\text{cap}})$；
   - **分支 2 `else if` $N_{\text{cpu}} \ge 12.0 \land M_{\text{limit}} \ge 48\text{ GiB}$ → `WorkstationBeast`**（如 18 核 128 GiB M5 Max）：初始 1 个实例（`--renderer-process-limit=8`），$C_0 = \min(8, C_{\text{cap}})$；仅当 $C > 12$ 持续 $\ge 3\text{ s}$ 且 $M_{\text{ratio}} < 0.50$ 时拉起第 2 实例，当 $C \le 8$ 持续 $\ge 10\text{ s}$ 时排空回收第 2 实例；
   - **分支 3 `else` → `StandardDev`**（覆盖其余如 6–11 核且内存 $> 10\text{ GiB}$、或 $\ge 12$ 核且内存位于 `(10 GiB, 48 GiB)` 的全部中间组合）：1 个浏览器实例，`--renderer-process-limit=4`，$C_0 = \min(4, C_{\text{cap}})$。

---

## 3. 精确可计算的遥测信号与多桶归并公式

每个 `200 ms` 单调时钟节拍（Tick $k$）汇总以下 5 项输入信号：

1. **首字节膨胀比 $R_{\text{ttfb}}$（完整分子/分母与重定向去重定义）**：
   - **样本提取**：来自同源 `Network.responseReceived` 的 `response.timing` 及 `30x` 链中 `Network.requestWillBeSent.redirectResponse.timing`，按 `(conn_id, session_id, requestId, hop_idx)` 严格去重；**必须同时满足** `timing.sendEnd >= 0` 且 `timing.receiveHeadersStart >= timing.sendEnd` 才采纳 $\text{ttfb\_ms} = \text{receiveHeadersStart} - \text{sendEnd}$（剔除缓存、ServiceWorker、Mock 响应及跨域请求）。
   - **分桶基线 $\text{TTFB}_{\text{base}}(b)$**：对每个桶 $b = (\text{tenant}, \text{origin}, \text{kind} \in \{\text{Doc}, \text{Api}\})$，仅在**非 `BACKOFF` 且非 `DRAIN` 态**收集有效样本（防止把拥塞延迟学成新基线！）；累计满 $\ge 8$ 个样本且跨越 $\ge 2$ 个 Tick 后，取最近 64 个轻载样本的滚动 P25 建立 $\text{TTFB}_{\text{base}}(b) = \max(P_{25}(b), \; 20.0\text{ ms})$（每 30s 仅在 `CRUISE`/`PROBE` 轻载期平滑更新）。
   - **窗口分子与严格互斥四分支归并**：对每个已完成 8 样本校准且在最近 `2.0 s` 窗口内具备 $\ge 3$ 个样本的桶 $b$，计算 $r(b) = P_{90,\text{win}}(b) / \text{TTFB}_{\text{base}}(b)$。当前租户汇总值按以下**严格互斥顺序**求值：
     1. 若存在至少一个已校准且窗口样本 $\ge 3$ 的桶满足 $r(b) > 3.5$（拥塞优先）：返回 `Value(max_b r(b))`；
     2. 否则，若存在任意活跃桶累计总有效样本数位于 `[1, 7]`（尚在冷启动校准期）：返回 `Uncalibrated`；
     3. 否则，若存在至少一个已校准且窗口样本 $\ge 3$ 的桶：返回 `Value(max_b r(b))`；
     4. 否则（所有桶累计为 0 或最近 `2.0 s` 内均不足 3 个 HTTP 样本，如纯 WebSocket / 纯 SPA 页内交互）：返回 `None`。
2. **在途同源请求最大年龄 $A_{\max}$**：当前已发出但尚未收到响应头（且未失败/取消）的同源导航或 API 请求的最大已等待毫秒数（无在途时为 `0`）。
3. **CDP 控制面往返延迟 $\text{RTT}_{\text{cdp}}$**：最近 `1.0 s` 内活跃 Session 轻量指令往返耗时 P95；无活跃业务指令时由每 Tick 零槽 `Browser.getVersion` 探针实测更新（**若该探针本身在当前 200ms Tick 内超时未回，记 `RTT_cdp = +∞` 并置 `heartbeat_failed = true`，绝不复用上一周期的旧健康值！**）。
4. **Bun 宿主排水延迟 $L_{\text{bun}}$**：从 Rust 写入 `notify_write_fd` 到该 Port 首次调用 `pw_drain` 的毫秒延迟窗口 P95；无待排帧时由每 Tick 宿主心跳帧刷新（**心跳缺失超时同样记 `L_bun = +∞`**）。
5. **系统压力 $(M_{\text{ratio}}, \text{PSI}, \text{FD}_{\text{exhausted}})$**：$M_{\text{ratio}} = \text{RSS}_{\text{tree}} / M_{\text{budget}}$；`fd_exhausted` 为 `total_allowed(t) == 0`（可用 FD 已枯竭至不足以支撑任何活跃槽）。

---

## 4. 带前置截止检查与在态锁存守卫的确定性四态 AIMD 总函数

令每 Tick 布尔谓词定义如下：
- `is_hard_trip`: `(M_ratio >= 0.85) || (mac_vm_pressure == CRITICAL) || browser_disconnected || heartbeat_failed || fd_exhausted`
- `is_congested`: `(R_ttfb is Value(r) && r > 3.5) || (A_max > 3000) || (RTT_cdp > 25) || (L_bun > 40) || (PSI > 30%)`
- `is_drain_healthy`: `(!is_hard_trip) && (M_ratio < 0.70) && (RTT_cdp < 15) && (L_bun < 15) && (PSI < 15%) && (total_allowed(t) >= 1)`
- `is_light_load`: `((R_ttfb is Value(r) && r < 2.0) || (R_ttfb is None)) && (A_max < 800) && (RTT_cdp < 12) && (L_bun < 10) && (M_ratio < 0.65) && (PSI < 15%)`

控制器在**唯一 `200 ms` 控制 Tick** 上按以下**单次状态转移总函数**执行（**每 Tick 最多发生一次状态迁移，迁入新状态时立即清零目标态全部计数器，且本 Tick 不再继续落入新状态的演进分支**；任何算出的 $C$ 最终均受 `C = min(C, total_allowed(t))` 动态硬闸截断）：

0. **前置硬截止检查（先于一切分支执行，防止持续 `is_hard_trip` 绕过超时！）**：
   - 若当前态 `== DRAIN` 且 `now >= drain_deadline`：**立即终止运行并报 `ResourceExhaustedError`**！
1. **最高抢占（任意当前态遇到 `is_hard_trip == true`）**：
   - 若当前态 `!= DRAIN`：转入 **`DRAIN`**，**首次锁存** `drain_deadline = now + 30s`；
   - **无论首次进入还是已在 `DRAIN` 内再次触发 `is_hard_trip`，每次必将 `healthy_streak = 0` 清零**（严防“2 次健康 + 1 次故障 + 1 次健康”非连续误恢复，同时不延长已锁存的 `drain_deadline`）；
   - 暂停补池并回收全部空闲预热槽；若内存超限、FD 枯竭或浏览器断联则置派发目标 **`C = 0`**，否则置 `C = min(1, total_allowed(t))`；**本 Tick 结束**。
2. **在态锁存守卫 A（当前态 `== DRAIN` 且 `is_hard_trip == false`）**：
   - 若本 Tick 新鲜探针满足 `is_drain_healthy == true`：`healthy_streak += 1`；满 **3 个连续 Tick (600ms)** 时转入 **`CRUISE`**，置 `C = min(max(1, C_0 / 2), total_allowed(t))`，清零 `light_streak = 0`；
   - 否则：`healthy_streak = 0`，保持 `DRAIN`；**本 Tick 结束**。
3. **在态冷却守卫 B（当前态 `== BACKOFF`）**：
   - 若 `tick < backoff_until`：保持 `BACKOFF` 且保持 `C = min(C, total_allowed(t))` 不再连砍；**本 Tick 结束**；
   - 若 `tick >= backoff_until`：若 `is_congested` 仍为真，执行 `C = min(total_allowed(t), max(1, floor(0.6 * C)))` 并重设 `backoff_until = tick + 3`；若已解除，转入 **`CRUISE`**（清零 `light_streak = 0`）；**本 Tick 结束**。
4. **拥塞退避（当前态 `∈ {PROBE, CRUISE}` 且 `is_congested == true`）**：
   - 转入 **`BACKOFF`**，执行 `C = min(total_allowed(t), max(1, floor(0.6 * C)))`，设 `backoff_until = tick + 3`，清零 `probe_ticks` / `completed_since_step` / `light_streak`；**本 Tick 结束**。
5. **`PROBE` 态完备演进（完整覆盖 `Uncalibrated`、`None` 与 `Value(r)` 三种情况）**：
   - 若 `R_ttfb` 为 **`Uncalibrated` 或 `None`**（含全程无 HTTP 样本的纯 WebSocket / 纯页内交互套件）：`probe_ticks += 1`，维持 `C = min(C_0, total_allowed(t))`；当 `probe_ticks >= 10`（即 `2.0s` 有界观察窗满）时，确定性转入 **`CRUISE`**（清零 `light_streak = 0`）；
   - 若 `R_ttfb` 为 **`Value(r)`**：当 `r < 1.8 && is_light_load && completed_since_step >= C` 时，`C = min(C + 2, total_allowed(t))` 并重置 `completed_since_step = 0`（若已达 `total_allowed(t)` 则转入 `CRUISE`）；当 `r >= 1.8` 时转入 `CRUISE`（清零 `light_streak = 0`）；其余情况保持 `PROBE`。**本 Tick 结束**。
6. **`CRUISE` 态演进**：
   - 若 `is_light_load && active_total == C && C < total_allowed(t)`：`light_streak += 1`；每满 **5 个连续 Tick (1.0s)** 执行 `C = min(C + 1, total_allowed(t))`；若连续满 **15 个 Tick (3.0s)** 且 `C <= total_allowed(t) / 2` 且 `R_ttfb is Value(r < 1.5)`，转入 **`PROBE`**（清零 `probe_ticks = 0, completed_since_step = 0`）；
   - 否则：`light_streak = 0`，保持 `CRUISE`。

### 4.1 仅针对跨文档 HTTP(S) 导航的双闸整形与终局一次性归还

- **适用范围与参数**：仅主 Frame 发起**跨文档 `http://` 或 `https://` 导航**时，先取速率令牌（`ConstrainedCI` 下 `burst = 2`、补充率 `4 navs/s`），再取在途导航许可（`ConstrainedCI` 下 `max_inflight_navs = 2`）；`about:blank`、`data:`、`blob:` 与同文档 `#hash`/`pushState` 完全免取许可。
- **单次原子归还条件**：每个许可通过 `AtomicBool` 在以下任一终局信号**首次到达**时归还：① 收到无后续重定向跳的最终响应头（非 `3xx`，**或因缺失/无效 `Location` 等原因不再产生下一跳重定向的终局 `3xx` 响应**）；② 降级为 `Page.navigatedWithinDocument`；③ `Page.downloadWillBegin`；④ `Network.loadingFailed`；⑤ 被新导航覆盖取消、`Page.frameDetached`、`page.close()`、管道 `EOF` 或超时。

---

## 5. 统一重试裁决与跨仓运行归因

重试次数上限与范围由 Runner 统一裁决（`retries: 0` 严格零重试；`retries: N` 最多 $N$ 次；`retries: 'smart'` 显式硬上限 `maxRetries = 2` 且总重试耗时不超 Run 预算的 25%，仅对 `Crash` 或伴随 `BACKOFF`/`DRAIN` 标记的瞬态超时生效，`serial` 组整组重排）。
