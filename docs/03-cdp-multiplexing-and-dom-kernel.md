# 03 · 单浏览器 CDP 多路复用、目标类型能力矩阵与 DOM 微内核

> 状态：v1.3-final（2026-12-31 · R3 终审收口）
> 适用范围：多实例连接复合键、Target 类型初始化矩阵、有界预热池、一次性 Origin 状态还原、多信号唤醒与逐事件动作对齐

## 1. 全局唯一连接复合键与按 Target 类型分化的 Session 协议

1. **全局复合身份键（解决双浏览器 Epoch 与同进程多 Frame 映射）**：
   单浏览器内的一个 `FlattenedSession` 可包含多个同进程子 Frame，每个 Frame 又同时拥有主世界与隔离世界，且跨站导航触发 OOPIF 切换时会更换 `sessionId`。因此内核所有状态表一律以 **`(browser_conn_id, browser_epoch, session_id, execution_context_id)`** 四元组为精确索引，映射至 `(lease_id, frame_id, loader_id, doc_gen, world_kind: Main | Isolated)`，实时联动 `Runtime.executionContextCreated` / `Destroyed` / `Cleared`、`Page.frameAttached` / `Navigated` / `Detached` 与 `Target.detachedFromTarget`。
2. **按 Target 类型严格分化的初始化矩阵（禁止对 Worker 乱发 `Page.*`）**：
   当 `Target.attachedToTarget` 触发时，先由 `targetInfo.browserContextId`（若缺失则回溯父/创建者 `sessionId` 的租约；仍无法归属的系统内部 Target 置于未租赁隔离态直接放行）确定所属 `ContextLease`，再按 `targetInfo.type` 走专用分支（任一步骤报错立即有界终止或降级放行，**绝不遗留永久 `waitingForDebugger` 挂死目标**）：

   | `targetInfo.type` | 挂载的 CDP 域与初始化动作 | 网络路由覆盖边界（如实对齐 CDP 物理事实） |
   | --- | --- | --- |
   | `page` | `Page.enable`, `Page.setLifecycleEventsEnabled`, `Runtime.enable`, `Network.enable`, 按需 `Fetch.enable`, `Runtime.addBinding(__pw_wake, isolated)`, `addScriptToEvaluateOnNewDocument(worldName)`, `Emulation.*`, 递归 `Target.setAutoAttach` → `runIfWaitingForDebugger` | `context.route` 覆盖 Popup 首请求；`page.route` 在拿到新 `Page` 对象后生效 |
   | `iframe` (OOPIF) | 同 `page`（不重复设顶层视口 `Emulation`，继承父 Page 的路由表与隔离世界微内核） | 子帧请求由所属 Page + Context 路由链按优先级拦截 |
   | `worker` / `shared_worker` | **不发任何 `Page.*` / `Emulation.*`**！仅调 `Runtime.enable`, `Network.enable`, 按需 `Fetch.enable`, 递归 `Target.setAutoAttach` → `runIfWaitingForDebugger` | Worker 自身脚本的首包拉取由创建者 Frame 发起并受创建者会话拦截；内部 `fetch` 受本 Session 拦截 |
   | `service_worker` | `Runtime.enable`, 按需 `Network`/`Fetch`（受控上下文级路由）→ `runIfWaitingForDebugger` | 严格区分两段：SW 自身外发网络请求可由 `context.route` 拦截（或尊重 `serviceWorkers: 'block'`）；已被活跃 SW 接管并在页面内直接由 SW 响应的请求按 Chromium 标准语义不重复走页面 `route` |

3. **`Fetch` / `Network` 乱序配对与 `authRequired` 闭环**：
   `Fetch.requestPaused` 与 `Network.requestWillBeSent` 到达顺序不固定且部分拦截请求无 `networkId`；Rust 同时维护双键延时配对表（无 `networkId` 请求独立按 `fetch_request_id` 完结），并显式处理 `Fetch.authRequired`（若 Context 配置了 `httpCredentials` 则凭据响应一次，否则 `CancelAuth` 放行响应 401，绝不悬挂鉴权挑战）。内核状态机必需的 `Target.*`/`Page.*`/`Runtime.*`/`Network.*`/`Fetch.*`/`Inspector.*` 事件列入**不可裁剪内核白名单**，永不因无用户 JS 订阅而被信封扫描器丢弃。
4. **用户 `context.newCDPSession(page)` 边界声明**：二级 Session 仅隔离命令 ID 与事件订阅流，底层共享同一页面状态；若用户通过裸 CDP 主动关闭或覆写 `Fetch`/`Emulation` 等内核托管域，按用户显式底层接管处理（冲突操作记诊断提示）。

---

## 2. 有界租赁截止期、`targetDestroyed` 区分与一次性 `storageState` 还原

### 2.1 双重硬限额预热池与不健康实例熔断（消除无限等 ACK）

