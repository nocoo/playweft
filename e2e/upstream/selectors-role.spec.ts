/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Upstream source: microsoft/playwright tests/page/selectors-role.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, test } from "./pageTest";

test("SE-050 should detect roles", async ({ page }) => {
  await page.setContent(`
    <button>Hello</button>
    <select multiple="" size="2"></select>
    <select></select>
    <h3>Heading</h3>
    <details><summary>Hello</summary></details>
    <div role="dialog">I am a dialog</div>
  `);
  expect(
    await page.locator(`role=button`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button>Hello</button>`]);
  expect(
    await page.locator(`role=listbox`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<select multiple="" size="2"></select>`]);
  expect(
    await page.locator(`role=combobox`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<select></select>`]);
  expect(
    await page.locator(`role=heading`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<h3>Heading</h3>`]);
  expect(
    await page.locator(`role=group`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<details><summary>Hello</summary></details>`]);
  expect(
    await page.locator(`role=dialog`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="dialog">I am a dialog</div>`]);
  expect(
    await page.locator(`role=menuitem`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([]);
  expect(
    await page.getByRole("menuitem").evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([]);
});

test("SE-051 should support selected", async ({ page }) => {
  await page.setContent(`
    <select>
      <option>Hi</option>
      <option selected>Hello</option>
    </select>
    <div>
      <div role="option" aria-selected="true">Hi</div>
      <div role="option" aria-selected="false">Hello</div>
    </div>
  `);
  expect(
    await page.locator(`role=option[selected]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<option selected="">Hello</option>`,
    `<div role="option" aria-selected="true">Hi</div>`,
  ]);

  expect(
    await page
      .locator(`role=option[selected=true]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<option selected="">Hello</option>`,
    `<div role="option" aria-selected="true">Hi</div>`,
  ]);
  expect(
    await page
      .getByRole("option", { selected: true })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<option selected="">Hello</option>`,
    `<div role="option" aria-selected="true">Hi</div>`,
  ]);

  expect(
    await page
      .locator(`role=option[selected=false]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<option>Hi</option>`, `<div role="option" aria-selected="false">Hello</div>`]);
  expect(
    await page
      .getByRole("option", { selected: false })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<option>Hi</option>`, `<div role="option" aria-selected="false">Hello</div>`]);
});

test(
  "SE-052 should support checked",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/43662",
    },
  },
  async ({ page }) => {
    await page.setContent(`
      <input type=checkbox>
      <input type=checkbox checked>
      <input type=checkbox indeterminate>
      <div role=checkbox aria-checked="true">Hi</div>
      <div role=checkbox aria-checked="false">Hello</div>
      <div role=checkbox>Unknown</div>
    `);
    await page
      .locator("[indeterminate]")
      .evaluate((input) => ((input as HTMLInputElement).indeterminate = true));

    expect(
      await page
        .locator(`role=checkbox[checked]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox" checked="">`,
      `<div role="checkbox" aria-checked="true">Hi</div>`,
    ]);
    expect(
      await page
        .locator(`role=checkbox[checked=true]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox" checked="">`,
      `<div role="checkbox" aria-checked="true">Hi</div>`,
    ]);
    expect(
      await page
        .getByRole("checkbox", { checked: true })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox" checked="">`,
      `<div role="checkbox" aria-checked="true">Hi</div>`,
    ]);

    expect(
      await page
        .locator(`role=checkbox[checked=false]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox">`,
      `<div role="checkbox" aria-checked="false">Hello</div>`,
      `<div role="checkbox">Unknown</div>`,
    ]);
    expect(
      await page
        .getByRole("checkbox", { checked: false })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox">`,
      `<div role="checkbox" aria-checked="false">Hello</div>`,
      `<div role="checkbox">Unknown</div>`,
    ]);

    expect(
      await page
        .locator(`role=checkbox[checked="mixed"]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([`<input type="checkbox" indeterminate="">`]);
    expect(
      await page.locator(`role=checkbox`).evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<input type="checkbox">`,
      `<input type="checkbox" checked="">`,
      `<input type="checkbox" indeterminate="">`,
      `<div role="checkbox" aria-checked="true">Hi</div>`,
      `<div role="checkbox" aria-checked="false">Hello</div>`,
      `<div role="checkbox">Unknown</div>`,
    ]);

    await page.setContent(`
      <div role="checkbox" aria-checked="True" aria-readonly="True"
        onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked').toLowerCase() !== 'true'))">Remember me</div>
      <button aria-pressed="True">Bold</button>
      <button aria-expanded="True">Menu</button>
      <div role="Button" tabindex="0">Save</div>
    `);
    const checkbox = page.getByRole("checkbox");
    expect(await page.getByRole("checkbox", { checked: true }).count()).toBe(1);
    expect(await page.getByRole("button", { pressed: true }).count()).toBe(1);
    expect(await page.getByRole("button", { expanded: true }).count()).toBe(1);
    expect(await page.getByRole("button", { name: "Save" }).count()).toBe(1);
    await expect(checkbox).toBeChecked();
    await expect(checkbox).not.toBeEditable();
    await expect(page.locator("body")).toMatchAriaSnapshot(`
      - checkbox "Remember me" [checked]
      - button "Bold" [pressed]
      - button "Menu" [expanded]
      - button "Save"
    `);
    await checkbox.check();
    await expect(checkbox).toHaveAttribute("aria-checked", "True");

    await checkbox.evaluate((element) => element.setAttribute("aria-checked", "Mixed"));
    await page
      .getByRole("button", { name: "Bold" })
      .evaluate((element) => element.setAttribute("aria-pressed", "Mixed"));
    expect(await page.locator("role=checkbox[checked=mixed]").count()).toBe(1);
    expect(await page.locator("role=button[pressed=mixed]").count()).toBe(1);
  },
);

