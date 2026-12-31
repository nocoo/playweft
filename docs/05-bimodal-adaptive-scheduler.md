# 05 · 双极端硬件自适应调度器（GHA 弱机防崩与 M5 Max 强机榨干）

> 状态：v1.2-draft（2026-12-31 · R2 审查修订）
> 适用范围：非负饱和硬预算、互斥分档、真实 CDP 信号归并、带在态锁存守卫的确定性四态 AIMD 总函数与仅跨文档网络导航双闸

## 1. 非负饱和硬预算与用户配置解析（绝不越过物理硬闸）

`playweft-scheduler` 仅调度已满足 `projects.dependencies`、未受 `{ lock }` 阻塞且允许并行的就绪单元。

### 1.1 完整 `workers` 配置解析与非负饱和上限 $C_{\text{cap}}$

1. **用户上限 $U_{\text{user}}$ 解析**（优先级：CLI `--workers` > Project `workers` > 全局 Config `workers`）：
   - 整数 $k \ge 1$：$U_{\text{user}} = k$；
   - 百分比字符串 `'P%'`（对齐 Playwright `workers: '50%'`）：$U_{\text{user}} = \max(1, \lfloor (P / 100.0) \times N_{\text{cpu}} \rfloor)$；
   - 未指定或 `'auto'`：$U_{\text{user}} = 20$。
2. **硬资源配额先扣基线、非负饱和向下取整（严禁将 0 强行 clamp 到 1！）**：
   - 有效核上限：同机托管动态 `webServer` 时 $C_{\text{cpu}} = \max(1, \lfloor 0.75 \times N_{\text{cpu}} \rfloor)$，纯静态/外部服时 $C_{\text{cpu}} = \max(1, \lfloor N_{\text{cpu}} \rfloor)$；
   - 内存硬槽数（基于启动期锁定的物理/cgroup 静态总上限 $M_{\text{limit}}$，扣除启动实测基础宿主占用 $M_{\text{base}}$ 与托管服务预留 $M_{\text{server\_resv}}$）：
     $$C_{\text{mem}} = \left\lfloor \frac{\max(0.0, \; 0.75 \times M_{\text{limit}} - M_{\text{base}} - M_{\text{server\_resv}})}{85\text{ MB}} \right\rfloor$$
   - 文件描述符硬槽数（扣除当前进程已打开 FD 数 $\text{FD}_{\text{used}}$ 与控制预留 32 FD）：
     $$C_{\text{fd}} = \left\lfloor \frac{\max(0, \; \lfloor 0.75 \times \text{RLIMIT\_NOFILE} \rfloor - \text{FD}_{\text{used}} - 32)}{32} \right\rfloor$$
   - **物理硬上限**：$C_{\text{hard}} = \min(C_{\text{cpu}}, \; C_{\text{mem}}, \; C_{\text{fd}}, \; C_{\text{tenant}}, \; C_{\text{global}}, \; 20)$。
   - **零预算硬阻断**：若启动期算得 $C_{\text{hard}} == 0$（如容器仅剩 24 个可用 FD 或内存已被服务吃满不足 85 MB），**立即以明确的 `InsufficientResourceError` 拒绝启动**，绝不强行派发 1 个槽位突破物理硬闸；运行期若动态余量跌至 0，`DRAIN` 允许将活跃派发槽降为 **$C = 0$** 并依靠零槽内部定时器探测恢复。当 $C_{\text{hard}} \ge 1$ 时，$C_{\text{cap}} = \min(U_{\text{user}}, C_{\text{hard}})$。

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
   - **窗口分子与多桶归并**：对每个已完成基线校准的桶 $b$，取最近 **`2.0 s` 滑动窗口**内的样本：若窗口样本数 $\ge 3$，算得 $r(b) = P_{90,\text{win}}(b) / \text{TTFB}_{\text{base}}(b)$。当前租户汇总值定义为：
     - 若存在任意未完成首次 8 样本校准的活跃桶且无已校准桶超阈值：$R_{\text{ttfb}} = \text{Uncalibrated}$；
     - 否则对所有具备 $\ge 3$ 个窗口样本的桶取最大值 $R_{\text{ttfb}} = \max_b r(b)$；
     - 若所有桶在最近 `2.0 s` 内均不足 3 个 HTTP 样本（如纯 SPA 页内交互期）：$R_{\text{ttfb}} = \text{None}$。