- `OP_CTX_LEASE`（配对释放操作为 `OP_CTX_RELEASE`）绑定明确租赁截止时间。
- 总槽位受 $N_{\text{creating}} + N_{\text{warm\_ready}} + N_{\text{leased}} + N_{\text{disposing}} \le S_{\text{hard\_cap}}$ 与实时 RSS 水位双重约束。
- **防卡死熔断**：若全树 RSS 超警戒线但当前 `disposing == 0`（活跃用例自身吃满内存），新租赁请求受调度器背压排队并在超预算时快速报资源超限，绝不空等不存在的 ACK；若任一 `Target.disposeBrowserContext` 超过 **`3 s`** 未返回 ACK，Rust 立即将该浏览器实例标记为 `DrainingUnhealthy`（停止向其分配新租约，待其活跃租约结束后强制强杀进程并拉起新 `BrowserEpoch` 实例补位）。

### 2.2 精确区分正常 `targetDestroyed` 与异常 `targetCrashed`

- **正常关闭（`Target.targetDestroyed`）**：由 `page.close()`、网页自身 `window.close()`、Popup 正常销毁、`AxeBuilder` 关闭临时结果页或 `OP_CTX_RELEASE` 触发时，属于**预期生命周期结束**——仅终止仍挂在该已关闭 Page 上的未完成 waiter（报 `TargetClosed`），**绝不波及同浏览器其他 Page/Context，不计入崩溃指标，也不触发调度器 `DRAIN`**！
- **真实崩溃（`Inspector.targetCrashed` 或意外管道 `EOF`）**：仅将实际收到崩溃事件的 `ContextLease`（或管道断开的整个浏览器实例）标为 `Crash` 失败，**绝不凭猜测“可能共用渲染进程”去连坐杀死未收到崩溃信号的其他健康 Context**；是否重跑统一上交 Runner 层按该用例生效的 `retries` 配置（`0` / 数字 $N$ / `'smart'` 显式上限 2 次及 `serial` 整组规则）裁决。

### 2.3 `storageState` 一次性隔离初始化页还原（对齐 IndexedDB 异步事务）

严禁用持久化的 `addScriptToEvaluateOnNewDocument` 反复覆写 `localStorage` / `indexedDB`（否则业务执行登出 `localStorage.clear()` 并 `reload()` 后，旧登录态会被幽灵复活，且新文档同步脚本来不及等待 IndexedDB 异步写入完成！）。Playweft 采用与 Playwright 一致的**一次性引导还原**：

1. 上游 `setup` 项目成功落盘后，通过 `Storage.setCookies({ browserContextId, cookies })` 一次性写入全部 Cookie；
2. 若 `storageState.origins` 非空，在交付给测试代码前，Rust 使用内部临时引导流程对每个需还原的 `origin` 通过一次性 `Fetch` 本地空文档拦截打开该安全源、执行还原脚本并**显式 `await` IndexedDB 读写事务 `transaction.oncomplete`**，完成后导航回 `about:blank` 并卸载临时拦截器——确保业务首次导航即可同步读到完整存储，且后续注销/刷新行为 100% 真实自然。

---

## 3. 隔离世界显式初始化、绑定核验与开放 Shadow 枚举

1. **新旧文档双覆盖的隔离世界微内核激活**：
   - 先调 `Runtime.addBinding({ name: "__pw_wake", executionContextName: "__playweft_world__" })`；
   - 再调 `Page.addScriptToEvaluateOnNewDocument({ source: MICROKERNEL_IIFE, worldName: "__playweft_world__", runImmediately: true })`（并在锁定 `chromium_headless_shell` 版本上实测验证；若附着时已有存活 Frame 尚未建立该隔离世界，显式调用 `Page.createIsolatedWorld` 拿到 `executionContextId` 后立即追加一次 `Runtime.evaluate({ contextId, expression: MICROKERNEL_IIFE })` 确保微内核代码 100% 已执行！）。
2. **`Runtime.bindingCalled` 双重可信来源核验**：
   Rust 收到 `Runtime.bindingCalled` 时，**首先核对外层 CDP 事件自带的 `(session_id, params.executionContextId)` 必须精确命中当前活跃 `FrameState` 已登记的隔离世界 `executionContextId`**（任何非受控上下文发来的事件直接丢弃），其次才核验 `doc_gen`、`wait_id` 与期待的唤醒类别。
3. **开放 Shadow DOM 可达性枚举（不依赖跨世界原型篡改）**：
   隔离世界与主世界 `Element.prototype` 相互独立，因此微内核**不通过篡改 `attachShadow` 拦截**，而是在每次选择器求值树遍历时直接递归枚举可达的开放 `el.shadowRoot` 并对其幂等挂载隔离世界内的 `MutationObserver`（50ms 活跃等待兜底节拍负责发现后续动态挂载的新开放 Shadow 子树）；闭合 `ShadowRoot (mode: 'closed')` 明确声明为标准选择器不穿透边界，所有等待截止时间均由 Rust 单调时钟独立裁决。

