# 04 · Drop-in 兼容契约、80% 激进裁剪与网络加速规范

> 状态：v1.0-draft（2026-12-31）
> 适用范围：`@nocoo/playweft` 公开 API 面、53 仓迁移兼容度、Rust 原生网络层与不可变资源缓存

## 1. 零改代码（Drop-in）接入机制

消费仓库（如 `pew`、`zhe`、`otter`、`xray`）**不需要改动任何一行 `.spec.ts` 文件**，仅需在 `package.json` 中做依赖别名替换：

```json
{
  "devDependencies": {
    "@playwright/test": "npm:@nocoo/playweft@^0.1.0"
  }
}
```

同时，包内提供同名二进制入口 `playwright` 与 `playweft`：

- 原有脚本 `"test:e2e": "playwright test"` 或 `"bunx playwright test --shard=1/2"` **原样直接生效**，自动由 Bun 1.5 宿主接管执行（不再回退到 Node.js）。
- 原有 `playwright.config.ts` 中的 `import { defineConfig, devices } from "@playwright/test"` 原样解析；对已被 Playweft 废弃或由自适应引擎接管的配置字段（如固定 `workers: 2`、`video: 'on'`），Playweft 优雅忽略或按自适应策略升级，绝不因多传旧配置字段报错崩溃。

---

## 2. 基于 53 仓 264 文件实测的 API 裁剪与支持矩阵

我们对个人全盘 53 个 Playwright 仓库的 264 个测试文件进行了静态调用频次普查，制定出**“保留 20% 高频核心 + 增强 5% AI 刚需 + 砍掉 75% 历史冗余”**的精确边界。

### 2.1 一等公民支持集（Tier-1 Supported Contract，约 85 个 API）

