# 04 · Drop-in 兼容契约、精确符号清单与线性化网络规范

> 状态：v1.3-final（2026-12-31 · R3 终审收口）
> 适用范围：188 个可追踪公开符号项与 28 个 Opcode 映射、按重载区分的 Strict/`.not` 规则、线性化订阅 ACK 水位、主世界按需 WS 代理与服务端静态字节复用边界

## 1. Runner 隔离语义（同文件顺序、显式 `workers`、`serial` 与轻量 Bun `Worker` 车道）

1. **执行顺序与全局/项目双重并发硬上限保真**：默认跨文件并行、同文件按声明顺序串行；**全局 `workers`（CLI `--workers` 仅覆盖全局 `testConfig.workers`）与项目级 `testProject.workers` 作为两道独立同时生效的硬上限**（派发时必须同时取得全局槽位与所属 Project 剩余额度，绝不用单一优先级互相覆盖！）；`test.describe.configure({ mode: 'serial' })` 整组共享同一逻辑车道，失败即跳过后续同组用例，重试时整组原子重跑。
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

- **单目标模式（传入标量 `string | RegExp` 或无参状态断言；注：`toContainClass` 按上游类型定义仅接受 `string` 标量或 `string[]` 数组，不接受 `RegExp`）**：强制 `strict = true`。匹配 $> 1$ 个元素立即报 `StrictModeViolationError`；匹配 $0$ 个元素时，**仅存在/视口类否定 `.not.toBeVisible()`、`toBeHidden()` 与 `.not.toBeInViewport()` 判定满足**，其余值/属性否定（如 `.not.toHaveText('x')`、`.not.toHaveClass('active')`、`.not.toHaveAttribute('open')`）均为未满足（必须等到该唯一元素挂载且值不匹配才通过，超时仍 0 元素则报未找到；选择器错误与页面关闭永不反转）。
- **集合序列模式（当 `toHaveText`、`toContainText`、`toHaveClass` 传入 `Array<string | RegExp>`，`toContainClass` 传入 `string[]`，以及 `toHaveCount(n)`）**：自动切换为**多元素集合求值**（不抛 Strict 多元素错误）：
  - `toHaveText(arr)` / `toHaveClass(arr)` / `toContainClass(arr)`：要求匹配元素个数与数组长度相等且按 DOM 顺序逐项匹配（空数组 `[]` 匹配 0 个元素为真）；
  - `toContainText(arr)`：要求匹配元素集合中按**有序子序列（Ordered Subsequence）**依次包含 `arr` 各元素文本！

### 2.3 Page/Context 归并单调事件流与 `waitForResponse` 订阅屏障

单个 CDP `sessionId` 的序号在跨进程 OOPIF 新建或 Session 轮转时会从 1 重新起算，不能直接做大小比较。Playweft 在 Rust `ContextLease` / `PageState` 层维护**跨全部附属子帧 Session 统一归并的页面级单调递增 64 位事件序列 `page_event_seq`**（填入完成头 `target_seq`，高位轮转时同步推送代际切换帧）：

1. 当用户同步调用 `const p = page.waitForResponse(pred)` 时，Bun 宿主在**同步调用栈帧内**立即读取该 `Port` 已消费的最新页面序号 `since_seq = port.last_drained_page_seq[page_id]`，登记本地 waiter 并将 `OP_SUBSCRIBE(sub_id, event_mask, since_seq)` 压入该 `slot_id` 的有序发送队列（同一 `slot_id` 后续动作严格排在其后，严禁超车；Rust 从页面固定容量环形事件缓冲中按序补发 `page_event_seq > since_seq` 的已达自发事件并持续推送后续新事件——既绝不误吃调用前 JS 已见过的历史旧响应，也不漏掉调用瞬间已在途的自发响应，同时 100% 捕获随后点击或导航在任意主帧/OOPIF 子帧及 Session 轮转后触发的响应）。
2. 支持同一事件源多个独立并发 waiter 与异步 `predicate`（抛错立即 reject 该 waiter 并退订），在超时、取消或 `page.close()` 时确定性清理全部挂起订阅。
3. **`waitForLoadState('networkidle')` 完整契约**：对齐 Playwright `Frame._didStoppedLoading` 语义——在目标 Page 及其所有已附着子 Frame 构成的帧树上，活跃在途网络请求计数连续保持 **`500 ms`** 为 `0`（不额外强绑主帧 `load` 前置条件，已处于空闲态时等待 500ms 静默窗即完成）。

---

## 3. 双轨 Cookie 契约、页面级路由缓存联动与静态文件内存服

### 3.1 `{ request }` Fixture 与 `page.request` / `context.request` 的严格双轨 Cookie 边界

