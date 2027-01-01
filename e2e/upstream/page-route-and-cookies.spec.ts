/**
 * Copyright 2018 Google Inc. All rights reserved.
 * Modifications copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Upstream source: microsoft/playwright
 *   - tests/page/page-route.spec.ts
 *   - tests/library/browsercontext-cookies.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import type { Request } from "../../packages/playweft/src/index.ts";
import { expect, test as it } from "./pageTest";

it("RO-001 should intercept @smoke", async ({ page, server }) => {
  let intercepted = false;
  await page.route("**/empty.html", (route, request) => {
    expect(route.request()).toBe(request);
    expect(request.url()).toContain("empty.html");
    expect(request.headers()["user-agent"]).toBeTruthy();
    expect(request.method()).toBe("GET");
    expect(request.postData()).toBe(null);
    expect(request.isNavigationRequest()).toBe(true);
    expect(request.resourceType()).toBe("document");
    expect(request.frame() === page.mainFrame()).toBe(true);
    expect(request.frame().url()).toBe("about:blank");
    void route.continue();
    intercepted = true;
  });
  const response = await page.goto(server.EMPTY_PAGE);
  expect(response!.ok()).toBe(true);
  expect(intercepted).toBe(true);
});

it("RO-002 should unroute", async ({ page, server }) => {
  let intercepted: number[] = [];
  await page.route("**/*", (route) => {
    intercepted.push(1);
    void route.fallback();
  });
  await page.route("**/empty.html", (route) => {
    intercepted.push(2);
    void route.fallback();
  });
  await page.route("**/empty.html", (route) => {
    intercepted.push(3);
    void route.fallback();
  });
  const handler4 = (route: any) => {
    intercepted.push(4);
    void route.fallback();
  };
  await page.route(/empty.html/, handler4);
  await page.goto(server.EMPTY_PAGE);
  expect(intercepted).toEqual([4, 3, 2, 1]);

  intercepted = [];
  await page.unroute(/empty.html/, handler4);
  await page.goto(server.EMPTY_PAGE);
  expect(intercepted).toEqual([3, 2, 1]);

  intercepted = [];
  await page.unroute("**/empty.html");
  await page.goto(server.EMPTY_PAGE);
  expect(intercepted).toEqual([1]);
});

it("RO-003 should not support ? as single-char wildcard in glob pattern", async ({
  page,
  server,
}) => {
  server.setRoute("/index", (_req, res) => res.end("index-no-hello"));
  server.setRoute("/index123hello", (_req, res) => res.end("index123hello"));
  server.setRoute("/index?hello", (_req, res) => res.end("index?hello"));
  server.setRoute("/index1hello", (_req, res) => res.end("index1hello"));

  await page.route("**/index?hello", async (route) => {
    await route.fulfill({ body: "intercepted any character" });
  });

  await page.route("**/index\\?hello", async (route) => {
    await route.fulfill({ body: "intercepted question mark" });
  });

  await page.goto(server.PREFIX + "/index?hello");
  expect(await page.content()).toContain("intercepted question mark");

  await page.goto(server.PREFIX + "/index");
  expect(await page.content()).toContain("index-no-hello");

  await page.goto(server.PREFIX + "/index1hello");
  expect(await page.content()).toContain("index1hello");

  await page.goto(server.PREFIX + "/index123hello");
  expect(await page.content()).toContain("index123hello");
});

it("RO-004 should work when POST is redirected with 302", async ({ page, server }) => {
  server.setRedirect("/rredirect", "/empty.html");
  await page.goto(server.PREFIX + "/title.html");
  await page.route("**/*", (route) => route.continue());
  await page.setContent(`
    <form action='/rredirect' method='post'>
      <input type="hidden" id="foo" name="foo" value="FOOBAR">
    </form>
  `);
  await Promise.all([
    page.locator("form").evaluate((form) => (form as HTMLFormElement).submit()),
    page.waitForURL("**/empty.html"),
  ]);
  expect(page.url()).toBe(server.EMPTY_PAGE);
});

it("RO-005 should work when manipulating headers with redirect", async ({ page, server }) => {
  server.setRedirect("/rrredirect", "/empty.html");
  await page.route("**/*", (route) => {
    const headers = Object.assign({}, route.request().headers(), {
      foo: "bar",
    });
    void route.continue({ headers });
  });
  await page.goto(server.PREFIX + "/rrredirect");
  expect(page.url()).toBe(server.EMPTY_PAGE);
});

