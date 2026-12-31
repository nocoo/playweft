# 04 · Drop-in 兼容契约、精确符号清单与线性化网络规范

> 状态：v1.2-draft（2026-12-31 · R2 审查修订）
> 适用范围：188 个可追踪公开符号项与 28 个 Opcode 映射、按重载区分的 Strict/`.not` 规则、线性化订阅 ACK 水位、主世界按需 WS 代理与服务端静态字节复用边界

## 1. Runner 隔离语义（同文件顺序、显式 `workers`、`serial` 与轻量 Bun `Worker` 车道）

1. **执行顺序与上限保真**：默认跨文件并行、同文件按声明顺序串行；严格遵守显式 `workers: 1`、数字或百分比 `'50%'` 上限；`test.describe.configure({ mode: 'serial' })` 整组共享同一逻辑车道，失败即跳过后续同组用例，重试时整组原子重跑。
2. **词法作用域与 Fixture 图**：静态收集不可变 Suite 树与 `test.extend`（`test` / `worker` 双作用域）依赖 DAG；`test.use` 按 `config → project → file → describe` 栈式覆盖并自动回退。
3. **单进程内多 Bun `Worker` 模块隔离**：每个逻辑车道运行于独立 Bun `Worker` Isolate（隔离模块级可变状态与环境变量视图），通过 `docs/02` §2.1 定义的**独立 `PortHandle`** 连接进程内同一个 Rust `Engine` 与共享浏览器池。

---

## 2. 机器可核验的 188 个公开符号项与 28 个主请求 Opcode 映射

Playweft 由单一权威清单 `api-manifest.json` 派生文档计数、句柄类型签名与双引擎差分测试集（未支持 API 立即抛 `UnsupportedApiError`，零静默空操作）。跨界请求严格锁定以下 **28 个主请求 Opcode**（子操作由 `subcode: u16` 区分，远端对象如 `Page`/`Frame`/`JSHandle`/`ElementHandle`/`Route` 均由 `(slot_id, slot_gen, object_kind, object_id)` 定址）：

- 控制与对象生命周期（5）：`OP_CANCEL`, `OP_CLOSE`, `OP_CTX_LEASE`, `OP_CTX_RELEASE`, `OP_CDP_PASSTHROUGH`
- 上下文状态与权限（5）：`OP_CTX_COOKIES`, `OP_CTX_STORAGE_STATE`, `OP_CTX_PERMISSIONS`, `OP_CTX_INIT_SCRIPT`, `OP_CTX_OFFLINE`
- 页面/帧导航与求值（6）：`OP_NAV`, `OP_WAIT_LOAD`, `OP_EMULATE`, `OP_EVAL`, `OP_SCREENSHOT`, `OP_CLOCK`
- 定位器交互、查询与断言（5）：`OP_LOCATOR_ACTION`, `OP_LOCATOR_QUERY`, `OP_LOCATOR_ASSERT`, `OP_PAGE_ASSERT`, `OP_INPUT_RAW`
- 线性化订阅与网络/句柄（7）：`OP_SUBSCRIBE`, `OP_UNSUBSCRIBE`, `OP_ROUTE_REGISTER`, `OP_ROUTE_UNREGISTER`, `OP_ROUTE_DECISION`, `OP_WS_ROUTE`, `OP_API_FETCH`

### 2.1 一等公民公开 API 符号精确分表（合计 19+50+51+23+18+27 = 188 项）

