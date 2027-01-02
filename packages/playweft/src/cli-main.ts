import { runPlayweftSuite, type RunnerCliOptions } from "./runner";

export const PLAYWEFT_VERSION = "0.2.0";

function requireFlagValue(argv: string[], idx: number, flag: string): string {
  const val = argv[idx];
  if (val === undefined || val === "") {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseNonNegInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer value '${raw}' for ${flag}`);
  }
  return Number.parseInt(raw.trim(), 10);
}

export function parseCliArgs(argv: string[]): {
  command:
    "test" | "install" | "install-deps" | "check-compat" | "audit" | "daemon" | "version" | "help";
  options: RunnerCliOptions;
  compatDir?: string;
  auditDir?: string;
  jsonOutput?: boolean;
  daemonAction?: "status" | "stop";
  installBrowsers?: string[];
  installWithDeps?: boolean;
  installForce?: boolean;
  installDryRun?: boolean;
  installPrintPath?: boolean;
} {
  const options: RunnerCliOptions = {
    fileFilters: [],
    projectsFilter: [],
  };
  let command:
    "test" | "install" | "install-deps" | "check-compat" | "audit" | "daemon" | "version" | "help" =
    "test";
  let compatDir: string | undefined;
  let auditDir: string | undefined;
  let jsonOutput = false;
  let daemonAction: "status" | "stop" | undefined;
  const installBrowsers: string[] = [];
  let installWithDeps = false;
  let installForce = false;
  let installDryRun = false;
  let installPrintPath = false;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--version" || arg === "-V") {
      return { command: "version", options };
    }
    if (arg === "--help" || arg === "-h") {
      return { command: "help", options };
    }
    if (arg === "test" && i === 0) {
      command = "test";
      i += 1;
      continue;
    }
    if ((arg === "install" || arg === "install-deps") && i === 0) {
      command = arg;
      i += 1;
      while (i < argv.length) {
        const sub = argv[i]!;
        if (sub === "--with-deps") {
          installWithDeps = true;
        } else if (sub === "--force") {
          installForce = true;
        } else if (sub === "--dry-run") {
          installDryRun = true;
        } else if (sub === "--print-path") {
          installPrintPath = true;
        } else if (sub === "--json") {
          jsonOutput = true;
        } else if (sub === "--only-shell" || sub === "--no-shell") {
          // Accepted for drop-in Playwright CLI flag compatibility.
        } else if (sub === "--help" || sub === "-h") {
          return { command: "help", options };
        } else if (sub.startsWith("-")) {
          throw new Error(`Unknown CLI option '${sub}' for ${command}`);
        } else {
          installBrowsers.push(sub);
        }
        i += 1;
      }
      return {
        command,
        options,
        jsonOutput,
        installBrowsers,
        installWithDeps,
        installForce,
        installDryRun,
        installPrintPath,
      };
    }
    if (arg === "daemon" && i === 0) {
      command = "daemon";
      const sub = argv[i + 1];
      if (sub === "stop" || sub === "status") {
        daemonAction = sub;
      } else {
        daemonAction = "status";
      }
      return { command, options, daemonAction };
    }
    if (arg === "check-compat" && i === 0) {
      command = "check-compat";
      if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) {
        compatDir = argv[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (arg === "audit" && i === 0) {
      command = "audit";
      if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) {
        auditDir = argv[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (arg === "--json") {
      jsonOutput = true;
      i += 1;
      continue;
    }
    if (arg === "--isolate-workers") {
      options.isolateWorkers = true;
      i += 1;
      continue;
    }
    if (arg === "--") {
      options.fileFilters!.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--list") {
      options.listOnly = true;
      i += 1;
      continue;
    }
    if (arg === "--pass-with-no-tests") {
      options.passWithNoTests = true;
      i += 1;
      continue;
    }
    if (arg === "--forbid-only") {
      options.forbidOnly = true;
      i += 1;
      continue;
    }
    if (arg === "--fully-parallel") {
      options.fullyParallel = true;
      i += 1;
      continue;
    }
    if (arg === "--no-daemon") {
      options.noDaemon = true;
      i += 1;
      continue;
    }
    if (arg === "--quiet" || arg === "--headed") {
      i += 1;
      continue;
    }
    if (arg === "--config" || arg === "-c") {
      options.configPath = requireFlagValue(argv, ++i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      options.configPath = arg.slice("--config=".length);
      if (!options.configPath) throw new Error("Missing value for --config");
      i += 1;
      continue;
    }
    if (arg === "--project") {
      options.projectsFilter!.push(requireFlagValue(argv, ++i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--project=")) {
      const p = arg.slice("--project=".length);
      if (!p) throw new Error("Missing value for --project");
      options.projectsFilter!.push(p);
      i += 1;
      continue;
    }
    if (arg === "--workers" || arg === "-j") {
      options.workers = requireFlagValue(argv, ++i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--workers=")) {
      options.workers = arg.slice("--workers=".length);
      i += 1;
      continue;
    }
    if (arg === "--shard") {
      options.shard = parseShardSpec(requireFlagValue(argv, ++i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--shard=")) {
      options.shard = parseShardSpec(arg.slice("--shard=".length));
      i += 1;
      continue;
    }
    if (arg === "--grep" || arg === "-g") {
      options.grep = new RegExp(requireFlagValue(argv, ++i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--grep=")) {
      options.grep = new RegExp(arg.slice("--grep=".length));
      i += 1;
      continue;
    }
    if (arg === "--retries") {
      options.retries = parseNonNegInt(requireFlagValue(argv, ++i, arg), arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--retries=")) {
      options.retries = parseNonNegInt(arg.slice("--retries=".length), "--retries");
      i += 1;
      continue;
    }
    if (arg === "--timeout") {
      options.timeout = parseNonNegInt(requireFlagValue(argv, ++i, arg), arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      options.timeout = parseNonNegInt(arg.slice("--timeout=".length), "--timeout");
      i += 1;
      continue;
    }
    if (arg === "--max-failures" || arg === "-x") {
      options.maxFailures = parseNonNegInt(requireFlagValue(argv, ++i, arg), arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-failures=")) {
      options.maxFailures = parseNonNegInt(arg.slice("--max-failures=".length), "--max-failures");
      i += 1;
      continue;
    }
    if (arg === "--reporter") {
      options.reporter = requireFlagValue(argv, ++i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--reporter=")) {
      const rep = arg.slice("--reporter=".length);
      if (!rep) throw new Error("Missing value for --reporter");
      options.reporter = rep;
      i += 1;
      continue;
    }
    if (arg === "--output") {
      requireFlagValue(argv, ++i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--output=")) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown CLI option '${arg}'`);
    }
    options.fileFilters!.push(arg);
    i += 1;
  }

  return { command, options, compatDir, auditDir, jsonOutput, daemonAction };
}

