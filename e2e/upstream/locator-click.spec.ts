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
 * Upstream source: microsoft/playwright tests/page/locator-click.spec.ts & tests/page/page-click.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, test as it } from "./pageTest";

it("LO-052 should work @smoke", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/button.html");
  const button = page.locator("button");
  await button.click();
  expect(await page.evaluate(() => (window as any).result)).toBe("Clicked");
});

it("LO-053 should work with Node removed", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/button.html");
  await page.evaluate(() => delete (window as any).Node);
  const button = page.locator("button");
  await button.click();
  expect(await page.evaluate(() => (window as any).result)).toBe("Clicked");
});

it("LO-054 should double click the button", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/button.html");
  await page.evaluate(() => {
    (window as any).double = false;
    const button = document.querySelector("button")!;
    button.addEventListener("dblclick", () => {
      (window as any).double = true;
    });
  });
  const button = page.locator("button");
  await button.dblclick();
  expect(await page.evaluate("double")).toBe(true);
  expect(await page.evaluate("result")).toBe("Clicked");
});

it("LO-055 should click if the target element is removed in pointerup event", async ({ page }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/21995",
  });
  await page.setContent(`<button id=clickme>Clickable</button>`);
  await page
    .locator("#clickme")
    .evaluate((element) => element.addEventListener("pointerup", () => element.remove(), false));
  await page.locator("#clickme").click();
});

it("LO-056 should click if the target element is removed in pointerdown event", async ({
  page,
}) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/21995",
  });
  await page.setContent(`<button id=clickme>Clickable</button>`);
  await page
    .locator("#clickme")
    .evaluate((element) => element.addEventListener("pointerdown", () => element.remove(), false));
  await page.locator("#clickme").click();
});

it("CL-001 should click offscreen buttons after scrolling into view", async ({ page, server }) => {
  const messages: string[] = [];
  page.on("console", (msg) => messages.push(msg.text()));
  await page.goto(server.PREFIX + "/offscreenbuttons.html");
  for (let i = 0; i < 11; ++i) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator(`#btn${i}`).click();
  }
  expect(messages).toEqual([
    "button #0 clicked",
    "button #1 clicked",
    "button #2 clicked",
    "button #3 clicked",
    "button #4 clicked",
    "button #5 clicked",
    "button #6 clicked",
    "button #7 clicked",
    "button #8 clicked",
    "button #9 clicked",
    "button #10 clicked",
  ]);
});

it("CL-023 should click wrapped links", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/wrappedlink.html");
  await page.locator("a").click();
  expect(await page.evaluate("__clicked")).toBe(true);
});

it("CL-003 should click button inside shadow dom", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/shadow.html");
  await page.locator("button").click();
  expect(await page.evaluate("clicked")).toBe(true);
});

it("CL-004 should wait for button to become enabled before clicking", async ({ page }) => {
  await page.setContent(`<button id="btn" disabled onclick="window.__done = true">Go</button>`);
  let clicked = false;
  const clickPromise = page
    .locator("#btn")
    .click()
    .then(() => {
      clicked = true;
    });
  await page.waitForTimeout(80);
  expect(clicked).toBe(false);
  await page.evaluate(() => {
    (document.getElementById("btn") as HTMLButtonElement).disabled = false;
  });
  await clickPromise;
  expect(clicked).toBe(true);
  expect(await page.evaluate(() => (window as any).__done)).toBe(true);
});

it("CL-005 should wait for obscuring overlay to be removed before clicking", async ({ page }) => {
  await page.setContent(`
    <button id="btn" style="position:fixed;left:20px;top:20px;width:100px;height:40px" onclick="window.__hit = true">Target</button>
    <div id="cover" style="position:fixed;left:0;top:0;width:200px;height:200px;background:red"></div>
  `);
  let clicked = false;
  const clickPromise = page
    .locator("#btn")
    .click()
    .then(() => {
      clicked = true;
    });
  await page.waitForTimeout(80);
  expect(clicked).toBe(false);
  await page.evaluate(() => document.getElementById("cover")!.remove());
  await clickPromise;
  expect(await page.evaluate(() => (window as any).__hit)).toBe(true);
});

it("CL-031 should fire contextmenu event on right click and click after right click", async ({
  page,
  server,
}) => {
  await page.goto(server.PREFIX + "/input/scrollable.html");
  await page.locator("#button-8").click({ button: "right" });
  expect(await page.evaluate(() => document.querySelector("#button-8")!.textContent)).toBe(
    "context menu",
  );

  await page.setContent(`
    <button>Click me</button>
    <script>
      const button = document.querySelector('button');
      button.addEventListener('click', () => button.textContent = 'Clicked!');
      button.addEventListener('auxclick', (e) => { window.__auxBtn = e.button; });
    </script>
  `);
  await page.getByRole("button").click({ button: "middle" });
  expect(await page.evaluate(() => (window as any).__auxBtn)).toBe(1);
  await page.getByRole("button").click({ button: "right" });
  await page.getByRole("button").click();
  await expect(page.getByRole("button")).toHaveText("Clicked!");
});

it("CL-007 trial click should verify actionability without dispatching click", async ({ page }) => {
  await page.setContent(`<button id="btn" onclick="window.__clicked = true">Trial</button>`);
  await page.locator("#btn").click({ trial: true });
  expect(await page.evaluate(() => Boolean((window as any).__clicked))).toBe(false);
});
