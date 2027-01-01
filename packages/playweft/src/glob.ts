import type { UrlMatcher } from "./types";

/**
 * Compiles a Playwright URL glob pattern into an equivalent `RegExp`.
 *
 * Playwright glob rules:
 * - `**` matches any characters including `/` and `?`.
 * - `*` matches any characters except `/`.
 * - `?` is treated as a literal query-string `?` (NOT single-char wildcard!) in Playwright URL globs!
 * - `{a,b}` matches alternation `a` or `b`.
 */
export function globToRegExp(glob: string, baseURL?: string): RegExp {
  let pattern = glob;
  if (baseURL && pattern.startsWith("/") && !pattern.startsWith("//")) {
    pattern = new URL(pattern, baseURL).toString();
  }

  let regex = "^";
  let i = 0;
  let inGroup = false;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      regex += "\\^$.|+()[]?*{}".includes(next) ? `\\${next}` : next;
      i += 2;
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") {
          i += 1;
        }
        // `**/` matches zero or more path segments including empty prefix
        if (pattern[i + 1] === "/") {
          regex += "(?:.*/)?";
          i += 2;
          continue;
        }
        regex += ".*";
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "{") {
      inGroup = true;
      regex += "(?:";
    } else if (ch === "}" && inGroup) {
      inGroup = false;
      regex += ")";
    } else if (ch === "," && inGroup) {
      regex += "|";
    } else if ("\\^$.|+()[]?".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesUrl(urlStr: string, matcher: UrlMatcher, baseURL?: string): boolean {
  if (typeof matcher === "string") {
    return globToRegExp(matcher, baseURL).test(urlStr);
  }
  if (matcher instanceof RegExp) {
    return matcher.test(urlStr);
  }
  try {
    return Boolean(matcher(new URL(urlStr)));
  } catch {
    return false;
  }
}

export function resolveWithBaseUrl(urlOrPath: string, baseURL?: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(urlOrPath)) {
    return urlOrPath;
  }
  if (!baseURL) {
    return urlOrPath;
  }
  const normalizedBase = baseURL.endsWith("/") ? baseURL : `${baseURL}/`;
  if (urlOrPath.startsWith("/")) {
    const parsedBase = new URL(normalizedBase);
    return `${parsedBase.origin}${urlOrPath}`;
  }
  return new URL(urlOrPath, normalizedBase).toString();
}