| 命名空间（精确项数） | 原子公开符号列表（每项对应一个独立方法、属性或配置原语） | 底层 Opcode(subcode) / 本地实现映射 |
| --- | --- | --- |
| test 与配置（19） | `defineConfig`, `devices`, `test`, `test.describe`, `test.describe.configure`, `test.extend`, `test.beforeEach`, `test.afterEach`, `test.beforeAll`, `test.afterAll`, `test.skip`, `test.only`, `test.fixme`, `test.slow`, `test.use`, `test.setTimeout`, `test.step`, `test.info`, `lock` | Bun 宿主 Suite/Fixture DAG 调度器本地闭环（0 FFI） |
| Page 与 Frame（50） | `goto`, `reload`, `goBack`, `goForward`, `url`, `title`, `content`, `setContent`, `locator`, `getByRole`, `getByText`, `getByTestId`, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `frameLocator`, `frames`, `mainFrame`, `parentFrame`, `evaluate`, `evaluateHandle`, `addInitScript`, `setViewportSize`, `viewportSize`, `emulateMedia`, `setExtraHTTPHeaders`, `route`, `unroute`, `routeWebSocket`, `waitForURL`, `waitForResponse`, `waitForRequest`, `waitForLoadState`, `waitForEvent`, `waitForFunction`, `waitForTimeout`, `screenshot`, `keyboard`, `mouse`, `clock`, `request`, `context`, `close`, `isClosed`, `on`, `off`, `once`, `consoleMessages`, `pageErrors` | `OP_NAV`(goto/reload/goBack/goForward/setContent), `OP_WAIT_LOAD`(load/domcontentloaded/500ms 帧树静默 networkidle), `OP_EMULATE`, `OP_EVAL`(值/句柄/异常), `OP_SCREENSHOT`, `OP_INPUT_RAW`(keyboard/mouse 子码), `OP_CLOCK`, `OP_SUBSCRIBE`/`OP_UNSUBSCRIBE`(page & frame 事件), `OP_ROUTE_REGISTER`, `OP_ROUTE_UNREGISTER`, `OP_ROUTE_DECISION`, `OP_WS_ROUTE` |
| Locator（51） | `click`, `dblclick`, `fill`, `clear`, `press`, `type`, `check`, `uncheck`, `selectOption`, `hover`, `focus`, `blur`, `setInputFiles`, `tap`, `dragTo`, `drop`, `scrollIntoViewIfNeeded`, `dispatchEvent`, `waitFor`, `first`, `last`, `nth`, `filter`, `visible`, `and`, `or`, `locator`, `getByRole`, `getByText`, `getByTestId`, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `count`, `all`, `innerText`, `textContent`, `allTextContents`, `allInnerTexts`, `inputValue`, `getAttribute`, `boundingBox`, `isVisible`, `isEnabled`, `isDisabled`, `isChecked`, `isEditable`, `evaluate`, `evaluateAll`, `screenshot` | JS 侧拼装惰性选择器 AST；终点走 `OP_LOCATOR_ACTION`、`OP_LOCATOR_QUERY`（即时非等待快照）、`OP_EVAL`、`OP_SCREENSHOT` |
| expect 异步与组合（23） | 19 个异步 DOM/Page 断言：`toBeVisible`, `toBeHidden`, `toHaveURL`, `toHaveTitle`, `toHaveAttribute`, `toContainText`, `toHaveText`, `toHaveCount`, `toHaveCSS`, `toBeFocused`, `toBeEnabled`, `toBeDisabled`, `toBeEditable`, `toHaveValue`, `toBeChecked`, `toBeInViewport`, `toHaveClass`, `toContainClass`, `toMatchAriaSnapshot`；1 个异步响应断言：`toBeOK`；3 个异步组合原语：`expect.poll`, `expect.soft`, `toPass`（同步匹配器透传 bun:test 并加兼容校准层） | `OP_LOCATOR_ASSERT`, `OP_PAGE_ASSERT`；同步匹配器与 poll/soft/toPass 在 Bun 宿主执行 |
| BrowserContext（18） | `newPage`, `pages`, `close`, `route`, `unroute`, `routeWebSocket`, `cookies`, `addCookies`, `clearCookies`, `storageState`, `grantPermissions`, `clearPermissions`, `setOffline`, `addInitScript`, `newCDPSession`, `request`, `on`, `off` | `OP_CTX_LEASE`(含 newPage 子码分配新 Target), `OP_CTX_RELEASE`, `OP_CTX_COOKIES`, `OP_CTX_STORAGE_STATE`, `OP_CTX_PERMISSIONS`, `OP_CTX_INIT_SCRIPT`, `OP_CTX_OFFLINE`, `OP_CDP_PASSTHROUGH`, `OP_SUBSCRIBE` |
| 网络路由与句柄对象（27） | APIRequestContext 9 项：`get`, `post`, `delete`, `patch`, `put`, `head`, `fetch`, `storageState`, `dispose`；APIResponse 7 项：`status`, `ok`, `headers`, `headersArray`, `body`, `text`, `json`；Route 6 项：`fulfill`, `continue`, `fallback`, `abort`, `fetch`, `request`；JSHandle 与 ElementHandle 5 项：`asElement`, `contentFrame`, `ownerFrame`, `jsonValue`, `dispose` | `OP_API_FETCH`, `OP_ROUTE_DECISION`(fulfill/continue/abort/fetch 子码；fallback 在宿主责任链本地流转), `OP_EVAL`(handle 引用操作与释放子码) |

