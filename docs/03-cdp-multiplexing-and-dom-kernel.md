# 03 · 单浏览器 CDP 多路复用、层级 Session 与多信号 DOM 微内核

> 状态：v1.1-draft（2026-12-31 · R1 审查修订）
> 适用范围：五级 Session 隔离树、硬限额预热池、隔离世界绑定安全、分动作可交互矩阵与混合事件唤醒

## 1. 五级 CDP Session 索引与递归 Auto-Attach 隔离层

在 CDP 协议中，`Fetch.enable`、`Runtime.addBinding`、`Emulation.*` 等核心域均作用于**具体 Target 的 `sessionId`**（`Fetch.enable` 并不接受 `browserContextId` 参数！），而测试运行中随时可能弹出新标签页（`window.open` / `target="_blank"`）、跨进程子帧（OOPIF）或 Web Worker / Service Worker。

为此，`playweft-cdp` 与 `playweft-engine` 建立**五级严格归属树**：

```text
BrowserEpoch (u32，浏览器进程每次重启自增)
 └── ContextLease (browserContextId, run_id, slot_id, slot_gen)
      └── TargetNode (targetId, kind: Page | Iframe | Worker | ServiceWorker)
           └── FlattenedSession (sessionId, world_ctx_id, installed_routes_rev)
                └── FrameState (frameId, loaderId, doc_gen, url, lifecycle_set)
```

1. **零漏包递归 Auto-Attach**：
   在根连接与每个新附着的页面/Frame Session 上开启 `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })`。
   - 任何新弹出的 Popup 页、OOPIF 子进程帧或专用 Worker 在发出**第一个字节的网络请求或执行第一行脚本前**即处于暂停态；
   - Rust 查 `targetInfo.browserContextId` 将其归入对应 `ContextLease`，流水线安装该 Context 当前生效的 `Fetch.enable`（含路由拦截）、隔离世界 `__pw_wake` 绑定、`Page.addScriptToEvaluateOnNewDocument` 与 `Emulation` 覆盖参数后，立即发送 `Runtime.runIfWaitingForDebugger` 放行，确保 **Popup 首包与跨进程 iframe 零漏拦、双 Context 零串扰**。
2. **权限、剪贴板与用户 `newCDPSession` 边界**：
   - 权限与剪贴板授权统一走支持上下文隔离的 `Browser.setPermission({ permission, setting, origin, browserContextId })`；
   - `Fetch.requestPaused` 按 `(browser_epoch, session_id, fetch_request_id, stage)` 四元组做幂等精确一次分发，并关联 `networkId` 跟踪重定向链与鉴权挑战；
   - 当用户测试代码（或 `@axe-core/playwright`）调用 `context.newCDPSession(page)` 时，Rust 调用 `Target.attachToTarget` 为其开辟**独立的二级 `sessionId`**，与内核自用 `sessionId` 的命令 ID 空间、域开关完全隔离，互不覆盖。

---

## 2. 双重硬限额预热池与故障半径隔离

`--renderer-process-limit` 在 Chromium 中只是启动期软策略提示（跨站 OOPIF、不同隔离域仍可能额外派生渲染进程），且后台异步 `disposeBrowserContext` 在收到 ACK 前物理内存尚未真正释放。

### 2.1 物理槽位与 RSS 双重硬闸门

`WarmContextPool` 不做无界预热，而是对全生命周期的四种状态实施**总量守恒硬限额**：

$$N_{\text{creating}} + N_{\text{warm\_ready}} + N_{\text{leased}} + N_{\text{disposing}} \le S_{\text{hard\_cap}}$$

- 例如当自适应并发度为 $C$ 时，空闲预热目标仅设为 $\min(\lceil 0.5 \times C \rceil, 4)$，且总量 $S_{\text{hard\_cap}}$ 受当前档位的物理内存水位与 FD 预算硬约束；
- **背压与缩池**：一旦 `disposing` 队列积压超过 4 个、单次 `disposeBrowserContext` 超过 `2 s` 未回 ACK、或全树 RSS 触及警戒水位，立即暂停后台补池（Filler 休眠），`OP_ACQUIRE_CONTEXT` 改为等待在途 `disposeBrowserContext` 收到真实 CDP ACK 释放物理配额后再放行；
- **端到端租赁指标口径**：内部遥测同时记录 `pool_hit_acquire_us`（队列命中弹栈耗时）与包含池未命中创建/背压等待在内的 `end_to_end_lease_p95_ms`，拒绝只报理想弹栈微秒数。

### 2.2 `projects.dependencies` 与 `storageState` 同步屏障

