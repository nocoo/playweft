# 04 · Drop-in 兼容契约、Runner 隔离语义与网络规范

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：`@nocoo/playweft` 公开符号清单、Runner 隔离/串行/Fixture 契约、Strict/Not 断言规则、事件流与网络/缓存安全边界

## 1. 零改代码接入与 Runner 隔离语义（严禁篡改执行契约）

消费仓库仅需将 `package.json` 中的 `"@playwright/test"` 指向 `"npm:@nocoo/playweft@^0.1.0"`，即可通过 `playwright test` 或 `playweft test` 直接运行现有套件。

### 1.1 绝不因自适应并发破坏原有用例隔离与顺序

Playweft 严格区分**执行语义契约**与**物理资源并发调度**：

1. **尊重显式串行与并发上限**：
   - 默认与 Playwright 完全一致：**不同测试文件之间可并行，但同一文件内的测试默认按声明顺序串行执行**；仅当配置、Project 或 `test.describe.configure({ mode: 'parallel' })` 显式开启 `fullyParallel: true` 时，才并行调度同文件内相互独立的测试。
   - 若用户配置显式指定 `workers: 1`（常见于共享本地单库且未做租户隔离的套件），Playweft **严格将其作为逻辑并发硬上限 `user_max_workers = 1` 遵守**，绝不擅自放大并发破坏数据正确性！
   - `test.describe.configure({ mode: 'serial' })` 组内的测试严格按序在同一逻辑 Worker 上执行：一旦组内某用例失败，后续同组用例自动标为 `skipped`；若触发重试，**整个 `serial` 组作为原子单元从头重跑**，绝不把其中单个失败用例拆入 `deferred` 队列孤立重跑。
2. **`test.use` 词法作用域栈与 `test.extend` Fixture 图**：
   - 运行前先完成静态收集阶段，构建不可变 Suite 树与 Fixture 依赖有向无环图（支持 `test`-scoped 与 `worker`-scoped 自定义 `test.extend` fixtures，含自动 `auto: true` 与逆序 `teardown` 销毁）。
   - `test.use({ viewport, locale, timezoneId, colorScheme, storageState, extraHTTPHeaders, baseURL, ... })` 严格按 `全局 config → project → 文件顶层 → 嵌套 describe` 词法栈逐层合并与退出恢复，兄弟 `describe` 块之间零泄漏。
3. **模块单例与 `process.env` 隔离（轻量 Bun `Worker` 车道）**：
   - 若把多个测试文件放在同一个 JS 全局 Realm 的协程里并发跑，多文件对同名模块级可变变量或 `process.env` 的写入会互相覆盖。
   - Playweft 采用**“单进程内多 Bun `Worker` 隔离车道 + 共享单一 Rust `libplayweft` 原生状态机”**架构：每个活跃逻辑 Worker 运行在独立的轻量 Bun `Worker` Isolate 中（单 Isolate 仅 ~3–5 MB，拥有独立的 ESM 模块实例缓存与环境视图），但所有 Bun Worker 通过进程内共享句柄直连同一个 Rust `libplayweft` 实例与同一个 `chromium_headless_shell` 池——既 100% 保全了 Playwright 的多文件模块隔离与失败后重建干净 Worker 语义，又比拉起 6 套独立 Node 进程 + 6 套浏览器节省 90%+ 内存！

---

## 2. 可追踪的 Tier-1 公开符号矩阵、Opcode 映射与断言/事件语义

Playweft 以机器可读的 `api-manifest.json` 维护公开符号、底层 Opcode+Subcode 映射与双引擎差分测试编号，约裁剪原库 **75%–80% 的非核心代码体量**，`playweft doctor` 分别独立汇报：**已调用 API 符号支持率**、**目标仓库零改接入率**与**实跑用例通过率**（未支持 API 调用时立即抛出明确 `UnsupportedApiError` 指引，绝不静默空操作伪装成功）。

### 2.1 一等公民 API 清单与底层 28 个 Opcode 完整映射

全部跨界交互收敛为以下**精确列举的 28 个主请求 Opcode**（细分子操作通过请求头 `subcode: u16` 编码，纯 JS 组合器走宿主本地 0-FFI 路径）：

