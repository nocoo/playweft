import type { PortClient } from "./ffi-client";
import { matchesUrl, resolveWithBaseUrl } from "./glob";
import {
  JSHandle,
  Locator,
  type LocatorOwner,
  parseSelectorToStep,
  type RoleOptions,
  type TextMatchOptions,
} from "./locator";
import {
  APIRequestContext,
  executeRouteChain,
  type RegisteredRoute,
  Request,
  Response,
  Route,
  type RouteHandler,
} from "./network";
import { Opcode } from "./protocol";
import type { UrlMatcher, UseOptions, ViewportSize } from "./types";

let nextGlobalSubId = 1;

export class Clock {
  private readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  async setFixedTime(time: number | string | Date): Promise<void> {
    const ms =
      typeof time === "number"
        ? time
        : time instanceof Date
          ? time.getTime()
          : new Date(time).getTime();
    await this.page.port.requestJson({
      opcode: Opcode.OpClock,
      subcode: 1,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      body: { fixedTimeMs: ms },
    });
  }

  async fastForward(ticks: number | string): Promise<void> {
    const delta = typeof ticks === "number" ? ticks : Number.parseInt(ticks, 10) || 0;
    await this.page.evaluate((d) => {
      const next = Date.now() + d;
      return next;
    }, delta);
  }

  async runFor(ticks: number | string): Promise<void> {
    await this.fastForward(ticks);
  }
}

export class Keyboard {
  private readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  async press(key: string): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 1,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { key },
    });
  }

  async type(text: string): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 2,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { text },
    });
  }
}

export class Mouse {
  private readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  async move(x: number, y: number): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 3,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { x, y },
    });
  }

  async click(
    x: number,
    y: number,
    options: { button?: "left" | "right" | "middle" } = {},
  ): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 4,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { x, y, button: options.button ?? "left" },
    });
  }
}

type EventHandler = (...args: any[]) => void;

export class BrowserContext {
  readonly port: PortClient;
  readonly browserContextId: string;
  readonly useOptions: UseOptions;
  readonly request: APIRequestContext;
  private readonly pagesList: Page[] = [];
  private readonly contextRoutes: RegisteredRoute[] = [];
  private closed = false;

  constructor(
    port: PortClient,
    browserContextId: string,
    slotId: number,
    slotGen: number,
    useOptions: UseOptions,
  ) {
    this.port = port;
    this.browserContextId = browserContextId;
    this.useOptions = useOptions;
    this.request = new APIRequestContext({
      baseURL: useOptions.baseURL,
      extraHTTPHeaders: useOptions.extraHTTPHeaders,
      cookieBridge: {
        readCookies: async (url) => {
          const { value } = await this.port.requestJson<{
            cookies?: Array<{ name: string; value: string; domain?: string }>;
          }>({
            opcode: Opcode.OpCtxCookies,
            subcode: 1,
            slotId,
            slotGen,
          });
          const host = url.hostname.toLowerCase();
          return (value.cookies ?? [])
            .filter((c) => {
              const d = (c.domain ?? "").replace(/^\./, "").toLowerCase();
              return !d || host === d || host.endsWith(`.${d}`);
            })
            .map((c) => `${c.name}=${c.value}`)
            .join("; ");
        },
        writeSetCookies: async (url, setCookies) => {
          const parsed = setCookies
            .map((raw) => {
              const first = raw.split(";")[0]?.trim() ?? "";
              const eq = first.indexOf("=");
              if (eq <= 0) return null;
              return {
                name: first.slice(0, eq).trim(),
                value: first.slice(eq + 1).trim(),
                url: url.origin,
              };
            })
            .filter((x): x is { name: string; value: string; url: string } => x !== null);
          if (parsed.length > 0) {
            await this.port.requestJson({
              opcode: Opcode.OpCtxCookies,
              subcode: 2,
              slotId,
              slotGen,
              body: { cookies: parsed },
            });
          }
        },
      },
    });
  }

  /** @internal */
  _attachPrimaryPage(page: Page): void {
    this.pagesList.push(page);
  }

  /** @internal */
  _contextRoutes(): RegisteredRoute[] {
    return this.contextRoutes;
  }

  pages(): Page[] {
    return [...this.pagesList];
  }

