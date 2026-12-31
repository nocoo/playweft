import { expect, test } from "../packages/playweft/src/index.ts";

test.describe("Self-hosted Playweft E2E verification", () => {
  test("verifies ARIA roles, innermost getByText, SVG getBBox, and overloaded matchers", async ({
    page,
    request,
  }) => {
    const redir = await request.get("/old-route", { maxRedirects: 0 });
    expect(redir.status()).toBe(308);
    expect(redir.headers().location).toBe("/overview");

    await page.clock.setFixedTime(new Date("2026-09-15T12:00:00Z"));
    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
    await expect(
      page
        .getByText("Cache Hit Rate", { exact: true })
        .locator("..")
        .getByText("25.0%", { exact: true }),
    ).toBeVisible();

    const fixedIso = await page.evaluate(() => new Date().toISOString());
    expect(fixedIso).toBe("2026-09-15T12:00:00.000Z");

    const hasNonEmptySvg = await page
      .getByRole("figure", { name: "Chart" })
      .locator(".recharts-bar-rectangle path")
      .evaluateAll((paths) =>
        paths.some((p) => {
          const box = (p as SVGGraphicsElement).getBBox();
          return box.width > 0 && box.height > 0;
        }),
      );
    expect(hasNonEmptySvg).toBe(true);

    // Ordered subsequence array matcher + 0-element `.not.toBeInViewport`
    await expect(page.locator("#items li")).toContainText(["Alpha", "Gamma"]);
    await expect(page.locator("#non-existent")).not.toBeVisible();
    await expect(page.locator("#non-existent")).toBeHidden();
    await expect(page.locator("#non-existent")).not.toBeInViewport();
  });

  test("verifies physical dblclick, Delete clear, CJK type, SPA history goBack, and ElementHandle identity", async ({
    page,
  }) => {
    await page.goto("/overview");
    await page.locator("#dbl-btn").dblclick();
    await expect(page.locator("#dbl-out")).toHaveText("2:2");

    const inp = page.getByLabel("To", { exact: true });
    await inp.fill("");
    await expect(inp).toHaveValue("");
    await inp.type("hi中文");
    await expect(inp).toHaveValue("hi中文");

    const shellHandles = await page
      .locator("[data-shell], [data-header], [data-main]")
      .elementHandles();
    expect(shellHandles.length).toBe(3);

    const opener = page.getByRole("button", { name: "Open drawer", exact: true });
    const drawer = page.getByRole("dialog", { name: "Navigation", exact: true });
    await opener.click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveCSS("padding", "0px");
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
    await expect(opener).toBeFocused();

    await opener.click();
    await drawer.getByRole("button", { name: "Go Models", exact: true }).click();
    await expect(page).toHaveURL(/\/models$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("By Model");

    for (const h of shellHandles) {
      expect(await h.evaluate((el) => el.isConnected)).toBe(true);
    }

    await page.goBack();
    await expect(page).toHaveURL(/\/overview$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Overview");
  });

  test("verifies LIFO page.route mocking, Request Set identity, waitForResponse, and unrouteAll", async ({
    page,
  }) => {
    const pending = new Set<any>();
    page.on("request", (r) => {
      if (r.url().includes("/api/")) pending.add(r);
    });
    page.on("requestfinished", (r) => {
      pending.delete(r);
    });

    await page.route("**/api/**", (route) =>
      route.fulfill({ status: 500, json: { value: "fallback-500" } }),
    );
    await page.route("**/api/data?*", (route) =>
      route.fulfill({ status: 200, json: { value: "mocked-lifo" } }),
    );

    await page.goto("/overview");
    const respPromise = page.waitForResponse((r) => r.url().includes("/api/data") && r.ok());
    await page.locator("#fetch-btn").click();
    const resp = await respPromise;
    expect((await resp.json()).value).toBe("mocked-lifo");
    await expect(page.locator("#api-out")).toHaveText("mocked-lifo");
    await expect(page.locator("#api-out")).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect.poll(() => pending.size).toBe(0);

    await page.unrouteAll({ behavior: "wait" });
    await page.locator("#fetch-btn").click();
    await expect(page.locator("#api-out")).toHaveText("real-server");
  });
});