- 控制与生命周期（5）：`OP_CANCEL`, `OP_CLOSE`, `OP_CTX_LEASE`, `OP_CTX_RELEASE`, `OP_CDP_PASSTHROUGH`
- 上下文配置（5）：`OP_CTX_COOKIES`, `OP_CTX_STORAGE_STATE`, `OP_CTX_PERMISSIONS`, `OP_CTX_INIT_SCRIPT`, `OP_CTX_OFFLINE`
- 页面导航与环境（6）：`OP_NAV`, `OP_WAIT_LOAD`, `OP_EMULATE`, `OP_EVAL`, `OP_SCREENSHOT`, `OP_CLOCK`
- 交互、查询与断言（5）：`OP_LOCATOR_ACTION`, `OP_LOCATOR_QUERY`, `OP_LOCATOR_ASSERT`, `OP_PAGE_ASSERT`, `OP_INPUT_RAW`
- 事件订阅与网络路由（7）：`OP_SUBSCRIBE`, `OP_UNSUBSCRIBE`, `OP_ROUTE_REGISTER`, `OP_ROUTE_UNREGISTER`, `OP_ROUTE_DECISION`, `OP_WS_ROUTE`, `OP_API_FETCH`

| 命名空间 | 支持的公开 API 清单 | 底层 Opcode / 执行通道映射 |
| --- | --- | --- |
| `test` 与配置（19 项） | `defineConfig`, `devices`, `test`, `test.describe`, `test.describe.configure`, `test.extend`, `test.beforeEach`, `test.afterEach`, `test.beforeAll`, `test.afterAll`, `test.skip`, `test.only`, `test.fixme`, `test.slow`, `test.use`, `test.setTimeout`, `test.step`, `test.info`, `{ lock }` | 纯 Bun 宿主 Suite/Fixture DAG 调度器本地闭环（0 FFI） |
| `Page` & `Frame`（49 项） | `goto`, `reload`, `goBack`, `goForward`, `url`, `title`, `content`, `setContent`, `locator`, `getByRole`, `getByText`, `getByTestId`, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `frameLocator`, `frames`, `mainFrame`, `evaluate`, `evaluateHandle`, `addInitScript`, `setViewportSize`, `viewportSize`, `emulateMedia`, `setExtraHTTPHeaders`, `route`, `unroute`, `routeWebSocket`, `waitForURL`, `waitForResponse`, `waitForRequest`, `waitForLoadState`, `waitForEvent`, `waitForFunction`, `waitForTimeout`, `screenshot`, `keyboard.*`, `mouse.*`, `clock.*`, `request`, `context`, `close`, `isClosed`, `on`, `off`, `once`, `consoleMessages`, `pageErrors` | `OP_NAV`, `OP_WAIT_LOAD`, `OP_EMULATE`, `OP_EVAL`, `OP_SCREENSHOT`, `OP_INPUT_RAW`, `OP_CLOCK`, `OP_SUBSCRIBE`, `OP_UNSUBSCRIBE`, `OP_ROUTE_REGISTER`, `OP_ROUTE_UNREGISTER`, `OP_ROUTE_DECISION`, `OP_WS_ROUTE` |
| `Locator`（44 项） | `click`, `dblclick`, `fill`, `clear`, `press`, `type`, `check`, `uncheck`, `selectOption`, `hover`, `focus`, `blur`, `setInputFiles`, `tap`, `dragTo`, `drop`, `scrollIntoViewIfNeeded`, `dispatchEvent`, `waitFor`, `first`, `last`, `nth`, `filter`, `visible`, `and`, `or`, 链式 `locator`/`getBy*`, `count`, `all`, `innerText`, `textContent`, `allTextContents`, `allInnerTexts`, `inputValue`, `getAttribute`, `boundingBox`, `isVisible`, `isEnabled`, `isDisabled`, `isChecked`, `isEditable`, `evaluate`, `evaluateAll`, `screenshot` | 链式构造在 JS 侧纯内存拼装 AST；终点汇入 `OP_LOCATOR_ACTION`、`OP_LOCATOR_QUERY`、`OP_EVAL`、`OP_SCREENSHOT` |
| `expect` 断言（22 异步 + 同步集） | **18 个异步 DOM/Page 断言**：`toBeVisible`, `toBeHidden`, `toHaveURL`, `toHaveTitle`, `toHaveAttribute`, `toContainText`, `toHaveText`, `toHaveCount`, `toHaveCSS`, `toBeFocused`, `toBeEnabled`, `toBeDisabled`, `toBeEditable`, `toHaveValue`, `toBeChecked`, `toBeInViewport`, `toHaveClass`, `toContainClass`, `toMatchAriaSnapshot`；**1 个异步响应断言**：`toBeOK`；**3 个异步组合器**：`expect.poll`, `expect.soft`, `toPass`；**同步值匹配器**：委托 `bun:test` 并经兼容垫片对齐边缘差异 | `OP_LOCATOR_ASSERT`, `OP_PAGE_ASSERT`（携带 `subcode`、`strict`、`negate` 与 deadline）；组合器与同步断言在 Bun 宿主闭环 |
| `BrowserContext`（17 项） | `newPage`, `pages`, `close`, `route`, `unroute`, `cookies`, `addCookies`, `clearCookies`, `storageState`, `grantPermissions`, `clearPermissions`, `setOffline`, `addInitScript`, `newCDPSession`, `request`, `on`, `off` | `OP_CTX_LEASE`, `OP_CTX_RELEASE`, `OP_CTX_COOKIES`, `OP_CTX_STORAGE_STATE`, `OP_CTX_PERMISSIONS`, `OP_CTX_INIT_SCRIPT`, `OP_CTX_OFFLINE`, `OP_CDP_PASSTHROUGH` |
| `APIRequestContext` & `APIResponse`（16 项） | 请求方法：`get`, `post`, `delete`, `patch`, `put`, `head`, `fetch`, `storageState`, `dispose`；响应对象：`status`, `ok`, `headers`, `headersArray`, `body`, `text`, `json` | `OP_API_FETCH`（Rust `reqwest` 执行，见 §3.1 双轨 Cookie 边界） |

