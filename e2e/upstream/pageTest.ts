/**
 * Copyright 2017 Google Inc. All rights reserved.
 * Modifications copyright (c) Microsoft Corporation.
 * Adapted for Playweft upstream conformance testing under Apache-2.0.
 */

import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  expect as baseExpect,
  test as baseTest,
  type Page,
} from "../../packages/playweft/src/index.ts";

export type IncomingMessageWithBody = IncomingMessage & {
  postBody: Promise<Buffer>;
};

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

interface WaitSubscriber {
  resolve: (req: IncomingMessageWithBody) => void;
  reject: (err: Error) => void;
}

export class TestServer {
  private readonly server: Server;
  private readonly dirPath: string;
  private readonly routes = new Map<
    string,
    (req: IncomingMessageWithBody, res: ServerResponse) => unknown
  >();
  private readonly auths = new Map<string, { username: string; password: string }>();
  private readonly csp = new Map<string, string>();
  private readonly extraHeaders = new Map<string, Record<string, string>>();
  private readonly gzipRoutes = new Set<string>();
  private readonly requestSubscribers = new Map<string, WaitSubscriber[]>();

  readonly PORT: number;
  readonly PREFIX: string;
  readonly CROSS_PROCESS_PREFIX: string;
  readonly EMPTY_PAGE: string;
  readonly HOST: string;
  readonly HOSTNAME: string;
  readonly HELLO_WORLD: string;

  private constructor(server: Server, dirPath: string, port: number) {
    this.server = server;
    this.dirPath = dirPath;
    this.PORT = port;
    this.PREFIX = `http://localhost:${port}`;
    this.CROSS_PROCESS_PREFIX = `http://127.0.0.1:${port}`;
    this.EMPTY_PAGE = `${this.PREFIX}/empty.html`;
    this.HOST = `localhost:${port}`;
    this.HOSTNAME = "localhost";
    this.HELLO_WORLD = `${this.PREFIX}/hello-world`;
  }

  static async create(dirPath: string): Promise<TestServer> {
    const ref: { current?: TestServer } = {};
    const srv = createServer((req, res) => {
      ref.current?.onRequest(req, res);
    });
    srv.on("connection", (socket) => {
      socket.on("error", () => {});
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once("error", rejectListen);
      srv.listen(0, () => resolveListen());
    });
    const addr = srv.address() as AddressInfo;
    const instance = new TestServer(srv, dirPath, addr.port);
    ref.current = instance;
    return instance;
  }

  setAuth(path: string, username: string, password: string): void {
    this.auths.set(path, { username, password });
  }

  enableGzip(path: string): void {
    this.gzipRoutes.add(path);
  }

  setCSP(path: string, policy: string): void {
    this.csp.set(path, policy);
  }

  setExtraHeaders(path: string, headers: Record<string, string>): void {
    this.extraHeaders.set(path, headers);
  }

  setContent(path: string, content: string, mimeType: string): void {
    this.setRoute(path, (_req, res) => {
      res.writeHead(200, { "Content-Type": mimeType });
      res.end(mimeType === "text/html" ? `<!DOCTYPE html>${content}` : content);
    });
  }

  setRoute(
    path: string,
    handler: (req: IncomingMessageWithBody, res: ServerResponse) => unknown,
  ): void {
    this.routes.set(path, handler);
  }

  setRedirect(from: string, to: string): void {
    this.setRoute(from, (req, res) => {
      const headers = this.extraHeaders.get(req.url ?? "") ?? {};
      res.writeHead(302, { ...headers, location: to });
      res.end();
    });
  }

  waitForRequest(path: string): Promise<IncomingMessageWithBody> {
    return new Promise<IncomingMessageWithBody>((resolveReq, rejectReq) => {
      const list = this.requestSubscribers.get(path) ?? [];
      list.push({ resolve: resolveReq, reject: rejectReq });
      this.requestSubscribers.set(path, list);
    });
  }

  reset(): void {
    this.routes.clear();
    this.auths.clear();
    this.csp.clear();
    this.extraHeaders.clear();
    this.gzipRoutes.clear();
    for (const [path, list] of this.requestSubscribers) {
      for (const sub of list) {
        sub.reject(new Error(`Request ${path} was not received before server reset.`));
      }
    }
    this.requestSubscribers.clear();
  }

