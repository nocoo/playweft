import type { PortClient } from "./ffi-client";
import { matchesUrl, resolveWithBaseUrl } from "./glob";
import { Opcode } from "./protocol";
import type { UrlMatcher } from "./types";

export interface HeaderEntry {
  name: string;
  value: string;
}

export interface CookiePartitionKey {
  topLevelSite: string;
  hasCrossSiteAncestor: boolean;
}

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  partitionKey?: CookiePartitionKey;
  expiresAtMs: number | null;
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "me.uk",
  "net.uk",
  "ltd.uk",
  "plc.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "asn.au",
  "id.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "go.jp",
  "ed.jp",
  "lg.jp",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "com.hk",
  "org.hk",
  "edu.hk",
  "gov.hk",
  "net.hk",
  "com.tw",
  "org.tw",
  "gov.tw",
  "edu.tw",
  "net.tw",
  "com.sg",
  "org.sg",
  "gov.sg",
  "edu.sg",
  "net.sg",
  "co.nz",
  "org.nz",
  "govt.nz",
  "ac.nz",
  "net.nz",
  "co.kr",
  "or.kr",
  "go.kr",
  "ac.kr",
  "ne.kr",
  "co.in",
  "net.in",
  "org.in",
  "gov.in",
  "ac.in",
  "com.br",
  "org.br",
  "gov.br",
  "net.br",
  "edu.br",
  "co.za",
  "org.za",
  "gov.za",
  "net.za",
  "ac.za",
  "com.mx",
  "org.mx",
  "gob.mx",
  "edu.mx",
  "net.mx",
  "com.tr",
  "org.tr",
  "gov.tr",
  "edu.tr",
  "co.il",
  "org.il",
  "gov.il",
  "ac.il",
  "eu.org",
  // Private/shared hosting public suffixes (`R2-P0-03`)
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "fly.dev",
  "onrender.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
  "s3.amazonaws.com",
]);

const WILDCARD_PUBLIC_SUFFIX_ROOTS = new Set(["ck", "fk", "jm", "kh", "mm", "np", "pg", "ye"]);

/**
 * Checks whether `domain` is an ICANN or shared-hosting public suffix (`R2-P0-03`).
 */
export function isPublicSuffix(domain: string): boolean {
  const d = domain.replace(/^\.+|\.+$/g, "").toLowerCase();
  if (!d) return true;
  if (isIpLiteral(d)) return false;
  const labels = d.split(".");
  if (labels.length <= 1) {
    // Every single-label TLD (`com`, `org`, `localhost`, `test`, `uk`, etc.) is a public suffix
    return true;
  }
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(d)) {
    return true;
  }
  if (labels.length === 2 && WILDCARD_PUBLIC_SUFFIX_ROOTS.has(labels[1]!)) {
    return true;
  }
  return false;
}

/**
 * Computes the canonical CHIPS top-level partition site (`scheme://registrable-domain` or `scheme://ip`) (`R2-P0-03`).
 */
export function registrableSiteOrigin(url: URL): string {
  const proto = url.protocol.toLowerCase();
  const host = url.hostname.replace(/\.+$/, "").toLowerCase();
  if (!host || isIpLiteral(host)) {
    return `${proto}//${host}`;
  }
  const labels = host.split(".");
  if (labels.length <= 2) {
    return `${proto}//${host}`;
  }
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  const lastThree =
    labels.length >= 3
      ? `${labels[labels.length - 3]}.${labels[labels.length - 2]}.${labels[labels.length - 1]}`
      : "";
  if (lastThree && isPublicSuffix(lastThree) && labels.length >= 4) {
    return `${proto}//${labels.slice(-4).join(".")}`;
  }
  if (isPublicSuffix(lastTwo)) {
    return `${proto}//${labels.slice(-3).join(".")}`;
  }
  return `${proto}//${lastTwo}`;
}

