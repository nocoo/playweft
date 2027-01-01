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
 * Upstream source: microsoft/playwright
 *   - tests/page/expect-boolean.spec.ts
 *   - tests/page/expect-to-have-text.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, stripAnsi, test } from "./pageTest";

test.describe("toBeChecked", () => {
  test("EX-001 default", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    const locator = page.locator("input");
    await expect(locator).toBeChecked();
  });

  test("EX-002 with checked:true", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    const locator = page.locator("input");
    await expect(locator).toBeChecked({ checked: true });
  });

  test("EX-003 with checked:false", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    const locator = page.locator("input");
    await expect(locator).not.toBeChecked({ checked: false });
  });

  test("EX-004 with indeterminate:true", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    await page.locator("input").evaluate((e) => ((e as HTMLInputElement).indeterminate = true));
    const locator = page.locator("input");
    await expect(locator).toBeChecked({ indeterminate: true });
  });

  test("EX-005 with indeterminate:true and checked", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    await page.locator("input").evaluate((e) => ((e as HTMLInputElement).indeterminate = true));
    const locator = page.locator("input");
    const error = await expect(locator)
      .toBeChecked({ indeterminate: true, checked: false })
      .catch((e: any) => e);
    expect(error.message).toContain("Can't assert indeterminate and checked at the same time");
  });

  test("EX-006 fail", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    const locator = page.locator("input");
    const error = await expect(locator)
      .toBeChecked({ timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('unexpected value "unchecked"');
  });

  test("EX-007 with not", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    const locator = page.locator("input");
    await expect(locator).not.toBeChecked();
  });

  test("EX-008 with checked:false on unchecked", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    const locator = page.locator("input");
    await expect(locator).toBeChecked({ checked: false });
  });

  test("EX-009 fail with not", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    const locator = page.locator("input");
    const error = await expect(locator)
      .not.toBeChecked({ timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('unexpected value "checked"');
  });

  test("EX-010 fail with checked:false", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    const locator = page.locator("input");
    const error = await expect(locator)
      .toBeChecked({ checked: false, timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('unexpected value "checked"');
  });

  test("EX-011 fail with indeterminate: true", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    const locator = page.locator("input");
    const error = await expect(locator)
      .toBeChecked({ indeterminate: true, timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('unexpected value "unchecked"');
  });

  test("EX-012 fail missing", async ({ page }) => {
    await page.setContent("<div>no inputs here</div>");
    const locator2 = page.locator("input2");
    const error = await expect(locator2)
      .not.toBeChecked({ timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain("Error: element(s) not found");
  });

  test("EX-013 with role", async ({ page }) => {
    for (const role of [
      "checkbox",
      "menuitemcheckbox",
      "option",
      "radio",
      "switch",
      "menuitemradio",
      "treeitem",
    ]) {
      await test.step(`role=${role}`, async () => {
        await page.setContent(`<div role=${role} aria-checked=true>I am checked</div>`);
        const locator = page.locator("div");
        await expect(locator).toBeChecked();
      });
    }
  });

  test("EX-014 friendly log", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    const message1 = await expect(page.locator("input"))
      .toBeChecked({ timeout: 500 })
      .catch((e: any) => e.message);
    expect(message1).toContain('unexpected value "unchecked"');

    await page.setContent("<input type=checkbox checked></input>");
    const message2 = await expect(page.locator("input"))
      .toBeChecked({ checked: false, timeout: 500 })
      .catch((e: any) => e.message);
    expect(message2).toContain('unexpected value "checked"');
  });

  test("EX-015 with short timeout", async ({ page }) => {
    await page.setContent("<input type=checkbox checked></input>");
    await expect(page.locator("input")).toBeChecked({ timeout: 50 });
  });

  test("EX-016 with short timeout .not", async ({ page }) => {
    await page.setContent("<input type=checkbox></input>");
    await expect(page.locator("input")).not.toBeChecked({ timeout: 50 });
  });
});

test.describe("toBeEditable", () => {
  test("EX-017 default", async ({ page }) => {
    await page.setContent("<input></input>");
    const locator = page.locator("input");
    await expect(locator).toBeEditable();
  });

  test("EX-018 with not", async ({ page }) => {
    await page.setContent("<input readonly></input>");
    const locator = page.locator("input");
    await expect(locator).not.toBeEditable();
  });

  test("EX-019 with editable:true", async ({ page }) => {
    await page.setContent("<input></input>");
    const locator = page.locator("input");
    await expect(locator).toBeEditable({ editable: true });
  });

  test("EX-020 with editable:false", async ({ page }) => {
    await page.setContent("<input readonly></input>");
    const locator = page.locator("input");
    await expect(locator).toBeEditable({ editable: false });
  });

  test("EX-021 with not and editable:false", async ({ page }) => {
    await page.setContent("<input></input>");
    const locator = page.locator("input");
    await expect(locator).not.toBeEditable({ editable: false });
  });

  test("EX-022 throws", async ({ page }) => {
    await page.setContent("<button>");
    const locator = page.locator("button");
    const error = await expect(locator)
      .toBeEditable()
      .catch((e: any) => e);
    expect(error.message).toContain(
      "Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]",
    );
  });
});

test.describe("toBeEnabled", () => {
  test("EX-023 default", async ({ page }) => {
    await page.setContent("<button>Text</button>");
    const locator = page.locator("button");
    await expect(locator).toBeEnabled();
  });

  test("EX-024 with enabled:true", async ({ page }) => {
    await page.setContent("<button>Text</button>");
    const locator = page.locator("button");
    await expect(locator).toBeEnabled({ enabled: true });
  });

  test("EX-025 with enabled:false", async ({ page }) => {
    await page.setContent("<button disabled>Text</button>");
    const locator = page.locator("button");
    await expect(locator).toBeEnabled({ enabled: false });
  });

  test("EX-026 failed", async ({ page }) => {
    await page.setContent("<button disabled>Text</button>");
    const locator = page.locator("button");
    const error = await expect(locator)
      .toBeEnabled({ timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("toBeEnabled failed");
  });

  test("EX-027 eventually", async ({ page }) => {
    await page.setContent("<button disabled>Text</button>");
    const locator = page.locator("button");
    setTimeout(() => {
      locator.evaluate((e) => e.removeAttribute("disabled")).catch(() => {});
    }, 150);
    await expect(locator).toBeEnabled();
  });

  test("EX-028 eventually with not", async ({ page }) => {
    await page.setContent("<button>Text</button>");
    const locator = page.locator("button");
    setTimeout(() => {
      locator.evaluate((e) => e.setAttribute("disabled", "")).catch(() => {});
    }, 150);
    await expect(locator).not.toBeEnabled();
  });

  test("EX-029 with not and enabled:false", async ({ page }) => {
    await page.setContent("<button>Text</button>");
    const locator = page.locator("button");
    await expect(locator).not.toBeEnabled({ enabled: false });
  });

  test("EX-030 toBeDisabled", async ({ page }) => {
    await page.setContent("<button disabled>Text</button>");
    const locator = page.locator("button");
    await expect(locator).toBeDisabled();
  });
});

test("EX-031 toBeEmpty input", async ({ page }) => {
  await page.setContent("<input></input>");
  const locator = page.locator("input");
  await expect(locator).toBeEmpty();
});

test("EX-032 not.toBeEmpty", async ({ page }) => {
  await page.setContent("<input value=text></input>");
  const locator = page.locator("input");
  await expect(locator).not.toBeEmpty();
});

test("EX-033 toBeEmpty div", async ({ page }) => {
  await page.setContent('<div style="width: 50; height: 50px"></div>');
  const locator = page.locator("div");
  await expect(locator).toBeEmpty();
});

test.describe("toHaveText with regex", () => {
  test("EX-274 pass", async ({ page }) => {
    await page.setContent("<div id=node>Text   content</div>");
    const locator = page.locator("#node");
    await expect(locator).toHaveText(/Text/);

    // Should not normalize whitespace.
    await expect(locator).toHaveText(/Text {3}content/);
    // Should respect ignoreCase.
    await expect(locator).toHaveText(/text {3}content/, { ignoreCase: true });
    // Should override regex flag with ignoreCase.
    await expect(locator).not.toHaveText(/text {3}content/i, { ignoreCase: false });
  });

  test("EX-275 fail", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    const error = await expect(locator)
      .toHaveText(/Text 2/, { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received: "Text content"');
  });
});

test.describe("toContainText with regex", () => {
  test("EX-276 pass", async ({ page }) => {
    await page.setContent("<div id=node>Text   content</div>");
    const locator = page.locator("#node");
    await expect(locator).toContainText(/ex/);
    await expect(locator).toContainText(/ext {3}cont/);
  });

  test("EX-277 fail", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    const error = await expect(locator)
      .toContainText(/ex2/, { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received string: "Text content"');
  });
});

test.describe("toContainText with string", () => {
  test("EX-278 pass", async ({ page }) => {
    await page.setContent("<div id=node>Text   content</div>");
    const locator = page.locator("#node");
    await expect(locator).toContainText("content");
  });

  test("EX-279 fail", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    const error = await expect(locator)
      .toContainText("foo", { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received string: "Text content"');
  });
});

test.describe("toHaveText with text", () => {
  test("EX-280 pass", async ({ page }) => {
    await page.setContent("<div id=node><span></span>Text \ncontent&nbsp;    </div>");
    const locator = page.locator("#node");
    await expect(locator).toHaveText("Text                        content");
    await expect(locator).toHaveText("T\u200be\u200bx\u200bt content");
    await expect(locator).toHaveText("text CONTENT", { ignoreCase: true });
    await expect(locator).not.toHaveText("TEXT", { ignoreCase: false });
    await expect(locator).toHaveText("T\u00ade\u00adxt content");
  });

  test("EX-281 pass contain", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    await expect(locator).toContainText("Text");
    await expect(locator).toContainText("   ext        cont\n  ");
    await expect(locator).toContainText("EXT", { ignoreCase: true });
    await expect(locator).not.toContainText("TEXT", { ignoreCase: false });
  });

  test("EX-282 fail", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    const error = await expect(locator)
      .toHaveText("Text", { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received: "Text content"');
  });

  test("EX-283 pass eventually", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    await Promise.all([
      expect(locator).toHaveText(/Text 2/),
      page
        .waitForTimeout(150)
        .then(() => locator.evaluate((element) => (element.textContent = "Text 2 content"))),
    ]);
  });

  test("EX-284 with useInnerText", async ({ page }) => {
    await page.setContent("<div id=node>Text <span hidden>garbage</span> content</div>");
    const locator = page.locator("#node");
    await expect(locator).toHaveText("Text content", { useInnerText: true });
  });

  test("EX-285 in shadow dom", async ({ page }) => {
    await page.setContent(`
      <div></div>
      <script>
        const div = document.querySelector('div');
        const span = document.createElement('span');
        span.textContent = 'some text';
        div.attachShadow({ mode: 'open' }).appendChild(span);
      </script>
    `);
    await expect(page.locator("span")).toHaveText("some text");
    await expect(page.locator("span")).toContainText("text");
    await expect(page.locator("div")).toHaveText("some text");
    await expect(page.locator("div")).toContainText("text");
    await expect(page.locator("span")).toHaveText("some text", { useInnerText: true });
    await expect(page.locator("span")).toContainText("text", { useInnerText: true });
    // Playwright intentionally does not perform innerText piercing on shadow dom.
    await expect(page.locator("div")).not.toHaveText("some text", { useInnerText: true });
    await expect(page.locator("div")).not.toContainText("text", { useInnerText: true });
  });

  test("EX-287 do not show 'element(s) not found' when the real failure is a string mismatch", async ({
    page,
  }) => {
    await page.setContent(`
      <div>Initial</div>
      <script>
        const field = document.querySelector('div');
        setTimeout(() => {
          field.id = 'field';
          field.textContent = 'Final value';
        }, 200);
      </script>
    `);

    const cell = page.locator("#field");
    const error = await expect(cell)
      .toHaveText("Something", { timeout: 900 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received: "Final value"');
  });
});

test.describe("not.toHaveText", () => {
  test("EX-288 pass", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    await expect(locator).not.toHaveText("Text2");
    await expect(locator).not.toHaveText("TEXT");
  });

  test("EX-289 fail", async ({ page }) => {
    await page.setContent("<div id=node>Text content</div>");
    const locator = page.locator("#node");
    const error = await expect(locator)
      .not.toHaveText("Text content", { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain('Received: "Text content"');
  });

  test(
    "EX-329 should preserve received text when negated normalized matches fail",
    {
      annotation: {
        type: "issue",
        description: "https://github.com/microsoft/playwright/issues/44445",
      },
    },
    async ({ page }) => {
      await page.setContent("<div id=node>Text   content</div>");
      const locator = page.locator("#node");
      const whitespaceError = await expect(locator)
        .not.toHaveText("Text content", { timeout: 500 })
        .catch((e: any) => e);
      expect.soft(stripAnsi(whitespaceError.message)).toContain('Received: "Text   content"');
      const caseError = await expect(locator)
        .not.toContainText("text", { ignoreCase: true, timeout: 500 })
        .catch((e: any) => e);
      expect.soft(stripAnsi(caseError.message)).toContain('Received string: "Text   content"');
    },
  );

  test("EX-290 should work when selector does not match", async ({ page }) => {
    await page.setContent("<div>hello</div>");
    const error = await expect(page.locator("span"))
      .not.toHaveText("hello", { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stripAnsi(error.message)).toContain("Error: element(s) not found");
  });
});

test.describe("toHaveText with array", () => {
  test("EX-291 pass", async ({ page }) => {
    await page.setContent("<div>Text    \n1</div><div>Text   2a</div>");
    const locator = page.locator("div");
    await expect(locator).toHaveText(["Text  1", /Text {3}\d+a/]);
    await expect(locator).toHaveText(["tEXT 1", "TExt 2A"], { ignoreCase: true });
  });

  test("EX-292 pass lazy", async ({ page }) => {
    await page.setContent("<div id=div></div>");
    const locator = page.locator("p");
    setTimeout(() => {
      page
        .evaluate(() => {
          document.querySelector("div")!.innerHTML = "<p>Text 1</p><p>Text 2</p>";
        })
        .catch(() => {});
    }, 150);
    await expect(locator).toHaveText(["Text 1", "Text 2"]);
  });

  test("EX-293 pass empty", async ({ page }) => {
    await page.setContent("<div></div>");
    const locator = page.locator("p");
    await expect(locator).toHaveText([]);
  });

  test("EX-294 pass not empty", async ({ page }) => {
    await page.setContent("<div><p>Test</p></div>");
    const locator = page.locator("p");
    await expect(locator).not.toHaveText([]);
  });

  test("EX-295 pass on empty", async ({ page }) => {
    await page.setContent("<div></div>");
    const locator = page.locator("p");
    await expect(locator).not.toHaveText(["Test"]);
  });

  test("EX-296 fail on not+empty", async ({ page }) => {
    await page.setContent("<div></div>");
    const locator = page.locator("p");
    const error = await expect(locator)
      .not.toHaveText([], { timeout: 500 })
      .catch((e: any) => e);
    expect(error).toBeInstanceOf(Error);
  });

  test("EX-297 pass eventually empty", async ({ page }) => {
    await page.setContent("<div><p>Text</p></div>");
    const locator = page.locator("p");
    await expect(locator).not.toHaveText([]);
  });
});