2. **在途同源请求最大年龄 $A_{\max}$**：当前已发出但尚未收到响应头（且未失败/取消）的同源导航或 API 请求的最大已等待毫秒数（无在途时为 `0`）。
3. **CDP 控制面往返延迟 $\text{RTT}_{\text{cdp}}$**：最近 `1.0 s` 内活跃 Session 轻量指令往返耗时 P95（无活跃指令时由单次零槽 `Browser.getVersion` 心跳探针提供，确保 `DRAIN` `C=0` 时仍有真实新证据！）。
4. **Bun 宿主排水延迟 $L_{\text{bun}}$**：从 Rust 写入 `notify_write_fd` 到该 Port 首次调用 `pw_drain` 的毫秒延迟窗口 P95（无待排帧时由每 Tick 宿主心跳更新）。
5. **系统压力 $(M_{\text{ratio}}, \text{PSI})$**：$M_{\text{ratio}} = \text{RSS}_{\text{tree}} / M_{\text{budget}}$；Linux 读 cgroup `cpu.some.avg10`（无 PSI 平台记 `0%`）。

---

## 4. 带在态锁存守卫的确定性四态 AIMD 转移总函数

令谓词定义如下（显式括号消除任何优先级歧义）：
- `is_hard_trip`: `(M_ratio >= 0.85) || (mac_vm_pressure == CRITICAL) || browser_disconnected`
- `is_congested`: `(R_ttfb is Value(r) && r > 3.5) || (A_max > 3000) || (RTT_cdp > 25) || (L_bun > 40) || (PSI > 30%)`
- `is_drain_healthy`: `(M_ratio < 0.70) && (RTT_cdp < 15) && (L_bun < 15) && (PSI < 15%) && browser_connected && (C_cap >= 1)`
- `is_light_load`: `((R_ttfb is Value(r) && r < 2.0) || (R_ttfb is None)) && (A_max < 800) && (RTT_cdp < 12) && (L_bun < 10) && (M_ratio < 0.65) && (PSI < 15%)`

控制器在**唯一 `200 ms` 控制 Tick** 上按以下**在态守卫优先**顺序计算下一状态（初始状态 `state = PROBE, C = C_0, probe_ticks = 0`）：

1. **最高抢占（任意当前态 → `DRAIN`）**：若 `is_hard_trip` 为真：
   - 若当前并非 `DRAIN`：进入 `DRAIN`，**首次锁存** `drain_deadline = now + 30s`（后续已在 `DRAIN` 内重复触发 `is_hard_trip` **绝不重置** `drain_deadline`！），`healthy_streak = 0`；
   - 暂停预热补池并回收全部空闲预热槽；若内存耗尽或浏览器重连中则置派发上限 **`C = 0`**，否则置 `C = min(1, C_cap)`；**本 Tick 结束**。
2. **在态锁存守卫 A（当前态 `== DRAIN`）**：（`P2/P3/P4` 均不得抢占退出！）
   - 若 `now >= drain_deadline`：立即终止运行并报 `ResourceExhaustedError`；
   - 否则若本 Tick 最新采样的 `is_drain_healthy` 为真：`healthy_streak += 1`；若 `healthy_streak >= 3`（即连续 3 个独立 200ms Tick = 600ms 新健康样本），退出 `DRAIN` 转入 **`CRUISE`**，置 `C = clamp(C_0 / 2, 1, C_cap)`，`light_streak = 0`；
   - 否则：`healthy_streak = 0`，**保持 `DRAIN`**；**本 Tick 结束**。
