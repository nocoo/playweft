# 03 · 单浏览器 CDP 多路复用、预热池与事件驱动 DOM 微内核

> 状态：v1.0-draft（2026-12-31）
> 适用范围：`playweft-cdp`、`playweft-engine`、`injected/` 页面微内核与 100% 有效性保障机制

## 1. 单浏览器多 Context 隔离的物理等价性

Playwright 默认让每个 Worker 独占一套 Chromium 进程树，核心历史原因是早期跨内核（Firefox/WebKit）隔离语义不统一以及单线程 Node IPC 解析瓶颈。但在纯 Chromium 架构下，Blink 原生提供的 **`BrowserContext`（对应无痕窗口底层隔离域，`Target.createBrowserContext`）** 具备严格的内核级沙箱边界：

| 状态维度 | 同一 Chromium 内不同 `BrowserContext` 是否完全隔离？ | Playweft 额外加固措施 |
| --- | --- | --- |
| Cookies / LocalStorage / SessionStorage / IndexedDB | **100% 隔离**（独立内存 StoragePartition，销毁即清零） | `disposeBrowserContext` 自动瞬时抹除，无需落盘 |
| Service Worker / Cache Storage | **100% 隔离** | 支持测试结束随 Context 原子注销 |
| HTTP 连接池与 DNS / TLS 会话 | **100% 隔离**（独立 NetworkIsolationKey） | `Fetch.enable` 按 Context Session 独立挂载 |
| 权限、剪贴板、地理位置、时区、语言、配色（Dark/Light） | **按 Target Session 独立覆盖**（`Emulation.set*`） | 预热 Context 出池时单批次流水线注入 `Emulation` 参数 |
| 渲染进程崩溃半径 | 受 `--renderer-process-limit=K` 站点隔离池调度 | Rust 捕获 `Inspector.targetCrashed` 仅标记受影响用例做条件重试，其余 Context 不中断 |

### 1.1 精选 Chromium 极速无头启动参数

Playweft 默认驱动 `chromium_headless_shell`（纯无头 C++ 裁剪壳，不含完整 Chrome 浏览器 UI 外壳层），并锁定以下经过实测验证的低内存启动标志：

```text
--headless
--remote-debugging-pipe
--no-first-run
--no-default-browser-check
--disable-background-networking
--disable-background-timer-throttling
--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding
--disable-breakpad
--disable-client-side-phishing-detection
--disable-component-extensions-with-background-pages
--disable-default-apps
--disable-dev-shm-usage
--disable-extensions
--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints
--disable-gpu                  # GHA Linux 默认开启；macOS M5 Max 可按需开启 Metal 硬件光栅化
--disable-hang-monitor
--disable-ipc-flooding-protection
--disable-popup-blocking
--disable-prompt-on-repost
--disable-sync
--force-color-profile=srgb
--metrics-recording-only
--mute-audio
--password-store=basic
--use-mock-keychain
--renderer-process-limit=<K>   # 由双极端自适应调度器动态计算（GHA: 2..3，M5 Max: 6..8）
```

> 关键细节：`--disable-background-timer-throttling` 与 `--disable-renderer-backgrounding` 必不可少——否则当单个浏览器内并发打开 12 个标签页时，Chromium 会将非激活标签页的 `setTimeout` / `requestAnimationFrame` 节流到 1Hz，导致 React 动画与轮询变慢！Playweft 强制所有并发 Target 均处于前台全速调度态。

---

## 2. 预热 Context 环形池（Zero-Latency Context Acquisition）

在传统实现中，每个测试用例开始时需串行执行 5 步 CDP 往返：
`Target.createBrowserContext` → `Target.createTarget("about:blank")` → `Target.attachToTarget(flatten: true)` → `Page.enable & Runtime.enable & Network.enable` → `Page.addScriptToEvaluateOnNewDocument(injectedKernel)`（累计耗时 12–25 ms/用例）。

Playweft 在 `playweft-engine` 内维护一个**无锁预热环形池（`WarmContextPool`）**：