export function defaultCookiePath(urlPathname: string): string {
  if (!urlPathname || !urlPathname.startsWith("/")) {
    return "/";
  }
  const lastSlash = urlPathname.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return urlPathname.slice(0, lastSlash);
}

export function domainMatchesCookie(
  host: string,
  cookieDomain: string,
  hostOnly: boolean,
): boolean {
  const h = host.toLowerCase();
  const d = cookieDomain.toLowerCase();
  if (hostOnly) {
    return h === d;
  }
  // Never allow a domain cookie scoped to a public suffix to match across subdomains (`R2-P0-03`)!
  if (isPublicSuffix(d)) {
    return false;
  }
  if (h === d) {
    return true;
  }
  if (isIpLiteral(h)) {
    return false;
  }
  return h.endsWith(`.${d}`);
}

export function pathMatchesCookie(reqPath: string, cookiePath: string): boolean {
  const p = reqPath || "/";
  if (p === cookiePath) {
    return true;
  }
  if (p.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/") || p[cookiePath.length] === "/") {
      return true;
    }
  }
  return false;
}

export function cookieMatchesUrl(
  cookie: Pick<
    StoredCookie,
    "domain" | "hostOnly" | "path" | "secure" | "expiresAtMs" | "partitionKey"
  >,
  url: URL,
  nowMs = Date.now(),
  topLevelSite = registrableSiteOrigin(url),
  hasCrossSiteAncestor = false,
): boolean {
  if (cookie.expiresAtMs !== null && nowMs >= cookie.expiresAtMs) {
    return false;
  }
  if (cookie.secure && url.protocol !== "https:") {
    return false;
  }
  if (cookie.partitionKey) {
    if (
      cookie.partitionKey.topLevelSite.toLowerCase() !== topLevelSite.toLowerCase() ||
      Boolean(cookie.partitionKey.hasCrossSiteAncestor) !== hasCrossSiteAncestor
    ) {
      return false;
    }
  }
  if (!domainMatchesCookie(url.hostname, cookie.domain, cookie.hostOnly)) {
    return false;
  }
  return pathMatchesCookie(url.pathname, cookie.path);
}

/**
 * Parses an RFC 6265 `Set-Cookie` header relative to `requestUrl` (`P0-03`).
 * Returns `null` if malformed or rejected by cross-domain / Secure rules.
 */
