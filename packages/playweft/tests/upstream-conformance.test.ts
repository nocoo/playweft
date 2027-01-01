import { describe, expect as bunExpect, test as bunTest } from "bun:test";
import { resolve } from "node:path";
import { expect } from "../src/expect";
import { globToRegExp, matchesUrl } from "../src/glob";
import { Locator, parseSelectorToStep, parseSelectorToSteps } from "../src/locator";
import { Request, Response } from "../src/network";
import { runPlayweftSuite } from "../src/runner";

describe("Upstream Playwright Conformance Suite & Parser/Matcher Unit Coverage", () => {
  bunTest(
    "parses chained >> selectors, role=... attributes, pseudo-text, and unknown engines",
    () => {
      const chain = parseSelectorToSteps(
        'div >> role=button[name="Save"i][pressed="mixed"][disabled=false] >> :text("Go")',
      );
      bunExpect(chain.length).toBe(3);
      bunExpect(chain[0]).toEqual({ kind: "css", selector: "div" });
      bunExpect(chain[1]?.kind).toBe("role");
      if (chain[1]?.kind === "role") {
        bunExpect(chain[1].role).toBe("button");
        bunExpect(chain[1].pressed).toBe("mixed");
        bunExpect(chain[1].disabled).toBe(false);
        bunExpect(chain[1].nameRegex).toEqual({ source: "^Save$", flags: "i" });
      }
      bunExpect(chain[2]).toEqual({ kind: "text", text: "Go", exact: false });

      const roleOps = parseSelectorToSteps(
        'role=checkbox[checked=mixed][expanded=true][selected=false][include-hidden][level=2][exact=true][name^="Pre"]',
      );
      bunExpect(roleOps[0]?.kind).toBe("role");
      if (roleOps[0]?.kind === "role") {
        bunExpect(roleOps[0].checked).toBe("mixed");
        bunExpect(roleOps[0].expanded).toBe(true);
        bunExpect(roleOps[0].selected).toBe(false);
        bunExpect(roleOps[0].includeHidden).toBe(true);
        bunExpect(roleOps[0].level).toBe(2);
        bunExpect(roleOps[0].exact).toBe(true);
        bunExpect(roleOps[0].nameRegex).toEqual({ source: "^Pre", flags: "" });
      }

      const suffixRole = parseSelectorToStep('role=link[name$="End"]');
      bunExpect(suffixRole.kind).toBe("role");
      const subRole = parseSelectorToStep('role=link[name*="Mid"]');
      bunExpect(subRole.kind).toBe("role");
      const rxRole = parseSelectorToStep("role=heading[name=/^Title/i]");
      bunExpect(rxRole.kind).toBe("role");

      const hasTextSteps = parseSelectorToSteps(':has-text("hello")');
      bunExpect(hasTextSteps).toEqual([
        { kind: "css", selector: "*" },
        { kind: "filter", hasText: "hello" },
      ]);

      const textExact = parseSelectorToStep('text="Exact Value"');
      bunExpect(textExact).toEqual({ kind: "text", text: "Exact Value", exact: true });

      const byId = parseSelectorToStep('id="my-id"');
      bunExpect(byId).toEqual({ kind: "css", selector: '[id="my-id"]' });

      const byTestId = parseSelectorToStep("data-testid=submit-btn");
      bunExpect(byTestId).toEqual({
        kind: "attr_match",
        attr: "data-testid",
        text: "submit-btn",
        exact: true,
      });

      const invalidEngine = parseSelectorToStep("hey=what");
      bunExpect(invalidEngine).toEqual({
        kind: "invalid",
        message: 'Unknown engine "hey" while parsing selector hey=what',
      });

      const captureStep = parseSelectorToStep("*css=div >> p");
      bunExpect(captureStep.kind).toBe("invalid");

      const emptySeg = parseSelectorToSteps("div >> ");
      bunExpect(emptySeg[1]?.kind).toBe("invalid");
    },
  );

  bunTest("formats Locator previews, descriptions, and glob backslash escapes", async () => {
    bunExpect(globToRegExp("**/index\\?hello").test("http://localhost:3000/index?hello")).toBe(
      true,
    );
    bunExpect(globToRegExp("**/index\\?hello").test("http://localhost:3000/index1hello")).toBe(
      false,
    );
    bunExpect(matchesUrl("http://localhost:3000/a?b", "**/a?b")).toBe(true);

    const fakePage = { name: "fakePage" };
    const dummyOwner: any = {
      port: {},
      slotId: 1,
      slotGen: 1,
      defaultActionTimeoutMs: 1000,
      defaultExpectTimeoutMs: 1000,
      page: () => fakePage,
    };
    const root = new Locator(dummyOwner, []);
    const outer = root.locator("#outer");
    const inner = outer.locator("#inner");
    bunExpect(String(outer)).toBe("locator('#outer')");
    bunExpect(String(inner)).toBe("locator('#outer').locator('#inner')");
    bunExpect(inner.page()).toBe(fakePage);

    const roleLoc = root.getByRole("button", {
      name: "Submit",
      checked: "mixed",
      pressed: false,
      exact: true,
    });
    bunExpect(roleLoc.toString()).toContain("getByRole('button'");
    bunExpect(roleLoc.description()).toBe(null);

    const described = roleLoc.describe("Submit CTA");
    bunExpect(described.description()).toBe("Submit CTA");
    bunExpect(described.toString()).toBe("Submit CTA");
    bunExpect(described.locator("span").description()).toBe(null);

    const composite = root
      .getByText(/hello/i, { exact: true })
      .and(root.getByLabel("User", { exact: true }))
      .or(root.getByPlaceholder("Email"))
      .first();
    bunExpect(composite.toString()).toContain("getByText(/hello/i, { exact: true })");

    const req = new Request({
      networkId: "n1",
      url: "http://localhost/index.html",
      method: "GET",
      headers: { "X-Test": "1" },
      resourceType: "document",
      frame: fakePage,
    });
    bunExpect(req.isNavigationRequest()).toBe(true);
    bunExpect(req.frame()).toBe(fakePage);
    bunExpect(await req.allHeaders()).toEqual({ "x-test": "1" });

    const resp = new Response({
      networkId: "n1",
      url: "http://localhost/index.html",
      status: 200,
      headers: { "Content-Type": "text/html" },
      request: req,
    });
    bunExpect(resp.frame()).toBe(fakePage);
    bunExpect(await resp.allHeaders()).toEqual({ "content-type": "text/html" });
  });

  bunTest("supports asymmetric matchers, unordered Set deep equality, and toBeInstanceOf", () => {
    expect({
      id: 42,
      name: "Playweft",
      tags: ["fast", "accurate", "rust"],
      active: true,
      fn: () => {},
      nested: { ok: 1 },
    }).toEqual({
      id: expect.any(Number),
      name: expect.stringContaining("weft"),
      tags: expect.arrayContaining(["rust", "accurate"]),
      active: expect.any(Boolean),
      fn: expect.any(Function),
      nested: expect.objectContaining({ ok: expect.anything() }),
    });

    expect("chromium-136").toEqual(expect.stringMatching(/^chromium-\d+$/));
    expect("hello world").toEqual(expect.stringMatching("world"));
    expect(new Error("boom")).toBeInstanceOf(Error);
    expect(
      new Set([
        { a: 1, b: 2 },
        { a: 3, b: 4 },
      ]),
    ).toEqual(
      new Set([
        { a: 3, b: 4 },
        { a: 1, b: 2 },
      ]),
    );
    expect(new Date(1000)).toEqual(new Date(1000));
    expect(/abc/gi).toEqual(/abc/gi);
    expect([1, 2]).toStrictEqual([1, 2]);
  });

  bunTest(
    "passes all 269 official Microsoft Playwright upstream conformance specs",
    async () => {
      const upstreamDir = resolve(import.meta.dir, "../../../e2e/upstream");
      const summary = await runPlayweftSuite({
        cwd: upstreamDir,
        configPath: resolve(upstreamDir, "playwright.config.ts"),
      });
      bunExpect(summary.failed).toBe(0);
      bunExpect(summary.passed).toBeGreaterThanOrEqual(269);
    },
    60_000,
  );
});
