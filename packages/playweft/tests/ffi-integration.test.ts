import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  closeRawPortHandle,
  encodeDiagnosticJsonlNative,
  encodeDiagnosticYamlNative,
  NativeEngine,
  PlayweftWireError,
  redactSensitiveNative,
  resolveNativeLibPath,
  resolveWatchdogBinPath,
} from "../src/ffi-client.ts";
import { MICROKERNEL_SOURCE } from "../src/injected-microkernel.ts";
import { Opcode, WireStatus } from "../src/protocol.ts";

describe("L3 FFI, Real Bun Worker Ports & Watchdog integration contracts", () => {
  test("production cdylib disables synthetic test ops (P3-01), transfers >64KiB LargeBlobRef, and isolates real Bun Worker threads (P2-08)", async () => {
    expect(existsSync(resolveNativeLibPath())).toBe(true);

    const engine = new NativeEngine({
      renderer_limit: 2,
      warm_target: 1,
      microkernel_source: MICROKERNEL_SOURCE,
      lazy_browser: true,
    });

    try {
      const mainPort = engine.openPort();

      // 1. P3-01: Synthetic test panic subcode 0xFF04 MUST NOT panic production builds;
      // it routes to normal OpCdpPassthrough validation and fails cleanly with TargetClosed/InputErr.
      let syntheticErr: unknown;
      try {
        await mainPort.requestJson({
          opcode: Opcode.OpCdpPassthrough,
          subcode: 0xff04,
          timeoutMs: 2000,
          body: {},
        });
      } catch (err) {
        syntheticErr = err;
      }
      expect(syntheticErr).toBeInstanceOf(PlayweftWireError);
      expect((syntheticErr as PlayweftWireError).status).not.toBe(WireStatus.InternalPanic);

      // 2. Real >64KiB (`70,000 B > 65,536 B`) LargeBlobRef transfer over FFI via real Chromium OpEval
      const { value: lease } = await mainPort.requestJson<{
        slotId: number;
        slotGen: number;
      }>({
        opcode: Opcode.OpCtxLease,
        timeoutMs: 10_000,
        body: {},
      });
      const { value: bigEval } = await mainPort.requestJson<{
        result?: { value?: string };
      }>({
        opcode: Opcode.OpEval,
        subcode: 1,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
        timeoutMs: 5_000,
        body: { expression: "'X'.repeat(70000)" },
      });
      expect(bigEval.result?.value?.length).toBe(70_000);
      expect(bigEval.result?.value?.startsWith("XXXX")).toBe(true);

      await mainPort.requestJson({
        opcode: Opcode.OpCtxRelease,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
      });

      // 3. P2-08: Real Bun `Worker` OS threads opening independent `PortHandle`s on shared `engineId`,
      // including abrupt Worker termination + rapid port open/close FD-reuse race!
      const ffiClientUrl = new URL("../src/ffi-client.ts", import.meta.url).href;
      const protocolUrl = new URL("../src/protocol.ts", import.meta.url).href;
      const workerCode = `
        import { openWorkerPort } from ${JSON.stringify(ffiClientUrl)};
        import { Opcode } from ${JSON.stringify(protocolUrl)};

        self.onmessage = async (ev) => {
          const { engineIdStr, mode } = ev.data;
          const port = openWorkerPort(BigInt(engineIdStr), 10000);
          if (mode === "hang_to_terminate") {
            const lease = await port.requestJson({ opcode: Opcode.OpCtxLease, body: {} });
            self.postMessage({
              readyToKill: true,
              portHandleStr: port.portHandle.toString(),
              slotId: lease.value.slotId,
            });
            await port.requestJson({
              opcode: Opcode.OpEval,
              subcode: 1,
              slotId: lease.value.slotId,
              slotGen: lease.value.slotGen,
              body: { expression: "new Promise((r) => setTimeout(() => r('late'), 5000))" },
            });
            return;
          }
          const lease = await port.requestJson({ opcode: Opcode.OpCtxLease, body: {} });
          const evalRes = await port.requestJson({
            opcode: Opcode.OpEval,
            subcode: 1,
            slotId: lease.value.slotId,
            slotGen: lease.value.slotGen,
            body: { expression: "navigator.userAgent.includes('Headless') || typeof window === 'object'" },
          });
          await port.requestJson({
            opcode: Opcode.OpCtxRelease,
            slotId: lease.value.slotId,
            slotGen: lease.value.slotGen,
          });
          port.close();
          self.postMessage({ ok: Boolean(evalRes.value?.result?.value) });
        };
      `;
      const blobUrl = URL.createObjectURL(
        new Blob([workerCode], { type: "application/typescript" }),
      );

      try {
        // Run 3 real Bun Workers concurrently + 1 doomed Bun Worker terminated mid-flight
        const workerPromises = Array.from({ length: 3 }, () => {
          return new Promise<boolean>((res, rej) => {
            const w = new Worker(blobUrl);
            w.onmessage = (e) => {
              w.terminate();
              res(Boolean(e.data?.ok));
            };
            w.onerror = (err) => {
              w.terminate();
              rej(err);
            };
            w.postMessage({
              engineIdStr: engine.engineId.toString(),
              mode: "normal",
            });
          });
        });

        const doomedDone = new Promise<void>((res, rej) => {
          const w = new Worker(blobUrl);
          w.onmessage = (e) => {
            if (e.data?.readyToKill) {
              // Abruptly kill Worker thread while in-flight, close its raw PortHandle from coordinator, and churn FDs!
              w.terminate();
              closeRawPortHandle(engine.engineId, BigInt(e.data.portHandleStr));
              for (let k = 0; k < 8; k++) {
                const churn = engine.openPort();
                churn.close();
              }
              res();
            }
          };
          w.onerror = (err) => {
            w.terminate();
            rej(err);
          };
          w.postMessage({
            engineIdStr: engine.engineId.toString(),
            mode: "hang_to_terminate",
          });
        });

        const [results] = await Promise.all([Promise.all(workerPromises), doomedDone]);
        expect(results).toEqual([true, true, true]);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }

      expect(engine.recommendTargetConcurrency(2, 3)).toBeGreaterThanOrEqual(1);
      mainPort.close();
    } finally {
      engine.shutdown();
    }
  });

  test("native 2KiB JSONL + YAML diagnostic encoders shed bloated payloads <= 2048B and redact multiple tokens (P2-07)", () => {
    const redacted = redactSensitiveNative(
      "Authorization: Bearer tok_1 and Bearer tok_2; Cookie: sid=abc; password=pw123",
    );
    expect(redacted).not.toContain("tok_1");
    expect(redacted).not.toContain("tok_2");
    expect(redacted).not.toContain("sid=abc");
    expect(redacted).not.toContain("pw123");

    const bloated = {
      schema_version: 1,
      run_id: "run_test_123",
      project_idx: 0,
      project_name: "\u0001".repeat(1600),
      shard: "1/2",
      test_uid: "t_9_deadbeef",
      attempt: 1,
      is_final_attempt: true,
      status: "failed",
      truncated: false,
      location: "\u0003".repeat(1600),
      test_title: "\u0002".repeat(1600),
      failed_op: "\u0004".repeat(1600),
      target_locator: "\u0005".repeat(1600),
      error_code: "TIMEOUT",
      page_url: "\u0006".repeat(1600),
      untrusted_evidence: {
        correlated_events: Array.from({ length: 12 }, (_, i) => ({
          dt_ms: -i,
          kind: "console_error",
          summary: `Bearer secret_jwt_${i} ${"x".repeat(150)}`,
        })),
        aria_snapshot: {
          state: "captured",
          scope: "main",
          nodes: Array.from({ length: 12 }, (_, i) => `button "Node ${i}"`),
        },
      },
      heuristic_hint: "Check auth header",
    };

    const jsonl = encodeDiagnosticJsonlNative(bloated);
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(Buffer.byteLength(jsonl, "utf8")).toBeLessThan(280);
    const parsedJson = JSON.parse(jsonl);
    expect(parsedJson.truncated).toBe(true);
    expect(parsedJson.test_uid).toBe("t_9_deadbeef");

    const normalFrame = {
      schema_version: 1,
      run_id: "run_yaml_1",
      project_idx: 0,
      project_name: "chromium",
      shard: "1/1",
      test_uid: "t_1_cafebabe",
      attempt: 1,
      is_final_attempt: true,
      status: "failed",
      truncated: false,
      error_code: "ASSERTION_FAILED",
      page_url: "http://127.0.0.1/login?token=my_secret_tok",
    };
    const yaml = encodeDiagnosticYamlNative(normalFrame);
    expect(Buffer.byteLength(yaml, "utf8")).toBeLessThanOrEqual(2048);
    expect(yaml).not.toContain("my_secret_tok");
    const parsedYaml = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(parsedYaml.test_uid).toBe("t_1_cafebabe");
    expect(parsedYaml.error_code).toBe("ASSERTION_FAILED");
  });

  test("playweft-watchdog reaps entire SIGTERM-ignoring process group INCLUDING grandchildren on pipe EOF (P2-08)", async () => {
    const watchdogBin = resolveWatchdogBinPath();
    expect(existsSync(watchdogBin)).toBe(true);

    // Spawn a shell that traps SIGTERM AND launches a background grandchild `sleep 30`, printing both PIDs!
    const child = spawn(
      watchdogBin,
      [
        "--watch-fd",
        "3",
        "--grace-ms",
        "120",
        "--",
        "sh",
        "-c",
        "trap '' TERM; sh -c 'trap \"\" TERM; sleep 30' & gpid=$!; echo \"$$ $gpid\"; wait",
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    );

    const pidLine = await new Promise<string>((res, rej) => {
      let acc = "";
      child.stdout?.on("data", (chunk) => {
        acc += chunk.toString("utf8");
        if (acc.includes("\n")) {
          res(acc.trim().split("\n")[0]!);
        }
      });
      child.once("error", rej);
    });
    const [rawParent, rawGrand] = pidLine.trim().split(/\s+/);
    const servicePid = Number.parseInt(rawParent ?? "0", 10);
    const grandchildPid = Number.parseInt(rawGrand ?? "0", 10);
    expect(servicePid).toBeGreaterThan(1);
    expect(grandchildPid).toBeGreaterThan(1);
    expect(grandchildPid).not.toBe(servicePid);

    const writePipe = child.stdio[3] as NodeJS.WritableStream;
    writePipe.end();

    const exitCode = await new Promise<number | null>((res) => {
      child.once("exit", (code) => res(code));
    });
    expect(exitCode).toBe(0);

    for (const pid of [servicePid, grandchildPid]) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });
});