test("SE-053 should support pressed", async ({ page }) => {
  await page.setContent(`
    <button>Hi</button>
    <button aria-pressed="true">Hello</button>
    <button aria-pressed="false">Bye</button>
    <button aria-pressed="mixed">Mixed</button>
  `);
  expect(
    await page.locator(`role=button[pressed]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button aria-pressed="true">Hello</button>`]);
  expect(
    await page
      .locator(`role=button[pressed=true]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button aria-pressed="true">Hello</button>`]);
  expect(
    await page
      .getByRole("button", { pressed: true })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button aria-pressed="true">Hello</button>`]);
  expect(
    await page
      .locator(`role=button[pressed=false]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button>Hi</button>`, `<button aria-pressed="false">Bye</button>`]);
  expect(
    await page
      .getByRole("button", { pressed: false })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button>Hi</button>`, `<button aria-pressed="false">Bye</button>`]);
  expect(
    await page
      .locator(`role=button[pressed="mixed"]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button aria-pressed="mixed">Mixed</button>`]);
  expect(
    await page.locator(`role=button`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button>Hi</button>`,
    `<button aria-pressed="true">Hello</button>`,
    `<button aria-pressed="false">Bye</button>`,
    `<button aria-pressed="mixed">Mixed</button>`,
  ]);
});

test("SE-054 should support expanded", async ({ page }) => {
  await page.setContent(`
    <div role="treeitem">Hi</div>
    <div role="treeitem" aria-expanded="true">Hello</div>
    <div role="treeitem" aria-expanded="false">Bye</div>
  `);

  expect(
    await page.locator("role=treeitem").evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<div role="treeitem">Hi</div>`,
    `<div role="treeitem" aria-expanded="true">Hello</div>`,
    `<div role="treeitem" aria-expanded="false">Bye</div>`,
  ]);
  expect(
    await page.getByRole("treeitem").evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<div role="treeitem">Hi</div>`,
    `<div role="treeitem" aria-expanded="true">Hello</div>`,
    `<div role="treeitem" aria-expanded="false">Bye</div>`,
  ]);

  expect(
    await page.locator(`role=treeitem[expanded]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="treeitem" aria-expanded="true">Hello</div>`]);
  expect(
    await page
      .locator(`role=treeitem[expanded=true]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="treeitem" aria-expanded="true">Hello</div>`]);
  expect(
    await page
      .getByRole("treeitem", { expanded: true })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="treeitem" aria-expanded="true">Hello</div>`]);

  expect(
    await page
      .locator(`role=treeitem[expanded=false]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="treeitem" aria-expanded="false">Bye</div>`]);
  expect(
    await page
      .getByRole("treeitem", { expanded: false })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="treeitem" aria-expanded="false">Bye</div>`]);
});

test("SE-055 should support disabled", async ({ page }) => {
  await page.setContent(`
    <button>Hi</button>
    <button disabled>Bye</button>
    <button aria-disabled="true">Hello</button>
    <button aria-disabled="false">Oh</button>
    <fieldset disabled>
      <button>Yay</button>
    </fieldset>
    <select>
      <optgroup disabled>
        <option>one</option>
      </optgroup>
      <optgroup>
        <option>two</option>
      </optgroup>
      <option disabled>three</option>
    </select>
  `);
  expect(
    await page.locator(`role=button[disabled]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button disabled="">Bye</button>`,
    `<button aria-disabled="true">Hello</button>`,
    `<button>Yay</button>`,
  ]);
  expect(
    await page
      .locator(`role=button[disabled=true]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button disabled="">Bye</button>`,
    `<button aria-disabled="true">Hello</button>`,
    `<button>Yay</button>`,
  ]);
  expect(
    await page
      .getByRole("button", { disabled: true })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button disabled="">Bye</button>`,
    `<button aria-disabled="true">Hello</button>`,
    `<button>Yay</button>`,
  ]);
  expect(
    await page
      .locator(`role=button[disabled=false]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button>Hi</button>`, `<button aria-disabled="false">Oh</button>`]);
  expect(
    await page
      .getByRole("button", { disabled: false })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<button>Hi</button>`, `<button aria-disabled="false">Oh</button>`]);
  expect(
    await page
      .getByRole("option", { disabled: true })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<option>one</option>`, `<option disabled="">three</option>`]);
  expect(
    await page
      .getByRole("option", { disabled: false })
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<option>two</option>`]);
  expect(await page.getByRole("option").evaluateAll((els) => els.map((e) => e.outerHTML))).toEqual([
    `<option>one</option>`,
    `<option>two</option>`,
    `<option disabled="">three</option>`,
  ]);
});

test("SE-056 should inherit disabled from the ancestor", async ({ page }) => {
  await page.setContent(`
    <span aria-disabled="true">
      <button>Click me!</button>
    </span>
  `);
  await expect(page.locator("button")).toBeDisabled();

  await page.setContent(`
    <span aria-disabled="true">
      <h1>Heading</h1>
    </span>
  `);
  await expect(page.locator("h1")).not.toBeDisabled();
});

test("SE-057 should support disabled fieldset", async ({ page }) => {
  await page.setContent(`
    <fieldset disabled>
      <input></input>
      <button data-testid="inside-fieldset-element">x</button>
      <legend>
        <button data-testid="inside-legend-element">legend</button>
      </legend>
    </fieldset>

    <fieldset disabled>
      <legend>
        <div>
          <button data-testid="nested-inside-legend-element">x</button>
        </div>
      </legend>
    </fieldset>

    <fieldset disabled>
      <div></div>
      <legend>
        <button data-testid="first-legend-element">x</button>
      </legend>
      <legend>
        <button data-testid="second-legend-element">x</button>
      </legend>
    </fieldset>

    <fieldset disabled>
      <fieldset>
        <button data-testid="deep-button">x</button>
      </fieldset>
    </fieldset>
  `);

  await expect.soft(page.getByTestId("inside-fieldset-element")).toBeDisabled();
  await expect.soft(page.getByTestId("inside-legend-element")).toBeEnabled();
  await expect.soft(page.getByTestId("nested-inside-legend-element")).toBeEnabled();
  await expect.soft(page.getByTestId("first-legend-element")).toBeEnabled();
  await expect.soft(page.getByTestId("second-legend-element")).toBeDisabled();
  await expect.soft(page.getByTestId("deep-button")).toBeDisabled();
});

test("SE-058 should support level", async ({ page }) => {
  await page.setContent(`
    <h1>Hello</h1>
    <h3>Hi</h3>
    <div role="heading" aria-level="5">Bye</div>
  `);
  expect(
    await page.locator(`role=heading[level=1]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<h1>Hello</h1>`]);
  expect(
    await page.getByRole("heading", { level: 1 }).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<h1>Hello</h1>`]);
  expect(
    await page.locator(`role=heading[level=3]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<h3>Hi</h3>`]);
  expect(
    await page.getByRole("heading", { level: 3 }).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<h3>Hi</h3>`]);
  expect(
    await page.locator(`role=heading[level=5]`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<div role="heading" aria-level="5">Bye</div>`]);
});