3. **在态冷却守卫 B（当前态 `== BACKOFF`）**：
   - 若 `tick < backoff_until`：**保持 `BACKOFF` 且保持当前 `C` 不再连砍**（防止连续 3 个 Tick 把 `C=8` 连砍为 `1`）；
   - 若 `tick >= backoff_until`：若 `is_congested` 仍为真，执行一次退避 `C = max(1, floor(0.6 * C))` 并重新锚定 `backoff_until = tick + 3`；若 `is_congested` 已解除，转入 **`CRUISE`**（`light_streak = 0`）；**本 Tick 结束**。
4. **拥塞退避（当前态 `∈ {PROBE, CRUISE}` 且 `is_congested` 为真）**：
   - 转入 **`BACKOFF`**，执行 `C = max(1, floor(0.6 * C))`，锚定 `backoff_until = tick + 3`，清零扩容计数；**本 Tick 结束**。
5. **`PROBE` 态演进**：
   - 若 `R_ttfb is Uncalibrated`：`probe_ticks += 1`；未满 10 Tick 前保持 `PROBE` 与 `C = C_0` 等待基线就绪，满 10 Tick 仍未校准（如纯静态/纯 SPA 短套件）则平滑转入 `CRUISE`；
   - 若 `R_ttfb is Value(r)`：当 `r < 1.8 && is_light_load && completed_since_step >= C` 时，`C = min(C + 2, C_cap)` 并重置 `completed_since_step = 0`（若已达 `C_cap` 则转 `CRUISE`）；当 `r >= 1.8` 时转入 `CRUISE`；其余情况保持 `PROBE`。
6. **`CRUISE` 态演进**：
   - 若 `is_light_load && active_leases == C`：`light_streak += 1`；每满 **5 个 Tick (1.0s)** 执行 `C = min(C + 1, C_cap)`；若连续满 **15 个 Tick (3.0s)** 且 `C <= C_cap / 2` 且 `R_ttfb is Value(r < 1.5)`，允许重返 `PROBE` 快速恢复突发退避损失；
   - 否则：`light_streak = 0`，保持 `CRUISE` 与当前 `C`。

### 4.1 仅针对跨文档 HTTP(S) 导航的双闸整形与一次性归还

- **精确适用范围**：仅当主 Frame 发起**跨文档 `http://` 或 `https://` 导航**时，才按固定顺序先取**速率令牌（Rate Bucket）**、再取**在途导航并发许可（`InflightNavPermit`）**。`about:blank`、`data:`、`blob:` 以及同文档 `#hash` / History `pushState` 跳转**完全不申请网络导航许可**（连续多次 `#hash` 跳转绝不会占用或卡死后续真实 `goto`）。
- **单次原子归还条件**：每个 `InflightNavPermit` 绑定 `(session_id, frame_id, nav_id)` 与 `AtomicBool` 单次释放标志，在以下任一事件**首次发生**时立即归还：① 收到最终非 `3xx` 的 `Network.responseReceived`（中间 `30x` 跳继续持证直至落地或失败）；② 导航被服务端/前端降级为 `Page.navigatedWithinDocument`；③ 转为文件下载 `Page.downloadWillBegin`；④ `Network.loadingFailed`；⑤ 被新导航覆盖取消、`Page.frameDetached` 或操作超时。

---

## 5. 统一重试裁决与跨仓运行归因

重试次数上限与范围由 Runner 统一裁决（`retries: 0` 严格零重试；`retries: N` 最多 $N$ 次；`retries: 'smart'` 显式硬上限 `maxRetries = 2` 且总重试耗时不超 Run 预算的 25%，仅对 `Crash` 或伴随 `BACKOFF`/`DRAIN` 标记的瞬态超时生效，`serial` 组整组重排）。
