# 06 · AI-Native 零噪音诊断协议与个性的 Skills 左移体系

> 状态：v1.0-draft（2026-12-31）
> 适用范围：`playweft-recorder` 因果诊断帧格式、5 套官方 AI Skills 规范与“运行时零妥协”协同机制

## 1. AI 时代的测试哲学：为 Agent 而设计，而非为肉眼拖拽时间轴设计

传统测试框架的报告体系是为“人类 QA 打开浏览器点开 50 MB 的 HTML 报告和 `trace.zip`，逐帧回放找原因”设计的。但在 AI 编码时代，**95% 的测试运行与排障闭环发生在 Coding Agent（Claude Code / Antigravity / Codex）的上下文窗口内**。

传统报告对 AI 有三大毒害：

1. **成功时噪音过大**：刷屏数百行绿字进度条与耗时列表，白白吞噬数千上下文 Token。
2. **失败时信息断层**：终端只打印一行 `Timeout 5000ms waiting for getByRole('button', { name: 'Save' })`，而页面当时到底渲染了什么按钮、是不是后端某个接口返了 403、还是控制台抛了异常，全锁在二进制 `trace.zip` 里，AI 看不见只能盲猜瞎改。
3. **纵容劣质代码**：允许有跨浏览器隐患或严重性能坏味道的代码“勉强跑过测试”，把技术债留给线上或拖垮整个 CI。

Playweft 用**“内核级 `< 2 KB` 因果失败帧 + 5 套强势左移的官方 AI Skills”**重构整个研发体验。

---

## 2. 内存环形黑匣子与 `< 2 KB` AI 因果诊断包

### 2.1 通过零落盘（Zero-I/O Green Path）

`playweft-recorder` 在每个活跃 Context 的 Rust 堆内存中维护一个固定容量的环形缓冲区（`RingBuffer`，最近 32 条动作/导航事件、最近 16 条控制台日志、最近 16 条网络请求摘要，总内存占用 **< 64 KB / Context**）。

- **当用例通过时**：环形缓冲区随 Context 归还直接 `clear()` 重置，**磁盘写入量为严格 0 字节**。全套 45 个用例全部通过时，终端（在 Agent / CI 环境下自动识别）仅输出 **1 行高密度摘要**：
  ```text
  ✓ 45 passed in 3.62s (mux: 12 ctx, peak: 418 MB, cache-hit: 94%) | slowest: leaderboard.spec.ts:9 (412ms)
  ```

### 2.2 失败即刻直出的 `< 2 KB` 因果诊断帧（Causal Failure Frame）

一旦任一动作或断言失败，Rust 在销毁 Context 前的 **5 ms 内**自动采集当前焦点的**局部语义无障碍快照（Scoped Aria Tree）**，并与环形黑匣子中的异常网络请求、控制台报错及服务端 TTFB 瓶颈标签按时间戳对齐，直接向 stdout（及可选 `.playweft/last-failures.jsonl`）输出结构化诊断帧：

```yaml
✗ FAIL packages/web/e2e/bdd/manage-devices.spec.ts:111:3 (waited 3000ms)
  test: "Manage devices › revoke uses confirmation and exposes recent activity"
  step: locator.click -> getByRole('button', { name: 'Confirm Revoke', exact: true })
  reason: NOT_FOUND (0 matching elements in active document)
  url: "http://127.0.0.1:27020/manage-devices"

  causal_clues:
    - [t-14ms] HTTP 403 POST /api/devices/dev_91/prepare -> {"error":"csrf_missing"}
    - [t-11ms] console.error: "Failed to open confirmation modal: csrf_missing"

  visible_aria_context (scoped to [role="main"], depth=3):
    - heading "Connected Devices" [level=1]
    - alert: "Action blocked: security token expired"
    - list:
      - listitem "MacBook Pro (M5 Max)":
        - button "Revoke" [enabled]
        - button "Rename" [enabled]

  fix_hint: "Modal never mounted because POST /api/devices/dev_91/prepare returned 403 (csrf_missing)."
```

**威力**：AI 不需要调浏览器截图、不需要解压 `trace.zip`、不需要二次加 `console.log` 重跑——仅凭这 **900 字节**的因果帧，一轮对话就能定位是后端 CSRF 校验失败阻止了弹窗挂载！

---

## 3. 五套官方配套 Skills：不削足适履，让 AI 写出 10× 级正确代码

所有官方 Skills 随仓库置于 `skills/` 目录（支持一键符号链接或 `bunx playweft install-skills` 注入 `.agents/skills/`）。它们承载了 Playweft 最核心的开源个性：**把昂贵的运行时兼容与容错全部左移为零成本的 AI 编码纪律**。

### 3.1 `playweft-safari-edge-guard` —— 不跑 WebKit，但静态根治跨浏览器隐患

> **设计宣言**：Playweft 运行时只跑极速 Chrome（Edge 同为 Chromium 内核天然兼容；Safari / WebKit 不做运行时执行承诺）。我们拒绝为了让一段有 Safari Bug 的代码交学费，就强迫每次提交花 10 分钟下载并运行补丁版 WebKit；相反，本 Skill 提供精确的 AST / CSS 规则扫描器与修复手册，让你的 Agent 在写代码和做审查时**把不兼容写法直接改掉**！

内置静态扫描（基于极速 Rust/Oxc 或正则/CSS token 扫描器，`playweft check-compat` `< 80 ms` 扫完整个仓库）重点拦截 **四大类高频 Safari / Edge 陷阱**：

