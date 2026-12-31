import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface CompatFinding {
  file: string;
  line: number;
  rule: string;
  confidence: "high" | "medium" | "review";
  message: string;
  fixHint: string;
}

/**
 * Static Safari / Edge compatibility shift-left scanner (`docs/06` §2.1: `playweft check-compat`).
 * Scans CSS/TS/TSX/JS files in `< 80ms` without paying multi-browser CI runtime tax.
 */
export function scanSourceForSafariEdgeIssues(filePath: string, content: string): CompatFinding[] {
  const findings: CompatFinding[] = [];
  const lines = content.split(/\r?\n/);
  const hasStickyInFile = content.includes("sticky");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;

    // 1. iOS Safari dynamic viewport trap: `100vh` without `100dvh`
    if (/\b100vh\b/.test(line) && !line.includes("100dvh")) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/100vh-viewport",
        confidence: "high",
        message: "100vh clips bottom controls under iOS Safari dynamic address bar",
        fixHint: "Replace 100vh with 100dvh (or min-h-dvh in Tailwind)",
      });
    }

    // 2. Safari sticky ancestor overflow:hidden break
    if (hasStickyInFile && /overflow\s*:\s*hidden|\boverflow-hidden\b/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/sticky-overflow-hidden",
        confidence: "review",
        message: "overflow: hidden on non-scrolling ancestor disables position: sticky in WebKit",
        fixHint: "Use overflow: clip (overflow-clip) when scroll containment is not needed",
      });
    }

    // 3. Safari strict ISO Date.parse (`new Date("YYYY-MM-DD HH:mm:ss")` -> Invalid Date!)
    if (/new\s+Date\(\s*["'`]\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/non-iso-date-string",
        confidence: "high",
        message: "Space-separated date-time string returns Invalid Date in Safari/JavaScriptCore",
        fixHint:
          "Use numeric new Date(y, m - 1, d, h, min, s) or ISO-8601 'T' separator with explicit offset",
      });
    }

    // 4. Safari ClipboardItem async gesture loss (`await fetch` before `navigator.clipboard.write`)
    if (/new\s+ClipboardItem\s*\(/.test(line) && /Promise\s*<\s*Response\s*>/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/clipboard-item-promise",
        confidence: "medium",
        message:
          "Safari ClipboardItem requires Promise<Blob> created synchronously inside user gesture",
        fixHint:
          "Pass Record<string, Promise<Blob>> directly to ClipboardItem without awaiting beforehand",
      });
    }

    // 5. Safari CJK IME Enter submission bug (`key === "Enter"` without `isComposing`)
    if (
      /\.key\s*===\s*["']Enter["']/.test(line) &&
      !content.includes("isComposing") &&
      !content.includes("keyCode === 229")
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/ime-enter-composing",
        confidence: "medium",
        message: "WebKit fires keydown 'Enter' while confirming CJK IME composition",
        fixHint:
          "Guard Enter handler with `if (event.isComposing || event.keyCode === 229) return;`",
      });
    }
  }

  return findings;
}

export function scanDirectoryCompat(targetDir: string): {
  filesScanned: number;
  elapsedMs: number;
  findings: CompatFinding[];
} {
  const started = performance.now();
  const root = resolve(targetDir);
  const glob = new Bun.Glob("**/*.{ts,tsx,js,jsx,css}");
  const findings: CompatFinding[] = [];
  let filesScanned = 0;

  for (const rel of glob.scanSync({ cwd: root })) {
    if (
      rel.includes("node_modules/") ||
      rel.includes(".next/") ||
      rel.includes("dist/") ||
      rel.includes("target/") ||
      rel.includes("coverage/")
    ) {
      continue;
    }
    const full = resolve(root, rel);
    filesScanned += 1;
    const text = readFileSync(full, "utf8");
    findings.push(...scanSourceForSafariEdgeIssues(rel, text));
  }

  return {
    filesScanned,
    elapsedMs: performance.now() - started,
    findings,
  };
}
