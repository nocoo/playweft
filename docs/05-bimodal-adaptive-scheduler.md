# 05 · 双极端硬件自适应调度器（GHA 弱机防崩与 M5 Max 强机榨干）

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：`playweft-scheduler` 层级硬件探针、真实 CDP 时延采样、完备四态 AIMD 状态机与双闸导航整形

## 1. 架构边界：只调度合格并行单元，绝不越权改写测试语义

自适应调度器 `playweft-scheduler` 严格位于 Runner 套件依赖图（见 `docs/04` §1.1）的**下游**：

- 调度器只对**当前已满足前置 `projects.dependencies`、未受同一 `{ lock }` 互斥阻塞、且处于允许并行域（跨文件并行或显式 `fullyParallel: true`）的就绪执行单元**分配物理 Context 槽位。
- 最终生效并发上限 $C_{\text{cap}}$ 由统一优先级公式唯一确定（**固定启动期预算分母，不随运行期瞬时消耗漂移**）：

$$C_{\text{cap}} = \operatorname{clamp}\Big(\min\big(U_{\text{user}}, \; C_{\text{cpu}}, \; C_{\text{mem}}, \; C_{\text{fd}}, \; C_{\text{tenant}}, \; C_{\text{global}}\big), \; 1, \; 20\Big)$$

其中：
- $U_{\text{user}}$：若用户配置显式指定了数字 `workers: k`（尤其 `workers: 1`），则 $U_{\text{user}} = k$；未指定或设为 `'auto'` 时 $U_{\text{user}} = 20$；
- $C_{\text{cpu}}$：基于有效逻辑核数 $N_{\text{cpu}}$ 连续映射（同机托管重型 `webServer` 时为 $\max(1, \lfloor 0.75 \times N_{\text{cpu}} \rfloor)$，纯静态/外部服时为 $\max(2, N_{\text{cpu}})$）；
- $C_{\text{mem}}$：基于**启动时刻锁定的静态物理/容器总内存上限 $M_{\text{limit}}$** 扣除服务预留底盘后的预算 $\lfloor (0.75 \times M_{\text{limit}} - M_{\text{server\_est}}) / 85\text{ MB} \rfloor$；
- $C_{\text{fd}}$：基于进程 `RLIMIT_NOFILE` 的 75% 除以单槽位峰值 FD 预算（32 FD/槽）；
- $C_{\text{tenant}}$ / $C_{\text{global}}$：`playweftd` 多仓共享时的单租户上限与全局上限（单机独立运行时均为 $20$）。

---

## 2. 跨平台层级硬件探针（全覆盖无盲区分档）

启动后 `< 1 ms` 内完成探测，探针缺失或权限受限时一律**向低档位保守降级**：

1. **Linux / 容器（遍历完整 cgroup v2 祖先链）**：
   - 解析 `/proc/self/cgroup` 定位当前控制组路径，**自底向上遍历至根 `/sys/fs/cgroup`**，对每一层读取 `cpu.max` 与 `memory.max`（忽略 `"max"` 无限制层，取整条祖先链的最小值），并与 `sched_getaffinity`（`cpuset` 绑核数）及宿主机 `/proc/meminfo` `MemTotal` 取交集最小值，得到真实有效核数 $N_{\text{cpu}}$（支持如 `1.5` 核分数配额）与静态内存硬顶 $M_{\text{limit}}$。
   - 阻塞失速信号优先读取**当前所属 cgroup 目录下的 `cpu.pressure` 与 `memory.pressure`**（仅在不可读时回退至宿主全局 `/proc/pressure/*`；完全不支持 PSI 的内核则关闭 PSI 输入项，依靠 RTT 与 RSS 水位驱动）。
2. **macOS（Apple Silicon 异构拓扑与 Mach 水位）**：
   - 读取 `hw.ncpu`、`hw.perflevel0.logicalcpu` / `hw.perflevel1.logicalcpu` 及物理总内存 `hw.memsize`；运行期通过 `host_statistics64` 与 `kern.memorystatus_vm_pressure_level` 监测系统级内存压力等级（`NORMAL` / `WARN` / `CRITICAL`）。