test("SE-059 should filter hidden, unless explicitly asked for", async ({ page }) => {
  await page.setContent(`
    <button>Hi</button>
    <button hidden>Hello</button>
    <button aria-hidden="true">Yay</button>
    <button aria-hidden="false">Nay</button>
    <button style="visibility:hidden">Bye</button>
    <div style="visibility:hidden">
      <button>Oh</button>
    </div>
    <div style="visibility:hidden">
      <button style="visibility:visible">Still here</button>
    </div>
    <button style="display:none">Never</button>
    <div id=host1></div>
    <div id=host2 style="display:none"></div>

    <input name="one">
    <details>
      <summary>Open form</summary>
      <label>
         Label
         <input name="two">
      </label>
    </details>

    <select>
      <option style="visibility:hidden">One</option>
      <option style="display:none">Two</option>
      <option>Three</option>
    </select>

    <script>
      function addButton(host, text) {
        const root = host.attachShadow({ mode: 'open' });
        const button = document.createElement('button');
        button.textContent = text;
        root.appendChild(button);
      }
      addButton(document.getElementById('host1'), 'Shadow1');
      addButton(document.getElementById('host2'), 'Shadow2');
    </script>
  `);
  expect(
    await page.locator(`role=button`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button>Hi</button>`,
    `<button aria-hidden="false">Nay</button>`,
    `<button style="visibility:visible">Still here</button>`,
    `<button>Shadow1</button>`,
  ]);
  expect(
    await page
      .locator(`role=button[include-hidden]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button>Hi</button>`,
    `<button hidden="">Hello</button>`,
    `<button aria-hidden="true">Yay</button>`,
    `<button aria-hidden="false">Nay</button>`,
    `<button style="visibility:hidden">Bye</button>`,
    `<button>Oh</button>`,
    `<button style="visibility:visible">Still here</button>`,
    `<button style="display:none">Never</button>`,
    `<button>Shadow1</button>`,
    `<button>Shadow2</button>`,
  ]);
  expect(
    await page
      .locator(`role=button[include-hidden=true]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button>Hi</button>`,
    `<button hidden="">Hello</button>`,
    `<button aria-hidden="true">Yay</button>`,
    `<button aria-hidden="false">Nay</button>`,
    `<button style="visibility:hidden">Bye</button>`,
    `<button>Oh</button>`,
    `<button style="visibility:visible">Still here</button>`,
    `<button style="display:none">Never</button>`,
    `<button>Shadow1</button>`,
    `<button>Shadow2</button>`,
  ]);
  expect(
    await page
      .locator(`role=button[include-hidden=false]`)
      .evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([
    `<button>Hi</button>`,
    `<button aria-hidden="false">Nay</button>`,
    `<button style="visibility:visible">Still here</button>`,
    `<button>Shadow1</button>`,
  ]);
  expect(
    await page.locator(`role=textbox`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<input name="one">`]);
  expect(
    await page.locator(`role=option`).evaluateAll((els) => els.map((e) => e.outerHTML)),
  ).toEqual([`<option style="visibility:hidden">One</option>`, `<option>Three</option>`]);
});