> 精确核算：`19 (test) + 50 (Page/Frame) + 51 (Locator) + 23 (expect 异步与组合) + 18 (BrowserContext) + 27 (Request/Response/Route/Handle) = 188` 个原子公开符号项。

### 2.2 按 Matcher + 参数重载精细区分的 Strict Mode 与 `.not` 真值表

不能仅按方法名一刀切，必须按**方法名 + 期望值参数是否为数组重载（`string[] | RegExp[]`）**分支判定（完全对齐 Playwright `expect` 实现）：

- **单目标模式（传入标量 `string | RegExp` 或无参状态断言）**：强制 `strict = true`。匹配 $> 1$ 个元素立即报 `StrictModeViolationError`；匹配 $0$ 个元素时，仅存在性否定 `.not.toBeVisible()` / `toBeHidden()` 判定满足，其余值/属性否定（如 `.not.toHaveText('x')`、`.not.toHaveClass('active')`、`.not.toHaveAttribute('open')`）均为未满足（必须等到该唯一元素挂载且值不匹配才通过，超时仍 0 元素则报未找到）。
- **集合序列模式（当 `toHaveText`、`toContainText`、`toHaveClass`、`toContainClass` 传入数组 `Array<string | RegExp>`，以及 `toHaveCount(n)`）**：自动切换为**多元素集合求值**（不抛 Strict 多元素错误）：
  - `toHaveText(arr)` / `toHaveClass(arr)` / `toContainClass(arr)`：要求匹配元素个数与数组长度相等且按 DOM 顺序逐项匹配（空数组 `[]` 匹配 0 个元素为真）；
  - `toContainText(arr)`：要求匹配元素集合中按**有序子序列（Ordered Subsequence）**依次包含 `arr` 各元素文本！

### 2.3 同一入流 FIFO 线性化的 `waitForResponse` / 事件订阅屏障

JS 侧本地序号与 Rust 侧事件序号分属不同时钟，绝不能混比。Playweft 通过**单 `(Port, slot_id)` 严格入流 FIFO + Rust 侧统一线性化水位**解决竞态：

1. 当用户同步调用 `const p = page.waitForResponse(pred)` 时，Bun 宿主在**同步栈帧内**将 `OP_SUBSCRIBE(sub_id, event_mask)` 压入该 `slot_id` 的本地有序发送队列（若遇背压暂存本地队列，后续同一 `slot_id` 的 `btn.click()` 必须排在该 `OP_SUBSCRIBE` **之后**入队，严禁超车！）。
2. Rust 按该 `slot_id` 的接收顺序严格先执行 `OP_SUBSCRIBE`：在引擎唯一事件流上取当前水位 `watermark_seq = session.current_target_seq` 登记订阅，随后才执行紧随其后的 `OP_LOCATOR_ACTION(click)`。
3. 唯有 `event.target_seq > watermark_seq` 的事件才投递给 `sub_id`（调用前已发生的旧事件恒满足 `seq <= watermark_seq` 被精确剔除；点击瞬间触发的同步 Mock 响应恒满足 `seq > watermark_seq` 100% 捕获），全程无需同步阻塞 Bun 主线程等待 UDS 往返！
4. **`waitForLoadState('networkidle')` 完整契约**：在目标 Page 及其所有已附着子 Frame 构成的整棵帧树上，活跃在途网络请求计数连续保持 **`500 ms`** 为 `0` 且主帧已达 `load` 状态时才解析完成。

---

## 3. 网络拦截缓存联动、主世界按需 WS 代理与服务端静态字节复用

### 3.1 `page.route` 与浏览器 HTTP 缓存开关、重定向及 `unroute` 仲裁