export function parseSetCookieHeader(
  rawHeader: string,
  requestUrl: URL,
  nowMs = Date.now(),
  topLevelUrl: URL = requestUrl,
): { cookie: StoredCookie; deleteExisting: boolean } | null {
  const parts = rawHeader.split(";");
  const first = parts[0]?.trim() ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) {
    return null;
  }

  const reqHost = requestUrl.hostname.toLowerCase();
  let domain = reqHost;
  let hostOnly = true;
  let path = defaultCookiePath(requestUrl.pathname);
  let secure = false;
  let httpOnly = false;
  let partitioned = false;
  let sameSite: "Strict" | "Lax" | "None" | undefined;
  let maxAgeSec: number | undefined;
  let expiresAtMs: number | null = null;

  for (let i = 1; i < parts.length; i++) {
    const attrRaw = parts[i]?.trim();
    if (!attrRaw) continue;
    const attrEq = attrRaw.indexOf("=");
    const attrName = (attrEq === -1 ? attrRaw : attrRaw.slice(0, attrEq)).trim().toLowerCase();
    const attrVal = attrEq === -1 ? "" : attrRaw.slice(attrEq + 1).trim();

    switch (attrName) {
      case "domain": {
        const cleaned = attrVal.replace(/^\.+/, "").toLowerCase();
        if (!cleaned) break;
        // RFC 6265 §5.3 step 5: public-suffix `Domain` is ignored only if identical to `reqHost` (staying hostOnly!),
        // and rejected completely otherwise (`R2-P0-03`)!
        if (isPublicSuffix(cleaned)) {
          if (cleaned === reqHost) {
            domain = reqHost;
            hostOnly = true;
            break;
          }
          return null;
        }
        if (!domainMatchesCookie(reqHost, cleaned, false)) {
          // Reject cross-domain Set-Cookie attempts (`P0-03`)!
          return null;
        }
        domain = cleaned;
        hostOnly = false;
        break;
      }
      case "path": {
        if (attrVal.startsWith("/")) {
          path = attrVal;
        }
        break;
      }
      case "secure":
        secure = true;
        break;
      case "httponly":
        httpOnly = true;
        break;
      case "partitioned":
        partitioned = true;
        break;
      case "samesite": {
        const lower = attrVal.toLowerCase();
        if (lower === "strict") sameSite = "Strict";
        else if (lower === "lax") sameSite = "Lax";
        else if (lower === "none") sameSite = "None";
        break;
      }
      case "max-age": {
        if (/^-?\d+$/.test(attrVal)) {
          maxAgeSec = Number.parseInt(attrVal, 10);
        }
        break;
      }
      case "expires": {
        const parsed = Date.parse(attrVal);
        if (!Number.isNaN(parsed)) {
          expiresAtMs = parsed;
        }
        break;
      }
    }
  }

  // RFC 6265-bis & CHIPS: `Secure` and `Partitioned` cookies require `https:`
  if ((secure || partitioned) && requestUrl.protocol !== "https:") {
    return null;
  }
  if (partitioned && !secure) {
    return null;
  }
  const topSite = registrableSiteOrigin(topLevelUrl);
  const reqSite = registrableSiteOrigin(requestUrl);
  const partitionKey: CookiePartitionKey | undefined = partitioned
    ? {
        topLevelSite: topSite,
        hasCrossSiteAncestor: topSite.toLowerCase() !== reqSite.toLowerCase(),
      }
    : undefined;

  let deleteExisting = false;
  if (maxAgeSec !== undefined) {
    if (maxAgeSec <= 0) {
      expiresAtMs = 0;
      deleteExisting = true;
    } else {
      expiresAtMs = nowMs + maxAgeSec * 1000;
    }
  } else if (expiresAtMs !== null && expiresAtMs <= nowMs) {
    deleteExisting = true;
  }

  return {
    cookie: {
      name,
      value,
      domain,
      hostOnly,
      path,
      secure,
      httpOnly,
      sameSite,
      partitionKey,
      expiresAtMs,
    },
    deleteExisting,
  };
}

export class CookieJar {
  private readonly store = new Map<string, StoredCookie>();

  private static keyOf(
    c: Pick<StoredCookie, "name" | "domain" | "hostOnly" | "path" | "partitionKey">,
  ): string {
    const pk = c.partitionKey
      ? `${c.partitionKey.topLevelSite}|${c.partitionKey.hasCrossSiteAncestor ? "1" : "0"}`
      : "";
    return `${c.name}\u0000${c.domain}\u0000${c.hostOnly ? "1" : "0"}\u0000${c.path}\u0000${pk}`;
  }

  applySetCookies(
    requestUrl: URL,
    setCookies: string[],
    nowMs = Date.now(),
    topLevelUrl: URL = requestUrl,
  ): void {
    for (const raw of setCookies) {
      const parsed = parseSetCookieHeader(raw, requestUrl, nowMs, topLevelUrl);
      if (!parsed) continue;
      const key = CookieJar.keyOf(parsed.cookie);
      if (parsed.deleteExisting) {
        this.store.delete(key);
        // Also delete matching (name, domain, path) regardless of hostOnly flag if Max-Age<=0
        for (const [k, existing] of this.store) {
          if (
            existing.name === parsed.cookie.name &&
            existing.domain === parsed.cookie.domain &&
            existing.path === parsed.cookie.path
          ) {
            this.store.delete(k);
          }
        }
      } else {
        this.store.set(key, parsed.cookie);
      }
    }
  }

