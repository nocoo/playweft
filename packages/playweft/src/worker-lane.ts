import {
  closeRawPortHandle,
  openDaemonWorkerPort,
  openWorkerPort,
  type PortClient,
} from "./ffi-client";
import {
  executeSingleCaseInLane,
  runCaseAfterEachOnCleanLane,
  runSuiteAfterAllHooks,
  TEARDOWN_TIMEOUT_MS,
  withBoundedTeardown,
  type WorkerFixtureEntry,
  type WorkerSlot,
  type WorkUnitMeta,
} from "./lane-exec";
import { type CollectedTest, collectTestsFromFile, type SuiteNode } from "./test-api";

export type LaneRequest =
  | {
      type: "init";
      engineId: string;
      daemonSocketPath?: string;
      daemonSessionToken?: string;
      defaultTimeoutMs: number;
      projectIdx: number;
    }
  | {
      type: "run_case";
      reqId: number;
      unit: WorkUnitMeta;
      file: string;
      testId: string;
      attempt: number;
      isFinalAttempt: boolean;
      expectTimeout: number;
      cwd: string;
      runId: string;
      shardStr: string;
      suiteScopeKey: string;
      finishScope?: boolean;
    }
  | {
      type: "run_after_each";
      reqId: number;
      unit: WorkUnitMeta;
      file: string;
      testId: string;
      attempt: number;
      expectTimeout: number;
      hookKeys?: string[];
    }
  | {
      type: "run_after_all_for_suites";
      reqId: number;
      file: string;
      suiteIds: number[];
      projectName: string;
      projectTimeout: number;
    }
  | {
      type: "finish_suite_scope";
      reqId: number;
      suiteScopeKey: string;
      projectName: string;
      projectTimeout: number;
    }
  | {
      type: "teardown_worker_fixtures";
      reqId: number;
      nextProjectIdx: number | null;
    }
  | {
      type: "shutdown";
      reqId: number;
    }
  | {
      type: "abort";
    };

export type LaneResponse =
  | {
      type: "ready";
      portHandle: string;
    }
  | {
      type: "deadline_update";
      reqId: number;
      timeoutMs: number;
    }
  | {
      type: "lifecycle_update";
      reqId: number;
      pendingAfterAllSuiteIds: number[];
      pendingAfterEachKeys: string[];
      indeterminateHook: string | null;
    }
  | {
      type: "case_done";
      reqId: number;
      outcome: "passed" | "failed" | "skipped";
      quarantined: boolean;
      needsAfterEach?: boolean;
      pendingAfterAllSuiteIds?: number[];
      pendingAfterEachKeys?: string[];
      indeterminateHook?: string | null;
      scopeFinished?: boolean;
      scopeError?: string | null;
      diagnostics: Array<Record<string, unknown>>;
    }
  | {
      type: "after_each_done";
      reqId: number;
      error: string | null;
      quarantined?: boolean;
      remainingHookKeys?: string[];
    }
  | {
      type: "scope_done";
      reqId: number;
      error: string | null;
    }
  | {
      type: "teardown_done";
      reqId: number;
      errors: string[];
    }
  | {
      type: "shutdown_done";
      reqId: number;
    }
  | {
      type: "error";
      reqId?: number;
      message: string;
    };

declare const self: Worker;