function parseShardSpec(raw: string): { index: number; total: number } {
  const m = raw.trim().match(/^(\d+)\/(\d+)$/);
  if (!m) {
    throw new Error(`Invalid --shard value '${raw}', expected '<index>/<total>'`);
  }
  const index = Number.parseInt(m[1]!, 10);
  const total = Number.parseInt(m[2]!, 10);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Out-of-range --shard '${raw}'`);
  }
  return { index, total };
}

export async function runCliMain(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "version") {
    console.log(`Version ${PLAYWEFT_VERSION}`);
    return;
  }
  if (parsed.command === "help") {
    console.log(
      "Usage: playweft [test] [--config <file>] [--project <name>] [--workers <n|adaptive>] [--reporter <line|ai|jsonl>] [--shard <i>/<n>] [--grep <re>] [--pass-with-no-tests] [--no-daemon] [--isolate-workers] [--list]\n" +
        "       playweft install [browsers...] [--with-deps] [--force] [--dry-run] [--print-path] [--json]\n" +
        "       playweft install-deps [browsers...] [--dry-run] [--json]\n" +
        "       playweft daemon [status|stop]\n" +
        "       playweft audit [dir] [--json]\n" +
        "       playweft check-compat [dir] [--json]",
    );
    return;
  }
  if (parsed.command === "install" || parsed.command === "install-deps") {
    const { executeBrowserInstall } = await import("./browser-install");
    const res = executeBrowserInstall({
      mode: parsed.command,
      browsers: parsed.installBrowsers,
      withDeps: parsed.installWithDeps,
      force: parsed.installForce,
      dryRun: parsed.installDryRun,
    });
    if (parsed.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
    } else if (parsed.installPrintPath) {
      if (res.executablePath) {
        console.log(res.executablePath);
      }
    } else {
      if (res.skippedNonChromium.length > 0) {
        console.log(
          `playweft: skipping non-Chromium target(s) (${res.skippedNonChromium.join(", ")}); use 'playweft check-compat' for Safari/Edge checks.`,
        );
      }
      if (res.action === "cached") {
        console.log(
          `playweft: using cached chromium-headless-shell (rev ${res.cached?.revision ?? "explicit"}) at ${res.executablePath}`,
        );
      } else if (res.action === "noop") {
        console.log(
          `playweft: no OS browser dependencies required on ${process.platform} (cache: ${res.cacheDir})`,
        );
      } else if (parsed.installDryRun) {
        console.log(
          `playweft: dry-run (${res.action}): PLAYWRIGHT_BROWSERS_PATH=${res.cacheDir} ${res.command?.join(" ") ?? ""}`,
        );
      } else if (res.exitCode === 0 && res.executablePath) {
        console.log(`playweft: ready chromium-headless-shell at ${res.executablePath}`);
      }
    }
    if (res.exitCode !== 0) {
      process.exit(res.exitCode);
    }
    return;
  }
  if (parsed.command === "daemon") {
    const { queryDaemonStatus, stopRunningDaemon } = await import("./daemon-client");
    if (parsed.daemonAction === "stop") {
      const stopped = await stopRunningDaemon();
      console.log(stopped ? "playweftd stopped" : "playweftd is not running");
    } else {
      const st = await queryDaemonStatus();
      if (st.running) {
        console.log(
          `playweftd running (pid=${st.pid}, version=${st.version}, activeRuns=${st.activeRuns}, socket=${st.socketPath})`,
        );
      } else {
        console.log(`playweftd not running (socket=${st.socketPath})`);
      }
    }
    return;
  }
  if (parsed.command === "audit") {
    const { auditTestSuiteDirectory } = await import("./suite-audit");
    const report = auditTestSuiteDirectory(parsed.auditDir ?? process.cwd());
    if (parsed.jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(
      `Playweft suite audit scanned ${report.specsScanned} spec(s), ${report.totalTests} test(s), ${report.totalGotoCalls} page.goto() call(s) in ${report.elapsedMs.toFixed(1)}ms`,
    );
    if (report.appRoutesDetected.length > 0) {
      console.log(
        `  App routes: ${report.coveredRoutes.length}/${report.appRoutesDetected.length} covered` +
          (report.uncoveredRoutes.length > 0
            ? ` | uncovered: ${report.uncoveredRoutes.slice(0, 10).join(", ")}${report.uncoveredRoutes.length > 10 ? " ..." : ""}`
            : ""),
      );
    }
    for (const f of report.findings) {
      console.log(
        `  [${f.severity}] ${f.file}:${f.line} (${f.rule}) — ${f.message}\n    Fix: ${f.fixHint}`,
      );
    }
    return;
  }
  if (parsed.command === "check-compat") {
    const { scanDirectoryCompat } = await import("./compat-guard");
    const res = scanDirectoryCompat(parsed.compatDir ?? process.cwd());
    if (parsed.jsonOutput) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.findings.some((f) => f.confidence === "high") ? 1 : 0);
    }
    console.log(
      `Playweft Safari/Edge guard scanned ${res.filesScanned} files in ${res.elapsedMs.toFixed(1)}ms (${res.findings.length} finding(s))`,
    );
    for (const f of res.findings) {
      console.log(
        `  [${f.confidence}] ${f.file}:${f.line} (${f.rule}) — ${f.message}\n    Fix: ${f.fixHint}`,
      );
    }
    process.exit(res.findings.some((f) => f.confidence === "high") ? 1 : 0);
  }

  const summary = await runPlayweftSuite(parsed.options);
  process.exit(summary.failed > 0 ? 1 : 0);
}

if (import.meta.main) {
  runCliMain().catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