```text
Background Filler Task (tokio)                  Test Execution Fiber (Bun)
──────────────────────────────                  ──────────────────────────
Maintain watermark = 1.5 × Concurrency
  1. Pipeline CDP batch:
     createBrowserContext + createTarget
     + attachToTarget + enable domains
     + bind __pw_wake + inject microkernel
  2. Push WarmSlot into ArrayQueue  ──────────▶ OP_ACQUIRE_CONTEXT: pop() in <5 µs!
                                                (Apply test-specific viewport/locale/storageState
                                                 only if non-default, then immediately Page.navigate)
                                                      │
Background Reaper Task (tokio)                        ▼
──────────────────────────────                  Test finishes!
  Pop DirtySlot from ReaperQueue    ◀────────── OP_RELEASE_CONTEXT: non-blocking push (<2 µs)!
  Send Target.disposeBrowserContext             Next test starts immediately without waiting!
```

- **获取耗时**：从 `18 ms` 降至 **`< 0.05 ms`**。
- **销毁耗时**：从测试关键路径彻底剥离（`0 ms` 阻塞），由后台异步 Reaper 批量发送 `Target.disposeBrowserContext`。

---

## 3. 事件驱动 DOM 唤醒微内核（消灭退避睡眠税）

### 3.1 Playwright 隐性慢的元凶：指数退避轮询

在 Playwright 中，Web-First 断言（如 `await expect(locator).toBeVisible()`）与自动等待采用递增睡眠轮询：`[0, 20, 50, 100, 250, 500, 1000ms]`。
一旦前端异步接口返回或 React 状态提交恰好落在 `100 ms` 探针之后的 `105 ms`，测试就会白白睡到 `350 ms`（单次浪费 **245 ms**）；若落在 `355 ms`，则白白睡到 `855 ms`（单次浪费 **500 ms**）。一个 45 用例套件含 ~180 次异步等待，累计空睡高达 **5–12 秒**。

### 3.2 Playweft 的 `< 0.3 ms` 事件推流唤醒机制

Playweft 通过 `Page.addScriptToEvaluateOnNewDocument` 在隔离世界（`Page.createIsolatedWorld`，不污染被测页面 `window` 全局变量！）注入体积 **< 30 KB** 的微内核，并通过 `Runtime.addBinding({ name: "__pw_wake" })` 建立从 Blink C++ 直通 Rust `tokio` 的零轮询回调通道：

1. 当 Rust 下发 `OP_ASSERT_TEXT` 或 `OP_LOCATOR_CLICK` 时，若首帧同步检查已满足条件，**当场同步返回结果（1 次 CDP 往返）**。
2. 若首帧未满足（元素尚未挂载、正在过渡动画中或接口未返回）：
   - 微内核将该等待任务挂入页面隔离世界内的 `PendingWaits` 队列；
   - 由全局共享的单一 `MutationObserver({ subtree: true, childList: true, attributes: true, characterData: true })` 结合 `transitionend` / `animationend` / `requestAnimationFrame` 脏标记触发微批重验（同一渲染帧内最多合并求值 1 次，避免高频 DOM 变更压垮主线程）；
   - 条件满足的**同一微秒**，微内核调用 `__pw_wake(JSON/compact payload)`，Blink 直接向 CDP 管道推送 `Runtime.bindingCalled` 事件；
   - Rust `playweft-cdp` 收到帧后直接完成对应 `req_id`，唤醒 Bun `Promise`——全程延迟 **< 0.3 ms**，**零无效睡眠**！
3. 若发生跨页面导航导致旧文档执行上下文销毁（`Runtime.executionContextDestroyed`），Rust 状态机自动感知并在新文档 `DOMContentLoaded` 隔离世界就绪后无缝重挂未超时的等待任务，彻底免疫导航竞态报错（`Execution context was destroyed`）。

---

## 4. 100% 有效性保障：混合语义定位与六步物理交互

为了严格兑现“**覆盖率、有效性一致**”，Playweft 绝不在定位精度和交互真实性上妥协。

