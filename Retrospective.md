# Retrospective

Accident narratives for this repo.

事故经过与根因只记在本文件；一次性事故到此为止。会复发的项目约束可往已有 `AGENTS.md` 追加一行；跨项目经验归全局规则，可确定性验证的预防措施落到测试或 hook。

## 2026-12-31 — `CdpPipeTransport::send_command` held cloned `mpsc::Sender` across `rx.await`, stalling `shutdown()` on single-threaded Tokio test runtimes

- **Incident**: After switching `CdpPipeTransport::write_tx` from `std::sync::mpsc::SyncSender` to `tokio::sync::mpsc::Sender` (`P1-04`), `mux::tests::single_browser_multiplexes_isolated_contexts_and_enforces_physical_events` intermittently hung during `mux.shutdown()`.
- **Root Cause**: A background `replenish_warm_pool` task spawned on the single-threaded `#[tokio::test]` runtime cloned `write_tx`, sent a CDP request, and suspended at `rx.await` while `sender` was still in local scope. When `mux.shutdown()` dropped `self.write_tx` and blocked the single runtime thread in `writer_thread.join()`, `write_rx.blocking_recv()` never observed channel EOF because the suspended background task could not be polled to drop its `Sender` clone.
- **Fix**: Scoped and dropped `sender` immediately after `sender.send(...)` before `rx.await`, introduced an explicit `WriterMsg::Shutdown` control frame + `closed_flag` check on the FD3 writer thread, and placed `chromium_headless_shell` in its own process group (`process_group(0)`) reaped via `-pid` during `shutdown()` so neither FD3 writer nor FD4 reader can outlive `shutdown()`.

## 2026-12-31 — `Engine::shutdown` `Notify::notify_waiters()` lost-wakeup race and out-of-order `Runtime.executionContextDestroyed` overwrite

- **Incident**: During `N=20` Track B1 gate benchmarks, roughly 1 in 20 runs hit a `+2,000 ms` tail stall on process teardown (`wall=2832.3ms`), and navigations occasionally missed pre-registered `__playweft_world__` isolated contexts.
- **Root Cause**:
  1. `Engine::shutdown` dropped `self.task_tx` before calling `supervisor_done.notified()`. Because `tokio::sync::Notify::notify_waiters()` does not store permits for future waiters, whenever the supervisor task observed `task_rx.recv() == None` and exited before the shutdown thread registered its `Notified` waiter, `shutdown()` slept until the 2-second timeout expired.
  2. `Runtime.executionContextDestroyed` unconditionally removed `(sid, frame_id)` from `isolated_contexts` / `main_contexts` without verifying whether the destroyed `executionContextId` still matched the active map entry, clobbering the incoming document's newly created context ID when destruction events arrived after `executionContextCreated`.
  3. Calling `Page.createIsolatedWorld` lazily on the initial pre-navigation `about:blank` document emitted `Runtime.executionContextCreated` before `addScriptToEvaluateOnNewDocument` had ever fired, causing `register_exec_context` to prematurely mark `(sid, ctx_id)` as injected and skip `Runtime.evaluate(microkernel_source)`.
- **Fix**: Added `supervisor_exited: Arc<AtomicBool>` and pinned/enabled `notified.as_mut().enable()` before `self.task_tx.lock().take()`, guarded `isolated_contexts` / `main_contexts` deletion on `map.get(&key) == Some(&ctx_id)`, and added an RAII `ManualIsoCreationGuard` around explicit `Page.createIsolatedWorld` calls so only genuine `addScriptToEvaluateOnNewDocument` contexts are pre-marked in `injected_iso_contexts`.