test(
  "SE-060 should support name",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/43549",
    },
  },
  async ({ page }) => {
    await page.setContent(`
      <div role="button" aria-label=" Hello "></div>
      <div role="button" aria-label="Hallo"></div>
      <div role="button" aria-label="Hello" aria-hidden="true"></div>
      <div role="button" aria-label="123" aria-hidden="true"></div>
      <div role="button" aria-label='foo"bar' aria-hidden="true"></div>

      <span id="title">Chosen name</span>
      <div role="group" aria-labelledby="title"></div>
    `);

    const group = page.getByRole("group");
    await expect(group).toMatchAriaSnapshot(`- group "Chosen name"`);

    expect(
      await page
        .locator(`role=button[name="Hello"]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([`<div role="button" aria-label=" Hello "></div>`]);
    expect(
      await page
        .locator(`role=button[name=" \n Hello "]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([`<div role="button" aria-label=" Hello "></div>`]);
    expect(
      await page
        .getByRole("button", { name: "Hello" })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([`<div role="button" aria-label=" Hello "></div>`]);

    expect(
      await page
        .locator(`role=button[name*="all"]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([`<div role="button" aria-label="Hallo"></div>`]);

    expect(
      await page
        .locator(`role=button[name=/^H[ae]llo$/]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hallo"></div>`,
    ]);
    expect(
      await page
        .getByRole("button", { name: /^H[ae]llo$/ })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hallo"></div>`,
    ]);

    expect(
      await page
        .locator(`role=button[name=/h.*o/i]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hallo"></div>`,
    ]);
    expect(
      await page
        .getByRole("button", { name: /h.*o/i })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hallo"></div>`,
    ]);

    expect(
      await page
        .locator(`role=button[name="Hello"][include-hidden]`)
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hello" aria-hidden="true"></div>`,
    ]);
    expect(
      await page
        .getByRole("button", { name: "Hello", includeHidden: true })
        .evaluateAll((els) => els.map((e) => e.outerHTML)),
    ).toEqual([
      `<div role="button" aria-label=" Hello "></div>`,
      `<div role="button" aria-label="Hello" aria-hidden="true"></div>`,
    ]);
  },
);