  getCookieHeader(url: URL, nowMs = Date.now(), topLevelUrl: URL = url): string {
    if (this.store.size === 0) return "";
    const topSite = registrableSiteOrigin(topLevelUrl);
    const reqSite = registrableSiteOrigin(url);
    const hasCrossSiteAncestor = topSite.toLowerCase() !== reqSite.toLowerCase();
    const matched: StoredCookie[] = [];
    for (const [key, c] of this.store) {
      if (c.expiresAtMs !== null && nowMs >= c.expiresAtMs) {
        this.store.delete(key);
        continue;
      }
      if (cookieMatchesUrl(c, url, nowMs, topSite, hasCrossSiteAncestor)) {
        matched.push(c);
      }
    }
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  allCookies(nowMs = Date.now()): StoredCookie[] {
    const out: StoredCookie[] = [];
    for (const [key, c] of this.store) {
      if (c.expiresAtMs !== null && nowMs >= c.expiresAtMs) {
        this.store.delete(key);
        continue;
      }
      out.push({ ...c });
    }
    return out;
  }

  clear(): void {
    this.store.clear();
  }
}

export class Request {
  readonly networkId: string;
  private readonly urlValue: string;
  private readonly methodValue: string;
  private readonly headersMap: Record<string, string>;
  private readonly postDataValue: string | null;
  private readonly resourceTypeValue: string;
  private failureValue: { errorText: string } | null = null;
  private prevRedirect: Request | null = null;
  private nextRedirect: Request | null = null;

  constructor(init: {
    networkId: string;
    url: string;
    method: string;
    headers?: Record<string, string>;
    postData?: string | null;
    resourceType?: string;
    redirectedFrom?: Request | null;
  }) {
    this.networkId = init.networkId;
    this.urlValue = init.url;
    this.methodValue = init.method;
    this.headersMap = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      this.headersMap[k.toLowerCase()] = String(v);
    }
    this.postDataValue = init.postData ?? null;
    this.resourceTypeValue = (init.resourceType ?? "other").toLowerCase();
    if (init.redirectedFrom) {
      this._linkRedirectFrom(init.redirectedFrom);
    }
  }

  url(): string {
    return this.urlValue;
  }

  method(): string {
    return this.methodValue;
  }

  headers(): Record<string, string> {
    return { ...this.headersMap };
  }

  postData(): string | null {
    return this.postDataValue;
  }

  postDataJSON(): unknown {
    if (!this.postDataValue) {
      return null;
    }
    return JSON.parse(this.postDataValue);
  }

  resourceType(): string {
    return this.resourceTypeValue;
  }

  redirectedFrom(): Request | null {
    return this.prevRedirect;
  }

  redirectedTo(): Request | null {
    return this.nextRedirect;
  }

  failure(): { errorText: string } | null {
    return this.failureValue;
  }

  /** @internal */
  _linkRedirectFrom(prev: Request): void {
    this.prevRedirect = prev;
    prev.nextRedirect = this;
  }

  /** @internal */
  _setFailure(errorText: string): void {
    this.failureValue = { errorText };
  }
}

export class Response {
  readonly networkId: string | null;
  private readonly urlValue: string;
  private readonly statusValue: number;
  private readonly headersMap: Record<string, string>;
  private readonly reqObj: Request;
  private readonly bodyFetcher: (() => Promise<Uint8Array>) | null;
  private cachedBody: Uint8Array | null = null;