| 命名空间 | 完整支持的 API 清单（括注全盘实测调用频次） | 底层实现优化 |
| --- | --- | --- |
| `test` 顶层与钩子 | `test()`, `test.describe()`, `test.describe.configure()`, `test.beforeEach()`, `test.afterEach()`, `test.beforeAll()`, `test.afterAll()`, `test.skip()`, `test.only()` (CI 阻断), `test.fixme()`, `test.slow()`, `test.use()`, `test.setTimeout()`, `test.step()`, `test.info()` | 单进程 Bun 协程调度器；支持 v1.63+ 命名资源锁 `{ lock: 'name' }` 与 `-exclusive-` |
| `Page` 核心 | `goto`(662), `reload`(159), `goBack`(26), `goForward`(11), `url`(47), `title`, `content`, `setContent`, `locator`(1345), `getByRole`(2503), `getByText`(685), `getByTestId`(458), `getByLabel`(149), `getByPlaceholder`(28), `getByAltText`, `getByTitle`(4), `evaluate`(220), `addInitScript`(29), `setViewportSize`(124), `viewportSize`(6), `emulateMedia`(46), `setExtraHTTPHeaders`(5), `route`(188), `unroute`(26), `routeWebSocket`(6), `waitForURL`(25), `waitForResponse`(35), `waitForRequest`(8), `waitForLoadState`(28), `waitForEvent`(8), `waitForFunction`, `waitForTimeout`(13, 记性能警告), `screenshot`(82), `keyboard.*`(201), `mouse.*`(81), `clock.*`(27), `request`(158), `context()`, `on('console'\|'pageerror'\|'request'\|'response'\|'dialog')`(136), `consoleMessages()`, `pageErrors()` | 导航与 DOM 监听在 Rust 状态机闭环；`waitForLoadState('networkidle')` 由 Rust 网络活跃计数器精确驱动 |
| `Locator` 核心 | `click`(1921), `dblclick`, `fill`(287), `clear`, `press`(9), `type`, `check`(18), `uncheck`(5), `selectOption`(21), `hover`(12), `focus`(13), `blur`, `setInputFiles`(11), `tap`(6), `dragTo`(2), `drop`, `scrollIntoViewIfNeeded`(9), `dispatchEvent`, `waitFor`(12), `first`(498), `last`(41), `nth`(24), `filter({ hasText, hasNotText, has, hasNot, visible })`(131), `.visible()`, 链式 `locator`/`getBy*`(325), `count`(23), `all`(11), `innerText`, `textContent`(15), `allTextContents`, `allInnerTexts`, `inputValue`(5), `getAttribute`(25), `boundingBox`(58), `isVisible`(2), `isEnabled`, `isDisabled`, `isChecked`, `evaluate`(86), `evaluateAll`(27), `screenshot`(4) | 惰性 AST 构造，仅在动作或读取终点触发单次 FFI 融合调用 |
| `expect` 断言 | **19 个异步 Web-First 断言**：`toBeVisible`(323), `toBeHidden`(41), `toHaveURL`(262), `toHaveTitle`(26), `toHaveAttribute`(214), `toContainText`(165), `toHaveText`(32), `toHaveCount`(98), `toHaveCSS`(89), `toBeFocused`(69), `toBeEnabled`(32), `toBeDisabled`(20), `toHaveValue`(32), `toBeChecked`(23), `toBeInViewport`(21), `toHaveClass`, `toContainClass`, **`toMatchAriaSnapshot`**（AI 一等推荐）, `toBeOK`（APIResponse）；外加 `expect.poll`、`expect.soft`、`toPass()` 以及 **全部 `bun:test` 同步匹配器透传** | 异步 DOM 断言走微内核 `MutationObserver` 零睡眠推送唤醒；同步断言走 Bun Zig 原生引擎 |
| `BrowserContext` | `newPage`(13), `pages()`, `close`(10), `route`(10), `cookies()`/`addCookies()`/`clearCookies()`, `storageState()`, `grantPermissions`(4), `setOffline`(2), `addInitScript`, `newCDPSession`(3, 原生直通 Rust CDP 通道) | 全部映射至单 Chromium 内的独立 `BrowserContextId` |
| `APIRequestContext` | `get`(190), `post`(90), `delete`(47), `patch`(25), `put`(19), `head`(5), `fetch`(3), `storageState()` | **不经过浏览器进程**！直接由 Rust `reqwest` 连接池并发执行，但与当前 `BrowserContext` 双向实时共享内存 Cookie 罐 |
| 无障碍生态兼容 | 内置 `@axe-core/playwright` 零成本兼容适配器（覆盖 `archy`、`coffee`、`geekhub`、`life.ai`、`linie`、`lizheng.dev`、`ocelot`、`sleepy` 8 仓 65 处调用） | 当检测到 `AxeBuilder({ page })` 时，Rust 直接将缓存好的 `axe.min.js` 字节码注入隔离世界求值，省去每次从磁盘读取拼接 550 KB 脚本的开销 |

### 2.2 明确裁剪清单（Tier-X Dropped Features）

以下特性在 Playweft 中**不予实现**；若配置或代码中触碰，迁移检查器（`playweft doctor`）会给出明确的现代替代方案：

| 裁剪特性 | 个人 53 仓现状 | 裁剪理由与替代指引 |
| --- | --- | --- |
| Firefox / WebKit 浏览器内核 | Firefox 0 仓；WebKit 仅 `sleepy` 1 份配置启用 `webkit-mobile` | **核心原则：绝不让有兼容性风险的代码以拖慢全盘性能为代价去跑多内核测试**。运行时仅跑 Chrome（Edge 天然同源，移动端走 Chromium DPR/Touch/Safe-Area 模拟）；Safari / Edge 差异由 `playweft-safari-edge-guard` Skill 静态扫描源码与样式，指导 Agent 从源头改写为跨端安全实现 |
| `toHaveScreenshot()` 像素对比 | 0 / 53 仓使用 | 跨 macOS 与 Linux 字体光栅化差异大、极易误报且需存二进制基准图；统一改用抗抖动的 `toMatchAriaSnapshot()` + 关键 `toHaveCSS` / `boundingBox` 几何断言 |
| HAR 录制与回放（`routeFromHAR`） | 0 / 53 仓使用 | 直接用类型安全的 `page.route()` 静态 JSON 短路替代 |
| 视频录制（`recordVideo` / `screencast`）与 `page.pdf()` | 视频仅 5 仓旧配置挂名，实际排障全看日志；PDF 0 仓使用 | 产品大片由原生 `showtime` 负责；CI 排障由 Rust 环形黑匣子输出 `<2KB` AI 诊断帧 + 失败单帧 WebP 截图 |
| Component Testing (`@playwright/experimental-ct-*`) | 0 / 53 仓使用 | 免去内置 Vite/Webpack 捆绑器依赖；组件库（如 `basalt`）直接对预构建 Gallery 页面跑极速 Context 测试 |
| Electron / Android / `_react` / `_vue` 选择器 | 0 / 53 仓使用 | 彻底清理非标准私有协议 |

