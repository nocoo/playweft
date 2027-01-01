/**
 * Copyright 2017-2018 Google Inc. All rights reserved.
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
 *   - tests/page/page-fill.spec.ts
 *   - tests/page/page-check.spec.ts
 *   - tests/page/page-select-option.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, rafraf, test as it } from "./pageTest";

it("FI-001 should fill textarea @smoke", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  await page.locator("textarea").fill("some value");
  expect(await page.evaluate(() => (window as any).result)).toBe("some value");
});

it("FI-002 should fill input", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  await page.locator("input").fill("some value");
  expect(await page.evaluate(() => (window as any).result)).toBe("some value");
});

it("FI-003 should throw on unsupported inputs", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  for (const type of ["button", "checkbox", "file", "image", "radio", "reset", "submit"]) {
    await page.locator("input").evaluate((input, t) => input.setAttribute("type", t), type);
    let error: any = null;
    await page
      .locator("input")
      .fill("")
      .catch((e) => (error = e));
    expect(error.message).toContain(`Input of type "${type}" cannot be filled`);
  }
});

it("FI-004 should fill different input types", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  for (const type of ["password", "search", "tel", "text", "url", "invalid-type"]) {
    await page.locator("input").evaluate((input, t) => input.setAttribute("type", t), type);
    await page.locator("input").fill("text " + type);
    expect(await page.evaluate(() => (window as any).result)).toBe("text " + type);
  }
});

it(
  "FI-005 should fill range input",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/43328",
    },
  },
  async ({ page }) => {
    await page.setContent("<input type=range min=0 max=100 value=50>");
    await page.locator("input").fill("42");
    expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
      "42",
    );
    for (const [value, expected] of [
      ["42.0", 42],
      ["1e1", 10],
    ] as const) {
      await page.locator("input").fill(value);
      expect(
        await page.locator("input").evaluate((input) => (input as HTMLInputElement).valueAsNumber),
      ).toBe(expected);
    }
  },
);

it("FI-006 should fill color input", async ({ page }) => {
  await page.setContent('<input type=color value="#e66465">');
  await page.locator("input").fill("#aaaaaa");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "#aaaaaa",
  );
});

it("FI-007 should fill color input case insensitive", async ({ page }) => {
  await page.setContent('<input type=color value="#e66465">');
  await page.locator("input").fill("#AbCd00");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "#abcd00",
  );
});

it("FI-008 should fill date input after clicking", async ({ page }) => {
  await page.setContent("<input type=date>");
  await page.locator("input").click();
  await page.locator("input").fill("2020-03-02");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "2020-03-02",
  );
});

for (const [type, value] of Object.entries({
  color: "#aaaaaa",
  date: "2020-03-02",
  time: "13:15",
  "datetime-local": "2020-03-02T13:15:30",
  month: "2020-03",
  range: "42",
  week: "2020-W50",
})) {
  it(`FI-009 input event.composed should be true and cross shadow dom boundary - ${type}`, async ({
    page,
    server,
  }) => {
    it.info().annotations.push({
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/28726",
    });
    await page.goto(server.EMPTY_PAGE);
    await page.setContent(`<body><script>
      const div = document.createElement('div');
      const shadowRoot = div.attachShadow({mode: 'open'});
      shadowRoot.innerHTML = '<input type=${type}></input>';
      document.body.appendChild(div);
    </script></body>`);
    await page.locator("body").evaluate((select) => {
      (window as any).firedBodyEvents = [];
      for (const event of ["input", "change"]) {
        select.addEventListener(
          event,
          (e) => {
            (window as any).firedBodyEvents.push(e.type + ":" + e.composed);
          },
          false,
        );
      }
    });

    await page.locator("input").evaluate((select) => {
      (window as any).firedEvents = [];
      for (const event of ["input", "change"]) {
        select.addEventListener(
          event,
          (e) => {
            (window as any).firedEvents.push(e.type + ":" + e.composed);
          },
          false,
        );
      }
    });
    await page.locator("input").fill(value);

    expect(await page.evaluate(() => (window as any).firedEvents)).toEqual([
      "input:true",
      "change:false",
    ]);
    expect(await page.evaluate(() => (window as any).firedBodyEvents)).toEqual(["input:true"]);
  });
}

it("FI-010 should fill time input", async ({ page }) => {
  await page.setContent("<input type=time>");
  await page.locator("input").fill("13:15");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "13:15",
  );
});

it("FI-011 should fill month input", async ({ page }) => {
  await page.setContent("<input type=month>");
  await page.locator("input").fill("2020-07");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "2020-07",
  );
});

it("FI-012 should fill week input", async ({ page }) => {
  await page.setContent("<input type=week>");
  await page.locator("input").fill("2020-W50");
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
    "2020-W50",
  );
});

it(
  "FI-013 should fill datetime-local input",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/43370",
    },
  },
  async ({ page }) => {
    await page.setContent("<input type=datetime-local>");
    await page.locator("input").fill("2020-03-02T05:15");
    expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
      "2020-03-02T05:15",
    );
    await page.locator("input").fill("2020-03-02T06:20:00");
    expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).value)).toBe(
      "2020-03-02T06:20",
    );
  },
);

it("FI-014 should fill contenteditable", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  await page.locator("div[contenteditable]").fill("some value");
  expect(await page.locator("div[contenteditable]").evaluate((div) => div.textContent)).toBe(
    "some value",
  );
});

it("FI-015 should fill contenteditable with new lines", async ({ page, server }) => {
  await page.goto(server.EMPTY_PAGE);
  await page.setContent(`<div contenteditable="true"></div>`);
  await page.locator("div[contenteditable]").fill("John\nDoe");
  expect(await page.locator("div[contenteditable]").innerText()).toBe("John\nDoe");
});

it("FI-016 should not double-fill in contenteditable with beforeinput handler", async ({
  page,
}) => {
  await page.setContent(`
    <div id="editor" contenteditable="true"></div>
    <script>
      const editor = document.getElementById('editor');
      editor.addEventListener('beforeinput', (event) => {
        event.preventDefault();
        editor.textContent = event.data;
      });
    </script>
  `);

  const locator = page.locator("#editor");
  const testValue = "Playwright";
  await locator.fill(testValue);
  await expect(locator).toHaveText(testValue);
});

it("FI-017 should fill elements with existing value and selection", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");

  await page
    .locator("input")
    .evaluate((input) => ((input as HTMLInputElement).value = "value one"));
  await page.locator("input").fill("another value");
  expect(await page.evaluate(() => (window as any).result)).toBe("another value");

  await page.locator("input").evaluate((input) => {
    (input as HTMLInputElement).selectionStart = 1;
    (input as HTMLInputElement).selectionEnd = 2;
  });
  await page.locator("input").fill("maybe this one");
  expect(await page.evaluate(() => (window as any).result)).toBe("maybe this one");

  await page.locator("div[contenteditable]").evaluate((div) => {
    div.innerHTML = "some text <span>some more text<span> and even more text";
    const range = document.createRange();
    range.selectNodeContents(div.querySelector("span")!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.locator("div[contenteditable]").fill("replace with this");
  expect(await page.locator("div[contenteditable]").evaluate((div) => div.textContent)).toBe(
    "replace with this",
  );
});

it("FI-018 should throw nice error when element is not an <input>", async ({ page }) => {
  let error: any = null;
  await page.setContent(`<select><option>value1</option></select>`);
  await page
    .locator("select")
    .fill("")
    .catch((e) => (error = e));
  expect(error.message).toContain(
    "Error: Element is not an <input>, <textarea> or [contenteditable] element\nCall log:",
  );
});

it("FI-019 should throw if passed a non-string value", async ({ page, server }) => {
  let error: any = null;
  await page.goto(server.PREFIX + "/input/textarea.html");
  await page
    .locator("textarea")
    // @ts-expect-error fill only accepts string values
    .fill(123)
    .catch((e) => (error = e));
  expect(error.message).toContain("value: expected string, got number");
});

it("FI-020 should retry on disabled element", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/textarea.html");
  await page.locator("input").evaluate((i) => ((i as HTMLInputElement).disabled = true));
  let done = false;

  const promise = page
    .locator("input")
    .fill("some value")
    .then(() => (done = true));
  await rafraf(page, 5);
  expect(done).toBe(false);
  expect(await page.evaluate(() => (window as any).result)).toBe("");

  await page.locator("input").evaluate((i) => ((i as HTMLInputElement).disabled = false));
  await promise;
  expect(await page.evaluate(() => (window as any).result)).toBe("some value");
});

it("CH-001 should check the box @smoke", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox'></input>`);
  await page.locator("input").check();
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(true);
});

it("CH-002 should not check the checked box", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox' checked></input>`);
  await page.locator("input").check();
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(true);
});

it("CH-003 should uncheck the box", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox' checked></input>`);
  await page.locator("input").uncheck();
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(false);
});

it("CH-004 should not uncheck the unchecked box", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox'></input>`);
  await page.locator("input").uncheck();
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(false);
});

it("CH-005 should check radio", async ({ page }) => {
  await page.setContent(`
    <input type='radio'>one</input>
    <input id='two' type='radio'>two</input>
    <input type='radio'>three</input>`);
  await page.locator("#two").check();
  expect(await page.evaluate(() => (window as any).two.checked)).toBe(true);
});

it("CH-006 should check radio by aria role", async ({ page }) => {
  await page.setContent(`<div role='radio' id='checkbox'>CHECKBOX</div>
    <script>
      checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'true'));
    </script>`);
  await page.locator("div").check();
  expect(await page.evaluate(() => (window as any).checkbox.getAttribute("aria-checked"))).toBe(
    "true",
  );
});

it("CH-007 should uncheck radio by aria role", async ({ page }) => {
  await page.setContent(`<div role='radio' id='checkbox' aria-checked="true">CHECKBOX</div>
    <script>
      checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'false'));
    </script>`);
  await page.locator("div").uncheck();
  expect(await page.evaluate(() => (window as any).checkbox.getAttribute("aria-checked"))).toBe(
    "false",
  );
});

it("CH-008 should check the box by aria role", async ({ page }) => {
  for (const role of [
    "checkbox",
    "menuitemcheckbox",
    "option",
    "radio",
    "switch",
    "menuitemradio",
    "treeitem",
  ]) {
    await it.step(`role=${role}`, async () => {
      await page.setContent(`<div role='${role}' id='checkbox'>CHECKBOX</div>
        <script>
          checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'true'));
        </script>`);
      await page.locator("div").check();
      expect(await page.evaluate(() => (window as any).checkbox.getAttribute("aria-checked"))).toBe(
        "true",
      );
    });
  }
});

it("CH-009 should uncheck the box by aria role", async ({ page }) => {
  for (const role of [
    "checkbox",
    "menuitemcheckbox",
    "option",
    "radio",
    "switch",
    "menuitemradio",
    "treeitem",
  ]) {
    await it.step(`role=${role}`, async () => {
      await page.setContent(`<div role='${role}' id='checkbox' aria-checked="true">CHECKBOX</div>
        <script>
          checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'false'));
        </script>`);
      await page.locator("div").uncheck();
      expect(await page.evaluate(() => (window as any).checkbox.getAttribute("aria-checked"))).toBe(
        "false",
      );
    });
  }
});

it("CH-010 should throw when not a checkbox", async ({ page }) => {
  await page.setContent(`<div>Check me</div>`);
  const error = await page
    .locator("div")
    .check()
    .catch((e) => e);
  expect(error.message).toContain("Not a checkbox or radio button");
});

it("CH-011 should throw when not a checkbox 2", async ({ page }) => {
  await page.setContent(`<div role=button>Check me</div>`);
  const error = await page
    .locator("div")
    .check()
    .catch((e) => e);
  expect(error.message).toContain("Not a checkbox or radio button");
});

it("CH-012 should check the box inside a button", async ({ page }) => {
  await page.setContent(`<div role='button'><input type='checkbox'></div>`);
  await page.locator("input").check();
  expect(await page.locator("input").evaluate((input) => (input as HTMLInputElement).checked)).toBe(
    true,
  );
  expect(await page.locator("input").isChecked()).toBe(true);
});

it("CH-014 trial run should not check", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox'></input>`);
  await page.locator("input").check({ trial: true });
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(false);
});

it("CH-015 trial run should not uncheck", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox' checked></input>`);
  await page.locator("input").uncheck({ trial: true });
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(true);
});

it("CH-016 should check the box using setChecked", async ({ page }) => {
  await page.setContent(`<input id='checkbox' type='checkbox'></input>`);
  await page.locator("input").setChecked(true);
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(true);
  await page.locator("input").setChecked(false);
  expect(await page.evaluate(() => (window as any).checkbox.checked)).toBe(false);
});

it("CH-017 should throw when trying to uncheck radio button", async ({ page }) => {
  await page.setContent(`<input type='radio' name='test' checked id='radio'>`);
  const error = await page
    .locator("#radio")
    .uncheck()
    .catch((e) => e);
  expect(error.message).toContain("Cannot uncheck radio button");
});

it("SO-001 should select single option @smoke", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption("blue");
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["blue"]);
});

it("SO-002 should select single option by value", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption({ value: "blue" });
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["blue"]);
});

it("SO-003 should fall back to selecting by label", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption("Blue");
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["blue"]);
});

it("SO-004 should select single option by label", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption({ label: "Indigo" });
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["indigo"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["indigo"]);
});

it("SO-005 should select single option by label with html whitespace", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption({ label: "HTML" });
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["html"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["html"]);
});

it("SO-006 should select single option by handle", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  const handles = await page.locator("[id=whiteOption]").elementHandles();
  await page.locator("select").selectOption(handles[0]!);
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["white"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["white"]);
});

it("SO-007 should select single option by index", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption({ index: 2 });
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["brown"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["brown"]);
});

it("SO-008 should select single option by multiple attributes", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption({ value: "green", label: "Green" });
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["green"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["green"]);
});

it("SO-009 should not select single option when some attributes do not match", async ({
  page,
  server,
}) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").evaluate((s) => ((s as HTMLSelectElement).value = ""));
  const error = await page
    .locator("select")
    .selectOption({ value: "green", label: "Brown" }, { timeout: 600 })
    .catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(await page.evaluate(() => document.querySelector("select")!.value)).toEqual("");
});

it("SO-010 should select only first option", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption(["blue", "green", "red"]);
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["blue"]);
});

it("SO-012 should select multiple options", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  await page.locator("select").selectOption(["blue", "green", "red"]);
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual([
    "blue",
    "green",
    "red",
  ]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual([
    "blue",
    "green",
    "red",
  ]);
});

it("SO-013 should select multiple options with attributes", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  await page.locator("select").selectOption([{ value: "blue" }, { label: "Green" }, { index: 4 }]);
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual([
    "blue",
    "gray",
    "green",
  ]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual([
    "blue",
    "gray",
    "green",
  ]);
});

it("SO-014 should respect event bubbling", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption("blue");
  expect(await page.evaluate(() => (window as any).result.onBubblingInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onBubblingChange)).toEqual(["blue"]);
});

it("SO-015 should throw when element is not a <select>", async ({ page, server }) => {
  let error: any = null;
  await page.goto(server.PREFIX + "/input/select.html");
  await page
    .locator("body")
    .selectOption("")
    .catch((e) => (error = e));
  expect(error.message).toContain("Element is not a <select> element");
});

it("SO-016 should return [] on no matched values", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  const result = await page.locator("select").selectOption([]);
  expect(result).toEqual([]);
});

it("SO-017 should return an array of matched values", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  const result = await page.locator("select").selectOption(["blue", "black", "magenta"]);
  expect(
    result.reduce(
      (accumulator, current) => ["blue", "black", "magenta"].includes(current) && accumulator,
      true,
    ),
  ).toEqual(true);
});

it("SO-018 should return an array of one element when multiple is not set", async ({
  page,
  server,
}) => {
  await page.goto(server.PREFIX + "/input/select.html");
  const result = await page.locator("select").selectOption(["42", "blue", "black", "magenta"]);
  expect(result.length).toEqual(1);
});

it("SO-020 should not allow null items", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  let error: any = null;
  await page
    .locator("select")
    // @ts-expect-error null inside array is invalid
    .selectOption(["blue", null, "black", "magenta"])
    .catch((e) => (error = e));
  expect(error.message).toContain("options[1]: expected object, got null");
});

it("SO-021 should unselect with null", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  const result = await page.locator("select").selectOption(["blue", "black", "magenta"]);
  expect(result.length).toBe(3);
  await page.locator("select").selectOption(null);
  expect(
    await page
      .locator("select")
      .evaluate((select) =>
        Array.from((select as HTMLSelectElement).options).every((option) => !option.selected),
      ),
  ).toEqual(true);
});

it("SO-022 should deselect all options when passed no values for a multiple select", async ({
  page,
  server,
}) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => (window as any).makeMultiple());
  await page.locator("select").selectOption(["blue", "black", "magenta"]);
  await page.locator("select").selectOption([]);
  expect(
    await page
      .locator("select")
      .evaluate((select) =>
        Array.from((select as HTMLSelectElement).options).every((option) => !option.selected),
      ),
  ).toEqual(true);
});

it("SO-023 should deselect all options when passed no values for a select without multiple", async ({
  page,
  server,
}) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.locator("select").selectOption(["blue", "black", "magenta"]);
  await page.locator("select").selectOption([]);
  expect(
    await page
      .locator("select")
      .evaluate((select) =>
        Array.from((select as HTMLSelectElement).options).every((option) => !option.selected),
      ),
  ).toEqual(true);
});

it("SO-024 should throw if passed wrong types", async ({ page }) => {
  let error: any;
  await page.setContent('<select><option value="12"/></select>');

  error = null;
  try {
    // @ts-expect-error cannot select numbers
    await page.locator("select").selectOption(12);
  } catch (e) {
    error = e;
  }
  expect(error.message).toContain("options[0]: expected object, got number");

  error = null;
  try {
    // @ts-expect-error cannot select numbers
    await page.locator("select").selectOption({ value: 12 });
  } catch (e) {
    error = e;
  }
  expect(error.message).toContain("options[0].value: expected string, got number");

  error = null;
  try {
    // @ts-expect-error cannot select numbers
    await page.locator("select").selectOption({ label: 12 });
  } catch (e) {
    error = e;
  }
  expect(error.message).toContain("options[0].label: expected string, got number");

  error = null;
  try {
    // @ts-expect-error cannot select string indices
    await page.locator("select").selectOption({ index: "12" });
  } catch (e) {
    error = e;
  }
  expect(error.message).toContain("options[0].index: expected integer, got string");
});

it("SO-025 should work when re-defining top-level Event class", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  await page.evaluate(() => ((window as any).Event = null));
  await page.locator("select").selectOption("blue");
  expect(await page.evaluate(() => (window as any).result.onInput)).toEqual(["blue"]);
  expect(await page.evaluate(() => (window as any).result.onChange)).toEqual(["blue"]);
});

it("SO-026 should wait for option to be present", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  const selectPromise = page.locator("select").selectOption("scarlet");
  let didSelect = false;
  void selectPromise.then(() => (didSelect = true));
  await rafraf(page, 5);
  expect(didSelect).toBe(false);
  await page.locator("select").evaluate((select) => {
    const option = document.createElement("option");
    option.value = "scarlet";
    option.textContent = "Scarlet";
    select.appendChild(option);
  });
  const items = await selectPromise;
  expect(items).toStrictEqual(["scarlet"]);
});

it("SO-027 should wait for option index to be present", async ({ page, server }) => {
  await page.goto(server.PREFIX + "/input/select.html");
  const len = await page
    .locator("select")
    .evaluate((select) => (select as HTMLSelectElement).options.length);
  const selectPromise = page.locator("select").selectOption({ index: len });
  let didSelect = false;
  void selectPromise.then(() => (didSelect = true));
  await rafraf(page, 5);
  expect(didSelect).toBe(false);
  await page.locator("select").evaluate((select) => {
    const option = document.createElement("option");
    option.value = "scarlet";
    option.textContent = "Scarlet";
    select.appendChild(option);
  });
  const items = await selectPromise;
  expect(items).toStrictEqual(["scarlet"]);
});