  constructor(init: {
    networkId: string | null;
    url: string;
    status: number;
    headers?: Record<string, string>;
    request: Request;
    bodyFetcher?: () => Promise<Uint8Array>;
  }) {
    this.networkId = init.networkId;
    this.urlValue = init.url;
    this.statusValue = init.status;
    this.headersMap = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      this.headersMap[k.toLowerCase()] = String(v);
    }
    this.reqObj = init.request;
    this.bodyFetcher = init.bodyFetcher ?? null;
  }

  url(): string {
    return this.urlValue;
  }

  status(): number {
    return this.statusValue;
  }

  ok(): boolean {
    return this.statusValue === 0 || (this.statusValue >= 200 && this.statusValue <= 299);
  }

  headers(): Record<string, string> {
    return { ...this.headersMap };
  }

  headersArray(): HeaderEntry[] {
    return Object.entries(this.headersMap).map(([name, value]) => ({ name, value }));
  }

  request(): Request {
    return this.reqObj;
  }

  async body(): Promise<Buffer> {
    if (!this.cachedBody) {
      this.cachedBody = this.bodyFetcher ? await this.bodyFetcher() : new Uint8Array(0);
    }
    return Buffer.from(this.cachedBody);
  }

  async text(): Promise<string> {
    const buf = await this.body();
    return buf.toString("utf8");
  }

  async json(): Promise<any> {
    const txt = await this.text();
    return JSON.parse(txt);
  }
}

export interface RouteFulfillOptions {
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | Uint8Array | Buffer;
  json?: unknown;
}

export interface RouteContinueOptions {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  postData?: string | Uint8Array;
}

export type RouteHandler = (route: Route, request: Request) => unknown | Promise<unknown>;

export interface RegisteredRoute {
  matcher: UrlMatcher;
  handler: RouteHandler;
  remainingTimes: number | null;
}

export class Route {
  private readonly port: PortClient;
  private readonly slotId: number;
  private readonly slotGen: number;
  private readonly pauseId: number;
  private readonly reqObj: Request;
  private state: "pending" | "in_flight" | "settled" = "pending";
  private fellBack = false;
  private fallbackOverrides: RouteContinueOptions = {};

  constructor(port: PortClient, slotId: number, slotGen: number, pauseId: number, reqObj: Request) {
    this.port = port;
    this.slotId = slotId;
    this.slotGen = slotGen;
    this.pauseId = pauseId;
    this.reqObj = reqObj;
  }

  request(): Request {
    return this.reqObj;
  }

  /** @internal */
  _isSettled(): boolean {
    return this.state === "settled";
  }

  /** @internal */
  _consumeFallback(): boolean {
    if (this.fellBack) {
      this.fellBack = false;
      return true;
    }
    return false;
  }

  async fallback(overrides: RouteContinueOptions = {}): Promise<void> {
    if (this.state !== "pending") {
      return;
    }
    this.fellBack = true;
    this.fallbackOverrides = { ...this.fallbackOverrides, ...overrides };
  }

  async fulfill(options: RouteFulfillOptions = {}): Promise<void> {
    if (this.state !== "pending") {
      return;
    }
    // Serialize payload BEFORE claiming `in_flight` so serialization errors leave route unsettled (`P1-10`)!
    const status = options.status ?? 200;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      headers[k.toLowerCase()] = String(v);
    }
    let bodyBytes: Uint8Array;
    if (options.json !== undefined) {
      if (!headers["content-type"]) {
        headers["content-type"] = options.contentType ?? "application/json";
      }
      bodyBytes = Buffer.from(JSON.stringify(options.json), "utf8");
    } else if (typeof options.body === "string") {
      if (options.contentType) {
        headers["content-type"] = options.contentType;
      }
      bodyBytes = Buffer.from(options.body, "utf8");
    } else if (options.body instanceof Uint8Array) {
      if (options.contentType) {
        headers["content-type"] = options.contentType;
      }
      bodyBytes = options.body;
    } else {
      if (options.contentType) {
        headers["content-type"] = options.contentType;
      }
      bodyBytes = new Uint8Array(0);
    }
    const bodyB64 = Buffer.from(bodyBytes).toString("base64");