---

## 3. Rust 原生网络层与不可变资源 RAM 缓存（3× 水合加速器）

### 3.1 `page.route` 双路径分流（Static Fast-Path vs Dynamic Callback）

在 Playwright 中，只要注册了 `await page.route('https://favicon.im/**', route => route.fulfill({ ... }))`，浏览器每发起一次匹配请求，都要暂停网络线程 → 发 CDP `Fetch.requestPaused` → 跨管道进 Node → 跑 JS 回调 → 序列化响应体回传浏览器。

Playweft 提供**双路径优化**：

1. **声明式 / 静态识别短路（`< 50 µs` Rust 直回）**：
   - 支持直接传静态响应对象：`await page.route('**/favicon/**', { status: 200, contentType: 'image/svg+xml', body: '...' })`；
   - 即便原用例写的是箭头函数 `route => route.fulfill({ status: 200, json: MOCK })`（无闭包外部可变状态或支持首次录制提升），甚至常规动态回调，Rust 先用编译好的 Glob / Aho-Corasick 自动机在 CDP 层仅拦截真正匹配 URL 模式的请求（未匹配请求根本不触发 `Fetch.requestPaused`！）。静态规则直接在 Rust `tokio` 内存表内拼装 `Fetch.fulfillRequest` 回包，**完全不跨 FFI 唤醒 Bun**。
2. **动态 JS 回调通道**：仅当回调读取 `route.request().postDataJSON()` 或依赖 JS 闭包状态时，才通过 FFI 回调 Bun 执行。

### 3.2 跨无痕 Context 的不可变静态资源 RAM 缓存（Immutable Asset Cache）

这是 Playweft 在全栈 Next.js / Vite 项目（如 `pew`、`zhe`、`ai-arsenal`）上逼近 **10× 极速**的杀手锏之一：

- **痛点**：为保证测试隔离，45 个用例运行在 45 个全新无痕 `BrowserContext` 中。无痕 Context 默认没有任何 HTTP 磁盘缓存——这意味着 `/_next/static/chunks/*.js`、`/assets/index-*.js`、Tailwind CSS 与字体文件（动辄 1.5–4 MB）会被浏览器在 15 秒内**向本地服务器重复请求、传输 45 遍**！
- **Playweft 安全加速机制**：
  - Rust `playweft-network` 自动识别满足**严格不可变条件**的同源静态子资源（仅限 `GET` 请求，且路径匹配 `/_next/static/**`、`/assets/*.[hash].*` 或响应头携带 `Cache-Control: public, max-age=31536000, immutable`，且请求不携带 `Authorization`、响应不携带 `Set-Cookie`）；
  - 首个 Context 加载该 chunk 时，Rust 将响应字节块存入进程内只读 `DashMap<AssetKey, Bytes>`（上限 128 MB LRU）；
  - 后续 44 个无痕 Context 请求同一静态 chunk 时，Rust 直接从内存零拷贝秒回，耗时 **< 0.08 ms**，同时大幅减轻被测 Node/Next 服务器的 I/O 压力；
  - **绝对安全红线**：HTML 文档导航请求、任何 `/api/**` 请求、带鉴权头或 `Set-Cookie` 的请求、以及被用户 `page.route` 显式拦截的 URL **永远不进入此缓存**，确保测试隔离性与有效性 100% 不受影响。