---

## 4. 逐事件对齐的分动作可交互性矩阵与 Axe 子帧契约

### 4.1 逐动作物理事件与校验表（严格对齐 Playwright 1.66.1 行为）

- `force: true` 仍须解析唯一 Strict 目标并计算可用视口坐标（节点已脱离 DOM 或无几何盒子仍报错），仅跳过可见/启用/无遮挡等待；`trial: true` 仅在该动作支持试跑时执行前置校验不发射输入；
- 指针动作在“前置命中校验通过 → Rust 发出 CDP 按下事件”微间隙内保留页面捕获期命中复核，若期间被突发浮层抢占且尚未触发副作用，在剩余超时预算内安全重定位。

| 动作 | 前置校验项 | 物理事件序列与后置语义（对齐 PW Chromium 实现） |
| --- | --- | --- |
| `click` | Attached + Visible + Stable(2-rAF, 滚动后复测) + Enabled/Non-Inert + 递归 Shadow/Frame `elementFromPoint` 无遮挡 | `Input.dispatchMouseEvent`: `mouseMoved`（二次复核浮层遮挡）→ `mousePressed(clickCount: 1)` → `mouseReleased(clickCount: 1)` + 同栈触发的导航屏障 |
| `dblclick` | 同 `click` 全部前置校验 | 连续两轮完整按下释放序列：`mouseMoved` → `mousePressed(clickCount: 1)` → `mouseReleased(clickCount: 1)` → `mousePressed(clickCount: 2)` → `mouseReleased(clickCount: 2)`（确保 `mousedown`/`mouseup`/`click` 触发两次且 `dblclick.detail === 2`） |
| `tap` | 上述全部前置项 + **强制校验 Context 已开启 `hasTouch: true`**（未开启立即报错） | **`Input.dispatchTouchEvent`: `touchStart` → `touchEnd`**（绝不用鼠标事件冒充，保障 `pointerType === "touch"` 与 `touchstart` 组件语义一致！） |
| `hover` | Attached + Visible + Stable(2-rAF) + 无遮挡（**不要求 Enabled**） | `Input.dispatchMouseEvent(mouseMoved)` |
| `fill` / `clear` | Attached + Visible + Enabled + **Editable (`!readOnly`)** | 分类处理：① 标准文本 `input`/`textarea`：`focus` + 全选 + 非空调 `Input.insertText`、**空串固定发送 `Delete` 键**（对齐 PW `coreBundle.js`，由浏览器自然触发 `input`，绝不提前伪造 `change`）；② `date`/`time`/`color`/`range` 等非文本控件：设值并派发 `input` + `change`；③ `contenteditable`：选区清空后插入文本 |
| `press` / `type` | Attached + 元素可聚焦（调 `focus()` 成功即可，**不强加额外 Visible/Enabled 门限**） | `press` 走 `Input.dispatchKeyEvent` (`keyDown` / `keyUp`)；`type` 逐字符判断：**位于美式标准键盘布局内的按键发 `keyDown`/`keyUp` 对，布局外字符（如中文、Emoji、非 ASCII 字符）调用 `Input.insertText`**（完全对齐 PW 键盘类型分流） |
| `check` / `uncheck` | Attached + Visible + Stable(2-rAF) + Enabled + 无遮挡 | 先读当前勾选态（**已处于目标态则零事件幂等返回**）；否则执行物理点击 + **后置核验勾选态确实改变**（被 `preventDefault` 阻止则失败） |
| `selectOption` | `<select>` 自身 Attached + Visible + Enabled（无隐藏或 Editable 特例）+ 等待匹配 `<option>` 存在且启用 | 更新选中项并派发冒泡 `input` 与 `change` 事件 |

### 4.2 `@axe-core/playwright` 完整句柄链与子帧防吞错契约

核查 `@axe-core/playwright@4.13.0` 源码确认：其跨 iframe 审计重度依赖 `frame.evaluateHandle` 返回远端句柄后调用 `handle.asElement()` 与 `elementHandle.contentFrame()`，且子帧注入异常在内部会被 `try/catch` 捕获（若未实现句柄链会导致子帧被静默跳过而假绿！），最后还会向临时空白页分块传输最高 `6e7` 字符的中间 JSON。为此：

1. Playweft 完整实现 `JSHandle` 与 `ElementHandle` 核心引用链（`evaluateHandle`、`asElement`、`contentFrame`、`ownerFrame`、`jsonValue`、`dispose`）并支持 `docs/02` §2.2 所述 `<= 256 MiB` UTF-8 字节分块大请求；
2. M2 验收强制包含**嵌套子帧注入违规节点回归测试**，双引擎逐项比对审计覆盖的 Frame 数量、`violations`、`incomplete` 与目标节点路径，严禁“零子帧假绿”。
