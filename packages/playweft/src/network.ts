import type { PortClient } from "./ffi-client.ts";
import { matchesUrl, resolveWithBaseUrl } from "./glob.ts";
import { Opcode } from "./protocol.ts";
import type { UrlMatcher } from "./types.ts";

export interface HeaderEntry {
  name: string;
  value: string;
}

export class Request {
  readonly networkId: string;
  private readonly urlValue: string;
  private readonly methodValue: string;
  private readonly headersMap: Record<string, string>;
  private readonly postDataValue: string | null;
  private readonly resourceTypeValue: string;
  private failureValue: { errorText: string } | null = null;

  constructor(init: {
    networkId: string;
    url: string;
    method: string;
    headers?: Record<string, string>;
    postData?: string | null;
    resourceType?: string;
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

  failure(): { errorText: string } | null {
    return this.failureValue;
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
  private settled = false;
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
    return this.settled;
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
    if (this.settled) {
      return;
    }
    this.fellBack = true;
    this.fallbackOverrides = { ...this.fallbackOverrides, ...overrides };
  }

  async fulfill(options: RouteFulfillOptions = {}): Promise<void> {
    if (this.settled) {
      return;
    }
    this.settled = true;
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
          body_b64: Buffer.from(bodyBytes).toString("base64"),
        },
      },
    });
  }

  async continue(overrides: RouteContinueOptions = {}): Promise<void> {
    if (this.settled) {
      return;
    }
    this.settled = true;
    const merged = { ...this.fallbackOverrides, ...overrides };
    const postDataB64 =
      merged.postData !== undefined
        ? Buffer.from(
            typeof merged.postData === "string"
              ? Buffer.from(merged.postData, "utf8")
              : merged.postData,
          ).toString("base64")
        : null;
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
  }

  async abort(errorCode = "failed"): Promise<void> {
    if (this.settled) {
      return;
    }
    this.settled = true;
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
 * that `Fetch.requestPaused` ALWAYS receives exactly one terminal decision.
 */
export async function executeRouteChain(
  routes: RegisteredRoute[],
  route: Route,
  baseURL?: string,
): Promise<void> {
  const url = route.request().url();
  // LIFO order: iterate from last registered to first registered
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
        // Handler returned without settling or calling fallback -> continue by default
        await route.continue();
        return;
      }
    }
    if (!route._isSettled()) {
      await route.continue();
    }
  } catch {
    if (!route._isSettled()) {
      await route.continue().catch(() => {});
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
 * Dual-track `APIRequestContext` (`docs/04` §3.1):
 * - `{ request }` fixture uses an isolated per-test cookie jar (`cookieBridge = null`),
 *   so test-fixture API logins never pollute `page`!
 * - `page.request` / `context.request` passes a live `CookieSyncBridge` sharing cookies
 *   bidirectionally with the `BrowserContext` across every redirect hop!
 */
export class APIRequestContext {
  private readonly baseURL?: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly isolatedCookies = new Map<string, string>();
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
    const baseHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.defaultHeaders)) {
      baseHeaders[k.toLowerCase()] = v;
    }
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      baseHeaders[k.toLowerCase()] = v;
    }

    if (options.form !== undefined) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) {
        sp.set(k, String(v));
      }
      bodyInit = sp.toString();
      baseHeaders["content-type"] ??= "application/x-www-form-urlencoded";
    } else if (options.data !== undefined) {
      if (typeof options.data === "string" || options.data instanceof Uint8Array) {
        bodyInit = options.data as BodyInit;
      } else {
        bodyInit = JSON.stringify(options.data);
        baseHeaders["content-type"] ??= "application/json";
      }
    }

    const maxRedirects = options.maxRedirects ?? 20;
    let hops = 0;

    while (true) {
      const reqHeaders: Record<string, string> = { ...baseHeaders };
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
      currentUrl = new URL(outHeaders.location!, currentUrl);
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        if (resp.status === 303 || method === "POST") {
          method = "GET";
          bodyInit = undefined;
        }
      }
    }
  }

  async storageState(): Promise<{ cookies: Array<{ name: string; value: string }>; origins: [] }> {
    return {
      cookies: [...this.isolatedCookies.entries()].map(([name, value]) => ({ name, value })),
      origins: [],
    };
  }

  async dispose(): Promise<void> {
    this.isolatedCookies.clear();
  }

  private async buildCookieHeader(url: URL): Promise<string> {
    if (this.cookieBridge) {
      return this.cookieBridge.readCookies(url);
    }
    if (this.isolatedCookies.size === 0) {
      return "";
    }
    return [...this.isolatedCookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private async storeSetCookies(url: URL, setCookies: string[]): Promise<void> {
    if (this.cookieBridge) {
      await this.cookieBridge.writeSetCookies(url, setCookies);
      return;
    }
    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim() ?? "";
      const eq = firstPart.indexOf("=");
      if (eq > 0) {
        const name = firstPart.slice(0, eq).trim();
        const val = firstPart.slice(eq + 1).trim();
        this.isolatedCookies.set(name, val);
      }
    }
  }
}