1. **`Network.setCacheDisabled` 自动联动**：与 Playwright 一致，只要某个 `BrowserContext` 或其下任一 `Page` 存在 $\ge 1$ 条活跃 `route` 处理器，Rust 自动对该 Context 下所有 Session 下发 `Network.setCacheDisabled({ cacheDisabled: true })`（防止浏览器自身内存/磁盘缓存跳过 `Fetch.requestPaused` 导致二次请求漏拦！）；当最后一条路由经 `unroute` 移除时恢复为 `false`。
2. **正则/JS 谓词保守暂停与首跳拦截**：凡含 JS `RegExp` 或函数 `(url: URL) => boolean` 的路由，CDP 层一律先保守暂停并投递给 Bun 求值谓词（绝不在 Rust 层臆测跳过任意 JS 谓词）；浏览器自动处理的 `30x` 重定向链仅对初始首跳请求调用用户 `route` 处理器；在途请求遇并发 `unroute` 或迟到 `OP_ROUTE_DECISION` 时，由每请求单次原子锁保证**恰好一次**向 CDP 发送 `continueRequest`/`fulfillRequest`/`failRequest`。

### 3.2 `routeWebSocket` 按需主世界构造器代理（与隐藏隔离世界严格分离）

CDP `Network.webSocket*` 仅为只读观测事件，且隔离世界修改 `WebSocket` 不会影响业务主世界。因此：

- **未调用 `routeWebSocket` 时**：主世界保持 **0 注入、0 污染**；
- **仅当用例显式调用 `page.routeWebSocket` / `context.routeWebSocket` 时**：Rust 向该页面/上下文的**业务主世界**安装专用轻量 WebSocket 构造器代理与专用通信桥 `__pw_ws_bridge`（与隔离世界专用的 `__pw_wake` 彻底物理分离），并对已加载 Frame 即时补注入，完整接管文本与二进制（`ArrayBuffer` / `Blob`）双向帧收发、纯 Mock 不连真服、`connectToServer()` 透传篡改及 `{ code, reason }` 关闭握手。

### 3.3 划清“服务端构建文件内存复用”与“跨 Context 响应缓存”

1. **推荐快路径：`playweft-server` 服务端静态文件内存映射（100% 保全浏览器网络语义）**：当由内置 `playweft-server` 托管预构建静态产物（`staticDir`）时，Rust 仅在**服务端**将磁盘文件预读入只读内存块，每次无痕 `BrowserContext` 依然发起**完全真实的 HTTP 请求**（完整触发 `page.on('request')`、遵守 `setOffline`、遵守 `route` 拦截、正确处理条件请求 `If-None-Match`/`304` 与 `Vary: Accept-Encoding`），无任何跨上下文状态泄漏风险。
2. **外部服务器跨 Context 代理缓存默认禁用**：面对外部独立启动的应用服（如 `next start`），由于纯 HTTP 反向代理无法获知浏览器内部哪个请求来自哪个离线/SW/挂载了监听器的 Context，Playweft **默认严格禁用跨 Context 响应缓存**；仅在显式开启受信内部测试基准开关且经内核验证当前 Context 无 `route`、无 `setOffline`、无 SW、无网络观测监听且 `Vary` 仅限于缓存键已完整覆盖的 `Accept-Encoding` 时才允许命中。

---

## 4. 明确裁剪清单（Tier-X Dropped Features）

| 裁剪项 | 裁剪决策与静态左移替代方案 |
| --- | --- |
| Firefox / WebKit / Safari / Edge 运行时保证 | **Chrome 唯一运行时承诺**；Safari / Edge 代码兼容性交由 `playweft-safari-edge-guard` Skill 静态扫描并给出带置信度的修复建议 |
| `toHaveScreenshot()` 像素对比 | 改用 `toMatchAriaSnapshot()` 结构快照 + `boundingBox()` / `toHaveCSS()` 关键几何样式断言 |
| HAR 归档、FFmpeg 录屏、`page.pdf()`、CT 捆绑器、Electron/Android | 产品演示录屏由原生 `showtime` 承担；CI 排障由 **≤ 2,048 B（2 KiB UTF-8，含 `\n`）** 诊断帧 + 失败单帧截图承担 |