### 2.2 Strict Mode 与 `.not` 反转等待的精确判定规则

1. **Strict Mode 单目标约束**：所有面向单元素的动作（`click`、`fill`）与单元素断言（`toBeVisible`、`toHaveText`、`toHaveAttribute` 等）默认强制 `strict = true`。若选择器在同一时刻匹配到 $N > 1$ 个元素，**立即以 `StrictModeViolationError` 失败并附带前 5 个候选节点的标签/角色/文本摘要**，绝不静默取首元素（集合操作 `count`、`toHaveCount`、`toHaveText(string[])`、`all*` 除外）。
2. **`.not` 逐次观测求反规则（绝非“正断言超时即算过”）**：
   每次事件唤醒或采样得到观测态后，按 `satisfied = (raw_match != is_negated)` 逐次判定：
   - 对存在性断言 `expect(loc).not.toBeVisible()`：$0$ 个匹配元素或单元素不可见时立即 `satisfied = true` 通过；若匹配 $> 1$ 个元素则报 `StrictModeViolationError`；
   - 对值断言 `expect(loc).not.toHaveText('Loading')`：**当 $0$ 个匹配元素时 `satisfied = false`（必须继续等待该唯一元素出现且其文本不等于 `'Loading'`；若超时仍无元素，以元素未找到失败，绝不能因元素缺失而让 `.not.toHaveText` 假绿通过！）**；
   - 非法选择器语法错误、`TargetClosed` 或主动取消在任何 `is_negated` 下均直接报错失败，绝不反转为成功。

### 2.3 单调事件序列与 `waitForResponse` 同步订阅屏障

针对高频并发模式 `const respPromise = page.waitForResponse(pred); await btn.click(); const resp = await respPromise;`：

1. 调用 `page.waitForResponse` / `waitForRequest` / `waitForEvent` 的**同步 JS 栈帧内**，宿主立即递增本地单调序列并同步调 `pw_submit(OP_SUBSCRIBE)` 在 Rust 引擎挂好订阅槽（获得起始水位 `sub_seq`），**严格早于随后 `btn.click()` 提交的 `OP_LOCATOR_ACTION`**。
2. Rust 为每个 Page/Context 维护单调递增 `target_seq` 事件流（通过 `CompletionOrEventHeader` 的 `frame_kind = SubscriptionEvent` 推送至 Bun）：
   - 严格过滤 `event.target_seq > sub_seq`，既不会漏掉点击瞬间同步返回的极速 Mock 响应，也绝不会误命中调用 `waitForResponse` 之前的历史旧响应；
   - 支持同一事件源挂载多个独立并发 waiter，支持同步与异步 `predicate` 函数（若用户 `predicate` 抛异常则立即 reject 该 waiter 并自动退订），并在超时或 `page.close()` 时确定性清理所有监听器。

---

## 3. 网络双轨 Cookie、精确路由语义与受控构建清单缓存

### 3.1 `{ request }` Fixture 与 `page.request` 的严格 Cookie 隔离

遵循 Playwright 官方契约（`test.d.ts` vs `types.d.ts`）：