    this.state = "in_flight";
    try {
      await this.port.requestJson({
        opcode: Opcode.OpRouteDecision,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        body: {
          pauseId: this.pauseId,
          decision: {
            action: "fulfill",
            status,
            headers,
            body_b64: bodyB64,
          },
        },
      });
      this.state = "settled";
    } catch (err) {
      this.state = "pending";
      throw err;
    }
  }

  async continue(overrides: RouteContinueOptions = {}): Promise<void> {
    if (this.state !== "pending") {
      return;
    }
    const merged = { ...this.fallbackOverrides, ...overrides };
    const postDataB64 =
      merged.postData !== undefined
        ? Buffer.from(
            typeof merged.postData === "string"
              ? Buffer.from(merged.postData, "utf8")
              : merged.postData,
          ).toString("base64")
        : null;

    this.state = "in_flight";
    try {
      await this.port.requestJson({
        opcode: Opcode.OpRouteDecision,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        body: {
          pauseId: this.pauseId,
          decision: {
            action: "continue",
            url: merged.url ?? null,
            method: merged.method ?? null,
            headers: merged.headers ?? null,
            post_data_b64: postDataB64,
          },
        },
      });
      this.state = "settled";
    } catch (err) {
      this.state = "pending";
      throw err;
    }
  }

  async abort(errorCode = "failed"): Promise<void> {
    if (this.state !== "pending") {
      return;
    }
    const cdpReasonMap: Record<string, string> = {
      aborted: "Aborted",
      accessdenied: "AccessDenied",
      addressunreachable: "AddressUnreachable",
      blockedbyclient: "BlockedByClient",
      connectionaborted: "ConnectionAborted",
      connectionclosed: "ConnectionClosed",
      connectionfailed: "ConnectionFailed",
      connectionrefused: "ConnectionRefused",
      connectionreset: "ConnectionReset",
      internetdisconnected: "InternetDisconnected",
      namenotresolved: "NameNotResolved",
      timedout: "TimedOut",
      failed: "Failed",
    };

    this.state = "in_flight";
    try {
      await this.port.requestJson({
        opcode: Opcode.OpRouteDecision,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        body: {
          pauseId: this.pauseId,
          decision: {
            action: "abort",
            error_reason: cdpReasonMap[errorCode.toLowerCase()] ?? "Failed",
          },
        },
      });
      this.state = "settled";
    } catch (err) {
      this.state = "pending";
      throw err;
    }
  }

  async fetch(overrides: RouteContinueOptions = {}): Promise<APIResponse> {
    const targetUrl = overrides.url ?? this.reqObj.url();
    const method = overrides.method ?? this.reqObj.method();
    const headers = { ...this.reqObj.headers(), ...(overrides.headers ?? {}) };
    const body = overrides.postData ?? this.reqObj.postData() ?? undefined;
    const resp = await fetch(targetUrl, {
      method,
      headers,
      body: body as BodyInit | undefined,
    });
    const raw = new Uint8Array(await resp.arrayBuffer());
    const outHeaders: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      outHeaders[k.toLowerCase()] = v;
    });
    return new APIResponse(resp.url || targetUrl, resp.status, outHeaders, raw);
  }
}

/**
 * Executes a LIFO chain of registered route handlers (`docs/04` §3.2.2) and guarantees
 * that `Fetch.requestPaused` ALWAYS receives a terminal decision while propagating
 * unhandled handler errors to the owning `Page` / test (`P1-10`).
 */
export async function executeRouteChain(
  routes: RegisteredRoute[],
  route: Route,
  baseURL?: string,
  onError?: (err: Error) => void,
): Promise<void> {
  const url = route.request().url();
  const snapshot = [...routes].reverse();
  try {
    for (const entry of snapshot) {
      if (entry.remainingTimes !== null && entry.remainingTimes <= 0) {
        continue;
      }
      if (!matchesUrl(url, entry.matcher, baseURL)) {
        continue;
      }
      if (entry.remainingTimes !== null) {
        entry.remainingTimes -= 1;
      }
      await entry.handler(route, route.request());
      if (route._isSettled()) {
        return;
      }
      if (!route._consumeFallback()) {
        await route.continue();
        return;
      }
    }
    if (!route._isSettled()) {
      await route.continue();
    }
  } catch (err) {
    if (onError) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
    if (!route._isSettled()) {
      await route.abort("aborted").catch(() => {});
    }
  }
}

