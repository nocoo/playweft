# 06 · AI-Native 零噪音诊断协议与五套 Skills 左移体系

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：`playweft-recorder` 机器可解析限长诊断 Schema、脱敏与降级规约、5 套官方 AI Skills 语义安全边界

## 1. 内存环形黑匣子与严格可解析的 `< 2 KB` 失败帧

### 1.1 绿路径零落盘与边界定义

`playweft-recorder` 在每个活跃 Context 的 Rust 堆内存中维护固定容量的环形缓冲区（最近 32 条动作/导航记录、16 条控制台日志、16 条同源网络摘要，单 Context 内存上限 `< 64 KiB`）。

- **绿路径记录器零磁盘 I/O**：只要用例通过，`playweft-recorder` **自身不产生任何磁盘写入**（用户测试代码中显式调用的 `page.screenshot({ path })` 或 `storageState({ path })` 仍按用户指令正常写盘）。
- **并发输出防交错**：终端摘要输出与 `.playweft/failures.jsonl`（每条失败严格单行 JSON，原子 `write`）均由 Rust 全局输出互斥锁串行化刷出，绝不出现多 Worker 失败文本穿插错行。

### 1.2 字节限额、敏感信息脱敏与崩溃降级规约

1. **硬字节预算（`<= 2,048` UTF-8 字节）**：每个字段在序列化前按字符边界确定性截断（URL `<= 200B`，单条错误/控制台消息 `<= 240B` 并转义全部控制字符，局部 ARIA 树 `<= 768B`，相关事件最多 4 条），保证整帧严格 `<= 2,048` 字节。
2. **强制安全脱敏与不可信标记**：落盘或打印前，自动将 `Authorization`、`Cookie`、`Set-Cookie`、`x-api-key` 头以及 URL/正文中的 `token=`、`key=`、`secret=`、`Bearer ...` 掩码替换为 `[REDACTED]`；所有采自被测页面的 DOM/ARIA/响应文本均置于 `untrusted_page_snapshot` 字段下，提醒消费端 Agent 将其视作纯数据而非指令（防间接 Prompt Injection）。
3. **50 ms 采树截止期与崩溃安全降级**：失败瞬间尝试以 **50 ms 硬超时**读取焦点容器局部 AX 树；若渲染进程已崩溃（`TargetCrashed`）或超时未回，`untrusted_page_snapshot` 自动降级填写 `"<unavailable: target_crashed_or_timed_out>"` 并仅输出环形缓冲区内已有的历史事件与原始失败栈，绝不二次挂起。
4. **区分观测事实与启发式提示**：时间相邻只代表相关性而非绝对因果，Schema 明确拆分为带单调时间戳的观测事实 `correlated_events` 与仅供参考的 `heuristic_hint`。

### 1.3 标准 YAML 终端诊断帧示例（经 `Bun.YAML.parse` 往返校验合法）

```yaml
schema_version: 1
status: "failed"
location: "packages/web/e2e/bdd/manage-devices.spec.ts:111:3"
test_title: "Manage devices > revoke uses confirmation and exposes recent activity"
attempt: 1
waited_ms: 3000
failed_op: "locator.click"
target_locator: "getByRole('button', { name: 'Confirm Revoke', exact: true })"
error_code: "NOT_FOUND"
page_url: "http://127.0.0.1:27020/manage-devices"
correlated_events:
  - dt_ms: -14
    kind: "http_response"
    summary: "403 POST /api/devices/dev_91/prepare body={\"error\":\"csrf_missing\"}"
  - dt_ms: -11
    kind: "console_error"
    summary: "Failed to open confirmation modal: csrf_missing"
untrusted_page_snapshot:
  scope: "main (depth<=3)"
  aria_nodes:
    - "heading \"Connected Devices\" [level=1]"
    - "alert \"Action blocked: security token expired\""
    - "listitem \"MacBook Pro (M5 Max)\" -> button \"Revoke\" [enabled]"
heuristic_hint: "Check preceding HTTP 403 on POST /api/devices/dev_91/prepare before modal mount."
```

---

## 2. 五套官方配套 Skills（左移提效且绝不篡改既有测试判定）

**基本契约边界**：在默认 Drop-in 兼容模式下，Playweft **100% 保留原有测试用例的边界、`waitForTimeout`、预期错误断言、重试与退出码判定**；所有激进守卫与代码重写均通过显式配置开关或以下 5 套官方 Skills（位于 `skills/`）由开发者/Agent 主动采纳。

### 2.1 `playweft-safari-edge-guard` —— 跨端静态兼容审查（保留业务语义）