- **测试级 `{ request }` Fixture**：每个测试用例拥有**独立的 Rust `CookieStore`**（若配置了 `storageState` 则仅拷贝初始种子），测试过程中 `{ request }.post('/api/login')` 写入的 `Set-Cookie` **不会**自动注入 `page` 的浏览器上下文，反之亦然。
- **上下文绑定的 `page.request` / `context.request`**：与对应 `BrowserContext` **实时双向同步**——发起每次 `reqwest` 请求（及每跳 `30x` 重定向）前，从该 `browserContextId` 的最新 Cookie 视图读取匹配 Domain/Path/Secure/SameSite/Expiry（及 `partitionKey`）的 Cookie，收到响应 `Set-Cookie` 后立即同步写回 CDP `Storage.setCookies({ browserContextId })` 再返回给调用方，确保 `page.request` 登录后 `page.goto()` 立即可见，页面 JS 改写 `document.cookie` 后 `page.request` 也立即可见。

### 3.2 `page.route` 与 `routeWebSocket` 无损语义

1. **禁止篡改函数回调语义**：
   - **所有传入 JS 函数的 `page.route(url, handler)` 每次命中均真实回调 JS**（绝不因首次返回固定 JSON 就擅自跳过后续调用，完整保留调用计数、动态时间戳、请求体断言、`times` 限次、`route.fallback()` 逆序责任链、`route.continue()` 改写、`route.fetch()` 代理修改以及 `page.route` 优先于 `context.route` 的 LIFO 优先级）。
   - CDP `Fetch.enable` 使用覆盖所有已注册 Glob / RegExp / 谓词的保守超集拦截；未命中的请求在 Rust 层 `< 20 µs` 直接 `Fetch.continueRequest` 放行；回调抛异常、超时、`unroute` 或页面关闭时，Rust 兜底恢复或中止被挂起的 `fetch_request_id`，绝不卡死网络线程。
   - **显式声明式静态快路径**：提供扩展重载 `await page.route('**/favicon/**', { status: 200, contentType: 'image/svg+xml', body: '...' })` 供纯静态 Mock 零跨界 `< 50 µs` 直回。
2. **`routeWebSocket` 帧级拦截**：独立于 HTTP `Fetch`，基于隔离世界 WebSocket 构造代理 + CDP `Network.webSocket*` 双向帧桥接实现，完整支持拦截握手、`ws.onMessage`、`ws.send`、`ws.connectToServer` 透传改写与主动关闭码验证（覆盖 `eagle` / `mico` / `roso`）。

### 3.3 跨 Context 静态资源缓存的严格安全边界（默认关闭，显式按构建清单启用）

- **默认兼容模式（`immutableAssetCache: false`）**：**完全旁路框架级跨 Context 缓存**，100% 保持无痕 `BrowserContext` 原始网络请求次数、请求头与 `page.on('request')` 可观测行为。
- **预构建加速模式（`immutableAssetCache: 'prebuilt-manifest'`，显式开启）**：
  - 优先由 `playweft-server` 本地静态服/反向代理直接从已校验构建产物的内存映射表响应（规避 CDP JSON Base64 编码开销）；
  - 缓存键强制包含 `(run_id, verified_build_id, full_origin, path, query, accept_encoding)`；
  - **一票否决旁路清单**：凡非 `GET`/`200`、路径不在当前受信构建哈希清单内、请求含 `Cookie` / `Authorization` / `Range`、响应含 `Set-Cookie` / `Cache-Control: private|no-store|no-cache` / 未知 `Vary`、当前 Context 处于 `setOffline(true)`、受 Service Worker 接管、或当前 Context/Page 注册了任何可匹配该 URL 的 `route` / `request` 观测监听器时，**一律强制旁路，确保零跨租户/跨构建污染**。

---

## 4. 明确裁剪清单（Tier-X Dropped Features）

| 裁剪项 | 裁剪决策与静态左移替代方案 |
| --- | --- |
| Firefox / WebKit / Safari / Edge 运行时保证 | **Chrome 唯一运行时承诺**；Safari / Edge 代码兼容性交由 `playweft-safari-edge-guard` Skill 静态扫描并给出带置信度的修复建议 |
| `toHaveScreenshot()` 像素对比 | 改用 `toMatchAriaSnapshot()` 结构快照 + `boundingBox()` / `toHaveCSS()` 关键几何样式断言 |
| HAR 归档、FFmpeg 录屏、`page.pdf()`、CT 捆绑器、Electron/Android | 产品演示录屏由原生 `showtime` 承担；CI 排障由 `< 2 KB` 诊断帧 + 失败单帧截图承担 |