it("RO-006 should be able to remove headers", async ({ page, server }) => {
  await page.goto(server.EMPTY_PAGE);
  await page.route("**/*", async (route) => {
    const headers = { ...route.request().headers() };
    delete headers.foo;
    void route.continue({ headers });
  });

  const [serverRequest] = await Promise.all([
    server.waitForRequest("/title.html"),
    page.evaluate((url) => fetch(url, { headers: { foo: "bar" } }), server.PREFIX + "/title.html"),
  ]);
  expect(serverRequest.headers.foo).toBe(undefined);
});

it("RO-007 should contain referer header", async ({ page, server }) => {
  const requests: Request[] = [];
  await page.route("**/*", (route) => {
    requests.push(route.request());
    void route.continue();
  });
  await page.goto(server.PREFIX + "/one-style.html");
  expect(requests[1]!.url()).toContain("/one-style.css");
  expect(requests[1]!.headers().referer).toContain("/one-style.html");
});

it("RO-008 should properly return navigation response when URL has cookies", async ({
  page,
  server,
}) => {
  await page.goto(server.EMPTY_PAGE);
  await page.context().addCookies([{ url: server.EMPTY_PAGE, name: "foo", value: "bar" }]);

  await page.route("**/*", (route) => route.continue());
  const response = await page.reload();
  expect(response!.status()).toBe(200);
});

it("RO-010 should show custom HTTP headers", async ({ page, server }) => {
  await page.setExtraHTTPHeaders({
    foo: "bar",
  });
  await page.route("**/*", (route) => {
    expect(route.request().headers().foo).toBe("bar");
    void route.continue();
  });
  const response = await page.goto(server.EMPTY_PAGE);
  expect(response!.ok()).toBe(true);
});

it("CO-001 should return no cookies in pristine browser context", async ({ context }) => {
  expect(await context.cookies()).toEqual([]);
});

it("CO-002 should get a cookie @smoke", async ({
  context,
  page,
  server,
  defaultSameSiteCookieValue,
}) => {
  await page.goto(server.EMPTY_PAGE);
  const documentCookie = await page.evaluate(() => {
    document.cookie = "username=John Doe";
    return document.cookie;
  });
  expect(documentCookie).toBe("username=John Doe");
  expect(await context.cookies()).toEqual([
    {
      name: "username",
      value: "John Doe",
      domain: server.HOSTNAME,
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: false,
      sameSite: defaultSameSiteCookieValue,
    },
  ]);
});

it("CO-003 should get a non-session cookie", async ({
  context,
  page,
  server,
  defaultSameSiteCookieValue,
}) => {
  await page.goto(server.EMPTY_PAGE);
  const date = +new Date("1/1/2038");
  const documentCookie = await page.evaluate((timestamp) => {
    const d = new Date(timestamp);
    document.cookie = `username=John Doe;expires=${d.toUTCString()}`;
    return document.cookie;
  }, date);
  expect(documentCookie).toBe("username=John Doe");
  const cookies = await context.cookies();
  expect(cookies.length).toBe(1);
  expect(cookies[0]).toEqual({
    name: "username",
    value: "John Doe",
    domain: server.HOSTNAME,
    path: "/",
    expires: expect.anything(),
    httpOnly: false,
    secure: false,
    sameSite: defaultSameSiteCookieValue,
  });
  const FOUR_HUNDRED_DAYS = 1000 * 60 * 60 * 24 * 400;
  const FIVE_MINUTES = 1000 * 60 * 5;
  expect(cookies[0]!.expires).toBeGreaterThan(
    (Date.now() + FOUR_HUNDRED_DAYS - FIVE_MINUTES) / 1000,
  );
});

it(
  "CO-004 should allow adding cookies with >400 days expiration",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/37903",
    },
  },
  async ({ context, server }) => {
    const expire = Date.now() / 1000 + 401 * 24 * 3600;
    await context.addCookies([
      {
        name: "username",
        value: "John Doe",
        domain: server.HOSTNAME,
        path: "/",
        expires: expire,
        httpOnly: false,
        secure: false,
        sameSite: "Lax",
      },
    ]);

    const cookies = await context.cookies();
    expect(cookies.length).toBe(1);
    expect(cookies[0]).toEqual(
      expect.objectContaining({
        name: "username",
        value: "John Doe",
        domain: server.HOSTNAME,
        path: "/",
      }),
    );
    expect(cookies[0]!.expires).toBeGreaterThan(0);
    expect(cookies[0]!.expires).toBeLessThanOrEqual(expire);
  },
);