export class APIResponse {
  private readonly urlValue: string;
  private readonly statusValue: number;
  private readonly headersMap: Record<string, string>;
  private readonly rawBody: Uint8Array;

  constructor(url: string, status: number, headers: Record<string, string>, rawBody: Uint8Array) {
    this.urlValue = url;
    this.statusValue = status;
    this.headersMap = headers;
    this.rawBody = rawBody;
  }

  url(): string {
    return this.urlValue;
  }

  status(): number {
    return this.statusValue;
  }

  ok(): boolean {
    return this.statusValue >= 200 && this.statusValue <= 299;
  }

  headers(): Record<string, string> {
    return { ...this.headersMap };
  }

  headersArray(): HeaderEntry[] {
    return Object.entries(this.headersMap).map(([name, value]) => ({ name, value }));
  }

  async body(): Promise<Buffer> {
    return Buffer.from(this.rawBody);
  }

  async text(): Promise<string> {
    return Buffer.from(this.rawBody).toString("utf8");
  }

  async json(): Promise<any> {
    return JSON.parse(await this.text());
  }

  async dispose(): Promise<void> {}
}

export interface APIFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  data?: unknown;
  form?: Record<string, string | number | boolean>;
  params?: Record<string, string | number | boolean>;
  maxRedirects?: number;
  failOnStatusCode?: boolean;
  timeout?: number;
}

export interface CookieSyncBridge {
  readCookies(url: URL): Promise<string>;
  writeSetCookies(url: URL, setCookies: string[]): Promise<void>;
}

/**
 * Dual-track `APIRequestContext` (`docs/04` §3.1 & `P0-03`):
 * - `{ request }` fixture uses an isolated RFC 6265 cookie jar (`cookieBridge = null`).
 * - `page.request` / `context.request` passes a live `CookieSyncBridge` sharing RFC 6265
 *   domain/hostOnly/path/secure/expiry cookies bidirectionally with `BrowserContext`.
 * - Cross-origin redirects strip `authorization`, `proxy-authorization`, and caller `cookie` headers!
 */
export class APIRequestContext {
  private readonly baseURL?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly isolatedJar = new CookieJar();
  private readonly cookieBridge: CookieSyncBridge | null;

  constructor(
    opts: {
      baseURL?: string;
      extraHTTPHeaders?: Record<string, string>;
      cookieBridge?: CookieSyncBridge | null;
    } = {},
  ) {
    this.baseURL = opts.baseURL;
    this.defaultHeaders = { ...(opts.extraHTTPHeaders ?? {}) };
    this.cookieBridge = opts.cookieBridge ?? null;
  }

