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
 *   - tests/page/page-history.spec.ts
 *   - tests/page/page-goto.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import type { ServerResponse } from "node:http";
import { expect, test as it } from "./pageTest";

it("NA-041 should work when navigating to data url", async ({ page }) => {
  const response = await page.goto("data:text/html,hello");
  expect(response).toBe(null);
});

it("NA-042 should work when navigating to 404", async ({ page, server }) => {
  const response = await page.goto(server.PREFIX + "/not-found");
  expect(response).not.toBe(null);
  expect(response!.ok()).toBe(false);
  expect(response!.status()).toBe(404);
});

it("NA-047 should navigate to dataURL and not fire dataURL requests", async ({ page }) => {
  const requests: unknown[] = [];
  page.on("request", (request) => requests.push(request));
  const dataURL = "data:text/html,<div>yo</div>";
  const response = await page.goto(dataURL);
  expect(response).toBe(null);
  expect(requests.length).toBe(0);
});

it("NA-071 page.goBack should work @smoke", async ({ page, server }) => {
  expect(await page.goBack()).toBe(null);

  await page.goto(server.EMPTY_PAGE);
  await page.goto(server.PREFIX + "/grid.html");

  let response = await page.goBack();
  expect(response!.ok()).toBe(true);
  expect(response!.url()).toContain(server.EMPTY_PAGE);

  response = await page.goForward();
  expect(response!.ok()).toBe(true);
  expect(response!.url()).toContain("/grid.html");

  response = await page.goForward();
  expect(response).toBe(null);
});

it("NA-072 page.goBack should work with HistoryAPI", async ({ page, server }) => {
  await page.goto(server.EMPTY_PAGE);
  await page.evaluate(() => {
    history.pushState({}, "", "/first.html");
    history.pushState({}, "", "/second.html");
  });
  expect(page.url()).toBe(server.PREFIX + "/second.html");

  await page.goBack();
  expect(page.url()).toBe(server.PREFIX + "/first.html");
  await page.goBack();
  expect(page.url()).toBe(server.EMPTY_PAGE);
  await page.goForward();
  expect(page.url()).toBe(server.PREFIX + "/first.html");
});

it("NA-075 page.reload should work", async ({ page, server }) => {
  await page.goto(server.EMPTY_PAGE);
  await page.evaluate(() => ((window as any)._foo = 10));
  await page.reload();
  expect(await page.evaluate(() => (window as any)._foo)).toBe(undefined);
});

it("NA-076 page.reload should work with data url", async ({ page }) => {
  await page.goto("data:text/html,hello");
  expect(await page.content()).toContain("hello");
  expect(await page.reload()).toBe(null);
  expect(await page.content()).toContain("hello");
});

it("NA-078 page.reload should not resolve with same-document navigation", async ({
  page,
  server,
}) => {
  await page.goto(server.EMPTY_PAGE);
  await page.evaluate("1");

  let response!: ServerResponse;
  server.setRoute("/empty.html", (_req, res) => {
    response = res;
  });
  const requestPromise = server.waitForRequest("/empty.html");

  page
    .evaluate(() => {
      window.history.pushState({}, "");
    })
    .catch(() => {});

  const reloadPromise = page.reload();

  page
    .evaluate(() => {
      window.history.pushState({}, "");
    })
    .catch(() => {});

  await requestPromise;
  response.end("hello");

  const gotResponse = await reloadPromise;
  expect(await gotResponse!.text()).toBe("hello");
});

it("NA-079 page.reload should work with same origin redirect", async ({ page, server }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/16147",
  });
  await page.goto(server.EMPTY_PAGE);
  server.setRedirect("/empty.html", server.PREFIX + "/title.html");
  await page.reload();
  await expect(page).toHaveURL(server.PREFIX + "/title.html");
});

it("NA-080 page.reload should work with cross-origin redirect", async ({ page, server }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/16147",
  });
  await page.goto(server.EMPTY_PAGE);
  server.setRedirect("/empty.html", server.CROSS_PROCESS_PREFIX + "/title.html");
  await page.reload();
  await expect(page).toHaveURL(server.CROSS_PROCESS_PREFIX + "/title.html");
});

it("NA-081 page.reload should work on a page with a hash", async ({ page, server }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/21145",
  });
  await page.goto(server.EMPTY_PAGE + "#hash");
  await page.reload();
  await expect(page).toHaveURL(server.EMPTY_PAGE + "#hash");
});

it("NA-082 page.reload should work on a page with a hash at the end", async ({ page, server }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/21430",
  });
  await page.goto(server.EMPTY_PAGE + "#");
  await page.reload();
  await expect(page).toHaveURL(server.EMPTY_PAGE + "#");
});