1. **测试级独立 `{ request }` Fixture**：每个测试用例实例化独立的 Rust `CookieStore`（若配置了 `storageState` 则仅单向拷贝初始种子），测试期间 `{ request }.post('/api/login')` 收到的 `Set-Cookie` **绝不**污染 `page` 所在的 `BrowserContext`，页面内登录态变更也绝不反向影响 `{ request }`。
2. **上下文绑定的 `page.request` 与 `context.request`**：与所属 `BrowserContext` **实时双向共享 Cookie**——每次发起 `reqwest` 请求及跟随每跳 `30x` 重定向前，先从该 `browserContextId` 读取匹配 Domain/Path/Secure/SameSite/Expiry/PartitionKey 的最新 Cookie；收到响应 `Set-Cookie` 后先同步写回 CDP `Storage.setCookies({ browserContextId })` 再将 `APIResponse` 返回给测试代码，保障接口登录→页面访问、页面改写 `document.cookie`→接口请求双向即时可见。

### 3.2 `page.route` 页面级缓存隔离、LIFO 责任链与必须解停保证

1. **按目标精确限定 `Network.setCacheDisabled` 作用域（不扩散污染兄弟页！）**：
   - 注册 `page.route` 时，**仅对该 `Page` 所属的主帧及子帧 Sessions** 开启 `Network.setCacheDisabled({ cacheDisabled: true })`，同 `BrowserContext` 下的其他兄弟 `Page B` 不受任何影响，保留原始 HTTP 缓存行为！
   - 仅当注册上下文级 `context.route` 时才覆盖该 Context 全部 Page；新附着子帧自动继承所属 Page + Context 的有效规则集；当某 Page 的最后一条 `page.route` 被 `unroute`（且无 `context.route` 及 `httpCredentials` 鉴权拦截需求）时，仅恢复该 Page 的缓存开关。
2. **完整路由语义与“必有且仅此一次决定”保证**：
   - 传入 JS 函数的处理器每次命中均真实回调 Bun：严格遵循 `page.route` 优先于 `context.route`、同级**后注册先执行（LIFO）**、`times` 限次、`route.fallback()` 向下一条匹配规则传递、`route.continue()` 改写、`route.fetch()` 代理修改，且 `30x` 仅对首跳 URL 触发用户 handler；
   - 每个 `Fetch.requestPaused` 绑定带 RAII Drop 兜底的单次结算令牌：无论正常决策、JS 谓词未命中、回调抛错、超时、并发 `unroute` 还是页面关闭，**保证必发送且仅发送一次** CDP 放行/完成/中止指令，绝不遗留永久挂起的网络请求。

### 3.3 `routeWebSocket` 按需主世界构造器代理（与隐藏隔离世界严格分离）

CDP `Network.webSocket*` 仅为只读观测事件，且隔离世界修改 `WebSocket` 不会影响业务主世界。因此：

- **未调用 `routeWebSocket` 时**：主世界保持 **0 注入、0 污染**；
- **仅当用例显式调用 `page.routeWebSocket` / `context.routeWebSocket` 时**：Rust 向该页面/上下文的**业务主世界**安装专用轻量 WebSocket 构造器代理与专用通信桥 `__pw_ws_bridge`（与隔离世界专用的 `__pw_wake` 彻底物理分离），并对已加载 Frame 即时补注入，完整接管文本与二进制（`ArrayBuffer` / `Blob`）双向帧收发、纯 Mock 不连真服、`connectToServer()` 透传篡改及 `{ code, reason }` 关闭握手。

### 3.4 `playweft-server` 服务端静态文件内存映射与禁用跨 Context 外部代理缓存

1. **推荐快路径：`playweft-server` 服务端静态文件内存映射（100% 保全浏览器网络语义）**：当由内置 `playweft-server` 托管预构建静态产物（`staticDir`）时，Rust 仅在**服务端**将磁盘文件预读入只读内存块，每次无痕 `BrowserContext` 依然发起**完全真实的 HTTP 请求**（完整触发 `page.on('request')`、遵守 `setOffline`、遵守 `route` 拦截、正确处理条件请求 `If-None-Match`/`304` 与 `Vary: Accept-Encoding`），无任何跨上下文状态泄漏风险。
2. **彻底删除外部服务器跨 Context 响应缓存分支**：面对外部独立启动的应用服（如 `next start`），由于纯 HTTP 反向代理无法可靠获知浏览器内部每个请求所属的无痕 Context 离线态、Service Worker 接管态或 JS 观测监听器，Playweft **不提供任何跨 Context 外部代理响应缓存（彻底移除该高风险分支）**；外部 SSR 服务加速完全依靠预构建产物自身连接复用与浏览器单 Context 标准缓存，确保零跨测试错命中风险。

---

## 4. 明确裁剪清单（Tier-X Dropped Features）

| 裁剪项 | 裁剪决策与静态左移替代方案 |
| --- | --- |
| Firefox / WebKit / Safari / Edge 运行时保证 | **Chrome 唯一运行时承诺**；Safari / Edge 代码兼容性交由 `playweft-safari-edge-guard` Skill 静态扫描并给出带置信度的修复建议 |
| `toHaveScreenshot()` 像素对比 | 改用 `toMatchAriaSnapshot()` 结构快照 + `boundingBox()` / `toHaveCSS()` 关键几何样式断言 |
| HAR 归档、FFmpeg 录屏、`page.pdf()`、CT 捆绑器、Electron/Android | 产品演示录屏由原生 `showtime` 承担；CI 排障由 **≤ 2,048 B（2 KiB UTF-8，含 `\n`）** 诊断帧 + 失败单帧截图承担 |
