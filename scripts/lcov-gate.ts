import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const MIN_LINES = Number(process.env.MIN_LINES ?? "90");
const MIN_FUNCTIONS = Number(process.env.MIN_FUNCTIONS ?? "90");
const lcovPath = resolve(process.argv[2] ?? "coverage/lcov.info");

if (!existsSync(lcovPath)) {
  console.error(`LCOV gate failed: missing report at ${lcovPath}`);
  process.exit(1);
}

const raw = readFileSync(lcovPath, "utf8");
let totalLf = 0;
let totalLh = 0;
let totalFnf = 0;
let totalFnh = 0;
const coveredFiles = new Set<string>();

let inRepoFile = false;
for (const line of raw.split(/\r?\n/)) {
  if (line.startsWith("SF:")) {
    const sf = relative(process.cwd(), resolve(line.slice(3).trim())).replaceAll("\\", "/");
    inRepoFile = sf.startsWith("packages/");
    if (inRepoFile) {
      coveredFiles.add(sf);
    }
  } else if (line === "end_of_record") {
    inRepoFile = false;
  } else if (!inRepoFile) {
    continue;
  } else if (line.startsWith("LF:")) {
    totalLf += Number(line.slice(3));
  } else if (line.startsWith("LH:")) {
    totalLh += Number(line.slice(3));
  } else if (line.startsWith("FNF:")) {
    totalFnf += Number(line.slice(4));
  } else if (line.startsWith("FNH:")) {
    totalFnh += Number(line.slice(4));
  }
}

const excludedNames = new Set(["index.ts", "cli-main.ts", "types.ts", "injected-microkernel.ts"]);
const glob = new Bun.Glob("packages/playweft/src/**/*.ts");
const unimported: string[] = [];
for (const file of glob.scanSync({ cwd: process.cwd() })) {
  const norm = file.replaceAll("\\", "/");
  const base = norm.split("/").pop() ?? "";
  if (norm.endsWith(".d.ts") || norm.endsWith(".test.ts") || excludedNames.has(base)) {
    continue;
  }
  if (!coveredFiles.has(norm)) {
    unimported.push(norm);
  }
}

if (unimported.length > 0) {
  console.error(`LCOV gate failed: unimported source files:\n  ${unimported.join("\n  ")}`);
  process.exit(1);
}

if (totalLf === 0) {
  console.error("LCOV gate failed: zero executable lines recorded in LCOV report");
  process.exit(1);
}

const linePct = (totalLh / totalLf) * 100;
const fnPct = totalFnf === 0 ? 100 : (totalFnh / totalFnf) * 100;

console.log(
  `LCOV gate: lines ${totalLh}/${totalLf} (${linePct.toFixed(2)}%, min ${MIN_LINES}%), ` +
    `functions ${totalFnh}/${totalFnf} (${fnPct.toFixed(2)}%, min ${MIN_FUNCTIONS}%)`,
);

if (linePct < MIN_LINES || fnPct < MIN_FUNCTIONS) {
  console.error("LCOV gate failed: coverage below required threshold");
  process.exit(1);
}
