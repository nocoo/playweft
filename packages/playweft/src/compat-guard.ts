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

function stripCommentsPreserveLineNumbers(src: string): string {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (inTemplate) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") inTemplate = false;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < src.length) {
        if (src[i] === "*" && src[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Static Safari / Edge compatibility shift-left scanner (`docs/06` §2.1: `playweft check-compat`).
 * Scans CSS/TS/TSX/JS files in `< 80ms` without paying multi-browser CI runtime tax.
 */
export function scanSourceForSafariEdgeIssues(filePath: string, content: string): CompatFinding[] {
  const findings: CompatFinding[] = [];
  const cleaned = stripCommentsPreserveLineNumbers(content);
  const lines = cleaned.split(/\r?\n/);
  const hasStickyInFile = cleaned.includes("sticky");
  const localWindow = (idx: number, radius = 12): string =>
    lines.slice(Math.max(0, idx - radius), Math.min(lines.length, idx + radius + 1)).join("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;

    // 1. iOS Safari dynamic viewport trap: `100vh` / Tailwind `h-screen` without `100dvh` / `dvh`
    if (
      (/\b100vh\b/.test(line) && !line.includes("100dvh")) ||
      (/\b(?:min-)?h-screen\b/.test(line) && !/\b(?:min-)?h-dvh\b/.test(line))
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/100vh-viewport",
        confidence: "high",
        message: "100vh/h-screen clips bottom controls under iOS Safari dynamic address bar",
        fixHint: "Replace 100vh with 100dvh (or min-h-dvh / h-dvh in Tailwind)",
      });
    }

    // 2. iOS Safari fixed bottom bar without safe-area-inset-bottom (local ±12-line window)
    if (
      !localWindow(idx).includes("safe-area-inset-bottom") &&
      ((/\bfixed\b/.test(line) && /\bbottom-0\b/.test(line)) ||
        (/position\s*:\s*fixed/.test(line) &&
          lines
            .slice(idx, Math.min(lines.length, idx + 4))
            .some((l) => /bottom\s*:\s*0(?:px)?\b/.test(l))))
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/fixed-bottom-safe-area",
        confidence: "medium",
        message:
          "Fixed bottom bar collides with iOS Safari home indicator without safe-area padding",
        fixHint:
          "Add padding-bottom: env(safe-area-inset-bottom) (or pb-[env(safe-area-inset-bottom)])",
      });
    }

    // 3. Safari sticky ancestor overflow:hidden break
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

    // 4. Safari strict ISO Date.parse (`new Date("YYYY-MM-DD HH:mm:ss")` -> Invalid Date!)
    if (/new\s+Date\(\s*["'`]\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/non-iso-date-string",
        confidence: "high",
        message: "Space-separated date-time string returns Invalid Date in Safari/JavaScriptCore",
        fixHint:
          "Use numeric new Date(y, m - 1, d, h, min, s) or ISO-8601 'T' separator with explicit offset (do not blindly append 'Z')",
      });
    }

    // 5. Safari ClipboardItem async gesture loss (`await` before `clipboard.write` or `Promise<Response>`)
    if (
      (/new\s+ClipboardItem\s*\(/.test(line) && /Promise\s*<\s*Response\s*>/.test(line)) ||
      (/navigator\.clipboard\.write(?:Text)?\s*\(/.test(line) &&
        lines
          .slice(Math.max(0, idx - 3), idx)
          .some((prev) => /\bawait\s+(?:fetch|api|res\.|response\.)/.test(prev)))
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/clipboard-item-promise",
        confidence: "medium",
        message:
          "Safari rejects navigator.clipboard.write() after an awaited fetch drops transient user activation",
        fixHint:
          "Create ClipboardItem({ 'text/plain': fetch(...).then(r => r.blob()) }) synchronously inside the click handler",
      });
    }

    // 6. Safari CJK IME Enter submission bug (`key === "Enter"` without local `isComposing` guard)
    if (/\.key\s*===\s*["']Enter["']/.test(line)) {
      const ctxWin = localWindow(idx);
      if (!ctxWin.includes("isComposing") && !ctxWin.includes("keyCode === 229")) {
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

    // 7. Safari unmuted `<video autoplay>` silently blocked without `muted` + `playsinline`
    if (
      /<video\b/i.test(line) &&
      /\bautoPlay\b|\bautoplay\b/.test(line) &&
      (!/\bmuted\b/.test(line) || !/\bplaysInline\b|\bplaysinline\b/.test(line))
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "safari/unmuted-autoplay",
        confidence: "medium",
        message: "Safari blocks <video autoplay> unless both `muted` and `playsInline` are present",
        fixHint: "Add `muted` and `playsInline` attributes alongside `autoPlay`",
      });
    }

    // 8. Edge Windows High Contrast (`forced-colors: active`) invisible focus ring when `outline: none`
    if (
      !localWindow(idx).includes("forced-colors") &&
      (/outline\s*:\s*(?:none|0)\b/.test(line) || /\boutline-none\b/.test(line)) &&
      !line.includes("outline-transparent") &&
      !line.includes("focus-visible:outline")
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "edge/forced-colors-outline-none",
        confidence: "review",
        message:
          "outline: none removes focus indicators in Edge Forced Colors / Windows High Contrast mode (box-shadow is stripped)",
        fixHint:
          "Use `outline: 2px solid transparent` (`outline-transparent`) alongside custom focus rings so Forced Colors retains focus visibility",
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
  const glob = new Bun.Glob("**/*.{ts,tsx,js,jsx,css,vue,svelte,astro}");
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
