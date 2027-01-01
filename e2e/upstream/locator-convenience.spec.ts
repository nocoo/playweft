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
 *   - tests/page/locator-convenience.spec.ts
 *   - tests/page/locator-is-visible.spec.ts
 *   - tests/page/locator-list.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, test as it } from "./pageTest";

it("LO-057 should have a nice preview", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);
  const outer = page.locator("#outer");
  const inner = outer.locator("#inner");
  const check = page.locator("#check");
  expect.soft(String(outer)).toBe(`locator('#outer')`);
  expect.soft(String(inner)).toBe(`locator('#outer').locator('#inner')`);
  expect.soft(String(check)).toBe(`locator('#check')`);
});

it("LO-058 getAttribute should work", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);
  const locator = page.locator("#outer");
  expect(await locator.getAttribute("name")).toBe("value");
  expect(await locator.getAttribute("foo")).toBe(null);
});

it("LO-059 inputValue should work", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);

  await page.locator("#select").selectOption("foo");
  expect(await page.locator("#select").inputValue()).toBe("foo");

  await page.locator("#textarea").fill("text value");
  expect(await page.locator("#textarea").inputValue()).toBe("text value");

  await page.locator("#input").fill("input value");
  const locator = page.locator("#input");
  expect(await locator.inputValue()).toBe("input value");

  const locator2 = page.locator("#inner");
  expect(await locator2.inputValue().catch((e) => e.message)).toContain(
    "Node is not an <input>, <textarea> or <select> element",
  );
});

it("LO-060 innerHTML should work", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);
  const locator = page.locator("#outer");
  expect(await locator.innerHTML()).toBe('<div id="inner">Text,\nmore text</div>');
});

it("LO-061 innerText should work", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);
  const locator = page.locator("#inner");
  expect(await locator.innerText()).toBe("Text, more text");
});

it("LO-062 innerText should throw on SVGElement", async ({ page }) => {
  await page.setContent(`<svg>text</svg>`);
  const locator = page.locator("svg");
  const error = await locator.innerText().catch((e) => e);
  expect(error.message).toContain("Node is not an HTMLElement");
});

it("LO-064 textContent should work", async ({ page, server }) => {
  await page.goto(`${server.PREFIX}/dom.html`);
  const locator = page.locator("#inner");
  expect(await locator.textContent()).toBe("Text,\nmore text");
});

it("LO-065 isEnabled and isDisabled should work", async ({ page }) => {
  await page.setContent(`
    <button disabled>button1</button>
    <button>button2</button>
    <div>div</div>
  `);
  const div = page.locator("div");
  expect(await div.isEnabled()).toBe(true);
  expect(await div.isDisabled()).toBe(false);
  const button1 = page.locator(':text("button1")');
  expect(await button1.isEnabled()).toBe(false);
  expect(await button1.isDisabled()).toBe(true);
  const button2 = page.locator(':text("button2")');
  expect(await button2.isEnabled()).toBe(true);
  expect(await button2.isDisabled()).toBe(false);
});

it("LO-066 isEditable should work", async ({ page }) => {
  await page.setContent(`
    <input id=input1 disabled>
    <textarea></textarea>
    <input id=input2>
    <div contenteditable="true"></div>
    <span id=span1 role=textbox aria-readonly=true></span>
    <span id=span2 role=textbox></span>
    <button>button</button>
  `);
  await page.locator("textarea").evaluate((t) => ((t as HTMLTextAreaElement).readOnly = true));
  const input1 = page.locator("#input1");
  expect(await input1.isEditable()).toBe(false);
  const input2 = page.locator("#input2");
  expect(await input2.isEditable()).toBe(true);
  const textarea = page.locator("textarea");
  expect(await textarea.isEditable()).toBe(false);
  expect(await page.locator("div").isEditable()).toBe(true);
  expect(await page.locator("#span1").isEditable()).toBe(false);
  expect(await page.locator("#span2").isEditable()).toBe(true);
  const error = await page
    .locator("button")
    .isEditable()
    .catch((e) => e);
  expect(error.message).toContain(
    "Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]",
  );
});

it("LO-067 isChecked should work", async ({ page }) => {
  await page.setContent(`<input type='checkbox' checked><div>Not a checkbox</div>`);
  const element = page.locator("input");
  expect(await element.isChecked()).toBe(true);
  await element.evaluate((input) => ((input as HTMLInputElement).checked = false));
  expect(await element.isChecked()).toBe(false);
  const error = await page
    .locator("div")
    .isChecked()
    .catch((e) => e);
  expect(error.message).toContain("Not a checkbox or radio button");
});