it("CO-005 should properly report httpOnly cookie", async ({ context, page, server }) => {
  server.setRoute("/empty.html", (_req, res) => {
    res.setHeader("Set-Cookie", "name=value;HttpOnly; Path=/");
    res.end();
  });
  await page.goto(server.EMPTY_PAGE);
  const cookies = await context.cookies();
  expect(cookies.length).toBe(1);
  expect(cookies[0]!.httpOnly).toBe(true);
});

it('CO-006 should properly report "Strict" sameSite cookie', async ({ context, page, server }) => {
  server.setRoute("/empty.html", (_req, res) => {
    res.setHeader("Set-Cookie", "name=value;SameSite=Strict");
    res.end();
  });
  await page.goto(server.EMPTY_PAGE);
  const cookies = await context.cookies();
  expect(cookies.length).toBe(1);
  expect(cookies[0]!.sameSite).toBe("Strict");
});

it('CO-007 should properly report "Lax" sameSite cookie', async ({ context, page, server }) => {
  server.setRoute("/empty.html", (_req, res) => {
    res.setHeader("Set-Cookie", "name=value;SameSite=Lax");
    res.end();
  });
  await page.goto(server.EMPTY_PAGE);
  const cookies = await context.cookies();
  expect(cookies.length).toBe(1);
  expect(cookies[0]!.sameSite).toBe("Lax");
});

it("CO-008 should get multiple cookies", async ({
  context,
  page,
  server,
  defaultSameSiteCookieValue,
}) => {
  await page.goto(server.EMPTY_PAGE);
  const documentCookie = await page.evaluate(() => {
    document.cookie = "username=John Doe";
    document.cookie = "password=1234";
    return document.cookie.split("; ").sort().join("; ");
  });
  const cookies = new Set(await context.cookies());
  expect(documentCookie).toBe("password=1234; username=John Doe");
  expect(cookies).toEqual(
    new Set([
      {
        name: "password",
        value: "1234",
        domain: server.HOSTNAME,
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: defaultSameSiteCookieValue,
      },
      {
        name: "username",
        value: "John Doe",
        domain: server.HOSTNAME,
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: defaultSameSiteCookieValue,
      },
    ]),
  );
});

it("CO-009 should get cookies from multiple urls", async ({ context }) => {
  await context.addCookies([
    {
      url: "https://foo.com",
      name: "doggo",
      value: "woofs",
      sameSite: "None",
    },
    {
      url: "https://bar.com",
      name: "catto",
      value: "purrs",
      sameSite: "Lax",
    },
    {
      url: "https://baz.com",
      name: "birdo",
      value: "tweets",
      sameSite: "Lax",
    },
  ]);
  const cookies = new Set(await context.cookies(["https://foo.com", "https://baz.com"]));
  expect(cookies).toEqual(
    new Set([
      {
        name: "birdo",
        value: "tweets",
        domain: "baz.com",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "doggo",
        value: "woofs",
        domain: "foo.com",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: "None",
      },
    ]),
  );
});

it("CO-010 should work with subdomain cookie", async ({ context }) => {
  await context.addCookies([
    {
      domain: ".foo.com",
      path: "/",
      name: "doggo",
      value: "woofs",
      sameSite: "Lax",
      secure: true,
    },
  ]);
  expect(await context.cookies("https://foo.com")).toEqual([
    {
      name: "doggo",
      value: "woofs",
      domain: ".foo.com",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  expect(await context.cookies("https://sub.foo.com")).toEqual([
    {
      name: "doggo",
      value: "woofs",
      domain: ".foo.com",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    },
  ]);
});

it(
  "CO-011 should only return cookies that apply to the url",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/43078",
    },
  },
  async ({ context }) => {
    await context.addCookies([
      { name: "hostonly", value: "v", domain: "foo.com", path: "/api" },
      { name: "subdomains", value: "v", domain: ".foo.com", path: "/api" },
      { name: "slash", value: "v", domain: "foo.com", path: "/foo/" },
    ]);
    const names = async (url: string) => (await context.cookies(url)).map((c) => c.name).sort();
    expect(await names("http://foo.com/api")).toEqual(["hostonly", "subdomains"]);
    expect(await names("http://foo.com/api/x")).toEqual(["hostonly", "subdomains"]);
    expect(await names("http://foo.com/apiv2")).toEqual([]);
    expect(await names("http://sub.foo.com/api")).toEqual(["subdomains"]);
    expect(await names("http://notfoo.com/api")).toEqual([]);
    expect(await names("http://foo.com/foo")).toEqual([]);
    expect(await names("http://foo.com/foo/")).toEqual(["slash"]);
    expect(await names("http://foo.com/foo/bar")).toEqual(["slash"]);
  },
);
