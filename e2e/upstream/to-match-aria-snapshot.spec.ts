/**
 * Copyright (c) Microsoft Corporation. All rights reserved.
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
 * Upstream source: microsoft/playwright tests/page/to-match-aria-snapshot.spec.ts
 * Commit: caf60ae7e953a04aca123fe2a356d2b2d7a81c00
 */

import { expect, stripAnsi, test } from "./pageTest";

test("AR-107 should match page", async ({ page }) => {
  await page.setContent(`<h1>title</h1>`);
  await expect(page).toMatchAriaSnapshot(`
    - heading "title"
  `);
});

test("AR-108 should match page complex", async ({ page }) => {
  await page.setContent(`
    <h1>Microsoft</h1>
    <div>Open source projects and samples from Microsoft</div>
    <ul>
      <li>
        <a href="about:blank">Playwright</a>
      </li>
    </ul>`);

  await expect(page).toMatchAriaSnapshot(`
    - heading "Microsoft"
    - text: Open source projects and samples from Microsoft
    - list:
      - listitem:
        - link "Playwright"
  `);
});

test("AR-109 should match page with not", async ({ page }) => {
  await page.setContent(`<h1>title</h1>`);
  await expect(page).not.toMatchAriaSnapshot(`
    - heading "wrong"
  `);
});

test("AR-110 should fail page with timeout", async ({ page }) => {
  await page.setContent(`<h1>title</h1>`);
  const e = await expect(page)
    .toMatchAriaSnapshot(
      `
    - heading "wrong"
  `,
      { timeout: 500 },
    )
    .catch((err: any) => err);
  expect(e).toBeInstanceOf(Error);
  expect(stripAnsi(e.message)).toContain("toMatchAriaSnapshot");
});

test("AR-111 should match", async ({ page }) => {
  await page.setContent(`<h1>title</h1>`);
  await expect(page).toMatchAriaSnapshot(`
    - heading "title"
  `);
});

test("AR-112 should match in list", async ({ page }) => {
  await page.setContent(`
    <h1>title</h1>
    <h1>title 2</h1>
  `);
  await expect(page).toMatchAriaSnapshot(`
    - heading "title"
  `);
});

test("AR-113 should match list with accessible name", async ({ page }) => {
  await page.setContent(`
    <ul aria-label="my list">
      <li>one</li>
      <li>two</li>
    </ul>
  `);
  await expect(page).toMatchAriaSnapshot(`
    - list "my list":
      - listitem: "one"
      - listitem: "two"
  `);
});

test("AR-114 should match deep item", async ({ page }) => {
  await page.setContent(`
    <div>
      <h1>title</h1>
      <h1>title 2</h1>
    </div>
  `);
  await expect(page).toMatchAriaSnapshot(`
    - heading "title"
  `);
});

test("AR-115 should match complex", async ({ page }) => {
  await page.setContent(`
    <ul>
      <li>
        <a href='about:blank'>link</a>
      </li>
    </ul>
  `);
  await expect(page).toMatchAriaSnapshot(`
    - list:
      - listitem:
        - link "link"
  `);
});

test("AR-116 should match regex", async ({ page }) => {
  {
    await page.setContent(`<h1>Issues 12</h1>`);
    await expect(page).toMatchAriaSnapshot(`
      - heading ${/Issues \d+/}
    `);
  }
  {
    await page.setContent(`<h1>Issues 1/2</h1>`);
    await expect(page).toMatchAriaSnapshot(`
      - heading ${/Issues 1[/]2/}
    `);
  }
  {
    await page.setContent(`<h1>Issues 1[</h1>`);
    await expect(page).toMatchAriaSnapshot(`
      - heading ${/Issues 1\[/}
    `);
  }
  {
    await page.setContent(`<h1>Issues 1]]2</h1>`);
    await expect(page).toMatchAriaSnapshot(`
      - heading ${/Issues 1[\]]]2/}
    `);
  }
});

