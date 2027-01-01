import { PSL_DEFLATE_B64 } from "./psl-data";

/**
 * Zero-dependency complete Mozilla Public Suffix List (ICANN + Private, 11,397 rules)
 * & CHIPS registrable-domain resolver.
 *
 * Lazily inflates the embedded deflate payload via native `Bun.inflateSync` on first lookup
 * (`0 ms` / `0 B` startup cost when unused; `< 1 ms` once) and implements exact Mozilla PSL
 * precedence (exception `!rule` > longest matching exact/wildcard `*.parent` rule > default TLD).
 */

interface PslTables {
  exact: Set<string>;
  wildcards: Set<string>;
  exceptions: Set<string>;
}

let cachedTables: PslTables | null = null;

function getPslTables(): PslTables {
  if (cachedTables) return cachedTables;
  const inflated = Buffer.from(Bun.inflateSync(Buffer.from(PSL_DEFLATE_B64, "base64"))).toString(
    "utf8",
  );
  const [exactLine = "", wildcardLine = "", exceptionLine = ""] = inflated.split("\n");
  cachedTables = {
    exact: new Set(exactLine ? exactLine.split(" ") : []),
    wildcards: new Set(wildcardLine ? wildcardLine.split(" ") : []),
    exceptions: new Set(exceptionLine ? exceptionLine.split(" ") : []),
  };
  return cachedTables;
}

export function isIpLiteralHost(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) return true;
  if (host.includes(":")) return true;
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
}

export function canonicalizeHost(rawHost: string): string | null {
  const trimmed = rawHost.trim().replace(/^\.+|\.+$/g, "");
  if (!trimmed) return null;
  if (isIpLiteralHost(trimmed)) return trimmed.toLowerCase();
  try {
    const u = new URL(`http://${trimmed}`);
    return u.hostname.replace(/\.+$/, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Resolves the effective public suffix label count of an already canonicalized dot-separated hostname.
 */
function resolvePublicSuffixLabelCount(labels: string[]): number {
  const n = labels.length;
  if (n <= 1) return n;
  const { exact, wildcards, exceptions } = getPslTables();

  for (let take = n; take >= 2; take--) {
    const tail = labels.slice(n - take).join(".");
    if (exceptions.has(tail)) {
      return take - 1;
    }
    const parentTail = labels.slice(n - take + 1).join(".");
    if (wildcards.has(parentTail)) {
      return take;
    }
    if (exact.has(tail)) {
      return take;
    }
  }
  return 1;
}

export function isPublicSuffixHost(domain: string): boolean {
  const canon = canonicalizeHost(domain);
  if (!canon) return true;
  if (isIpLiteralHost(canon)) return false;
  if (!canon.includes(".")) return true;
  const labels = canon.split(".");
  if (labels.some((l) => l.length === 0)) return true;
  const suffixLen = resolvePublicSuffixLabelCount(labels);
  return labels.length <= suffixLen;
}

export function resolveRegistrableDomain(host: string): string | null {
  const canon = canonicalizeHost(host);
  if (!canon) return null;
  if (isIpLiteralHost(canon) || canon === "localhost") return canon;
  if (!canon.includes(".")) return null;
  const labels = canon.split(".");
  if (labels.some((l) => l.length === 0)) return null;
  const suffixLen = resolvePublicSuffixLabelCount(labels);
  if (labels.length <= suffixLen) return null;
  return labels.slice(labels.length - (suffixLen + 1)).join(".");
}
