import { runPlayweftSuite, type RunnerCliOptions } from "./runner";

export const PLAYWEFT_VERSION = "0.1.0";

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
  command: "test" | "check-compat" | "daemon" | "version" | "help";
  options: RunnerCliOptions;
  compatDir?: string;
  daemonAction?: "status" | "stop";
} {
  const options: RunnerCliOptions = {
    fileFilters: [],
    projectsFilter: [],
  };
  let command: "test" | "check-compat" | "daemon" | "version" | "help" = "test";
  let compatDir: string | undefined;
  let daemonAction: "status" | "stop" | undefined;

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
    if (arg === "--reporter" || arg === "--output") {
      requireFlagValue(argv, ++i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--reporter=") || arg.startsWith("--output=")) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown CLI option '${arg}'`);
    }
    options.fileFilters!.push(arg);
    i += 1;
  }

  return { command, options, compatDir, daemonAction };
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
      "Usage: playweft [test] [--config <file>] [--project <name>] [--workers <n>] [--shard <i>/<n>] [--grep <re>] [--pass-with-no-tests] [--no-daemon] [--list]\n" +
        "       playweft daemon [status|stop]\n" +
        "       playweft check-compat [dir]",
    );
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
  if (parsed.command === "check-compat") {
    const { scanDirectoryCompat } = await import("./compat-guard");
    const res = scanDirectoryCompat(parsed.compatDir ?? process.cwd());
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