  async stop(): Promise<void> {
    this.reset();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    request.on("error", () => {
      if (!response.writableEnded) response.end();
    });
    const reqWithBody = request as IncomingMessageWithBody;
    reqWithBody.postBody = new Promise<Buffer>((resolveBody) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => resolveBody(Buffer.concat(chunks)));
    });

    const parsed = new URL(request.url ?? "/", "http://localhost");
    const pathWithSearch = parsed.pathname + parsed.search;

    const auth = this.auths.get(pathWithSearch) ?? this.auths.get(parsed.pathname);
    if (auth) {
      const rawAuth = request.headers.authorization ?? "";
      const decoded = Buffer.from(rawAuth.split(" ")[1] ?? "", "base64").toString("utf8");
      if (decoded !== `${auth.username}:${auth.password}`) {
        response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Secure Area"' });
        response.end("HTTP Error 401 Unauthorized: Access is denied");
        return;
      }
    }

    const subs =
      this.requestSubscribers.get(pathWithSearch) ?? this.requestSubscribers.get(parsed.pathname);
    if (subs && subs.length > 0) {
      const waiter = subs.shift()!;
      waiter.resolve(reqWithBody);
    }

    const handler = this.routes.get(pathWithSearch) ?? this.routes.get(parsed.pathname);
    if (handler) {
      handler(reqWithBody, response);
      return;
    }
    if (pathWithSearch === "/favicon.ico") {
      response.statusCode = 204;
      response.end();
      return;
    }
    this.serveStaticFile(request, response, parsed.pathname);
  }

  private serveStaticFile(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): void {
    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const filePath = resolve(this.dirPath, relPath);
    if (!filePath.startsWith(this.dirPath) || !existsSync(filePath)) {
      response.statusCode = 404;
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.end(request.method !== "HEAD" ? `File not found: ${pathname}` : undefined);
      return;
    }

    response.setHeader("Cache-Control", "no-cache, no-store");
    if (this.csp.has(pathname)) {
      response.setHeader("Content-Security-Policy", this.csp.get(pathname)!);
    }
    const extra = this.extraHeaders.get(pathname);
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        response.setHeader(k, v);
      }
    }

    const data = readFileSync(filePath);
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    response.setHeader("Content-Type", mime);
    if (this.gzipRoutes.has(pathname)) {
      response.setHeader("Content-Encoding", "gzip");
      response.end(request.method !== "HEAD" ? gzipSync(data) : undefined);
    } else {
      response.end(request.method !== "HEAD" ? data : undefined);
    }
  }
}

export function stripAnsi(str: string): string {
  return Bun.stripANSI(str);
}

export async function rafraf(page: Page, count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
  }
}

const ASSETS_DIR = join(import.meta.dir, "assets");

export const test = baseTest.extend<
  {
    server: TestServer;
    asset: (rel: string) => string;
    browserName: "chromium";
    defaultSameSiteCookieValue: "Lax";
    isMac: boolean;
    isLinux: boolean;
    isWindows: boolean;
    isAndroid: boolean;
    isElectron: boolean;
  },
  {
    _workerServer: TestServer;
  }
>({
  _workerServer: [
    async ({}, use) => {
      const srv = await TestServer.create(ASSETS_DIR);
      await use(srv);
      await srv.stop();
    },
    { scope: "worker" },
  ],
  server: async ({ _workerServer }, use) => {
    _workerServer.reset();
    await use(_workerServer);
  },
  asset: async ({}, use) => {
    await use((rel: string) => join(ASSETS_DIR, ...rel.split("/")));
  },
  browserName: async ({}, use) => {
    await use("chromium");
  },
  defaultSameSiteCookieValue: async ({}, use) => {
    await use("Lax");
  },
  isMac: async ({}, use) => {
    await use(process.platform === "darwin");
  },
  isLinux: async ({}, use) => {
    await use(process.platform === "linux");
  },
  isWindows: async ({}, use) => {
    await use(process.platform === "win32");
  },
  isAndroid: async ({}, use) => {
    await use(false);
  },
  isElectron: async ({}, use) => {
    await use(false);
  },
});

export const expect = baseExpect;
