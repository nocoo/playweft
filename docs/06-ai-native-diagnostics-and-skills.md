# 06 · AI-Native 零噪音诊断协议与五套 Skills 左移体系

> 状态：v1.2-draft（2026-12-31 · R2 审查修订）
> 适用范围：跨进程运行归因、序列化后迭代裁剪 `≤ 2,048 B（2 KiB）` 硬保证算法、统一不可信证据容器与 5 套官方 Skills

## 1. 运行级归因、绿路径零落盘与严格 `≤ 2,048 B（2 KiB）` 失败帧

### 1.1 唯一运行归因与跨进程输出隔离

1. **归属唯一关联键**：每条诊断帧强制携带 `(run_id, project, shard, test_id, attempt, is_final_attempt)` 六元归属键（即使同一文件在多 Project、多分片、多轮重试或并行两次 `playweft test` 中重复运行，也能逐次唯一对齐 `docs/07` 的对账矩阵）。
2. **每运行独立输出 Owner**：即使连接共享 `playweftd` 守护进程，诊断帧也统一经该次运行的 `Port` / UDS 连接回传给**发起该次运行的客户端 Coordinator 进程**，由该 Coordinator 独占写入本运行专属路径 `.playweft/runs/<run_id>/failures.jsonl` 并串行刷出终端摘要，彻底消除跨进程并发写同一文件的竞争。
3. **绿路径记录器零磁盘 I/O**：用例通过时，`playweft-recorder` 自身磁盘写入严格为 `0 B`（用户代码显式调用的截图或 `storageState` 保存不受影响）；若某用例初次失败但重试通过（Flaky），在 `failOnFlakyTests: true` 下输出 `status: "flaky_failed"` 帧，在允许 Flaky 模式下仅于内存汇总计数。

### 1.2 统一不可信容器与“序列化后迭代裁剪” `≤ 2,048 B（2 KiB）` 硬保证算法

为彻底杜绝“各字段各自未超标，但拼上键名、转义符与行尾后总长度突破上限（如 2,620 字节反例）”以及“崩溃时快照字段类型从对象突变为字符串”两类缺陷，编码器执行以下严格流水线：

1. **来源分类与前置脱敏**：
   - 将**一切**来自被测页面 DOM、ARIA、控制台以及网络请求/响应头体的外部文本统一收纳进 `untrusted_evidence` 对象内（顶层只放受控元数据），并在编码前完成凭据脱敏（`Authorization`/`Cookie`/`Set-Cookie`/`token=`/`key=`/`Bearer` → `[REDACTED]`）与控制字符转义。
   - `untrusted_evidence.aria_snapshot` **恒为固定结构对象** `{ state: "captured" | "unavailable", scope: string, reason?: string, nodes: string[] }`（崩溃或 50ms 采树超时时置 `state: "unavailable", reason: "target_crashed", nodes: []`，绝不改变字段类型）。
2. **序列化后字节实测与确定性四级降级循环（Post-Encode Iterative Shedding）**：
   统一字节上限定义为：**编码后的最终 UTF-8 字节流（包含末尾单个换行符 `\n`）严格 `≤ 2,048 B（2 KiB）`**，对 JSONL 与 YAML 两种输出格式**分别**独立执行以下循环直至 `utf8_byte_len(encoded + "\n") <= 2048`：
   - **初值软限**：`page_url <= 160B`，最多 4 条 `correlated_events`（每条 `summary <= 140B`），`aria_snapshot.nodes` 最多 12 条（合计 `<= 512B`），`truncated = false`；
   - **若序列化后 `> 2048 B`**，置 `truncated = true` 并按序循环裁剪重编码（每次均在合法 UTF-8 字符边界截断结构字段，**严禁直接按字节硬切已序列化的 JSON/YAML 文本**！）：
     1. 删除可选字段 `heuristic_hint`；
     2. 逐条弹出 `untrusted_evidence.aria_snapshot.nodes` 尾部元素直至为空；
     3. 逐条弹出 `untrusted_evidence.correlated_events` 最早事件直至为空；
     4. 将 `target_locator`、`test_title`、`page_url`、`location` 依次二分收缩至最小保底预算（各 `64 B`）。
   - **收敛性上界证明**：当第 1–4 步全部裁至保底时，核心必留字段（`schema_version`、`run_id`、`project`、`shard`、`test_id`、`attempt`、`is_final_attempt`、`status`、`error_code`、`truncated: true`、各 64B 保底标识及空 `untrusted_evidence`）即使全部字符发生最坏 JSON/YAML 转义膨胀，总长度也恒 `< 720 B << 2,048 B`，**100% 有限步收敛且恒可被 `JSON.parse` / `Bun.YAML.parse` 无损解析**。

