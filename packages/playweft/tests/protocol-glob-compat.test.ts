import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkgJson from "../package.json";
import { parseCliArgs, PLAYWEFT_VERSION } from "../src/cli-main.ts";
import { scanDirectoryCompat, scanSourceForSafariEdgeIssues } from "../src/compat-guard.ts";
import { PLAYWEFT_DAEMON_VERSION } from "../src/daemon-client.ts";
import { globToRegExp, matchesUrl, resolveWithBaseUrl } from "../src/glob.ts";
import { PLAYWEFT_VERSION as INDEX_PLAYWEFT_VERSION } from "../src/index.ts";
import {
  decodeCompletionHeader,
  decodeLargeBlobRef,
  encodeJsonPayload,
  encodeRequestFrame,
  FrameKind,
  HEADER_LEN,
  LARGE_BLOB_REF_LEN,
  normalizeTimeoutRaw,
  Opcode,
  StorageMode,
  TIMEOUT_DISABLED,
  TIMEOUT_INHERIT,
  WireStatus,
} from "../src/protocol.ts";

describe("wire protocol framing", () => {
  test("encodes exact 29-byte Golden Vector and normalizes 3-state timeouts", () => {
    const payload = new TextEncoder().encode("a://b");
    const frame = encodeRequestFrame({
      opcode: Opcode.OpNav,
      subcode: 1,
      reqId: 1,
      slotId: 2,
      slotGen: 1,
      payload,
    });
    const hex = [...frame].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    expect(hex).toBe(
      "50 57 01 00 10 00 01 00 01 00 00 00 02 00 01 00 FF FF FF FF 05 00 00 00 61 3A 2F 2F 62",
    );

    expect(normalizeTimeoutRaw(undefined)).toBe(TIMEOUT_INHERIT);
    expect(normalizeTimeoutRaw(0)).toBe(TIMEOUT_DISABLED);
    expect(() => normalizeTimeoutRaw(-5)).toThrow(RangeError);
    expect(normalizeTimeoutRaw(0.4)).toBe(1);
    expect(normalizeTimeoutRaw(1500)).toBe(1500);
    expect(encodeJsonPayload({ ok: true }).byteLength).toBeGreaterThan(5);
  });

  test("decodes completion headers and LargeBlobRef at unaligned odd byte offsets", () => {
    const raw = new Uint8Array(3 + HEADER_LEN + LARGE_BLOB_REF_LEN);
    const dv = new DataView(raw.buffer, 3, HEADER_LEN + LARGE_BLOB_REF_LEN);
    dv.setUint8(0, FrameKind.SubscriptionEvent);
    dv.setUint8(1, StorageMode.LargeBlobRef);
    dv.setUint16(2, WireStatus.Ok, true);
    dv.setUint32(4, 99, true);
    dv.setUint16(8, 4, true);
    dv.setUint16(10, 2, true);
    dv.setUint32(12, 1234, true);
    dv.setUint32(16, 55, true);
    dv.setUint32(20, LARGE_BLOB_REF_LEN, true);

    dv.setBigUint64(HEADER_LEN, 777n, true);
    dv.setUint32(HEADER_LEN + 8, 70_000, true);
    dv.setUint32(HEADER_LEN + 12, 9, true);

    const hdr = decodeCompletionHeader(raw, 3);
    expect(hdr.frameKind).toBe(FrameKind.SubscriptionEvent);
    expect(hdr.storageMode).toBe(StorageMode.LargeBlobRef);
    expect(hdr.reqId).toBe(99);
    expect(hdr.targetSeq).toBe(1234);

    const bref = decodeLargeBlobRef(raw, 3 + HEADER_LEN);
    expect(bref.blobId).toBe(777n);
    expect(bref.logicalLen).toBe(70_000);
    expect(bref.blobGen).toBe(9);

    expect(() => decodeCompletionHeader(new Uint8Array(10))).toThrow();
    expect(() => decodeLargeBlobRef(new Uint8Array(8))).toThrow();

    // Corrupt LargeBlobRef wireLen != 16 throws
    dv.setUint32(20, 32, true);
    expect(() => decodeCompletionHeader(raw, 3)).toThrow(/LargeBlobRef/);
  });
});