it("LO-068 isChecked should work for indeterminate input", async ({ page }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/20190",
  });

  await page.setContent(`<input type="checkbox" checked>`);
  await page.locator("input").evaluate((e) => ((e as HTMLInputElement).indeterminate = true));

  expect(await page.locator("input").isChecked()).toBe(true);
  await expect(page.locator("input")).toBeChecked();

  await page.locator("input").uncheck();

  expect(await page.locator("input").isChecked()).toBe(false);
  await expect(page.locator("input")).not.toBeChecked();
});

it("LO-069 allTextContents should work", async ({ page }) => {
  await page.setContent(`<div>A</div><div>B</div><div>C</div>`);
  expect(await page.locator("div").allTextContents()).toEqual(["A", "B", "C"]);
});

it("LO-070 allInnerTexts should work", async ({ page }) => {
  await page.setContent(`<div>A</div><div>B</div><div>C</div>`);
  expect(await page.locator("div").allInnerTexts()).toEqual(["A", "B", "C"]);
});

it("LO-071 should return page", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/dom.html");
  const outer = page.locator("#outer");
  expect(outer.page()).toBe(page);

  const inner = outer.locator("#inner");
  expect(inner.page()).toBe(page);

  const mainLoc = page.mainFrame().locator("div");
  expect(mainLoc.page()).toBe(page);
});

it("LO-072 description should return null for locator without description", async ({ page }) => {
  const locator = page.locator("button");
  expect(locator.description()).toBe(null);
});

it("LO-073 description should return description for locator with simple description", async ({
  page,
}) => {
  const locator = page.locator("button").describe("Submit button");
  expect(locator.description()).toBe("Submit button");
});

it("LO-074 description should return description with special characters", async ({ page }) => {
  const locator = page.locator("div").describe("Button with \"quotes\" and 'apostrophes'");
  expect(locator.description()).toBe("Button with \"quotes\" and 'apostrophes'");
});

it("LO-075 description should return description for chained locators", async ({ page }) => {
  const locator = page.locator("form").locator("input").describe("Form input field");
  expect(locator.description()).toBe("Form input field");
});

it("LO-076 description should return description for locator with multiple describe calls", async ({
  page,
}) => {
  const locator1 = page.locator("foo").describe("First description");
  expect(locator1.description()).toBe("First description");
  const locator2 = locator1.locator("button").describe("Second description");
  expect(locator2.description()).toBe("Second description");
  const locator3 = locator2.locator("button");
  expect(locator3.description()).toBe(null);
});

it("LO-077 toString() returns formatted locator", async ({ page }) => {
  const locator = page.getByRole("button", { name: "Submit" });
  expect(locator.toString()).toBe(`getByRole('button', { name: 'Submit' })`);
  expect(locator.description()).toBe(null);
});

it("LO-078 toString() prefers description", async ({ page }) => {
  const locator = page.getByRole("button", { name: "Submit" }).describe("Submit button");
  expect(locator.toString()).toBe(`Submit button`);
  expect(locator.toString()).toBe(locator.description());
});

it(
  "LO-115 isVisible and isHidden should work",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/44498",
    },
  },
  async ({ page }) => {
    await page.setContent(`<div>Hi</div><span></span><form><input name="checkVisibility"></form>`);

    const div = page.locator("div");
    expect(await div.isVisible()).toBe(true);
    expect(await div.isHidden()).toBe(false);

    const span = page.locator("span");
    expect(await span.isVisible()).toBe(false);
    expect(await span.isHidden()).toBe(true);

    expect(await page.locator("no-such-element").isVisible()).toBe(false);
    expect(await page.locator("no-such-element").isHidden()).toBe(true);

    expect(await page.locator("form").isVisible()).toBe(true);
  },
);

it("LO-116 isVisible should be true for opacity:0", async ({ page }) => {
  await page.setContent(`<div style="opacity:0">Hi</div>`);
  await expect(page.locator("div")).toBeVisible();
});

it("LO-117 isVisible should be true for element outside view", async ({ page }) => {
  await page.setContent(`<div style="position: absolute; left: -1000px">Hi</div>`);
  await expect(page.locator("div")).toBeVisible();
});