test(
  "AR-179 should distinguish empty and omitted accessible names",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/44818",
    },
  },
  async ({ page }) => {
    await page.setContent("<button>Send</button><button></button>");
    const named = page.getByRole("button", { name: "Send" });
    const unnamed = page.getByRole("button", { name: "", exact: true });

    await expect(named).toMatchAriaSnapshot("- button");
    await expect(unnamed).toMatchAriaSnapshot("- button");
    await expect.soft(named).not.toMatchAriaSnapshot('- button ""', { timeout: 500 });
    await expect(unnamed).toMatchAriaSnapshot('- button ""');
    await expect.soft(unnamed).toMatchAriaSnapshot("- button /^$/", { timeout: 500 });
    await expect(named).not.toMatchAriaSnapshot("- button /^$/");
    await expect(unnamed).not.toMatchAriaSnapshot("- button /.+/");
  },
);

test("AR-117 should allow text nodes", async ({ page }) => {
  await page.setContent(`
    <h1>Microsoft</h1>
    <div>Open source projects and samples from Microsoft</div>
  `);

  await expect(page).toMatchAriaSnapshot(`
    - heading "Microsoft"
    - text: "Open source projects and samples from Microsoft"
  `);
});

test("AR-118 details visibility", async ({ page }) => {
  await page.setContent(`
    <details>
      <summary>Summary</summary>
      <div>Details</div>
    </details>
  `);

  await expect(page).toMatchAriaSnapshot(`
    - group: "Summary"
  `);
});

test("AR-119 checked attribute", async ({ page }) => {
  await page.setContent(`
    <input type='checkbox' checked />
  `);

  await expect(page).toMatchAriaSnapshot(`
    - checkbox
  `);

  await expect(page).toMatchAriaSnapshot(`
    - checkbox [checked]
  `);

  await expect(page).toMatchAriaSnapshot(`
    - checkbox [checked=true]
  `);

  {
    const e = await expect(page)
      .toMatchAriaSnapshot(
        `
      - checkbox [checked=false]
    `,
        { timeout: 500 },
      )
      .catch((err: any) => err);
    expect(e).toBeInstanceOf(Error);
  }

  {
    const e = await expect(page)
      .toMatchAriaSnapshot(
        `
      - checkbox [checked=mixed]
    `,
        { timeout: 500 },
      )
      .catch((err: any) => err);
    expect(e).toBeInstanceOf(Error);
  }

  {
    const e = await expect(page)
      .toMatchAriaSnapshot(
        `
      - checkbox [checked=5]
    `,
        { timeout: 500 },
      )
      .catch((err: any) => err);
    expect(stripAnsi(e.message)).toContain(' attribute must be a boolean or "mixed"');
  }
});

test(
  "AR-178 active attribute",
  {
    annotation: {
      type: "issue",
      description: "https://github.com/microsoft/playwright/issues/44797",
    },
  },
  async ({ page }) => {
    await page.setContent("<button>Save</button><button>Cancel</button>");
    const save = page.getByRole("button", { name: "Save" });
    await save.focus();
    await expect(save).toMatchAriaSnapshot('- button "Save" [active]');
    await expect(save).toMatchAriaSnapshot('- button "Save" [active=true]');

    await page.getByRole("button", { name: "Cancel" }).focus();
    await expect(save).not.toBeFocused();
    await expect(save).toMatchAriaSnapshot('- button "Save" [active=false]');
    await expect(save).not.toMatchAriaSnapshot('- button "Save" [active]', { timeout: 500 });
  },
);

test("AR-120 disabled attribute", async ({ page }) => {
  await page.setContent(`
    <button disabled>Click me</button>
  `);

  await expect(page).toMatchAriaSnapshot(`
    - button
  `);

  await expect(page).toMatchAriaSnapshot(`
    - button [disabled]
  `);

  await expect(page).toMatchAriaSnapshot(`
    - button [disabled=true]
  `);

  const e = await expect(page)
    .toMatchAriaSnapshot(
      `
      - button [disabled=false]
    `,
      { timeout: 500 },
    )
    .catch((err: any) => err);
  expect(e).toBeInstanceOf(Error);
});