1. **有向无环图（DAG）项目编排**：运行前解析全部选中 `projects` 的 `dependencies`（无环校验，支持 `--project`、`--grep`、`--shard` 正确推导前置 `setup` 依赖；若上游 `setup` 失败，下游依赖项目全部标记为 `skipped` 阻断派发，Teardown 项目按逆拓扑序在最后执行）。
2. **空壳预热，按需后置装载状态**：`WarmContextPool` 中预热的仅是**无业务状态的干净空壳**。当某个依赖 `setup` 产物的用例租赁空壳时，严格在**上游 `setup` 已成功落盘认证文件之后、首个业务 `addInitScript` 与首次导航之前**，按该用例最终合并后的 `test.use` 配置同步注入：
   - Cookies：通过 `Storage.setCookies`（绑定 `browserContextId`）一次性批量写入；
   - 各 Origin 的 `localStorage`（及可选 `indexedDB`）：通过预导航初始化脚本按精确 `securityOrigin` 还原；当用例显式声明 `storageState: { cookies: [], origins: [] }` 时，租赁空白壳不注入任何全局认证态（确保 `zhe` `auth-guard.spec.ts` 类未登录守卫测试零改跑通）。

### 2.3 五级故障域判定与不透明副作用保护

| 故障级别 | 触发信号 | 失效半径与恢复规约 |
| --- | --- | --- |
| 子帧崩溃 | 子帧 `Inspector.targetCrashed` | 仅当前 `ContextLease` 标记异常；同浏览器其余 Context 正常继续 |
| 页面/渲染进程崩溃 | 主 Target `targetCrashed` / `targetDestroyed` | 关联同一渲染进程的受影响 Context 立即以 `TargetClosed` 终止当前步，撤销全部旧等待代际 |
| 浏览器管道断开 | FD3/FD4 `EOF` 或写入 `EPIPE` | 自增 `BrowserEpoch`，原子作废该浏览器实例名下所有 `ContextLease` 并拉起新实例 |
| 重试安全红线 | 上述任一崩溃发生于测试执行中途 | **严禁在单次测试中途暗自重放失败动作**（因点击/POST 可能已写库产生副作用）；必须结束当前 `attempt`，交由 Runner 层按智能重试策略在全新 `ContextLease` 中完整重跑整条用例 |

---

## 3. 隔离世界安全绑定与多信号事件唤醒微内核

### 3.1 严防主世界污染的隔离世界绑定顺序

在 CDP 中，若裸调 `Runtime.addBinding({ name: "__pw_wake" })` 不传 `executionContextName`，Chromium 会将该函数挂载到被测页面的**主世界 `window.__pw_wake`** 上，既污染业务全局命名空间又可被页面脚本伪造调用；同理，不传 `worldName` 的 `Page.addScriptToEvaluateOnNewDocument` 默认跑在主世界！

Playweft 在每个附着的 `FlattenedSession` 上严格按以下两步顺序初始化：

1. `Runtime.addBinding({ name: "__pw_wake", executionContextName: "__playweft_world__" })` —— **精确限定仅对名为 `__playweft_world__` 的隔离执行上下文暴露**，主世界 `typeof window.__pw_wake === "undefined"` 恒成立！
2. `Page.addScriptToEvaluateOnNewDocument({ source: MICROKERNEL_IIFE, worldName: "__playweft_world__" })` —— 指定相同 `worldName`，使 Chromium 在每个新文档创建时自动建立该同名隔离世界并注入 `< 30 KB` 微内核（对 attach 时已存在的 `about:blank` 或活动帧，补调一次 `Page.createIsolatedWorld({ frameId, worldName: "__playweft_world__" })` 显式激活）。

每次 `__pw_wake(payload_str)` 调用必须携带单帧 `< 4 KiB` 的结构化前缀 `epoch:session_id:frame_id:doc_gen:context_id:wait_id:kind:body`。一旦收到 `Runtime.executionContextsCleared`、`Page.frameNavigated`（`loaderId` 变更）或 `Page.frameDetached`，Rust 立即递增 `doc_gen` 作废旧代际迟到帧；仅只读断言类等待在剩余超时预算内自动重挂到新文档上下文，**任何可能产生副作用的动作类等待绝不跨文档自动重发输入**。

### 3.2 多信号混合唤醒（覆盖非 DOM Mutation 盲区）

单一 Document `MutationObserver` 无法捕获 JS 直接改写 `input.value` 属性、焦点切换、滚动进入视口、CSSOM 样式规则更新、字体加载排版位移以及 Shadow DOM 内部变更。微内核采用**多信号订阅 + 有界低频兜底**：

1. **按等待条件精准挂载原生监听**（仅当 `PendingWaits` 非空时激活，队列清空立即静默）：
   - DOM 与开放 Shadow 树：`MutationObserver`（拦截 `Element.prototype.attachShadow` 对开放 `ShadowRoot` 自动级联观察）；
   - 表单值与焦点：捕获阶段（`capture: true`）监听 `input`、`change`、`focusin`、`focusout`；
   - 几何与可见性：`ResizeObserver` + `IntersectionObserver` + 捕获阶段 `scroll`、`transitionend`、`animationend`、`load`；
   - 路由与历史：Rust 侧同步融合 `Page.frameNavigated`、`Page.navigatedWithinDocument`（SPA `pushState`/`replaceState`/hash 变更）与帧当前 `readyState`（若新文档已越过 `DOMContentLoaded`，挂载时立即首帧求值，绝不死等已发生的生命周期事件）。
