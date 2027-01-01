import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

export interface SuiteAuditFinding {
  file: string;
  line: number;
  rule: string;
  severity: "high" | "medium" | "info";
  message: string;
  fixHint: string;
}

export interface RouteHotspot {
  route: string;
  count: number;
  files: string[];
}

export interface SuiteAuditReport {
  specsScanned: number;
  configsScanned: number;
  totalTests: number;
  totalGotoCalls: number;
  elapsedMs: number;
  routeHotspots: RouteHotspot[];
  appRoutesDetected: string[];
  coveredRoutes: string[];
  uncoveredRoutes: string[];
  findings: SuiteAuditFinding[];
}

function stripCommentsPreserveLines(src: string): string {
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

function normalizeRoutePath(raw: string): string {
  let path = raw.trim();
  if (!path) return "/";
  try {
    if (/^https?:\/\//i.test(path)) {
      path = new URL(path).pathname;
    }
  } catch {
    // keep raw path
  }
  const qIdx = path.indexOf("?");
  if (qIdx !== -1) path = path.slice(0, qIdx);
  const hIdx = path.indexOf("#");
  if (hIdx !== -1) path = path.slice(0, hIdx);
  path = path.replace(/\$\{[^}]+\}/g, ":param");
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

function routeMatchesPattern(concreteRoute: string, appRoute: string): boolean {
  if (concreteRoute === appRoute) return true;
  const appSegs = appRoute.split("/").filter(Boolean);
  const conSegs = concreteRoute.split("/").filter(Boolean);
  for (let i = 0; i < appSegs.length; i++) {
    const seg = appSegs[i]!;
    if (seg.startsWith("[[...")) {
      return conSegs.length >= i;
    }
    if (seg.startsWith("[...")) {
      return conSegs.length > i;
    }
    if (i >= conSegs.length) return false;
    if (seg.startsWith("[") || seg.startsWith(":")) continue;
    if (seg !== conSegs[i]) return false;
  }
  return conSegs.length === appSegs.length;
}

function collectSkippedBlockLines(lines: string[]): Set<number> {
  const skipped = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/\btest(?:\.describe)?\.(?:skip|fixme)\s*\(/.test(line)) continue;
    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j++) {
      skipped.add(j);
      const l = lines[j]!;
      for (let k = 0; k < l.length; k++) {
        if (l[k] === "(") {
          depth += 1;
          started = true;
        } else if (l[k] === ")") {
          depth -= 1;
          if (started && depth <= 0) break;
        }
      }
      if (started && depth <= 0) break;
    }
  }
  return skipped;
}

function extractBracketedSegment(
  src: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
): { segment: string; endIdx: number } | null {
  if (src[openIdx] !== openChar) return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inSingle) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return { segment: src.slice(openIdx, i + 1), endIdx: i };
      }
    }
  }
  return null;
}