describe("Playwright URL glob and baseURL resolution", () => {
  test("matches **, *, literal ?, and {a,b} alternations accurately", () => {
    expect(globToRegExp("**/api/**").test("http://localhost:27020/api/auth/session")).toBe(true);
    expect(globToRegExp("**/api/usage?*").test("http://localhost:27020/api/usage?from=1")).toBe(
      true,
    );
    expect(globToRegExp("**/api/usage?*").test("http://localhost:27020/api/usage")).toBe(false);
    expect(globToRegExp("**/api/{devices,teams}").test("http://localhost:27020/api/devices")).toBe(
      true,
    );
    expect(matchesUrl("/settings", "/settings", "http://127.0.0.1:27020")).toBe(false);
    expect(
      matchesUrl("http://127.0.0.1:27020/settings", "/settings", "http://127.0.0.1:27020"),
    ).toBe(true);
    expect(matchesUrl("http://127.0.0.1:27020/dashboard", /\/dashboard$/)).toBe(true);
    expect(matchesUrl("http://127.0.0.1:27020/x?a=1", (u) => u.searchParams.get("a") === "1")).toBe(
      true,
    );
    expect(matchesUrl("not a valid url", () => true)).toBe(false);

    expect(resolveWithBaseUrl("/dashboard", "http://localhost:27020")).toBe(
      "http://localhost:27020/dashboard",
    );
    expect(resolveWithBaseUrl("sub/page", "http://localhost:27020/app")).toBe(
      "http://localhost:27020/app/sub/page",
    );
    expect(resolveWithBaseUrl("https://example.com/a", "http://localhost:27020")).toBe(
      "https://example.com/a",
    );
    expect(resolveWithBaseUrl("/bare")).toBe("/bare");
  });
});

describe("Safari / Edge shift-left static guard", () => {
  test("detects all 5 cross-browser incompatibilities in < 80ms", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-compat-"));
    try {
      const badCode = [
        ".drawer { height: 100vh; overflow: hidden; position: sticky; }",
        'const dt = new Date("2026-09-15 12:00:00");',
        "const item = new ClipboardItem({ 'text/plain': p as Promise<Response> });",
        'input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });',
      ].join("\n");
      writeFileSync(join(dir, "bad.tsx"), badCode);
      const direct = scanSourceForSafariEdgeIssues("bad.tsx", badCode);
      expect(direct.map((f) => f.rule)).toEqual([
        "safari/100vh-viewport",
        "safari/sticky-overflow-hidden",
        "safari/non-iso-date-string",
        "safari/clipboard-item-promise",
        "safari/ime-enter-composing",
      ]);

      const dirScan = scanDirectoryCompat(dir);
      expect(dirScan.filesScanned).toBe(1);
      expect(dirScan.findings.length).toBe(5);
      expect(dirScan.elapsedMs).toBeLessThan(80);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses CLI arguments across test, check-compat, version, help, and shard flags", () => {
    expect(PLAYWEFT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PLAYWEFT_VERSION).toBe(pkgJson.version);
    expect(INDEX_PLAYWEFT_VERSION).toBe(pkgJson.version);
    expect(PLAYWEFT_DAEMON_VERSION).toBe(pkgJson.version);
    expect(parseCliArgs(["--version"]).command).toBe("version");
    expect(parseCliArgs(["-h"]).command).toBe("help");
    expect(parseCliArgs(["check-compat", "src"]).compatDir).toBe("src");
    expect(parseCliArgs(["check-compat"]).command).toBe("check-compat");

    const parsed = parseCliArgs([
      "test",
      "--config",
      "e2e/playwright.config.ts",
      "--workers=4",
      "--shard=2/4",
      "--grep",
      "smoke",
      "--retries=1",
      "--timeout=15000",
      "--list",
      "--reporter=line",
      "login.spec.ts",
    ]);
    expect(parsed.command).toBe("test");
    expect(parsed.options.configPath).toBe("e2e/playwright.config.ts");
    expect(parsed.options.workers).toBe("4");
    expect(parsed.options.shard).toEqual({ index: 2, total: 4 });
    expect(parsed.options.grep?.source).toBe("smoke");
    expect(parsed.options.retries).toBe(1);
    expect(parsed.options.timeout).toBe(15000);
    expect(parsed.options.listOnly).toBe(true);
    expect(parsed.options.fileFilters).toEqual(["login.spec.ts"]);

    const alt = parseCliArgs([
      "--config=a.ts",
      "-j",
      "2",
      "--shard",
      "1/2",
      "--grep=x",
      "--retries",
      "2",
      "--timeout",
      "5000",
    ]);
    expect(alt.options.configPath).toBe("a.ts");
    expect(alt.options.workers).toBe("2");
    expect(alt.options.shard).toEqual({ index: 1, total: 2 });
    expect(alt.options.retries).toBe(2);
    expect(alt.options.timeout).toBe(5000);

    expect(() => parseCliArgs(["--shard=bad"])).toThrow(/Invalid --shard/);
    expect(() => parseCliArgs(["--shard=5/2"])).toThrow(/Out-of-range/);
    expect(() => parseCliArgs(["--unknown-flag", "foo"])).toThrow(/Unknown CLI option/);
    expect(
      parseCliArgs(["--project", "setup", "--pass-with-no-tests"]).options.projectsFilter,
    ).toEqual(["setup"]);
    expect(parseCliArgs(["--pass-with-no-tests"]).options.passWithNoTests).toBe(true);
  });
});