it("LO-118 isVisible and isHidden should work with details", async ({ page }) => {
  it.info().annotations.push({
    type: "issue",
    description: "https://github.com/microsoft/playwright/issues/10674",
  });
  await page.setContent(`<details>
    <summary>click to open</summary>
      <ul>
        <li>hidden item 1</li>
        <li>hidden item 2</li>
        <li>hidden item 3</li>
      </ul>
  </details>`);

  await expect(page.locator("ul")).toBeHidden();
});

it("LO-119 isVisible and isHidden should work with nested details", async ({ page }) => {
  await page.setContent(`<details>
    <summary>outer</summary>
    <details open>
      <summary>inner</summary>
      <button>hidden button</button>
    </details>
  </details>`);

  await expect(page.locator("summary", { hasText: "outer" })).toBeVisible();
  await expect(page.locator("summary", { hasText: "inner" })).toBeHidden();
  await expect(page.locator("button")).toBeHidden();
  await expect(page.getByRole("button")).toHaveCount(0);
});

it("LO-120 isVisible and isHidden should work with unslotted content", async ({ page }) => {
  await page.setContent(`
    <div id=unslotted><span>hidden 1</span><div><span>hidden 2</span></div></div>
    <div id=slotted><span>visible</span></div>
    <script>
      unslotted.attachShadow({ mode: 'open' }).innerHTML = 'nothing to see here';
      slotted.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
    </script>
  `);

  await expect(page.locator("span", { hasText: "hidden 1" })).toBeHidden();
  await expect(page.locator("span", { hasText: "hidden 2" })).toBeHidden();
  await expect(page.locator("span", { hasText: "visible" })).toBeVisible();
});

it("LO-121 isVisible and isHidden should work with list box options", async ({ page }) => {
  await page.setContent(`
    <select multiple>
      <option>visible 1</option>
      <optgroup label="group"><option>visible 2</option></optgroup>
      <option hidden>hidden 1</option>
      <optgroup label="hidden group" style="display:none"><option>hidden 2</option></optgroup>
    </select>
    <select size=3><option>visible 3</option></select>
    <select multiple style="display:none"><option>hidden 3</option></select>
  `);

  for (const name of ["visible 1", "visible 2", "visible 3"]) {
    await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
  }
  for (const text of ["hidden 1", "hidden 2", "hidden 3"]) {
    await expect(page.locator("option", { hasText: text })).toBeHidden();
  }
});

it("LO-122 isVisible inside a button", async ({ page }) => {
  await page.setContent(`<button><span></span>a button</button>`);
  const span = page.locator("span");
  expect(await span.isVisible()).toBe(false);
  expect(await span.isHidden()).toBe(true);
  await expect(span).not.toBeVisible();
  await expect(span).toBeHidden();
  await span.waitFor({ state: "hidden" });
  await page.locator("button").waitFor({ state: "visible" });
});

it("LO-123 isVisible inside a role=button", async ({ page }) => {
  await page.setContent(`<div role=button><span></span>a button</div>`);
  const span = page.locator("span");
  expect(await span.isVisible()).toBe(false);
  expect(await span.isHidden()).toBe(true);
  await expect(span).not.toBeVisible();
  await expect(span).toBeHidden();
  await span.waitFor({ state: "hidden" });
  await page.locator("[role=button]").waitFor({ state: "visible" });
});

it("LO-124 isVisible during navigation should not throw", async ({ page, server }) => {
  for (let i = 0; i < 8; i++) {
    await page
      .setContent(
        `
      <script>
        setTimeout(() => {
          window.location.href = ${JSON.stringify(server.EMPTY_PAGE)};
        }, Math.random() * 20);
      </script>
    `,
      )
      .catch(() => {});
    expect(await page.locator("div").isVisible()).toBe(false);
  }
});

it("LO-125 isVisible with invalid selector should throw", async ({ page }) => {
  const error = await page
    .locator("hey=what")
    .isVisible()
    .catch((e) => e);
  expect(error.message).toContain('Unknown engine "hey" while parsing selector hey=what');
});

it("LO-126 locator.all should work", async ({ page }) => {
  await page.setContent(`<div><p>A</p><p>B</p><p>C</p></div>`);
  const texts: Array<string | null> = [];
  for (const p of await page.locator("div >> p").all()) {
    texts.push(await p.textContent());
  }
  expect(texts).toEqual(["A", "B", "C"]);
});