3. **全域连续映射三档画像**（覆盖任意核数与高核低内存异构组合）：
   - **`ConstrainedCI`**：$N_{\text{cpu}} \le 4.0$ **或** $M_{\text{limit}} \le 10\text{ GiB}$ → 单浏览器实例，`--renderer-process-limit=2`，初始并发 $C_0 = \min(2, C_{\text{cap}})$；
   - **`WorkstationBeast`**：$N_{\text{cpu}} \ge 12.0$ **且** $M_{\text{limit}} \ge 48\text{ GiB}$ → 初始 1 个浏览器实例（`--renderer-process-limit=8`），初始并发 $C_0 = \min(8, C_{\text{cap}})$；**第二浏览器实例启停迟滞规则**：仅当目标并发 $C > 12$ 连续保持 $\ge 3\text{ s}$ 且全树内存低于预算 50% 时才拉起第 2 个实例分担 Context；当 $C \le 8$ 连续 $\ge 10\text{ s}$ 时排空第 2 个实例并优雅回收；
   - **`StandardDev`**：**其余所有中间组合**（含 5–11 核，或 16 核但容器限 8 GiB 内存等一切边界情形）统一落入此档 → 单浏览器实例，`--renderer-process-limit=4`，初始并发 $C_0 = \min(4, C_{\text{cap}})$。

---

## 3. 基于真实 CDP `response.timing` 的多信号反馈采样

### 3.1 精确协议信号定义（修复冷启动与 SPA 无导航盲区）

CDP 不存在 `responseHeadersReceived` 事件。Rust 在收到真实 **`Network.responseReceived`** 事件时，从 `params.response.timing`（单位：毫秒相对偏移）提取纯发送后首字节等待时间：

$$\text{ttfb\_ms} = \text{timing.receiveHeadersStart} - \text{timing.sendEnd}$$

采样过滤与分桶准则：
1. **严格过滤失真样本**：丢弃 `timing` 缺失或差值 $\le 0$ 的样本；丢弃 `fromDiskCache`、`fromPrefetchCache`、`fromServiceWorker`、框架 Mock `Fetch.fulfillRequest` 以及跨域第三方请求；`30x` 重定向按 `requestId` 逐跳独立计入同源服务桶。
2. **基线学习与防冷编译污染**：按 `(tenant_id, origin, category: Document | ApiFetch)` 分桶；必须积累 **至少 $N \ge 8$ 个有效同源样本且跨越 $\ge 2$ 个采样周期**后，才取最近 64 个样本的滚动 **P25** 建立基准值 $\text{TTFB}_{\text{base}} = \max(P_{25}, \; 20\text{ ms})$（每 30s 指数衰减重学以适应路由分布切换；在未满 8 个样本的冷启动如 `next dev` 前 5 次编译期内，`R_ttfb` 记为 `Uncalibrated`，禁止激进翻倍扩并发）。
3. **无 HTTP 样本窗口（纯 SPA 页内交互 / WebSocket 应用）**：当某 `200 ms` 周期内无新完成的同源 HTTP 样本时，令 $R_{\text{ttfb}} = \text{None}$（**严禁当 `0` 误判为空闲扩并发**！），改由以下 4 项始终在线的实时探针驱动控制环：
   - **在途导航/请求最大滞留年龄 $A_{\max}$**：当前未完成同源导航或 API 请求的已等待毫秒数（捕捉服务端卡死却尚未收到任何响应的盲区！）；
   - **CDP 控制面心跳延迟 $\text{RTT}_{\text{cdp}}$**：每周期在活跃 Session 上统计轻量命令往返 P95（毫秒）；
   - **宿主事件循环延迟 $L_{\text{bun}}$**：Bun Worker 排水响应延迟（毫秒）；
   - **系统压力硬指标**：全树当前 RSS 占预算比 $M_{\text{ratio}}$、当前 cgroup PSI `cpu.some.avg10` 或 macOS `vm_pressure_level`。

---

## 4. 完备无死锁的四态 AIMD 状态转移表

控制器统一在**单一 `200 ms` 单调时钟节拍（Tick）**上按严格优先级顺序求值（降并发 $C$ 只停止向空闲槽位派发新用例，**绝不中断或杀死已在执行中的用例**）：