  async route(
    matcher: UrlMatcher,
    handler: RouteHandler,
    options: { times?: number } = {},
  ): Promise<void> {
    this.contextRoutes.push({
      matcher,
      handler,
      remainingTimes: options.times ?? null,
    });
    for (const p of this.pagesList) {
      await p._syncRouteEnablement();
    }
  }

  async unroute(matcher: UrlMatcher, handler?: RouteHandler): Promise<void> {
    for (let i = this.contextRoutes.length - 1; i >= 0; i--) {
      const r = this.contextRoutes[i]!;
      if (r.matcher === matcher && (!handler || r.handler === handler)) {
        this.contextRoutes.splice(i, 1);
      }
    }
    for (const p of this.pagesList) {
      await p._syncRouteEnablement();
    }
  }

  async cookies(): Promise<Array<{ name: string; value: string; domain: string; path: string }>> {
    const primary = this.pagesList[0];
    if (!primary) return [];
    const { value } = await this.port.requestJson<{
      cookies?: Array<{ name: string; value: string; domain: string; path: string }>;
    }>({
      opcode: Opcode.OpCtxCookies,
      subcode: 1,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
    });
    return value.cookies ?? [];
  }

  async addCookies(cookies: Array<Record<string, unknown>>): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxCookies,
      subcode: 2,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
      body: { cookies },
    });
  }

  async clearCookies(): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxCookies,
      subcode: 3,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
    });
  }

  async setOffline(offline: boolean): Promise<void> {
    for (const p of this.pagesList) {
      await this.port.requestJson({
        opcode: Opcode.OpCtxOffline,
        slotId: p.slotId,
        slotGen: p.slotGen,
        body: { offline },
      });
    }
  }

  async addInitScript(
    script: string | ((...args: any[]) => unknown),
    arg?: unknown,
  ): Promise<void> {
    const source =
      typeof script === "string"
        ? script
        : `(${script.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
    for (const p of this.pagesList) {
      await p.addInitScript(source);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const p of [...this.pagesList]) {
      await p.close();
    }
  }
}

export class Page implements LocatorOwner {
  readonly port: PortClient;
  readonly slotId: number;
  readonly slotGen: number;
  readonly defaultActionTimeoutMs: number;
  readonly defaultExpectTimeoutMs: number;
  readonly defaultNavigationTimeoutMs: number;
  readonly clock: Clock;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly request: APIRequestContext;

  private readonly ctx: BrowserContext;
  private readonly baseURL?: string;
  private viewport: ViewportSize | null;
  private currentUrlValue = "about:blank";
  private lastDrainedSeq = 0;
  private subId = 0;
  private subscribed = false;
  private closed = false;

  // Identity-preserving Request cache (`Map<networkId, Request>`) so `Set<Request>` in `pew`
  // matches across `request`, `response.request()`, `requestfinished`, and `requestfailed`!
  private readonly requestsByNetId = new Map<string, Request>();
  private readonly responsesByNetId = new Map<string, Response>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly pageRoutes: RegisteredRoute[] = [];
  private readonly activeRouteTasks = new Set<Promise<void>>();
  private routeEnabledOnBackend = false;
  private readonly consoleBuffer: Array<{ type: () => string; text: () => string }> = [];
  private readonly pageErrorsBuffer: Error[] = [];

  constructor(init: {
    port: PortClient;
    context: BrowserContext;
    slotId: number;
    slotGen: number;
    initialEventSeq: number;
    useOptions: UseOptions;
    defaultTimeoutMs: number;
    expectTimeoutMs: number;
  }) {
    this.port = init.port;
    this.ctx = init.context;
    this.slotId = init.slotId;
    this.slotGen = init.slotGen;
    this.lastDrainedSeq = init.initialEventSeq;
    this.baseURL = init.useOptions.baseURL;
    this.viewport =
      init.useOptions.viewport === undefined
        ? { width: 1280, height: 720 }
        : init.useOptions.viewport;
    this.defaultActionTimeoutMs = init.useOptions.actionTimeout ?? init.defaultTimeoutMs;
    this.defaultNavigationTimeoutMs = init.useOptions.navigationTimeout ?? init.defaultTimeoutMs;
    this.defaultExpectTimeoutMs = init.expectTimeoutMs;
    this.clock = new Clock(this);
    this.keyboard = new Keyboard(this);
    this.mouse = new Mouse(this);
    this.request = init.context.request;
  }

  /** @internal */
  async _startEventSubscription(): Promise<void> {
    if (this.subscribed || this.closed) {
      return;
    }
    this.subscribed = true;
    this.subId = nextGlobalSubId++;
    this.port.registerSubscription(this.subId, (seq, rawEv) => {
      if (seq > this.lastDrainedSeq) {
        this.lastDrainedSeq = seq;
      }
      this.handleBackendEvent(rawEv as { seq: number; kind: string; data: Record<string, any> });
    });
    await this.port.requestJson({
      opcode: Opcode.OpSubscribe,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { subId: this.subId, sinceSeq: this.lastDrainedSeq },
    });
  }

  private handleBackendEvent(ev: { seq: number; kind: string; data: Record<string, any> }): void {
    if (!ev || typeof ev !== "object") return;
    if (ev.seq > this.lastDrainedSeq) {
      this.lastDrainedSeq = ev.seq;
    }
    const d = ev.data ?? {};
    switch (ev.kind) {
      case "framenavigated": {
        if (d.isMainFrame && typeof d.url === "string") {
          this.currentUrlValue = d.url;
        }
        this.emit("framenavigated", d);
        break;
      }
      case "request": {
        const netId = String(d.networkId ?? "");
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: String(d.url ?? ""),
            method: String(d.method ?? "GET"),
            headers: d.headers ?? {},
            postData: d.postData ?? null,
            resourceType: d.resourceType ?? "other",
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        }
        this.emit("request", req);
        break;
      }
      case "response": {
        const netId = d.networkId ? String(d.networkId) : "";
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: String(d.url ?? ""),
            method: "GET",
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        }
        const resp = new Response({
          networkId: netId || null,
          url: String(d.url ?? req.url()),
          status: Number(d.status ?? 200),
          headers: d.headers ?? {},
          request: req,
          bodyFetcher: netId ? () => this.fetchNetworkBody(netId) : undefined,
        });
        if (netId) {
          this.responsesByNetId.set(netId, resp);
        }
        this.emit("response", resp);
        break;
      }
      case "requestfinished": {
        const netId = String(d.networkId ?? "");
        const req = this.requestsByNetId.get(netId);
        if (req) {
          this.emit("requestfinished", req);
        }
        break;
      }
      case "requestfailed": {
        const netId = String(d.networkId ?? "");
        let req = this.requestsByNetId.get(netId);
        if (!req) {
          req = new Request({ networkId: netId, url: "", method: "GET" });
        }
        req._setFailure(String(d.errorText ?? "net::ERR_FAILED"));
        this.emit("requestfailed", req);
        break;
      }
      case "route_paused": {
        const netId = d.networkId ? String(d.networkId) : "";
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: String(d.url ?? ""),
            method: String(d.method ?? "GET"),
            headers: d.headers ?? {},
            postData: d.postData ?? null,
            resourceType: d.resourceType ?? "other",
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        }
        const route = new Route(this.port, this.slotId, this.slotGen, Number(d.pauseId), req);
        // Page routes have priority over context routes; both execute in LIFO order (`docs/04` §3.2.2).
        const combined = [...this.ctx._contextRoutes(), ...this.pageRoutes];
        const task = executeRouteChain(combined, route, this.baseURL).finally(() => {
          this.activeRouteTasks.delete(task);
        });
        this.activeRouteTasks.add(task);
        break;
      }
      case "pageerror": {
        const err = new Error(String(d.message ?? "Page error"));
        this.pageErrorsBuffer.push(err);
        this.emit("pageerror", err);
        break;
      }
      case "console": {
        const msg = {
          type: () => String(d.type ?? "log"),
          text: () => String(d.text ?? ""),
        };
        this.consoleBuffer.push(msg);
        this.emit("console", msg);
        break;
      }
    }
  }

  private async fetchNetworkBody(networkId: string): Promise<Uint8Array> {
    try {
      const { data } = await this.port.requestRaw({
        opcode: Opcode.OpRouteDecision,
        subcode: 2,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        payload: Buffer.from(JSON.stringify({ networkId }), "utf8"),
      });
      this.port.drainOnce();
      return data;
    } catch (err) {
      // Ensure any preceding `requestfailed` event is drained and applied to `Request.failure()`
      // before rejecting into user `response.body()` / `response.json()` catch blocks.
      this.port.drainOnce();
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("net::ERR_ABORTED")) {
        this.requestsByNetId.get(networkId)?._setFailure("net::ERR_ABORTED");
      }
      throw err;
    }
  }

  private emit(event: string, ...args: any[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch {
        // user listener exceptions do not crash event stream
      }
    }
  }

  context(): BrowserContext {
    return this.ctx;
  }

  url(): string {
    return this.currentUrlValue;
  }

  viewportSize(): ViewportSize | null {
    return this.viewport ? { ...this.viewport } : null;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async consoleMessages(): Promise<Array<{ type: () => string; text: () => string }>> {
    return [...this.consoleBuffer];
  }

  async pageErrors(): Promise<Error[]> {
    return [...this.pageErrorsBuffer];
  }

  on(
    event: "request" | "requestfinished" | "requestfailed",
    listener: (request: Request) => void,
  ): this;
  on(event: "response", listener: (response: Response) => void): this;
  on(event: "pageerror", listener: (error: Error) => void): this;
  on(
    event: "console",
    listener: (message: { type: () => string; text: () => string }) => void,
  ): this;
  on(event: string, listener: EventHandler): this;
  on(event: string, listener: EventHandler): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(
    event: "request" | "requestfinished" | "requestfailed",
    listener: (request: Request) => void,
  ): this;
  off(event: "response", listener: (response: Response) => void): this;
  off(event: "pageerror", listener: (error: Error) => void): this;
  off(
    event: "console",
    listener: (message: { type: () => string; text: () => string }) => void,
  ): this;
  off(event: string, listener: EventHandler): this;
  off(event: string, listener: EventHandler): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  once(event: string, listener: EventHandler): this {
    const wrapper: EventHandler = (...args) => {
      this.off(event, wrapper);
      listener(...args);
    };
    return this.on(event, wrapper);
  }

  async goto(
    urlOrPath: string,
    options: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
    } = {},
  ): Promise<Response | null> {
    await this._startEventSubscription();
    const targetUrl = resolveWithBaseUrl(urlOrPath, this.baseURL);
    const { value } = await this.port.requestJson<{
      url?: string;
      status?: number;
      headers?: Record<string, string>;
      networkId?: string | null;
    }>({
      opcode: Opcode.OpNav,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: {
        url: targetUrl,
        waitUntil: options.waitUntil ?? "load",
      },
    });
    // Flush any pending event frames delivered alongside navigation completion
    this.port.drainOnce();

    if (value.url) {
      this.currentUrlValue = value.url;
    }
    const netId = value.networkId ?? null;
    if (netId && this.responsesByNetId.has(netId)) {
      return this.responsesByNetId.get(netId)!;
    }
    const req =
      (netId ? this.requestsByNetId.get(netId) : undefined) ??
      new Request({
        networkId: netId ?? "",
        url: this.currentUrlValue,
        method: "GET",
        resourceType: "document",
      });
    return new Response({
      networkId: netId,
      url: this.currentUrlValue,
      status: value.status ?? 200,
      headers: value.headers ?? {},
      request: req,
      bodyFetcher: netId ? () => this.fetchNetworkBody(netId) : undefined,
    });
  }

  async reload(options: { timeout?: number } = {}): Promise<Response | null> {
    const { value } = await this.port.requestJson<{ url?: string }>({
      opcode: Opcode.OpNav,
      subcode: 2,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
    });
    if (value.url) this.currentUrlValue = value.url;
    return null;
  }

  async goBack(options: { timeout?: number } = {}): Promise<Response | null> {
    const { value } = await this.port.requestJson<{ url?: string } | null>({
      opcode: Opcode.OpNav,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
    });
    this.port.drainOnce();
    if (value && typeof value === "object" && value.url) {
      this.currentUrlValue = value.url;
    }
    return null;
  }

  async goForward(options: { timeout?: number } = {}): Promise<Response | null> {
    const { value } = await this.port.requestJson<{ url?: string } | null>({
      opcode: Opcode.OpNav,
      subcode: 4,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
    });
    this.port.drainOnce();
    if (value && typeof value === "object" && value.url) {
      this.currentUrlValue = value.url;
    }
    return null;
  }

  async setContent(html: string, options: { timeout?: number } = {}): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpNav,
      subcode: 5,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: { html },
    });
  }

  async title(): Promise<string> {
    return this.evaluate(() => document.title);
  }

  async content(): Promise<string> {
    return this.evaluate(() => document.documentElement.outerHTML);
  }

  async setViewportSize(size: ViewportSize): Promise<void> {
    this.viewport = { ...size };
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { width: size.width, height: size.height },
    });
  }

  async emulateMedia(
    options: { colorScheme?: "light" | "dark" | "no-preference" | null } = {},
  ): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 2,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { colorScheme: options.colorScheme ?? "" },
    });
  }

  async setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { headers },
    });
  }

  async addInitScript(
    script: string | ((...args: any[]) => unknown),
    arg?: unknown,
  ): Promise<void> {
    const source =
      typeof script === "string"
        ? script
        : `(${script.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
    await this.port.requestJson({
      opcode: Opcode.OpCtxInitScript,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { source },
    });
  }

  async evaluate<R, Arg = undefined>(
    pageFunction: ((arg: Arg) => R | Promise<R>) | string,
    arg?: Arg,
  ): Promise<R> {
    const expr =
      typeof pageFunction === "string"
        ? pageFunction
        : `(${pageFunction.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`;
    const { value } = await this.port.requestJson<{ result?: { value?: R } }>({
      opcode: Opcode.OpEval,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
      body: { expression: expr },
    });
    return value.result?.value as R;
  }

  async evaluateHandle<T = any, Arg = undefined>(
    pageFunction: ((arg: Arg) => T | Promise<T>) | string,
    arg?: Arg,
  ): Promise<JSHandle<T>> {
    const expr =
      typeof pageFunction === "string"
        ? pageFunction
        : `(${pageFunction.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`;
    const { value } = await this.port.requestJson<{ result?: { objectId?: string } }>({
      opcode: Opcode.OpEval,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
      body: { expression: expr },
    });
    return new JSHandle<T>(this, value.result?.objectId ?? "");
  }

  /** @internal */
  async _syncRouteEnablement(): Promise<void> {
    const shouldEnable = this.pageRoutes.length > 0 || this.ctx._contextRoutes().length > 0;
    if (shouldEnable === this.routeEnabledOnBackend) {
      return;
    }
    this.routeEnabledOnBackend = shouldEnable;
    await this._startEventSubscription();
    await this.port.requestJson({
      opcode: shouldEnable ? Opcode.OpRouteRegister : Opcode.OpRouteUnregister,
      slotId: this.slotId,
      slotGen: this.slotGen,
    });
  }

  async route(
    matcher: UrlMatcher,
    handler: RouteHandler,
    options: { times?: number } = {},
  ): Promise<void> {
    this.pageRoutes.push({
      matcher,
      handler,
      remainingTimes: options.times ?? null,
    });
    await this._syncRouteEnablement();
  }

  async unroute(matcher: UrlMatcher, handler?: RouteHandler): Promise<void> {
    for (let i = this.pageRoutes.length - 1; i >= 0; i--) {
      const r = this.pageRoutes[i]!;
      if (r.matcher === matcher && (!handler || r.handler === handler)) {
        this.pageRoutes.splice(i, 1);
      }
    }
    await this._syncRouteEnablement();
  }

  async unrouteAll(
    options: { behavior?: "wait" | "default" | "ignoreErrors" } = {},
  ): Promise<void> {
    this.pageRoutes.length = 0;
    if (options.behavior === "wait" && this.activeRouteTasks.size > 0) {
      await Promise.allSettled([...this.activeRouteTasks]);
    }
    await this._syncRouteEnablement();
  }

  waitForRequest(
    urlOrPredicate: string | RegExp | ((request: Request) => boolean | Promise<boolean>),
    options: { timeout?: number } = {},
  ): Promise<Request> {
    // Synchronously drain already-delivered frames BEFORE attaching listener (`docs/04` §2.3)
    // so historical pre-call requests are not consumed while subsequent click-triggered ones are!
    this.port.drainOnce();
    const timeoutMs = options.timeout ?? this.defaultActionTimeoutMs;
    return this.waitForEventInternal<Request>("request", urlOrPredicate, timeoutMs);
  }

  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: Response) => boolean | Promise<boolean>),
    options: { timeout?: number } = {},
  ): Promise<Response> {
    this.port.drainOnce();
    const timeoutMs = options.timeout ?? this.defaultActionTimeoutMs;
    return this.waitForEventInternal<Response>("response", urlOrPredicate, timeoutMs);
  }

  waitForEvent<T = any>(
    event: string,
    optionsOrPredicate?:
      | ((item: T) => boolean | Promise<boolean>)
      | { predicate?: (item: T) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<T> {
    this.port.drainOnce();
    const pred =
      typeof optionsOrPredicate === "function" ? optionsOrPredicate : optionsOrPredicate?.predicate;
    const timeoutMs =
      typeof optionsOrPredicate === "object" && optionsOrPredicate?.timeout
        ? optionsOrPredicate.timeout
        : this.defaultActionTimeoutMs;
    return this.waitForEventInternal<T>(event, pred, timeoutMs);
  }

  private waitForEventInternal<T>(
    event: string,
    matcher?: string | RegExp | ((item: T) => boolean | Promise<boolean>),
    timeoutMs = 30_000,
  ): Promise<T> {
    void this._startEventSubscription();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.off(event, onItem);
        reject(new Error(`page.waitForEvent('${event}') timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onItem = async (item: T) => {
        if (settled) return;
        try {
          let ok = true;
          if (typeof matcher === "string" || matcher instanceof RegExp) {
            const urlObj = item as { url?: () => string } | null | undefined;
            const u = typeof urlObj?.url === "function" ? urlObj.url() : "";
            ok = matchesUrl(u, matcher, this.baseURL);
          } else if (typeof matcher === "function") {
            ok = Boolean(await matcher(item));
          }
          if (ok && !settled) {
            settled = true;
            clearTimeout(timer);
            this.off(event, onItem);
            resolve(item);
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            this.off(event, onItem);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      };

      this.on(event, onItem);
    });
  }

  async waitForLoadState(
    state: "load" | "domcontentloaded" | "networkidle" = "load",
    options: { timeout?: number } = {},
  ): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpWaitLoad,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: { state },
    });
  }

  async waitForURL(url: UrlMatcher, options: { timeout?: number } = {}): Promise<void> {
    const deadline = Date.now() + (options.timeout ?? this.defaultNavigationTimeoutMs);
    while (true) {
      this.port.drainOnce();
      if (matchesUrl(this.currentUrlValue, url, this.baseURL)) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`page.waitForURL timed out: current URL is '${this.currentUrlValue}'`);
      }
      await Bun.sleep(15);
    }
  }

  async waitForFunction<R, Arg = undefined>(
    pageFunction: ((arg: Arg) => R) | string,
    arg?: Arg,
    options: { timeout?: number } = {},
  ): Promise<void> {
    const deadline = Date.now() + (options.timeout ?? this.defaultActionTimeoutMs);
    while (true) {
      const val = await this.evaluate(pageFunction as any, arg);
      if (val) return;
      if (Date.now() >= deadline) {
        throw new Error("page.waitForFunction timed out");
      }
      await Bun.sleep(20);
    }
  }

  async waitForTimeout(timeout: number): Promise<void> {
    await Bun.sleep(Math.max(0, timeout));
  }

  async screenshot(): Promise<Buffer> {
    const { value } = await this.port.requestJson<{ data?: string }>({
      opcode: Opcode.OpScreenshot,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
    });
    return Buffer.from(value.data ?? "", "base64");
  }

  locator(selector: string): Locator {
    return new Locator(this, [parseSelectorToStep(selector)]);
  }

  getByRole(role: string, options: RoleOptions = {}): Locator {
    return new Locator(this, []).getByRole(role, options);
  }

  getByText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByText(text, options);
  }

  getByLabel(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByLabel(text, options);
  }

  getByPlaceholder(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByPlaceholder(text, options);
  }

  getByTestId(testId: string | RegExp): Locator {
    return new Locator(this, []).getByTestId(testId);
  }

  getByAltText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByAltText(text, options);
  }

  getByTitle(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByTitle(text, options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.subId) {
      this.port.unregisterSubscription(this.subId);
    }
    await this.port
      .requestJson({
        opcode: Opcode.OpCtxRelease,
        slotId: this.slotId,
        slotGen: this.slotGen,
      })
      .catch(() => {});
  }
}