2. **50 ms 兜底采样节拍**：当且仅当存在活跃挂起等待时，微内核保留一个 **50 ms 兜底复验节拍**（绑定独立单调时钟截止期），确保诸如闭合 ShadowRoot、纯 CSS `:hover` / 媒体查询或 `document.fonts.ready` 引起的纯样式状态变化也绝不会漏检，同时相比 Playwright 后期 `500 ms` 退避阶梯缩短 10 倍尾延迟。

---

## 4. 分动作可交互性矩阵与混合语义定位契约

### 4.1 语义定位与 `toMatchAriaSnapshot` 双引擎边界

1. **选择器引擎（100% 对齐 Playwright）**：裁剪复用 Apache-2.0 `packages/injected` 中的 ARIA Role/Name 计算核与 Shadow DOM CSS/Text 选择器引擎，保障 `getByRole`、`getByLabel`、`getByText`、`filter({ has, hasNot, hasText, visible })` 与 Playwright 1.66.1 逐例对齐。
2. **区分诊断 AX 与 `toMatchAriaSnapshot` 断言引擎**：
   - 失败诊断包直接调 CDP `Accessibility.getFullAXTree` 快速提取上下文摘要；
   - 而 `expect(locator).toMatchAriaSnapshot(yamlTemplate)` **不直接拿原始 Blink AX 节点硬比**，而是完整实现 Playwright 的 Scoped ARIA 快照生成与模板匹配语义（含隐式角色折叠、空白文本规范化、正则 `/pattern/`、属性 `[level=1]`、`/url` 以及 `/children: equal|contain|deep-equal`），通过双引擎 Golden Vectors 对账验收。
3. **`@axe-core/playwright` 原包直跑支持**：不篡改外部 `AxeBuilder` 构造函数，而是在 `Page` / `Frame` / `BrowserContext` 上完整实现 `@axe-core/playwright`（锁定兼容 `4.10.x–4.13.x`）实际调用的 `evaluate`、子 Frame 枚举与 `context.newCDPSession` 接口，使**未经修改的上游 `@axe-core/playwright` 包直接运行**，产出完全一致的 `violations`、`incomplete` 与跨 iframe 聚合结果。

### 4.2 严格分动作可交互性矩阵（禁止跳检刷分）

**关键区别**：微内核发出的 `__pw_wake` 对**断言**表示“条件已成立”，但对**交互动作**仅表示“候选目标已通过前置检查并产出几何坐标”，**绝不直接将 `req_id` 标为成功**！Rust 必须继续完成物理事件发射、动作触发的导航屏障等待与后置状态核验后，才结算动作完成。

不同动作严格遵循各自独立的前置、事件与后置契约（支持 `force: true` 跳过前置检查直发事件，支持 `trial: true` 仅做完整检查不发事件；**严禁在默认模式下跳过真实双帧稳定性采样来虚增跑分**）：

| 动作 | Attached | Visible | Stable (连续 2 帧 rAF 几何不变，60Hz 下约 16.7ms) | Enabled & Non-Inert | Editable (`!readOnly`) | 滚动入视口 + 递归 Shadow/Frame `elementFromPoint` 命中校验 | 物理事件发射与后置校验 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `click` / `dblclick` / `tap` | ✓ | ✓ | ✓（滚动后复测） | ✓ | — | ✓（`mouseMoved` 触发浮层后在 `mousePressed` 前二次复核命中！） | CDP `Input.dispatchMouseEvent` 序列 + 等待同栈触发的导航屏障 |
| `hover` | ✓ | ✓ | ✓ | **不要求**（禁用按钮也允许悬停出 Tooltip） | — | ✓ | CDP `Input.dispatchMouseEvent(mouseMoved)` |
| `fill` / `clear` | ✓ | ✓ | — | ✓ | **✓** | 滚动并程序化 `focus()`（不强制指针中心无浮标遮挡） | 选中清空 + CDP `Input.insertText` + 触发 `input`/`change` |
| `press` / `type` | ✓ | ✓ | — | ✓ | — | `focus()` | 逐键 CDP `Input.dispatchKeyEvent(keyDown/keyUp)` |
| `check` / `uncheck` | ✓ | ✓ | ✓ | ✓ | ✓（若适用） | ✓ | **幂等短路**：若当前 `checked` 已等于目标值则直接成功返回；否则执行物理点击 + **后置校验 `checked` 状态确实翻转**（若被 `preventDefault` 拦截则报错） |
| `selectOption` | ✓ | ✓（或隐藏原生 select 特例） | — | ✓ | ✓ | 等待目标 `<option>` 挂载并启用 | 更新选中项并派发冒泡 `input` 与 `change` 事件 |
