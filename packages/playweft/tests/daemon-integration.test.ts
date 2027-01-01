import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { parseCliArgs } from "../src/cli-main.ts";
import {
  DaemonEngineClient,
  queryDaemonStatus,
  readRunningDaemonMeta,
  resolveSecureDaemonDir,
  shouldUseDaemon,
  stopRunningDaemon,
} from "../src/daemon-client.ts";
import { openDaemonWorkerPort, resolveDaemonBinPath } from "../src/ffi-client.ts";
import { MICROKERNEL_SOURCE } from "../src/injected-microkernel.ts";
import { Opcode } from "../src/protocol.ts";
import { runPlayweftSuite } from "../src/runner.ts";
import { collectTestsFromFile } from "../src/test-api.ts";
import { createWorkerLaneHandler, type LaneResponse } from "../src/worker-lane.ts";

describe("playweftd persistent warm daemon & UDS port transport", () => {
  test("validates CLI daemon flags, shouldUseDaemon bypasses, and 0700 directory security", () => {
    expect(parseCliArgs(["daemon"])).toMatchObject({
      command: "daemon",
      daemonAction: "status",
    });
    expect(parseCliArgs(["daemon", "status"])).toMatchObject({
      command: "daemon",
      daemonAction: "status",
    });
    expect(parseCliArgs(["daemon", "stop"])).toMatchObject({
      command: "daemon",
      daemonAction: "stop",
    });
    expect(parseCliArgs(["test", "--no-daemon"]).options.noDaemon).toBe(true);

    const savedNoDaemon = process.env.PLAYWEFT_NO_DAEMON;
    const savedMemLim = process.env.PLAYWEFT_MEM_LIMIT_MB;
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    const baseTmp = mkdtempSync("/tmp/pw-dsec-");
    try {
      delete process.env.PLAYWEFT_NO_DAEMON;
      delete process.env.PLAYWEFT_MEM_LIMIT_MB;
      expect(shouldUseDaemon(false)).toBe(true);
      expect(shouldUseDaemon(true)).toBe(false);

      process.env.PLAYWEFT_NO_DAEMON = "1";
      expect(shouldUseDaemon(false)).toBe(false);
      delete process.env.PLAYWEFT_NO_DAEMON;

      process.env.PLAYWEFT_MEM_LIMIT_MB = "512";
      expect(shouldUseDaemon(false)).toBe(false);
      delete process.env.PLAYWEFT_MEM_LIMIT_MB;

      const subDir = join(baseTmp, "sec");
      process.env.PLAYWEFT_DAEMON_DIR = subDir;
      const resolved = resolveSecureDaemonDir();
      expect(resolved).toBe(subDir);
      chmodSync(subDir, 0o755);
      expect(resolveSecureDaemonDir()).toBe(subDir);
      expect(readRunningDaemonMeta(subDir)).toBeNull();

      writeFileSync(join(subDir, "daemon.json"), "{broken");
      expect(readRunningDaemonMeta(subDir)).toBeNull();

      const symPath = join(baseTmp, "sym");
      symlinkSync(subDir, symPath);
      process.env.PLAYWEFT_DAEMON_DIR = symPath;
      expect(() => resolveSecureDaemonDir()).toThrow(/not a real directory/);

      process.env.PLAYWEFT_DAEMON_DIR = `/tmp/${"x".repeat(95)}`;
      expect(() => resolveSecureDaemonDir()).toThrow(/sun_path/);
    } finally {
      if (savedNoDaemon === undefined) delete process.env.PLAYWEFT_NO_DAEMON;
      else process.env.PLAYWEFT_NO_DAEMON = savedNoDaemon;
      if (savedMemLim === undefined) delete process.env.PLAYWEFT_MEM_LIMIT_MB;
      else process.env.PLAYWEFT_MEM_LIMIT_MB = savedMemLim;
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(baseTmp, { recursive: true, force: true });
    }
  });

  test("boots playweftd, streams >64KiB LargeBlobRef & subscriptions over UDS, reuses warm browser across runs, and cleans up abrupt client disconnects", async () => {
    expect(existsSync(resolveDaemonBinPath())).toBe(true);

    const daemonDir = mkdtempSync("/tmp/pw-dtest-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = daemonDir;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          "<!doctype html><html><head><title>Daemon UDS</title></head><body><h1>Warm Ready</h1></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    try {
      const initialStatus = await queryDaemonStatus();
      expect(initialStatus.running).toBe(false);
      expect(await stopRunningDaemon()).toBe(false);

      // Run 1: cold start with lazy microkernel loader + >64KiB chunked ReadBlob + event subscription
      let mkLoads = 0;
      const client1 = await DaemonEngineClient.connectOrStart({
        runId: "daemon_test_run_1",
        rendererLimit: 2,
        warmTarget: 2,
        defaultTimeoutMs: 15_000,
        loadMicrokernelSource: async () => {
          mkLoads += 1;
          return MICROKERNEL_SOURCE;
        },
        globalWorkersCap: 2,
        hasLocalServer: true,
      });
      expect(mkLoads).toBe(1);
      expect(client1.daemonPid).toBeGreaterThan(0);
      const firstDaemonPid = client1.daemonPid;

      const liveStatus = await queryDaemonStatus();
      expect(liveStatus.running).toBe(true);
      expect(liveStatus.pid).toBe(firstDaemonPid);
      expect(liveStatus.activeRuns).toBe(1);
      expect(readRunningDaemonMeta()?.pid).toBe(firstDaemonPid);

      expect(client1.recommendTargetConcurrency(1, 0, 50)).toBeGreaterThanOrEqual(1);
      await Bun.sleep(25);
      expect(client1.recommendTargetConcurrency(1, 1, 20)).toBeGreaterThanOrEqual(1);

      const port1 = await openDaemonWorkerPort(client1.socketPath, client1.sessionToken, 15_000);
      expect(port1.portHandle).toBeGreaterThan(0n);

      const { value: lease } = await port1.requestJson<{
        slotId: number;
        slotGen: number;
        eventSeq: number;
      }>({
        opcode: Opcode.OpCtxLease,
        timeoutMs: 10_000,
        body: {},
      });

      const subEvents: number[] = [];
      port1.registerSubscription(1, (targetSeq) => {
        subEvents.push(targetSeq);
      });
      await port1.requestJson({
        opcode: Opcode.OpSubscribe,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
        body: { subId: 1, sinceSeq: lease.eventSeq },
      });

      await port1.requestJson({
        opcode: Opcode.OpNav,
        subcode: 1,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
        timeoutMs: 10_000,
        body: {
          url: `http://127.0.0.1:${server.port}/`,
          wait_until: "load",
        },
      });

      // Stream >64KiB (140,000 bytes => 3 ReadBlob chunks!) across UDS TransportControl::ReadBlob
      const { value: largeEval } = await port1.requestJson<{
        result?: { value?: string };
      }>({
        opcode: Opcode.OpEval,
        subcode: 1,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
        timeoutMs: 10_000,
        body: { expression: "'Z'.repeat(140000)" },
      });
      expect(largeEval.result?.value?.length).toBe(140_000);
      expect(largeEval.result?.value?.slice(0, 6)).toBe("ZZZZZZ");
      expect(subEvents.length).toBeGreaterThan(0);

      port1.unregisterSubscription(1);
      await port1.requestJson({
        opcode: Opcode.OpCtxRelease,
        slotId: lease.slotId,
        slotGen: lease.slotGen,
        body: { quiesced: true },
      });

      client1.closePortFromCoordinator(port1.portHandle);
      port1.close();
      const peak1 = await client1.finishAndShutdown();
      expect(peak1).toBeGreaterThanOrEqual(1);
      expect(await client1.finishAndShutdown()).toBe(0);

      // Run 2: warm reuse on SAME daemonPid WITHOUT loading microkernelSource!
      let warmMkLoads = 0;
      const client2 = await DaemonEngineClient.connectOrStart({
        runId: "daemon_test_run_2",
        rendererLimit: 2,
        warmTarget: 2,
        defaultTimeoutMs: 15_000,
        loadMicrokernelSource: async () => {
          warmMkLoads += 1;
          return MICROKERNEL_SOURCE;
        },
        globalWorkersCap: 2,
        hasLocalServer: true,
      });
      expect(warmMkLoads).toBe(0);
      expect(client2.daemonPid).toBe(firstDaemonPid);

      // Simulate abrupt client crash while holding an open UDS port + active lease!
      const crashPort = await openDaemonWorkerPort(
        client2.socketPath,
        client2.sessionToken,
        15_000,
      );
      await crashPort.requestJson({
        opcode: Opcode.OpCtxLease,
        timeoutMs: 10_000,
        body: {},
      });
      crashPort.close();
      // Destroy control connection abruptly without run_finish by closing underlying socket via raw UDS probe
      (client2 as unknown as { sock: { destroy: () => void } }).sock.destroy();

      const settleDeadline = performance.now() + 2_000;
      let postCrashRuns = 99;
      while (performance.now() < settleDeadline) {
        const st = await queryDaemonStatus();
        postCrashRuns = st.activeRuns ?? 99;
        if (postCrashRuns === 0) break;
        await Bun.sleep(20);
      }
      expect(postCrashRuns).toBe(0);

      // Invalid session_token on port_open is rejected cleanly
      const badPortErr = await openDaemonWorkerPort(
        join(daemonDir, "daemon.sock"),
        "invalid_tok",
        2_000,
      ).then(
        () => null,
        (e: Error) => e,
      );
      expect(badPortErr).toBeInstanceOf(Error);

      // Raw invalid handshake returns error JSON cleanly without crashing daemon
      await new Promise<void>((resolve) => {
        const raw = createConnection(join(daemonDir, "daemon.sock"));
        raw.once("connect", () => raw.write('{"kind":"unknown_kind"}\n'));
        raw.on("data", () => {
          raw.destroy();
          resolve();
        });
      });

      expect(await stopRunningDaemon()).toBe(true);
      expect((await queryDaemonStatus()).running).toBe(false);
    } finally {
      await stopRunningDaemon().catch(() => {});
      server.stop(true);
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(daemonDir, { recursive: true, force: true });
    }
  });

  test("covers in-process UDS worker-lane fused finishScope, wire errors, mock UDS handshakes, and --no-daemon runner fallback", async () => {
    const { createServer } = await import("node:net");

    // 1. Mock UDS server testing NEED_MICROKERNEL -> ok, stale socket status/stop, and port_open error branches
    const mockDir = mkdtempSync("/tmp/pw-dmock-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = mockDir;
    const sockPath = join(mockDir, "daemon.sock");

    let handshakeCount = 0;
    const mockSrv = createServer((conn) => {
      let buf = "";
      conn.on("data", (c) => {
        buf += c.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
        buf = buf.slice(nl + 1);
        if (msg.kind === "ping" || msg.kind === "status") {
          conn.end("not-json\n");
          return;
        }
        if (msg.kind === "port_open") {
          if (msg.session_token === "malformed") {
            conn.end("not-json\n");
          } else {
            conn.destroy();
          }
          return;
        }
        if (msg.kind === "control_init") {
          if (msg.run_id === "mock_bad_json") {
            conn.end("not-json\n");
            return;
          }
          if (msg.run_id === "mock_drop") {
            conn.destroy();
            return;
          }
          if (msg.run_id === "mock_deny") {
            conn.end('{"ok":false,"error":"denied"}\n');
            return;
          }
          handshakeCount += 1;
          if (handshakeCount === 1 && !msg.microkernel_source) {
            conn.end('{"ok":false,"code":"NEED_MICROKERNEL"}\n');
            return;
          }
          conn.write('{"ok":true,"session_token":"t1","daemon_pid":123,"initial_cap":2}\n');
          return;
        }
        if (msg.cmd === "run_finish") {
          conn.end('{"ok":true,"peak_active_leases":2}\n');
        }
      });
    });
    await new Promise<void>((r) => mockSrv.listen(sockPath, r));

    try {
      const realDaemonBin = resolveDaemonBinPath();
      process.env.PLAYWEFT_DAEMON_BIN = realDaemonBin;
      expect(resolveDaemonBinPath()).toBe(realDaemonBin);
      delete process.env.PLAYWEFT_DAEMON_BIN;

      expect((await queryDaemonStatus()).running).toBe(false);
      await expect(openDaemonWorkerPort(sockPath, "malformed", 500)).rejects.toThrow();
      await expect(openDaemonWorkerPort(sockPath, "close_early", 500)).rejects.toThrow(
        /closed before port_open/,
      );
      let loadedMk = 0;
      const mockClient = await DaemonEngineClient.connectOrStart({
        runId: "mock_r1",
        rendererLimit: 2,
        warmTarget: 1,
        defaultTimeoutMs: 5_000,
        loadMicrokernelSource: async () => {
          loadedMk += 1;
          return "(() => {})()";
        },
        globalWorkersCap: 2,
        hasLocalServer: false,
      });
      expect(loadedMk).toBe(1);
      expect(await mockClient.finishAndShutdown()).toBe(2);
      expect(mockClient.recommendTargetConcurrency(0, 0, 0)).toBe(0);

      // Exercise control_init error branches with non-existent daemon bin so fallback fails immediately without spawning
      process.env.PLAYWEFT_DAEMON_BIN = "/nonexistent/playweftd";
      for (const badRunId of ["mock_bad_json", "mock_drop", "mock_deny"]) {
        await expect(
          DaemonEngineClient.connectOrStart({
            runId: badRunId,
            rendererLimit: 1,
            warmTarget: 1,
            defaultTimeoutMs: 1_000,
            microkernelSource: "(() => {})()",
            globalWorkersCap: 1,
            hasLocalServer: false,
          }),
        ).rejects.toThrow();
      }
      delete process.env.PLAYWEFT_DAEMON_BIN;
    } finally {
      delete process.env.PLAYWEFT_DAEMON_BIN;
      await new Promise<void>((r) => mockSrv.close(() => r()));
    }

    // Stale socket file where nothing listens
    writeFileSync(sockPath, "");
    expect((await queryDaemonStatus()).running).toBe(false);
    expect(await stopRunningDaemon()).toBe(false);
    await expect(openDaemonWorkerPort(sockPath, "tok", 500)).rejects.toThrow();
    rmSync(sockPath, { force: true });

    // 2. Mock VERSION_MISMATCH socket auto-replaced by live playweftd + in-process createWorkerLaneHandler + noDaemon runner
    const liveDir = mkdtempSync("/tmp/pw-dlive-");
    process.env.PLAYWEFT_DAEMON_DIR = liveDir;
    const liveSock = join(liveDir, "daemon.sock");
    const mismatchSrv = createServer((conn) => {
      conn.on("data", (c) => {
        const s = c.toString("utf8");
        if (s.includes('"control_init"')) {
          conn.end('{"ok":false,"code":"VERSION_MISMATCH"}\n');
        } else if (s.includes('"shutdown"')) {
          conn.end('{"ok":true}\n', () => {
            mismatchSrv.close();
            rmSync(liveSock, { force: true });
          });
        }
      });
    });
    await new Promise<void>((r) => mismatchSrv.listen(liveSock, r));

    const specDir = mkdtempSync("/tmp/pw-dspec-");
    const indexEntry = join(import.meta.dir, "../src/index.ts");
    const specFile = join(specDir, "fused.spec.ts");
    writeFileSync(
      join(specDir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(indexEntry)};\nexport default defineConfig({ testDir: ".", workers: 1 });\n`,
    );
    writeFileSync(
      specFile,
      `import { test, expect } from ${JSON.stringify(indexEntry)};
test.describe("fused scope", () => {
  test.afterAll(async () => {
    if (process.env.PW_FUSED_AFTERALL_THROW === "1") {
      throw new Error("fused-afterall-boom");
    }
  });
  test("case a", async ({ page }) => {
    await page.setContent("<h1>Fused</h1>");
    await expect(page.locator("h1")).toHaveText("Fused");
  });
});\n`,
    );

    try {
      const dClient = await DaemonEngineClient.connectOrStart({
        runId: "lane_inproc",
        rendererLimit: 1,
        warmTarget: 1,
        defaultTimeoutMs: 10_000,
        microkernelSource: MICROKERNEL_SOURCE,
        globalWorkersCap: 1,
        hasLocalServer: false,
      });

      // UDS wire error path (`status !== WireStatus.Ok`)
      const errPort = await openDaemonWorkerPort(dClient.socketPath, dClient.sessionToken, 5_000);
      await expect(
        errPort.requestJson({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: 999,
          slotGen: 1,
          body: { expression: "1+1" },
        }),
      ).rejects.toThrow();
      errPort.close();

      // In-process worker-lane over UDS with finishScope: true
      const responses: LaneResponse[] = [];
      const handler = createWorkerLaneHandler((r) => responses.push(r));
      await handler({
        type: "init",
        engineId: "0",
        daemonSocketPath: dClient.socketPath,
        daemonSessionToken: dClient.sessionToken,
        defaultTimeoutMs: 10_000,
        projectIdx: 0,
      });
      expect(responses[0]?.type).toBe("ready");

      const collected = await collectTestsFromFile(specFile);
      const t0 = collected.tests[0]!;
      responses.length = 0;
      process.env.PW_FUSED_AFTERALL_THROW = "1";
      await handler({
        type: "run_case",
        reqId: 1,
        unit: {
          projectIdx: 0,
          projectName: "default",
          projectUse: {},
          projectRetries: 0,
          projectTimeout: 10_000,
          serialGroup: false,
        },
        file: specFile,
        testId: t0.id,
        attempt: 0,
        isFinalAttempt: true,
        expectTimeout: 3_000,
        cwd: specDir,
        runId: "lane_inproc",
        shardStr: "1/1",
        suiteScopeKey: "0:fused",
        finishScope: true,
      });
      delete process.env.PW_FUSED_AFTERALL_THROW;
      const caseDone = responses.find((r) => r.type === "case_done");
      expect(caseDone && caseDone.type === "case_done" ? caseDone.outcome : "").toBe("passed");
      expect(caseDone && caseDone.type === "case_done" ? caseDone.scopeFinished : false).toBe(true);
      expect(caseDone && caseDone.type === "case_done" ? caseDone.scopeError : "").toContain(
        "fused-afterall-boom",
      );

      await handler({ type: "shutdown", reqId: 2 });
      await dClient.finishAndShutdown();
      await stopRunningDaemon();

      // Runner explicit `noDaemon: true` NativeEngine path
      const summary = await runPlayweftSuite({ cwd: specDir, noDaemon: true });
      expect(summary.passed).toBe(1);
      expect(summary.failed).toBe(0);
    } finally {
      await stopRunningDaemon().catch(() => {});
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(mockDir, { recursive: true, force: true });
      rmSync(liveDir, { recursive: true, force: true });
      rmSync(specDir, { recursive: true, force: true });
    }
  });
});