function extractRouteStringsFromFragment(fragment: string): string[] {
  const out: string[] = [];
  const literalRouteRe = /["'`](\/[A-Za-z0-9/_:-]*)["'`]/g;
  for (const m of fragment.matchAll(literalRouteRe)) {
    out.push(normalizeRoutePath(m[1]!));
  }
  return out;
}

function splitTopLevelArrayElements(arrayLiteral: string): string[] {
  if (!arrayLiteral.startsWith("[") || !arrayLiteral.endsWith("]")) return [];
  const inner = arrayLiteral.slice(1, -1);
  const elements: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    const next = inner[i + 1];
    if (inSingle) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    else if (ch === "[" || ch === "{" || ch === "(") depth += 1;
    else if (ch === "]" || ch === "}" || ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const part = inner.slice(start, i).trim();
      if (part) elements.push(part);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) elements.push(tail);
  return elements;
}

function extractDeclaredArrays(src: string): Map<string, string[][]> {
  const declared = new Map<string, string[][]>();
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*\[/g;
  for (const m of src.matchAll(declRe)) {
    const name = m[1]!;
    const bracketIdx = (m.index ?? 0) + m[0]!.lastIndexOf("[");
    const seg = extractBracketedSegment(src, bracketIdx, "[", "]");
    if (seg) {
      const elemRoutes = splitTopLevelArrayElements(seg.segment).map((el) =>
        extractRouteStringsFromFragment(el),
      );
      declared.set(name, elemRoutes);
    }
  }
  return declared;
}

function extractBoundIdentifiers(paramSrc: string): Set<string> {
  const trimmed = paramSrc.trim();
  const vars = new Set<string>();
  if (!trimmed) return vars;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1);
    for (const part of inner.split(",")) {
      const clean = part.split("=")[0]!.trim();
      if (!clean) continue;
      const colonIdx = clean.indexOf(":");
      const target = (colonIdx !== -1 ? clean.slice(colonIdx + 1) : clean)
        .replace(/^\.\.\./, "")
        .trim();
      const id = target.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (id) vars.add(id[1]!);
    }
    return vars;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    for (const part of inner.split(",")) {
      const clean = part
        .split("=")[0]!
        .replace(/^\.\.\./, "")
        .trim();
      const id = clean.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
      if (id) vars.add(id[1]!);
    }
    return vars;
  }
  const simple = trimmed.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
  if (simple) vars.add(simple[1]!);
  return vars;
}

function exprReferencesAnyVar(expr: string, vars: Set<string>): boolean {
  for (const v of vars) {
    const re = new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (re.test(expr)) return true;
  }
  return false;
}