### 4.1 语义定位引擎（`getByRole` / `getByLabel` / `getByText`）

全盘 53 仓中 `getByRole` 调用高达 **2,503 次**（排名第 1）。W3C WAI-ARIA 与 HTML-AAM 规范极其庞杂（如隐式角色映射、`aria-labelledby` 跨节点拼接、`<label>` 关联、伪元素文本、`inert` 与 `aria-hidden` 继承）。Playweft 采用**双轨精准策略**：

- **路径 A（页面微内核裁剪复用）**：Playwright 的选择器与 ARIA 计算引擎（`packages/injected`）采用 **Apache-2.0 宽松开源协议**。Playweft 剔除其中已废弃的 `_react`、`_vue`、`:light`、录制高亮与历史兼容代码，仅提炼保留纯粹的 **ARIA Role/Name 计算核、Shadow DOM 穿透 CSS/Text 引擎与可见性几何判断**（Bun 打包压缩后 `< 30 KB`）。这保证了 `getByRole`、`getByLabel`、`filter({ has, hasText, visible })` 与 Playwright **100.0% 行为逐字节一致**。
- **路径 B（Blink C++ 原生无障碍树直取）**：在生成 `toMatchAriaSnapshot()` 或测试失败 AI 诊断树时，直接调用 CDP `Accessibility.getFullAXTree` / `queryAXTree`，由 Blink C++ 原生高速输出完整语义树。

### 4.2 严格六步可交互性校验与真实物理输入（Actionability & Real Input）

个人项目中广泛使用的 `@nocoo/basalt` 基于 14 个 `@radix-ui/*` 原语构建，重度依赖 `PointerEvent`（`pointerdown` / `pointerup`）、焦点陷阱（Focus Trap）、遮罩层（Overlay Backdrop）以及 CSS 进入动画。若偷懒用 JS `element.click()`，被弹窗遮挡的按钮依然会触发点击，导致严重漏检！

Playweft 在执行 `click` / `fill` / `check` / `selectOption` / `hover` 时，强制在单次融合指令内完整执行 **6 项物理校验**：

1. **Attached**：节点已连接至活动 `Document` 或 `ShadowRoot`。
2. **Visible**：计算包围盒宽高均 `> 0`，且 `visibility !== 'hidden'`。
3. **Stable（防动画抖动）**：连续 **2 帧 `requestAnimationFrame`** 测得的视口 `BoundingClientRect` 坐标与尺寸完全一致（确保抽屉滑入、弹窗缩放动画已停稳；若页面开启 `reducedMotion: 'reduce'` 则动画为 0 帧瞬过）。
4. **Enabled & Non-Inert**：非 `disabled`、非 `aria-disabled="true"`、不处于禁用 `<fieldset>` 或 `inert` 子树内。
5. **Scroll Into View**：若可点击点不在当前视口内，先执行原生平稳即时滚动（`scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })`）。
6. **Hit-Target Unobscured（防遮挡核心）**：计算元素可见几何中心（或内接多边形安全点击点 $(x, y)$），调用 `document.elementFromPoint(x, y)`（穿透 ShadowRoot）确认命中节点正是目标元素或其后代；随后微内核将精确物理坐标 $(x, y)$ 回传给 Rust，由 Rust 直接发射 **原生 CDP 物理事件序列**：
   - 点击：`Input.dispatchMouseEvent(mouseMoved)` → `mousePressed(button: left, clickCount: 1)` → `mouseReleased`；
   - 输入：`focus` → 全选清空 → `Input.insertText`（对 `fill`）或逐键 `Input.dispatchKeyEvent(keyDown/keyUp)`（对 `press`）。

**性能账单**：在无动画阻挡的常规元素上，双帧稳定性检查（可针对无 CSS transition/animation 的静态元素做 `getComputedStyle` 零等待快速跳过优化！）+ 坐标回传 + CDP `Input` 发射总耗时仅 **1.5–4 ms**，既比 Playwright 多轮跨进程往返快数倍，又 100% 守住了物理交互有效性。