  get(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "GET" });
  }

  post(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "POST" });
  }

  put(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "PUT" });
  }

  patch(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "PATCH" });
  }

  delete(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "DELETE" });
  }

  head(url: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    return this.fetch(url, { ...options, method: "HEAD" });
  }

  async fetch(urlOrPath: string, options: APIFetchOptions = {}): Promise<APIResponse> {
    let currentUrl = new URL(resolveWithBaseUrl(urlOrPath, this.baseURL));
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        currentUrl.searchParams.set(k, String(v));
      }
    }

    let method = (options.method ?? "GET").toUpperCase();
    let bodyInit: BodyInit | undefined;
    const currentHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.defaultHeaders)) {
      currentHeaders[k.toLowerCase()] = v;
    }
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      currentHeaders[k.toLowerCase()] = v;
    }

    if (options.form !== undefined) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) {
        sp.set(k, String(v));
      }
      bodyInit = sp.toString();
      currentHeaders["content-type"] ??= "application/x-www-form-urlencoded";
    } else if (options.data !== undefined) {
      if (typeof options.data === "string" || options.data instanceof Uint8Array) {
        bodyInit = options.data as BodyInit;
      } else {
        bodyInit = JSON.stringify(options.data);
        currentHeaders["content-type"] ??= "application/json";
      }
    }

    const maxRedirects = options.maxRedirects ?? 20;
    let hops = 0;

    while (true) {
      const reqHeaders: Record<string, string> = { ...currentHeaders };
      const cookieHeader = await this.buildCookieHeader(currentUrl);
      if (cookieHeader && !reqHeaders.cookie) {
        reqHeaders.cookie = cookieHeader;
      }

      const resp = await fetch(currentUrl.toString(), {
        method,
        headers: reqHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : bodyInit,
        redirect: "manual",
        signal: options.timeout ? AbortSignal.timeout(options.timeout) : undefined,
      });

      const setCookies =
        typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
      if (setCookies.length > 0) {
        await this.storeSetCookies(currentUrl, setCookies);
      }

      const outHeaders: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        outHeaders[k.toLowerCase()] = v;
      });

      const isRedirect = resp.status >= 300 && resp.status < 400 && Boolean(outHeaders.location);
      if (!isRedirect || maxRedirects === 0) {
        const raw = new Uint8Array(await resp.arrayBuffer());
        if (options.failOnStatusCode && (resp.status < 200 || resp.status >= 300)) {
          throw new Error(`Request failed with status ${resp.status}: ${currentUrl.toString()}`);
        }
        return new APIResponse(currentUrl.toString(), resp.status, outHeaders, raw);
      }

      hops += 1;
      if (hops > maxRedirects) {
        throw new Error(`Exceeded maxRedirects (${maxRedirects}) for ${currentUrl.toString()}`);
      }
      const prevOrigin = currentUrl.origin;
      const nextUrl = new URL(outHeaders.location!, currentUrl);
      // Cross-origin redirect MUST strip credentials & caller-pinned Cookie headers (`P0-03`)!
      if (nextUrl.origin !== prevOrigin) {
        delete currentHeaders.authorization;
        delete currentHeaders["proxy-authorization"];
        delete currentHeaders.cookie;
      }
      currentUrl = nextUrl;

      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        if (resp.status === 303 || method === "POST") {
          method = "GET";
          bodyInit = undefined;
          delete currentHeaders["content-type"];
          delete currentHeaders["content-length"];
          delete currentHeaders["content-encoding"];
          delete currentHeaders["transfer-encoding"];
        }
      }
    }
  }

  async storageState(): Promise<{
    cookies: Array<{
      name: string;
      value: string;
      domain: string;
      path: string;
      expires: number;
      httpOnly: boolean;
      secure: boolean;
      sameSite?: "Strict" | "Lax" | "None";
    }>;
    origins: [];
  }> {
    return {
      cookies: this.isolatedJar.allCookies().map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.hostOnly ? c.domain : `.${c.domain}`,
        path: c.path,
        expires: c.expiresAtMs === null ? -1 : c.expiresAtMs / 1000,
        httpOnly: c.httpOnly,
        secure: c.secure,
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      })),
      origins: [],
    };
  }

  async dispose(): Promise<void> {
    this.isolatedJar.clear();
  }

  private async buildCookieHeader(url: URL): Promise<string> {
    if (this.cookieBridge) {
      return this.cookieBridge.readCookies(url);
    }
    return this.isolatedJar.getCookieHeader(url);
  }

  private async storeSetCookies(url: URL, setCookies: string[]): Promise<void> {
    if (this.cookieBridge) {
      await this.cookieBridge.writeSetCookies(url, setCookies);
      return;
    }
    this.isolatedJar.applySetCookies(url, setCookies);
  }
}