1. **CSS 布局与视口陷阱**：
   - 移动端高度裁切：裸用 `100vh` 导致 iOS Safari 地址栏遮挡底部按钮 → 指导 Agent 统一改为 `100dvh`（或 `min-h-dvh`）。
   - 毛玻璃与前缀缺失：裸写未配构建前缀的 `backdrop-filter` / `user-select` / `-webkit-mask-image` 或 Safari Flex/Grid 子项缺 `min-width: 0` / `min-height: 0` 溢出。
   - 刘海屏安全区遗漏：固定底栏 `fixed bottom-0` 未处理 `env(safe-area-inset-bottom)`。
   - `position: sticky` 祖先容器存在 `overflow: hidden`（Safari 下粘性定位直接失效，建议改为 `overflow: clip`）。
2. **JavaScript 与 Web API 语义陷阱**：
   - 日期解析崩溃：`new Date("2026-12-31 11:30:00")` 或 `"2026/12/31"` 非 ISO 格式在 Chrome 能过、在 Safari 直接返回 `Invalid Date`（`NaN`）→ 强制 ISO 8601 `"2026-12-31T11:30:00Z"` 或显式数值构造。
   - 剪贴板异步手势丢失：在 `await fetch(...)` 之后才调用 `navigator.clipboard.writeText()`，Chrome 放行但 Safari 因脱离用户同步手势栈直接抛 `NotAllowedError` → 指导 Agent 改用 `new ClipboardItem({ 'text/plain': fetchPromise })` 同步传入 Promise！
   - 媒体与 Web Audio 自动播放锁：未在用户首次 `pointerdown` / `click` 同步栈内 `audioCtx.resume()`。
   - `structuredClone` / IndexedDB 边缘对象（如 Error 子类、特殊 Blob 流）及不支持的实验性 Chromium 专有 API（如无降级兜底直接裸调 File System Access API `showOpenFilePicker`）。
3. **交互、焦点与输入法陷阱**：
   - Safari 在 macOS/iOS 上点击 `<button>` 默认不触发 `focus` 事件或 `relatedTarget` 差异 → 指导弹窗/下拉组件统一使用标准 `pointerdown` 或 `@radix-ui` / `@nocoo/basalt` 标准封装。
   - 中文输入法（IME）回车误提交：监听 `keydown (Enter)` 时未检查 `event.isComposing || event.keyCode === 229`（Safari 在 `compositionend` 与 `keydown` 顺序上与 Chrome 相反！）。
4. **Edge 高对比度 / 强制色彩与存储分区陷阱**：
   - Windows Edge 强制高对比度模式（`forced-colors: active`）下仅靠背景色区分状态无边框回退；第三方 iframe 未考虑 Storage Access / CHIPS 分区限制。

### 3.2 `playweft-author` —— 指导 AI 写出快 10 倍的高信噪比用例

直接纠正 AI 模仿网上老旧 Playwright 教程写出的“慢、脆、碎”代码：

- **铁律 1：严禁 `waitForTimeout`，一律虚拟时钟快进**：凡测试防抖、节流、轮询刷新、倒计时、Toast 自动消失，强制使用 `await page.clock.install()` + `await page.clock.fastForward(3000)`，把 3 秒真等待压为 **2 ms**。
- **铁律 2：同路由旅程合并（Journey Coalescing）**：禁止为同一个页面的 8 个小断言拆成 8 个冷启动 `test()` 重复 `goto('/dashboard')` 水合 8 次；指导用 1–2 个内聚业务旅程 + `await test.step('...', ...)` 分段验证。
- **铁律 3：无状态租户隔离，默认满血并行**：所有测试写入数据必须带随机 `runId` / 独立测试租户前缀；确需修改全局单例配置时必须显式声明 `{ lock: 'global-config' }`，严禁将整个文件设为串行。
- **铁律 4：语义契约优先于脆弱样式**：首选 `getByRole` + `toMatchAriaSnapshot()` 验证结构契约，杜绝 `.mt-4 > div:nth-child(3)` 类易碎选择器。

### 3.3 `playweft-prebuilt-wiring` —— 彻底拔除 E2E 中的 `next dev` 毒瘤

专门用于把全栈仓库（如 `pew`、`zhe`、`ai-arsenal`）从 **4× 推进到 10×**：

- 自动检测 `playwright.config.ts` 或 `scripts/run-e2e*.ts` 中是否存在 `next dev`、`vite`（非 `preview`/静态）或串行阻塞构建；
- 指导 Agent 改造为：**静态 SPA 直接交给 Playweft Rust 内置 2MB `staticDir: './dist'` 极速托管**；SSR 应用一律绑定预构建产物（如 `.next/standalone/server.js`）并配合 `fastShutdown: true` 瞬时进程组回收。

### 3.4 `playweft-validity` —— 零假绿有效性与故障探针门禁

解决“测试跑得飞快全绿，其实页面白屏报错全被吞了”的信任危机：

- 提供一行开启的严格就绪门禁（内置化 `pew` `page-readiness` 最佳实践）：默认在每个 Context 自动挂载**未捕获 `pageerror` 零容忍、未声明白名单的 `console.error` 零容忍、同源未预期 `HTTP 5xx` 零容忍**三大守卫。
- 指导 Agent 对关键业务断言编写配套负向/错误态断言（如断网/500 时展示重试态而非空白或错误渲染 `0`），确保测试有效性与代码覆盖率真实可信。

### 3.5 `playweft-migrate` —— 53 仓一键平滑换芯助手

- 执行 `bunx playweft doctor` 静态扫描仓库全部 `.spec.ts` 与 `playwright.config.ts`；
- 输出 API 兼容度百分比（如 `pew: 100% compatible (42/85 Tier-1 APIs used)`）、标记任何已裁剪特性（如 `sleepy` 的 `webkit-mobile`）并自动生成迁移补丁与 `package.json` 别名配置。
