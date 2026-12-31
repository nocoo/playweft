import { scanDirectoryCompat } from "./compat-guard";
import { runPlayweftSuite, type RunnerCliOptions } from "./runner";

export const PLAYWEFT_VERSION = "0.1.0";

export function parseCliArgs(argv: string[]): {
  command: "test" | "check-compat" | "version" | "help";
  options: RunnerCliOptions;
  compatDir?: string;
} {
  const options: RunnerCliOptions = {
    fileFilters: [],
  };
  let command: "test" | "check-compat" | "version" | "help" = "test";
  let compatDir: string | undefined;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--version" || arg === "-V") {
      return { command: "version", options };
    }
    if (arg === "--help" || arg === "-h") {
      return { command: "help", options };
    }
    if (arg === "test") {
      command = "test";
      i += 1;
      continue;
    }
    if (arg === "check-compat") {
      command = "check-compat";
      if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) {
        compatDir = argv[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (arg === "--list") {
      options.listOnly = true;
      i += 1;
      continue;
    }
    if (arg === "--config" || arg === "-c") {
      options.configPath = argv[++i];
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      options.configPath = arg.slice("--config=".length);
      i += 1;
      continue;
    }
    if (arg === "--workers" || arg === "-j") {
      options.workers = argv[++i];
      i += 1;
      continue;
    }
    if (arg.startsWith("--workers=")) {
      options.workers = arg.slice("--workers=".length);
      i += 1;
      continue;
    }
    if (arg === "--shard") {
      options.shard = parseShardSpec(argv[++i] ?? "");
      i += 1;
      continue;
    }
    if (arg.startsWith("--shard=")) {
      options.shard = parseShardSpec(arg.slice("--shard=".length));
      i += 1;
      continue;
    }
    if (arg === "--grep" || arg === "-g") {
      options.grep = new RegExp(argv[++i] ?? "");
      i += 1;
      continue;
    }
    if (arg.startsWith("--grep=")) {
      options.grep = new RegExp(arg.slice("--grep=".length));
      i += 1;
      continue;
    }
    if (arg === "--retries") {
      options.retries = Number.parseInt(argv[++i] ?? "0", 10);
      i += 1;
      continue;
    }
    if (arg.startsWith("--retries=")) {
      options.retries = Number.parseInt(arg.slice("--retries=".length), 10);
      i += 1;
      continue;
    }
    if (arg === "--timeout") {
      options.timeout = Number.parseInt(argv[++i] ?? "30000", 10);
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      options.timeout = Number.parseInt(arg.slice("--timeout=".length), 10);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      // Ignore unsupported optional Playwright reporter/trace CLI flags safely
      i += 1;
      continue;
    }
    options.fileFilters!.push(arg);
    i += 1;
  }

  return { command, options, compatDir };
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
      "Usage: playweft [test] [--config <file>] [--workers <n>] [--shard <i>/<n>] [--grep <re>] [--list]\n" +
        "       playweft check-compat [dir]",
    );
    return;
  }
  if (parsed.command === "check-compat") {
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