function bodyBindsDynamicGotoToVars(body: string, seedVars: Set<string>): boolean {
  if (seedVars.size === 0) return false;
  const bound = new Set<string>(seedVars);

  // Propagate simple loop-local variable bindings (`const/let x = ...<bound>...`)
  const localAssignRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*([^;\n]+)/g;
  const assigns: Array<{ name: string; rhs: string }> = [];
  for (const m of body.matchAll(localAssignRe)) {
    assigns.push({ name: m[1]!, rhs: m[2]! });
  }
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const a of assigns) {
      if (!bound.has(a.name) && exprReferencesAnyVar(a.rhs, bound)) {
        bound.add(a.name);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Inspect each dynamic `.goto(firstArg, ...)` call in `body`
  const gotoCallRe = /\.goto\s*\(/g;
  for (const m of body.matchAll(gotoCallRe)) {
    const parenIdx = (m.index ?? 0) + m[0]!.length - 1;
    const callSeg = extractBracketedSegment(body, parenIdx, "(", ")");
    if (!callSeg) continue;
    const argsInner = callSeg.segment.slice(1, -1).trim();
    if (!argsInner || /^["'`]/.test(argsInner)) continue;
    // Extract first argument up to top-level comma
    const firstArg = splitTopLevelArrayElements(`[${argsInner}]`)[0] ?? argsInner;
    if (exprReferencesAnyVar(firstArg, bound)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts dynamic `.goto(...)` route candidates ONLY when statically bound to the navigation
 * expression (fixed integer subscript `ARR[0]`, or `for-of` / `.forEach()` whose iteration
 * variable flows into `.goto(arg)`). Unbound arrays and unresolvable expressions stay unknown.
 */
function extractBoundDynamicRouteCandidates(activeSrc: string): string[] {
  const out: string[] = [];
  const declared = extractDeclaredArrays(activeSrc);

  // 1. Fixed integer array subscript `.goto(ARR[0])` -> extract ONLY element 0
  const directSubscriptRe =
    /\.goto\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\[\s*(\d+)\s*\]\s*!?\s*(?:[,)])/g;
  for (const m of activeSrc.matchAll(directSubscriptRe)) {
    const elemList = declared.get(m[1]!);
    const idx = Number.parseInt(m[2]!, 10);
    if (elemList && idx >= 0 && idx < elemList.length) {
      out.push(...elemList[idx]!);
    }
  }

  // 2. for (const <param> of <ARR | [...]>) { ... .goto(<derived-from-param>) ... }
  const forOfRe =
    /\bfor\s*\(\s*(?:const|let|var)\s+(\{[^}]+\}|\[[^\]]+\]|[A-Za-z_$][A-Za-z0-9_$]*)\s+of\s+/g;
  for (const m of activeSrc.matchAll(forOfRe)) {
    const headerStart = m.index ?? 0;
    const parenIdx = activeSrc.indexOf("(", headerStart);
    const headerParen = extractBracketedSegment(activeSrc, parenIdx, "(", ")");
    if (!headerParen) continue;

    const paramVars = extractBoundIdentifiers(m[1]!);
    const iterExprStart = (m.index ?? 0) + m[0]!.length;
    const iterExpr = activeSrc.slice(iterExprStart, headerParen.endIdx).trim();

    let bodyStart = headerParen.endIdx + 1;
    while (bodyStart < activeSrc.length && /\s/.test(activeSrc[bodyStart]!)) bodyStart += 1;
    let body = "";
    if (activeSrc[bodyStart] === "{") {
      const blk = extractBracketedSegment(activeSrc, bodyStart, "{", "}");
      if (blk) body = blk.segment;
    } else {
      const semi = activeSrc.indexOf(";", bodyStart);
      const nl = activeSrc.indexOf("\n", bodyStart);
      const endPos = semi !== -1 ? semi + 1 : nl !== -1 ? nl : activeSrc.length;
      body = activeSrc.slice(bodyStart, endPos);
    }

    if (!bodyBindsDynamicGotoToVars(body, paramVars)) continue;

    if (iterExpr.startsWith("[")) {
      const lit = extractBracketedSegment(iterExpr, 0, "[", "]");
      if (lit) out.push(...extractRouteStringsFromFragment(lit.segment));
    } else {
      const identMatch = iterExpr.match(/^([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (identMatch) {
        const elemList = declared.get(identMatch[1]!);
        if (elemList) {
          for (const routes of elemList) out.push(...routes);
        }
      }
    }
  }

  // 3. <ARR>.forEach((<param>) => { ... .goto(<derived-from-param>) ... })
  const forEachRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\.forEach\s*\(/g;
  for (const m of activeSrc.matchAll(forEachRe)) {
    const arrName = m[1]!;
    const callParenIdx = (m.index ?? 0) + m[0]!.length - 1;
    const callSeg = extractBracketedSegment(activeSrc, callParenIdx, "(", ")");
    if (!callSeg) continue;
    const cbSrc = callSeg.segment.slice(1, -1).trim();
    const arrowParam = cbSrc.match(
      /^(?:async\s+)?(?:\(\s*(\{[^}]+\}|\[[^\]]+\]|[A-Za-z_$][A-Za-z0-9_$]*)[^)]*\)|([A-Za-z_$][A-Za-z0-9_$]*))\s*=>([\s\S]*)$/,
    );
    const fnParam = cbSrc.match(
      /^(?:async\s+)?function[^(]*\(\s*(\{[^}]+\}|\[[^\]]+\]|[A-Za-z_$][A-Za-z0-9_$]*)[^)]*\)\s*([\s\S]*)$/,
    );
    const rawParam = arrowParam?.[1] ?? arrowParam?.[2] ?? fnParam?.[1] ?? "";
    const cbBody = arrowParam?.[3] ?? fnParam?.[2] ?? "";
    const paramVars = extractBoundIdentifiers(rawParam);
    if (!bodyBindsDynamicGotoToVars(cbBody, paramVars)) continue;
    const elemList = declared.get(arrName);
    if (elemList) {
      for (const routes of elemList) out.push(...routes);
    }
  }

  return out;
}

function extractTestBlocks(
  lines: string[],
): Array<{ startLine: number; endLine: number; text: string; skipped: boolean }> {
  const blocks: Array<{ startLine: number; endLine: number; text: string; skipped: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/\btest(?:\.(?:only|skip|fixme))?\s*\(/.test(line)) continue;
    if (
      /\btest\.(?:describe|beforeEach|afterEach|beforeAll|afterAll|use|setTimeout|slow|step|info|extend)\b/.test(
        line,
      )
    ) {
      continue;
    }
    let depth = 0;
    let started = false;
    let end = i;
    for (let j = i; j < lines.length; j++) {
      const l = lines[j]!;
      for (let k = 0; k < l.length; k++) {
        if (l[k] === "(") {
          depth += 1;
          started = true;
        } else if (l[k] === ")") {
          depth -= 1;
          if (started && depth <= 0) {
            end = j;
            break;
          }
        }
      }
      if (started && depth <= 0) break;
      end = j;
    }
    const text = lines.slice(i, end + 1).join("\n");
    const skipped = /\btest\.(?:skip|fixme)\s*\(/.test(line);
    blocks.push({
      startLine: i + 1,
      endLine: end + 1,
      text,
      skipped,
    });
  }
  return blocks;
}

export function auditSpecSource(
  filePath: string,
  content: string,
): {
  testsCount: number;
  gotoRoutes: string[];
  findings: SuiteAuditFinding[];
} {
  const cleaned = stripCommentsPreserveLines(content);
  const lines = cleaned.split(/\r?\n/);
  const skippedLines = collectSkippedBlockLines(lines);
  const findings: SuiteAuditFinding[] = [];
  const gotoRoutes: string[] = [];
  const perFileRouteCounts = new Map<string, { count: number; firstLine: number }>();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;

    // 1. Hard sleeps
    if (/\bwaitForTimeout\s*\(/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/hard-sleep",
        severity: "high",
        message:
          "Hard sleep via page.waitForTimeout() adds deterministic idle latency and flakes under load",
        fixHint:
          "Replace with web-first retrying expect(locator) or deterministic page.clock.install() + fastForward()/runFor()",
      });
    }

    // 2. networkidle +500ms floor
    if (
      /waitUntil\s*:\s*["']networkidle["']/.test(line) ||
      /waitForLoadState\s*\(\s*["']networkidle["']/.test(line)
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/networkidle-tax",
        severity: "medium",
        message:
          "'networkidle' imposes a >= 500ms quiet window per navigation and stalls on SSE/polling",
        fixHint:
          "Await a domain-specific ARIA locator (expect(page.getByRole(...)).toBeVisible()) or page.waitForResponse()",
      });
    }

    // 3. Serial handcuff
    if (
      /\btest\.describe\.serial\s*\(/.test(line) ||
      /test\.describe\.configure\s*\(\s*\{[^}]*mode\s*:\s*["']serial["']/.test(line)
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/serial-handcuff",
        severity: "high",
        message: "Serial suite blocks worker parallelism across all contained tests",
        fixHint:
          "Isolate test data by unique tenant/run prefix or replace with fine-grained { lock: '<resource>' }",
      });
    }

    // 4. Non-retrying one-shot DOM assertions
    if (
      /\bexpect\s*\(\s*await\s+.*\.(?:isVisible|isHidden|isEnabled|isDisabled|isChecked|textContent|innerText|inputValue|count|getAttribute)\s*\(/.test(
        line,
      )
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/non-retrying-assertion",
        severity: "high",
        message:
          "One-shot `expect(await locator.<query>()).toBe(...)` bypasses auto-retrying web assertions",
        fixHint:
          "Use auto-retrying `await expect(locator).toBeVisible() / .toHaveText() / .toHaveCount() / .toHaveAttribute()`",
      });
    }

    // 5. Brittle deep CSS selectors
    if (/\.locator\s*\(\s*["'`][^"'`]*>\s*[^"'`]*>/.test(line) || /:nth-child\s*\(/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/css-brittle-locator",
        severity: "info",
        message: "Deep CSS combinator or :nth-child locator couples tests to incidental DOM layout",
        fixHint: "Prefer user-facing getByRole(), getByLabel(), or explicit getByTestId()",
      });
    }

    // 6. Track active (non-skipped) page.goto(...) route literals
    const gotoMatch = !skippedLines.has(idx)
      ? line.match(/\.goto\s*\(\s*(["'`])([^"'`]+)\1/)
      : null;
    if (gotoMatch) {
      const normalized = normalizeRoutePath(gotoMatch[2]!);
      gotoRoutes.push(normalized);
      const prev = perFileRouteCounts.get(normalized);
      if (prev) {
        prev.count += 1;
      } else {
        perFileRouteCounts.set(normalized, { count: 1, firstLine: lineNo });
      }
    }

    // 7. Cartesian loop generating tests
    if (/\b(?:for\s*\(|forEach\s*\()/.test(line)) {
      const windowSlice = lines.slice(idx, Math.min(lines.length, idx + 8)).join("\n");
      if (/\btest\s*\(/.test(windowSlice)) {
        findings.push({
          file: filePath,
          line: lineNo,
          rule: "audit/cartesian-e2e-loop",
          severity: "medium",
          message: "Loop-generated E2E tests often explode into redundant Cartesian browser runs",
          fixHint:
            "Prune browser matrix to pairwise edge cases and push pure combinatorial permutations to L1 unit or { request } API tests",
        });
      }
    }
  }

  for (const [route, info] of perFileRouteCounts.entries()) {
    if (info.count >= 3) {
      findings.push({
        file: filePath,
        line: info.firstLine,
        rule: "audit/duplicate-cold-goto",
        severity: "high",
        message: `Route '${route}' is cold-loaded ${info.count} times in ${filePath}`,
        fixHint:
          "Fold same-route read-only or sequential journey checks into cohesive test.step() blocks on a single navigation",
      });
    }
  }

  const testBlocks = extractTestBlocks(lines);
  let uiLoginBlockCount = 0;
  let firstLoginLine = 1;
  for (const blk of testBlocks) {
    const hasExpect =
      /\bexpect(?:\.soft|\.poll)?\s*\(/.test(blk.text) ||
      /\b(?:assert|verify)[A-Z_]/.test(blk.text);
    if (!hasExpect) {
      findings.push({
        file: filePath,
        line: blk.startLine,
        rule: "audit/zero-assertion-test",
        severity: "medium",
        message: "Test block has no visible expect() assertions and risks false-green coverage",
        fixHint:
          "Add mutation-sensitive ARIA/HTTP assertions and consider enabling `use: { strictReadiness: true }`",
      });
    }
    const looksLikeUiLogin =
      /\/(?:login|signin|sign-in)\b/i.test(blk.text) &&
      (/password/i.test(blk.text) || /sign\s*in|log\s*in/i.test(blk.text));
    if (looksLikeUiLogin) {
      if (uiLoginBlockCount === 0) firstLoginLine = blk.startLine;
      uiLoginBlockCount += 1;
    }
  }
  if (uiLoginBlockCount >= 2) {
    findings.push({
      file: filePath,
      line: firstLoginLine,
      rule: "audit/repeated-ui-login",
      severity: "high",
      message: `${uiLoginBlockCount} tests repeat full UI login flows in ${filePath}`,
      fixHint:
        "Keep 1 dedicated login UI test and seed auth cookies/tokens via `{ request }` or a worker fixture for all remaining tests",
    });
  }

  return {
    testsCount: testBlocks.length,
    gotoRoutes,
    findings,
  };
}

export function auditConfigSource(filePath: string, content: string): SuiteAuditFinding[] {
  const cleaned = stripCommentsPreserveLines(content);
  const lines = cleaned.split(/\r?\n/);
  const findings: SuiteAuditFinding[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;

    if (/\bworkers\s*:\s*1\b/.test(line)) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/serial-handcuff",
        severity: "high",
        message: "Config hardcodes `workers: 1`, forfeiting multi-context parallelism",
        fixHint:
          'Switch to `workers: "adaptive"` (or omit) with `fullyParallel: true` and use `{ lock }` only on shared-state tests',
      });
    }

    if (
      /command\s*:\s*["'`][^"'`]*(?:\bnext\s+dev\b|\bvite(?:\s+dev|\s*$)|\bnuxt\s+dev\b|\bastro\s+dev\b|\bwebpack\s+serve\b|\bremix\s+dev\b|\bturbopack\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?dev\b)/i.test(
        line,
      )
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/dev-server-tax",
        severity: "high",
        message:
          "webServer boots a dev server (on-demand compilation + HMR overhead dominate E2E wall time)",
        fixHint:
          'Build once and wire `webServer: { staticDir: "dist", port }` for SPAs or a prebuilt server (`node .next/standalone/server.js`)',
      });
    }

    if (
      /browserName\s*:\s*["'](?:webkit|firefox)["']/.test(line) ||
      /devices\[\s*["'](?:Desktop Safari|Desktop Firefox|iPhone|iPad)[^"']*["']\s*\]/.test(line)
    ) {
      findings.push({
        file: filePath,
        line: lineNo,
        rule: "audit/non-chromium-project",
        severity: "medium",
        message:
          "Non-Chromium project adds multi-engine runtime cost (Playweft targets Chromium at runtime)",
        fixHint:
          "Remove non-Chromium runtime projects and run `playweft check-compat` to catch Safari/Edge hazards statically in <50ms",
      });
    }
  }

  return findings;
}

function discoverAppRoutes(root: string): string[] {
  const routes = new Set<string>();
  const skipDir = (rel: string) =>
    rel.includes("node_modules/") ||
    rel.includes(".next/") ||
    rel.includes("dist/") ||
    rel.includes("target/") ||
    rel.includes("coverage/") ||
    rel.includes(".git/");

  // Next.js App Router: app/**/page.{tsx,ts,jsx,js} or src/app/**/page.*
  for (const rel of new Bun.Glob("**/page.{tsx,ts,jsx,js}").scanSync({ cwd: root })) {
    if (skipDir(rel)) continue;
    const match = rel.match(/(?:^|\/)(?:src\/)?app\/(.*?)page\.[^.]+$/);
    if (!match) continue;
    const rawSegs = match[1]!
      .split("/")
      .filter((s) => s.length > 0 && !(s.startsWith("(") && s.endsWith(")")));
    routes.add(`/${rawSegs.join("/")}`);
  }

  // SvelteKit: src/routes/**/+page.svelte
  for (const rel of new Bun.Glob("**/+page.svelte").scanSync({ cwd: root })) {
    if (skipDir(rel)) continue;
    const match = rel.match(/(?:^|\/)src\/routes\/(.*?)\+page\.svelte$/);
    if (!match) continue;
    const rawSegs = match[1]!
      .split("/")
      .filter((s) => s.length > 0 && !(s.startsWith("(") && s.endsWith(")")));
    routes.add(`/${rawSegs.join("/")}`);
  }

  // Astro / Nuxt / Next Pages Router: pages/**/*.{astro,vue,tsx,jsx}
  for (const rel of new Bun.Glob("**/*.{astro,vue,tsx,jsx}").scanSync({ cwd: root })) {
    if (skipDir(rel)) continue;
    const match = rel.match(/(?:^|\/)(?:src\/)?pages\/(.+)\.[^.]+$/);
    if (!match) continue;
    const segPath = match[1]!;
    if (segPath.startsWith("api/") || segPath.startsWith("_")) continue;
    const cleaned = segPath.replace(/(?:^|\/)index$/, "");
    routes.add(cleaned ? `/${cleaned}` : "/");
  }

  return [...routes].sort();
}

export function auditTestSuiteDirectory(targetDir: string): SuiteAuditReport {
  const started = performance.now();
  const root = resolve(targetDir);
  const findings: SuiteAuditFinding[] = [];
  const globalRouteCounts = new Map<string, { count: number; files: Set<string> }>();
  const allVisitedRoutes = new Set<string>();
  let specsScanned = 0;
  let configsScanned = 0;
  let totalTests = 0;
  let totalGotoCalls = 0;

  const shouldSkip = (rel: string) =>
    rel.includes("node_modules/") ||
    rel.includes(".next/") ||
    rel.includes("dist/") ||
    rel.includes("target/") ||
    rel.includes("coverage/") ||
    rel.includes(".git/");

  // 1. Scan Playwright / Playweft config files (matching runner discovery)
  for (const rel of new Bun.Glob("**/{playwright,playweft}.config.{ts,mts,js,mjs,cjs}").scanSync({
    cwd: root,
  })) {
    if (shouldSkip(rel)) continue;
    const full = resolve(root, rel);
    if (!existsSync(full)) continue;
    configsScanned += 1;
    const text = readFileSync(full, "utf8");
    findings.push(...auditConfigSource(relative(root, full) || rel, text));
  }

  // 2. Scan E2E spec/test files (matching runner *.spec.* / *.test.* discovery)
  const dynamicSpecTexts: string[] = [];
  for (const rel of new Bun.Glob("**/*.{spec,test}.{ts,tsx,js,jsx,mjs,mts}").scanSync({
    cwd: root,
  })) {
    if (shouldSkip(rel)) continue;
    const full = resolve(root, rel);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, "utf8");
    const hasFixtureDestructure =
      /\(\s*\{[^}]*\b(?:page|context|request)\b[^}]*\}(?:\s*:\s*[^,)]+)?\s*(?:,\s*[^)]*)?\)/.test(
        text,
      );
    const isUnitRunnerOnly =
      /\bfrom\s+["'](?:vitest|bun:test|@jest\/globals)["']/.test(text) &&
      !/\bpage\./.test(text) &&
      !hasFixtureDestructure;
    if (isUnitRunnerOnly) continue;
    const looksLikeBrowserSpec =
      /@playwright\/test|@nocoo\/playweft|playweft/.test(text) ||
      /\bpage\.(?:goto|locator|getByRole|getByText|getByLabel|getByTestId|route|setContent)\s*\(/.test(
        text,
      ) ||
      (/\btest\s*\(/.test(text) && hasFixtureDestructure);
    if (!looksLikeBrowserSpec) continue;
    specsScanned += 1;
    const res = auditSpecSource(relative(root, full) || rel, text);
    totalTests += res.testsCount;
    totalGotoCalls += res.gotoRoutes.length;
    findings.push(...res.findings);
    for (const r of res.gotoRoutes) {
      allVisitedRoutes.add(r);
      const entry = globalRouteCounts.get(r) ?? { count: 0, files: new Set<string>() };
      entry.count += 1;
      entry.files.add(rel);
      globalRouteCounts.set(r, entry);
    }
    const cleanedText = stripCommentsPreserveLines(text);
    const cleanedLines = cleanedText.split(/\r?\n/);
    const skippedLines = collectSkippedBlockLines(cleanedLines);
    const activeLines = cleanedLines.filter((_, i) => !skippedLines.has(i));
    const activeText = activeLines.join("\n");
    if (/\.goto\s*\(\s*[A-Za-z_$]/.test(activeText)) {
      dynamicSpecTexts.push(activeText);
    }
  }

  const routeHotspots: RouteHotspot[] = [...globalRouteCounts.entries()]
    .map(([route, v]) => ({ route, count: v.count, files: [...v.files].sort() }))
    .sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));

  const appRoutesDetected = discoverAppRoutes(root);
  if (dynamicSpecTexts.length > 0 && appRoutesDetected.length > 0) {
    for (const srcText of dynamicSpecTexts) {
      for (const candidate of extractBoundDynamicRouteCandidates(srcText)) {
        if (appRoutesDetected.some((appRoute) => routeMatchesPattern(candidate, appRoute))) {
          allVisitedRoutes.add(candidate);
        }
      }
    }
  }
  const visitedList = [...allVisitedRoutes];
  const coveredRoutes: string[] = [];
  const uncoveredRoutes: string[] = [];
  for (const appRoute of appRoutesDetected) {
    if (visitedList.some((v) => routeMatchesPattern(v, appRoute))) {
      coveredRoutes.push(appRoute);
    } else {
      uncoveredRoutes.push(appRoute);
    }
  }

  return {
    specsScanned,
    configsScanned,
    totalTests,
    totalGotoCalls,
    elapsedMs: performance.now() - started,
    routeHotspots,
    appRoutesDetected,
    coveredRoutes,
    uncoveredRoutes,
    findings,
  };
}