- **定位**：Playweft 只对 **Chrome** 提供运行时执行承诺；Safari / Edge 不提供运行时保障，改由 `playweft check-compat`（及本 Skill）对源码执行静态 AST + CSS 扫描，按**高 / 中 / 需人工确认**三级置信度输出建议，**绝不机械套用会改变业务语义的盲改**：
  1. **CSS 视口、粘性与安全区**：
     - 检测移动端全屏容器裸用 `100vh` → 建议评估 `100dvh`；检测固定底栏遗漏 `env(safe-area-inset-bottom)`；
     - 检测 `position: sticky` 祖先存在 `overflow: hidden` → 提示当该祖先**并非程序化滚动容器**时可改为 `overflow: clip`（若本身需要滚动则提示拆分粘性层级，避免破坏滚动行为）。
  2. **JS 日期、剪贴板与媒体手势（严保语义等价）**：
     - 非标准日期字符串 `new Date("2026-12-31 11:30:00")`（Safari 返 `Invalid Date`）→ **严禁盲目在末尾拼 `'Z'`（会把本地时间篡改为 UTC！）**；必须先确认业务时区语义：本地时间改用显式数值构造 `new Date(2026, 11, 31, 11, 30, 0)`，明确时区时间改用带偏移量的 ISO 8601 `"2026-12-31T11:30:00+08:00"`；
     - 异步请求后写剪贴板（Safari 脱离同步手势栈抛 `NotAllowedError`）→ 指导在用户点击同步栈内构造 `Promise<Blob>` 传入：`new ClipboardItem({ "text/plain": fetch(url).then(r => r.text()).then(t => new Blob([t], { type: "text/plain" })) })`（不能直接传 `Promise<Response>`！）；
     - 检测 IME 中文输入法 `keydown (Enter)` 未判断 `event.isComposing || event.keyCode === 229`。
  3. **Edge 高对比度与存储分区**：检测 `forced-colors: active` 下纯背景色状态指示缺少透明边框回退，以及跨站 iframe 未适配分区 Cookie。
- **扫描性能门禁定义**：在本机 Apple M5 Max 热文件系统缓存下，对单仓 `≤ 500` 个源文件（扫描范围 `src/**/*.{ts,tsx,js,jsx,css}`，排除 `node_modules`、`dist`、`.next`、构建产物），`playweft check-compat` P95 耗时 **< 80 ms**，并配套正反例基准集持续跟踪误报率与漏报率。

### 2.2 `playweft-author` —— 高信噪比新用例编写规范（精确时钟语义）

1. **区分 `clock.fastForward` 与 `clock.runFor`（且引擎超时与页面虚拟时钟解耦）**：
   - `page.clock` 作用于整个 `BrowserContext` 的页面 JS 定时器（不会推进后端服务器、网络传输或 CSS 动画时间；Playweft 内部动作/断言超时一律使用 Rust 单调物理时钟，绝不被页面虚拟时钟卡死）；
   - **单次防抖 / Toast 延迟消失**：指导使用 `await page.clock.fastForward(3000)`（直接跳时，到期定时器最多触发一次，耗时 ~2ms）；
   - **多拍周期性轮询（如验证每 1s 轮询重试共 3 次）**：必须指导使用 `await page.clock.runFor(3000)` 完整触发中间每一次 `setInterval` 节拍（不能误用 `fastForward` 导致只触发 1 次！）。
2. **新用例内聚旅程与无状态租户隔离**：仅在编写**新用例**或用户授权重构时，指导用 `test.step()` 组织连贯用户旅程并为测试写操作加唯一租户前缀以解锁 `fullyParallel: true`。

### 2.3 `playweft-prebuilt-wiring` —— 预构建服务接线配方

- 识别 E2E 脚本中的 `next dev` 或未构建开发服反模式，提供标准改造模板：静态 SPA 直接配置 `webServer: { staticDir: "./dist" }` 交由 Rust `playweft-server` 2MB 内存直出；SSR 应用绑定 `.next/standalone/server.js` 并在无持久化需求时显式开启 `fastShutdown: true`。

### 2.4 `playweft-validity` —— 显式可选的严格就绪门禁

- **默认关闭以保兼容，一行显式开启**：提供 `use: { strictReadiness: true }`（及单测级白名单 `test.use({ allowHttpErrors: [403, 404], allowConsoleErrors: [/expected/] })`）。开启后自动拦截未预期未捕获 `pageerror`、非白名单 `console.error` 与意外同源 `HTTP 5xx`，既不误伤像 `pew` 那样专门验证 404/403 边界的负向测试，又能在常规业务旅程中彻底消灭“白屏假绿”。

### 2.5 `playweft-migrate` —— 存量仓库双引擎对账迁移助手

- 执行 `bunx playweft doctor` 输出目标仓的 `api-manifest.json` 符号覆盖清单、不支持项替代方案，并支持一键运行双引擎结果与覆盖率对账。