export function createWorkerLaneHandler(
  postMessage: (resp: LaneResponse) => void,
  precollectedFiles?: ReadonlyMap<string, CollectedTest[]>,
) {
  let engineId = 0n;
  let isDaemonMode = false;
  let completedCases = 0;
  let port: PortClient | null = null;
  let slot: WorkerSlot | null = null;
  const fileCache = new Map<string, CollectedTest[]>();
  const scopeState = new Map<
    string,
    { beforeAllDone: Set<SuiteNode>; afterAllPending: SuiteNode[] }
  >();

  async function loadTestsForFile(file: string): Promise<CollectedTest[]> {
    const pre = precollectedFiles?.get(file);
    if (pre) return pre;
    const cached = fileCache.get(file);
    if (cached) return cached;
    const collected = await collectTestsFromFile(file);
    fileCache.set(file, collected.tests);
    return collected.tests;
  }

  async function teardownFixturesOnSlot(nextProjectIdx: number | null): Promise<string[]> {
    const errs: string[] = [];
    if (!slot) return errs;
    for (const entry of [...slot.workerFixtures.values()].reverse()) {
      try {
        await withBoundedTeardown(entry.teardown(), TEARDOWN_TIMEOUT_MS, "Worker fixture teardown");
      } catch (e) {
        errs.push(e instanceof Error ? e.message : String(e));
      }
    }
    slot.workerFixtures.clear();
    slot.projectIdx = nextProjectIdx;
    return errs;
  }

  return async function handleLaneMessage(msg: LaneRequest): Promise<void> {
    try {
      switch (msg.type) {
        case "init": {
          engineId = BigInt(msg.engineId);
          if (msg.daemonSocketPath && msg.daemonSessionToken) {
            isDaemonMode = true;
            port = await openDaemonWorkerPort(
              msg.daemonSocketPath,
              msg.daemonSessionToken,
              msg.defaultTimeoutMs,
            );
          } else {
            port = openWorkerPort(engineId, msg.defaultTimeoutMs);
          }
          slot = {
            port,
            projectIdx: msg.projectIdx,
            workerFixtures: new Map<string, WorkerFixtureEntry>(),
            quarantined: false,
          };
          postMessage({
            type: "ready",
            portHandle: port.portHandle.toString(),
          });
          break;
        }
        case "run_case": {
          if (!slot) {
            throw new Error("Worker lane not initialized");
          }
          const tests = await loadTestsForFile(msg.file);
          const target = tests.find((t) => t.id === msg.testId);
          if (!target) {
            throw new Error(`Test '${msg.testId}' not found in ${msg.file}`);
          }
          let sc = scopeState.get(msg.suiteScopeKey);
          if (!sc) {
            sc = { beforeAllDone: new Set(), afterAllPending: [] };
            scopeState.set(msg.suiteScopeKey, sc);
          }
          const diagnostics: Array<Record<string, unknown>> = [];
          let needsAfterEach = false;
          let lastPendingAfterAllSuiteIds: number[] = sc.afterAllPending
            .filter((s) => s.afterAll.length > 0)
            .map((s) => s.suiteId);
          let lastPendingAfterEachKeys: string[] = [];
          let lastIndeterminateHook: string | null = null;
          const outcome = await executeSingleCaseInLane(
            target,
            msg.unit,
            slot,
            msg.cwd,
            msg.runId,
            msg.shardStr,
            msg.attempt,
            msg.isFinalAttempt,
            msg.expectTimeout,
            sc.beforeAllDone,
            sc.afterAllPending,
            (frame) => diagnostics.push(frame),
            (timeoutMs) =>
              postMessage({
                type: "deadline_update",
                reqId: msg.reqId,
                timeoutMs,
              }),
            () => {
              needsAfterEach = true;
            },
            (update) => {
              lastPendingAfterAllSuiteIds = update.pendingAfterAllSuiteIds;
              lastPendingAfterEachKeys = update.pendingAfterEachKeys;
              lastIndeterminateHook = update.indeterminateHook;
              postMessage({
                type: "lifecycle_update",
                reqId: msg.reqId,
                pendingAfterAllSuiteIds: update.pendingAfterAllSuiteIds,
                pendingAfterEachKeys: update.pendingAfterEachKeys,
                indeterminateHook: update.indeterminateHook,
              });
            },
          );
          let scopeFinished = false;
          let scopeError: string | null = null;
          if (
            msg.finishScope &&
            !slot.quarantined &&
            (outcome === "passed" || outcome === "skipped" || msg.isFinalAttempt)
          ) {
            scopeState.delete(msg.suiteScopeKey);
            scopeFinished = true;
            const totalAfterAllHooks = sc.afterAllPending.reduce(
              (acc, s) => acc + s.afterAll.length,
              0,
            );
            if (totalAfterAllHooks > 0) {
              // Grant a dedicated teardown deadline for fused `afterAll` execution (`P1-09`)
              // and publish per-hook checkpoints so interrupted `afterAll` hooks are never replayed!
              postMessage({
                type: "deadline_update",
                reqId: msg.reqId,
                timeoutMs: TEARDOWN_TIMEOUT_MS * totalAfterAllHooks + 4_000,
              });
              let interruptedAfterAll = false;
              const err = await runSuiteAfterAllHooks(
                sc.afterAllPending,
                msg.unit.projectName,
                msg.unit.projectTimeout,
                (remainingSuiteIds, indetHook) => {
                  lastPendingAfterAllSuiteIds = remainingSuiteIds;
                  if (indetHook !== null) {
                    lastIndeterminateHook = indetHook;
                    interruptedAfterAll = true;
                  } else {
                    lastIndeterminateHook = null;
                    interruptedAfterAll = false;
                  }
                  postMessage({
                    type: "lifecycle_update",
                    reqId: msg.reqId,
                    pendingAfterAllSuiteIds: lastPendingAfterAllSuiteIds,
                    pendingAfterEachKeys: lastPendingAfterEachKeys,
                    indeterminateHook: lastIndeterminateHook,
                  });
                },
              );
              if (err) {
                scopeError = err instanceof Error ? err.message : String(err);
              }
              if (interruptedAfterAll) {
                slot.quarantined = true;
              }
            } else {
              lastPendingAfterAllSuiteIds = [];
            }
          }
          postMessage({
            type: "case_done",
            reqId: msg.reqId,
            outcome,
            quarantined: slot.quarantined,
            needsAfterEach,
            pendingAfterAllSuiteIds: lastPendingAfterAllSuiteIds,
            pendingAfterEachKeys: lastPendingAfterEachKeys,
            indeterminateHook: lastIndeterminateHook,
            scopeFinished,
            scopeError,
            diagnostics,
          });
          completedCases += 1;
          if (completedCases % 16 === 0) {
            Bun.gc(false);
          }
          break;
        }
        case "run_after_each": {
          const tests = await loadTestsForFile(msg.file);
          const target = tests.find((t) => t.id === msg.testId);
          let errMsg: string | null = null;
          let quarantined = false;
          let remainingHookKeys: string[] = [];
          if (target) {
            const res = await runCaseAfterEachOnCleanLane(
              target,
              msg.unit,
              msg.attempt,
              msg.expectTimeout,
              msg.hookKeys,
            );
            quarantined = res.quarantined;
            remainingHookKeys = res.remainingHookKeys;
            if (quarantined && slot) {
              slot.quarantined = true;
            }
            if (res.error) {
              errMsg = res.error instanceof Error ? res.error.message : String(res.error);
            }
          }
          postMessage({
            type: "after_each_done",
            reqId: msg.reqId,
            error: errMsg,
            quarantined,
            remainingHookKeys,
          });
          break;
        }
        case "run_after_all_for_suites": {
          const tests = await loadTestsForFile(msg.file);
          const suiteById = new Map<number, SuiteNode>();
          for (const testItem of tests) {
            for (const s of testItem.suiteChain) {
              suiteById.set(s.suiteId, s);
            }
          }
          let errMsg: string | null = null;
          if (msg.suiteIds.length > 0) {
            const suitesToRun: SuiteNode[] = [];
            for (const sid of msg.suiteIds) {
              const s = suiteById.get(sid);
              if (s && s.afterAll.length > 0) {
                suitesToRun.push(s);
              }
            }
            if (suitesToRun.length > 0) {
              const err = await runSuiteAfterAllHooks(
                suitesToRun,
                msg.projectName,
                msg.projectTimeout,
              );
              if (err) {
                errMsg = err instanceof Error ? err.message : String(err);
              }
            }
          }
          postMessage({
            type: "scope_done",
            reqId: msg.reqId,
            error: errMsg,
          });
          break;
        }
        case "finish_suite_scope": {
          const sc = scopeState.get(msg.suiteScopeKey);
          scopeState.delete(msg.suiteScopeKey);
          let errMsg: string | null = null;
          if (sc && sc.afterAllPending.length > 0) {
            const err = await runSuiteAfterAllHooks(
              sc.afterAllPending,
              msg.projectName,
              msg.projectTimeout,
            );
            if (err) {
              errMsg = err instanceof Error ? err.message : String(err);
            }
          }
          postMessage({
            type: "scope_done",
            reqId: msg.reqId,
            error: errMsg,
          });
          break;
        }
        case "teardown_worker_fixtures": {
          const errors = await teardownFixturesOnSlot(msg.nextProjectIdx);
          postMessage({
            type: "teardown_done",
            reqId: msg.reqId,
            errors,
          });
          break;
        }
        case "shutdown": {
          const errors = await teardownFixturesOnSlot(null);
          if (port) {
            const ph = port.portHandle;
            port.close();
            if (!isDaemonMode && engineId !== 0n && ph !== 0n) {
              closeRawPortHandle(engineId, ph);
            }
            port = null;
          }
          slot = null;
          if (errors.length > 0) {
            postMessage({
              type: "teardown_done",
              reqId: msg.reqId,
              errors,
            });
          } else {
            postMessage({
              type: "shutdown_done",
              reqId: msg.reqId,
            });
          }
          break;
        }
        case "abort": {
          if (port) {
            const ph = port.portHandle;
            try {
              port.close();
            } catch {
              // ignore close errors on abort
            }
            if (!isDaemonMode && engineId !== 0n && ph !== 0n) {
              try {
                closeRawPortHandle(engineId, ph);
              } catch {
                // ignore if already closed by coordinator
              }
            }
            port = null;
          }
          slot = null;
          break;
        }
      }
    } catch (err) {
      postMessage({
        type: "error",
        reqId: "reqId" in msg ? msg.reqId : undefined,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

if (!Bun.isMainThread && typeof self !== "undefined" && typeof self.postMessage === "function") {
  const handleMessage = createWorkerLaneHandler((resp) => self.postMessage(resp));
  self.onmessage = (event: MessageEvent<LaneRequest>) => {
    void handleMessage(event.data);
  };
}