### 1.3 标准 YAML 诊断帧示例（含 `\n` 共 1,190 B，双向往返解析通过）

```yaml
schema_version: 1
run_id: "run_20261231_9f3a"
project: "chromium"
shard: "1/1"
test_id: "manage-devices.spec.ts::revoke-confirmation"
attempt: 1
is_final_attempt: true
status: "failed"
truncated: false
location: "packages/web/e2e/bdd/manage-devices.spec.ts:111:3"
test_title: "Manage devices > revoke uses confirmation and exposes recent activity"
waited_ms: 3000
failed_op: "locator.click"
target_locator: "getByRole('button', { name: 'Confirm Revoke', exact: true })"
error_code: "NOT_FOUND"
page_url: "http://127.0.0.1:27020/manage-devices"
untrusted_evidence:
  correlated_events:
    - dt_ms: -14
      kind: "http_response"
      summary: "403 POST /api/devices/dev_91/prepare body={\"error\":\"csrf_missing\"}"
    - dt_ms: -11
      kind: "console_error"
      summary: "Failed to open confirmation modal: csrf_missing"
  aria_snapshot:
    state: "captured"
    scope: "main (depth<=3)"
    nodes:
      - "heading \"Connected Devices\" [level=1]"
      - "alert \"Action blocked: security token expired\""
      - "listitem \"MacBook Pro (M5 Max)\" -> button \"Revoke\" [enabled]"
heuristic_hint: "Check preceding HTTP 403 on POST /api/devices/dev_91/prepare before modal mount."
```

---

## 2. 五套官方配套 Skills（默认不改既有判定，主动左移提效）

默认 Drop-in 兼容模式 100% 保留原有用例边界、硬等待、预期报错与重试判定；以下 5 套 Skills 供 Agent 编写新代码、静态审查跨端隐患与按需升级预构建配线：

1. **`playweft-safari-edge-guard`**：Playweft 运行时仅对 **Chrome** 提供执行承诺；Safari / Edge 由 `playweft check-compat`（M5 Max 热缓存 ≤500 源文件 P95 `< 80 ms`）按高/中/需人工确认三级置信度静态扫描：
   - CSS：`100vh` → `100dvh`、固定底栏 `safe-area-inset-bottom`、非滚动容器 `sticky` 祖先 `overflow: hidden` → `clip`；
   - JS/WebAPI：非标准日期字符串按时区语义改为数值构造 `new Date(y, m - 1, d, ...)` 或显式偏移 ISO 串（禁盲加 `'Z'`）；异步剪贴板改为同步手势栈内传 `Promise<Blob>` 给 `ClipboardItem`（禁传 `Promise<Response>`）；中文 IME 回车校验 `event.isComposing || event.keyCode === 229`；
   - Edge：`forced-colors: active` 边框回退与跨站分区存储提示。
2. **`playweft-author`**：指导新用例区分单次防抖 `clock.fastForward()` 与多拍轮询 `clock.runFor()`（引擎自身超时独立使用 Rust 单调时钟）、同路由 `test.step` 内聚旅程与租户前缀数据隔离。
3. **`playweft-prebuilt-wiring`**：将开发态 `next dev` 改造为 `playweft-server` 内存静态服（`staticDir`）或预构建生产服（`.next/standalone`）。
4. **`playweft-validity`**：显式可选 `use: { strictReadiness: true }` 零假绿守卫（支持单测级 `allowHttpErrors` / `allowConsoleErrors` 白名单豁免合法负向测试）。
5. **`playweft-migrate`**：基于 `api-manifest.json` 输出目标仓符号支持率、非 Chrome 排除项与双引擎对账报告。