| 优先级 | 触发条件（任一满足即命中） | 目标状态 | 并发度 $C$ 与池动作 | 冷却 / 退出保障 |
| --- | --- | --- | --- | --- |
| **P1 · 硬保护** | $M_{\text{ratio}} \ge 0.85$ **或** macOS `CRITICAL` **或** 发生 `BrowserDisconnect`/`TargetCrashed` | **`DRAIN`** | 暂停 WarmPool 补池并主动回收空闲预热槽；**保留 $C = 1$ 个最低推进槽**（除非浏览器正重启 Epoch）；每 `500 ms` 独立定时器复测 RSS/PSI（**不依赖新请求响应触发**，彻底杜绝零在途永久停摆！） | 当 $M_{\text{ratio}} < 0.70$ 且健康探针连续 **3 个 Tick (600ms)** 正常 → 转入 `CRUISE` ($C = \max(1, \min(2, C_{\text{cap}}))$)；若卡死超 `30s` 报明确资源耗尽错误退出 |
| **P2 · 拥塞退避**<br>（含 `PROBE` 态！） | $R_{\text{ttfb}} > 3.5$ **或** $A_{\max} > 3000\text{ ms}$ **或** $\text{RTT}_{\text{cdp}} > 25\text{ ms}$ **或** PSI $> 30\%$（注：业务预期 `4xx/5xx` HTTP 响应只要延迟正常**不算拥塞**！） | **`BACKOFF`** | 乘性退避：$C \leftarrow \max(1, \lfloor 0.6 \times C \rfloor)$，重置增量计数 | 锁定 **3 个 Tick (600ms)** 退避冷却期防高频震荡；冷却后若拥塞解除 → 转入 `CRUISE` |
| **P3 · 慢启动扩容** | 当前处于 **`PROBE`**，且 $R_{\text{ttfb}} \in (0, 1.8)$，$\text{RTT}_{\text{cdp}} < 10\text{ ms}$，$A_{\max} < 1000\text{ ms}$，$M_{\text{ratio}} < 0.65$，且自上次扩容已完成 $\ge C$ 个用例 | **`PROBE`**（若达 $C_{\text{cap}}$ 则转 `CRUISE`） | 加性快扩：$C \leftarrow \min(C + 2, C_{\text{cap}})$ | 若 $R_{\text{ttfb}} \in [1.8, 3.5]$ 或 $\text{RTT}_{\text{cdp}} \in [10, 25]\text{ ms}$ 或 `Uncalibrated` → 转入 `CRUISE` |
| **P4 · 巡航微调与保持** | 其余所有无拥塞情况（含 $R_{\text{ttfb}} = \text{None}$ 纯 SPA 期） | **`CRUISE`** | 若连续 **5 个 Tick (1.0s)** 全部指标处于轻载区（$R_{\text{ttfb}} < 2.0$ 或 `None` 且 $\text{RTT}_{\text{cdp}} < 12\text{ ms}$、活跃槽打满）则 $C \leftarrow \min(C + 1, C_{\text{cap}})$；否则**保持当前 $C$ 不变** | 平滑收敛在带宽延迟积最优巡航点 |

### 4.1 导航并发信号量 + 令牌桶双闸整形（Navigation Shaper）

为防止多个槽位在同一毫秒突发调用 `page.goto()` 冲垮弱机服务端，导航整形器组合两道独立原语：

1. **在途首屏并发信号量（Concurrency Gate）**：限制同源主文档 `Page.navigate` 尚未到达 `responseReceived` 的在途数量（`ConstrainedCI` 下 `max_inflight_navs = 2`）；**许可在收到首包头、`30x` 最终落地、超时、取消或 Target 关闭时由 RAII `Drop` 守卫 100% 自动归还，绝不泄漏死锁**。
2. **到达速率令牌桶（Arrival Rate Bucket）**：限制每秒新发起的主文档导航突发率（如 `ConstrainedCI` 下突发容量 `burst = 2`、补充速率 `4 navs/s`），把尖峰请求均匀摊平，而页面内点击、表单输入与 API 交互完全不受此门限阻塞。

---

## 5. 智能故障分类重试（保留用户契约，隔离真抖动）

- **默认尊重显式配置**：若用户配置显式设 `retries: 0`，则严格执行 0 重试；当启用 Playweft 智能重试（`retries: 'smart'` 或 CI 推荐模板）时：
  1. **确定性断言失败 / 预期外业务错误（同时无系统拥塞/崩溃信号）**：0 次无效重试，立即快速失败；
  2. **基础设施瞬态故障**（`TargetCrashed`、管道重置、或超时期间伴随 `BACKOFF`/`DRAIN` 系统高拥塞标记）：对独立测试压入 `deferred` 队尾待低负载复验（若属于 `serial` 组则整组原子重排），且 CI 默认配合 `failOnFlakyTests: true` 显式暴露不稳定的测试。
