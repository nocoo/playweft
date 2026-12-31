import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  encodeDiagnosticJsonlNative,
  NativeEngine,
  PlayweftWireError,
  resolveNativeLibPath,
} from "../src/ffi-client.ts";
import { Opcode, WireStatus } from "../src/protocol.ts";

describe("L3 FFI & Watchdog integration contracts", () => {
  test("resolves native cdylib and isolates concurrent per-Worker Ports", async () => {
    expect(existsSync(resolveNativeLibPath())).toBe(true);

    const engine = new NativeEngine({
      queue_cap_frames: 1,
      inflight_cap: 16,
      lazy_browser: true,
    });

    try {
      const portA = engine.openPort();
      const portB = engine.openPort();

      // Capacity-1 SubmissionQueue reentrant wait: A blocks in-flight until B fires!
      const pA = portA.requestJson<{ released: boolean }>({
        opcode: Opcode.OpCdpPassthrough,
        subcode: 0xff01,
        timeoutMs: 0, // Disabled timeout: relies solely on B completing it via WriteCredit!
        body: {},
      });
      const pB = portA.requestJson<{ triggered: boolean }>({
        opcode: Opcode.OpCdpPassthrough,
        subcode: 0xff02,
        timeoutMs: 2000,
        body: {},
      });

      // Port B runs independently in parallel
      const pOther = portB.requestJson<{ echo: string }>({
        opcode: Opcode.OpCdpPassthrough,
        subcode: 0xff00,
        timeoutMs: 2000,
        body: { echo: "isolated-B" },
      });

      const [resA, resB, resOther] = await Promise.all([pA, pB, pOther]);
      expect(resA.value.released).toBe(true);
      expect(resB.value.triggered).toBe(true);
      expect(resOther.value.echo).toBe("isolated-B");

      // 65,537B LargeBlobRef transparent transfer
      const big = await portB.requestRaw({
        opcode: Opcode.OpCdpPassthrough,
        subcode: 0xff03,
        timeoutMs: 2000,
        payload: new TextEncoder().encode(JSON.stringify({ size: 65537 })),
      });
      expect(big.data.byteLength).toBe(65_537);
      expect(big.data[0]).toBe(88); // 'X'
      expect(big.data[65_536]).toBe(88);

      // Supervised async panic -> PlayweftWireError(InternalPanic)
      let caught: unknown;
      try {
        await portB.requestJson({
          opcode: Opcode.OpCdpPassthrough,
          subcode: 0xff04,
          timeoutMs: 2000,
          body: {},
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PlayweftWireError);
      expect((caught as PlayweftWireError).status).toBe(WireStatus.InternalPanic);

      portA.close();
      await expect(
        portA.requestJson({ opcode: Opcode.OpCdpPassthrough, subcode: 0xff00, body: {} }),
      ).rejects.toThrow(/closed/);
    } finally {
      engine.shutdown();
    }
  });

  test("native 2KiB diagnostic encoder sheds 2620B and 1600B control-char frames <= 2048B", () => {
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
    const parsed = JSON.parse(jsonl);
    expect(parsed.truncated).toBe(true);
    expect(parsed.test_uid).toBe("t_9_deadbeef");
  });

  test("playweft-watchdog reaps entire SIGTERM-ignoring process group on host pipe EOF", async () => {
    const watchdogCandidates = [
      resolve(import.meta.dir, "../native/playweft-watchdog"),
      resolve(import.meta.dir, "../../../target/release/playweft-watchdog"),
    ];
    const watchdogBin = watchdogCandidates.find((p) => existsSync(p));
    expect(watchdogBin).toBeDefined();

    // Pass fd 3 ("pipe") as read end to watchdog (`stdio: ["ignore", "pipe", "pipe", "pipe"]`)!
    // Spawn a shell that traps/ignores SIGTERM and writes its PID so we can verify SIGKILL escalation!
    const child = spawn(
      watchdogBin!,
      ["--watch-fd", "3", "--grace-ms", "120", "--", "sh", "-c", "trap '' TERM; echo $$; sleep 30"],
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
    const servicePid = Number.parseInt(pidLine, 10);
    expect(servicePid).toBeGreaterThan(1);

    // Close the host's unique write end (stdio[3]) to simulate host death / teardown EOF!
    const writePipe = child.stdio[3] as NodeJS.WritableStream;
    writePipe.end();

    const exitCode = await new Promise<number | null>((res) => {
      child.once("exit", (code) => res(code));
    });
    expect(exitCode).toBe(0);

    // Verify servicePid was reaped and no longer exists!
    let alive = true;
    try {
      process.kill(servicePid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
