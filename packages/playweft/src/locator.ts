import type { PortClient } from "./ffi-client";
import { Opcode } from "./protocol";
import type { SelectorStep } from "./types";

export interface RoleOptions {
  name?: string | RegExp;
  exact?: boolean;
  level?: number;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
  includeHidden?: boolean;
}

export interface TextMatchOptions {
  exact?: boolean;
}

export interface FilterOptions {
  hasText?: string | RegExp;
  hasNotText?: string | RegExp;
  has?: Locator;
  hasNot?: Locator;
}

export interface ActionOptions {
  timeout?: number;
  force?: boolean;
  trial?: boolean;
  button?: "left" | "right" | "middle";
}

export interface ResolvedElementFrames<TFrame = unknown> {
  ownerFrame: TFrame | null;
  contentFrame: TFrame | null;
}

export interface LocatorOwner {
  readonly port: PortClient;
  readonly slotId: number;
  readonly slotGen: number;
  readonly defaultActionTimeoutMs: number;
  readonly defaultExpectTimeoutMs: number;
  resolveElementFrames?: (objectId: string) => Promise<ResolvedElementFrames<any>>;
}

export function parseSelectorToStep(selector: string): SelectorStep {
  const trimmed = selector.trim();
  if (trimmed === "..") {
    return { kind: "xpath", expression: ".." };
  }
  if (trimmed === "../..") {
    return { kind: "xpath", expression: "../.." };
  }
  if (/^\.\.(\/\.\.)+$/.test(trimmed)) {
    return { kind: "xpath", expression: trimmed };
  }
  if (trimmed.startsWith("xpath=")) {
    return { kind: "xpath", expression: trimmed.slice("xpath=".length) };
  }
  if (trimmed.startsWith("css=")) {
    return { kind: "css", selector: trimmed.slice("css=".length) };
  }
  if (trimmed.startsWith("text=")) {
    return { kind: "text", text: trimmed.slice("text=".length), exact: false };
  }
  return { kind: "css", selector: trimmed };
}

export class JSHandle<T = any> {
  protected readonly owner: LocatorOwner;
  readonly objectId: string;

  constructor(owner: LocatorOwner, objectId: string) {
    this.owner = owner;
    this.objectId = objectId;
  }

  asElement(): ElementHandle<Element> | null {
    return this instanceof ElementHandle ? this : null;
  }

  async evaluate<R, Arg = undefined>(
    pageFunction: (value: T, arg: Arg) => R | Promise<R>,
    arg?: Arg,
  ): Promise<R> {
    const fnDecl = `function(arg) { return (${pageFunction.toString()})(this, arg); }`;
    const { value } = await this.owner.port.requestJson<{
      result?: { value?: R };
    }>({
      opcode: Opcode.OpEval,
      subcode: 4,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        objectId: this.objectId,
        functionDeclaration: fnDecl,
        arg: arg === undefined ? null : arg,
        returnByValue: true,
      },
    });
    return value.result?.value as R;
  }

  async jsonValue(): Promise<T> {
    return this.evaluate((v) => v);
  }

  async dispose(): Promise<void> {
    await this.owner.port
      .requestJson({
        opcode: Opcode.OpClose,
        subcode: 2,
        slotId: this.owner.slotId,
        slotGen: this.owner.slotGen,
        body: { objectId: this.objectId },
      })
      .catch(() => {});
  }
}

export class ElementHandle<T extends Element = HTMLElement> extends JSHandle<T> {
  override asElement(): ElementHandle<T> {
    return this;
  }

  async ownerFrame(): Promise<any> {
    if (!this.owner.resolveElementFrames) {
      throw new Error("UnsupportedApiError: ownerFrame resolution is unavailable on this owner");
    }
    const res = await this.owner.resolveElementFrames(this.objectId);
    return res.ownerFrame;
  }

  async contentFrame(): Promise<any> {
    if (!this.owner.resolveElementFrames) {
      throw new Error("UnsupportedApiError: contentFrame resolution is unavailable on this owner");
    }
    const res = await this.owner.resolveElementFrames(this.objectId);
    return res.contentFrame;
  }

  async isVisible(): Promise<boolean> {
    return this.evaluate((el) => {
      if (!el || !el.isConnected) return false;
      let cur: Element | null = el;
      while (cur) {
        if (cur.hasAttribute("hidden")) return false;
        const st = getComputedStyle(cur);
        if (st.display === "none") return false;
        cur = cur.parentElement;
      }
      const selfSt = getComputedStyle(el);
      if (selfSt.visibility === "hidden" || selfSt.visibility === "collapse") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }
}

export class Locator {
  readonly owner: LocatorOwner;
  readonly steps: SelectorStep[];

  constructor(owner: LocatorOwner, steps: SelectorStep[]) {
    this.owner = owner;
    this.steps = steps;
  }

  private append(step: SelectorStep): Locator {
    return new Locator(this.owner, [...this.steps, step]);
  }

  locator(selector: string | Locator): Locator {
    if (selector instanceof Locator) {
      return new Locator(this.owner, [...this.steps, ...selector.steps]);
    }
    return this.append(parseSelectorToStep(selector));
  }

  getByRole(role: string, options: RoleOptions = {}): Locator {
    const step: SelectorStep = {
      kind: "role",
      role,
      exact: options.exact,
      level: options.level,
      checked: options.checked,
      disabled: options.disabled,
      expanded: options.expanded,
      selected: options.selected,
      pressed: options.pressed,
      includeHidden: options.includeHidden,
    };
    if (options.name instanceof RegExp) {
      step.nameRegex = { source: options.name.source, flags: options.name.flags };
    } else if (options.name !== undefined) {
      step.name = options.name;
    }
    return this.append(step);
  }

  getByText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (text instanceof RegExp) {
      return this.append({
        kind: "text",
        textRegex: { source: text.source, flags: text.flags },
        exact: options.exact,
      });
    }
    return this.append({ kind: "text", text, exact: options.exact });
  }

  getByLabel(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (text instanceof RegExp) {
      return this.append({
        kind: "label",
        textRegex: { source: text.source, flags: text.flags },
        exact: options.exact,
      });
    }
    return this.append({ kind: "label", text, exact: options.exact });
  }

  getByPlaceholder(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return this.appendAttr("placeholder", text, options);
  }

  getByTestId(testId: string | RegExp): Locator {
    return this.appendAttr("data-testid", testId, { exact: true });
  }

  getByAltText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return this.appendAttr("alt", text, options);
  }

  getByTitle(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return this.appendAttr("title", text, options);
  }

  private appendAttr(
    attr: "placeholder" | "data-testid" | "alt" | "title",
    text: string | RegExp,
    options: TextMatchOptions,
  ): Locator {
    if (text instanceof RegExp) {
      return this.append({
        kind: "attr_match",
        attr,
        textRegex: { source: text.source, flags: text.flags },
        exact: options.exact,
      });
    }
    return this.append({ kind: "attr_match", attr, text, exact: options.exact });
  }

  first(): Locator {
    return this.append({ kind: "nth", index: 0 });
  }

  last(): Locator {
    return this.append({ kind: "nth", index: -1 });
  }

  nth(index: number): Locator {
    return this.append({ kind: "nth", index });
  }

  filter(options: FilterOptions): Locator {
    const step: Extract<SelectorStep, { kind: "filter" }> = { kind: "filter" };
    if (options.hasText instanceof RegExp) {
      step.hasTextRegex = { source: options.hasText.source, flags: options.hasText.flags };
    } else if (options.hasText !== undefined) {
      step.hasText = options.hasText;
    }
    if (options.hasNotText instanceof RegExp) {
      step.hasNotTextRegex = {
        source: options.hasNotText.source,
        flags: options.hasNotText.flags,
      };
    } else if (options.hasNotText !== undefined) {
      step.hasNotText = options.hasNotText;
    }
    if (options.has) {
      step.hasSteps = options.has.steps;
    }
    if (options.hasNot) {
      step.hasNotSteps = options.hasNot.steps;
    }
    return this.append(step);
  }

  and(locator: Locator): Locator {
    return this.append({ kind: "and", otherSteps: locator.steps });
  }

  or(locator: Locator): Locator {
    return this.append({ kind: "or", otherSteps: locator.steps });
  }

  private async runAction(
    action: string,
    extra: Record<string, unknown> = {},
    options: ActionOptions = {},
  ): Promise<Record<string, unknown>> {
    const prepOpts = {
      force: Boolean(options.force),
      trial: Boolean(options.trial),
      text: extra.text,
      values: extra.values,
    };
    const postVerifySteps = action === "check" || action === "uncheck" ? this.steps : undefined;
    const needsPointerHitVerify =
      !options.force &&
      !options.trial &&
      (action === "click" || action === "dblclick" || action === "check" || action === "uncheck");
    const verifyHitSteps = needsPointerHitVerify ? this.steps : undefined;

    const { value } = await this.owner.port.requestJson<Record<string, unknown>>({
      opcode: Opcode.OpLocatorAction,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: options.timeout ?? this.owner.defaultActionTimeoutMs,
      body: {
        action,
        force: Boolean(options.force),
        pwFn: "prepareAction",
        pwArgs: [this.steps, action, prepOpts],
        button: options.button ?? "left",
        verifyHitSteps,
        postVerifySteps,
        ...extra,
      },
    });
    return value;
  }

  async click(options: ActionOptions = {}): Promise<void> {
    await this.runAction("click", {}, options);
  }

  async dblclick(options: ActionOptions = {}): Promise<void> {
    await this.runAction("dblclick", {}, options);
  }

  async tap(options: ActionOptions = {}): Promise<void> {
    await this.runAction("tap", {}, options);
  }

  async hover(options: ActionOptions = {}): Promise<void> {
    await this.runAction("hover", {}, options);
  }

  async fill(value: string, options: ActionOptions = {}): Promise<void> {
    await this.runAction("fill", { text: value }, options);
  }

  async clear(options: ActionOptions = {}): Promise<void> {
    await this.runAction("clear", { text: "" }, options);
  }

  async press(key: string, options: ActionOptions = {}): Promise<void> {
    await this.runAction("press", { key }, options);
  }

  async type(text: string, options: ActionOptions = {}): Promise<void> {
    await this.runAction("type", { text }, options);
  }

  async check(options: ActionOptions = {}): Promise<void> {
    await this.runAction("check", {}, options);
  }

  async uncheck(options: ActionOptions = {}): Promise<void> {
    await this.runAction("uncheck", {}, options);
  }

  async selectOption(values: string | string[], options: ActionOptions = {}): Promise<string[]> {
    const res = await this.runAction("selectOption", { values }, options);
    return (res.values as string[] | undefined) ?? [];
  }

  async focus(options: ActionOptions = {}): Promise<void> {
    await this.runAction("focus", {}, options);
  }

  async blur(options: ActionOptions = {}): Promise<void> {
    await this.runAction("blur", {}, options);
  }

  async scrollIntoViewIfNeeded(options: ActionOptions = {}): Promise<void> {
    await this.runAction("scrollIntoViewIfNeeded", {}, options);
  }

  async waitFor(
    options: { state?: "visible" | "hidden" | "attached" | "detached"; timeout?: number } = {},
  ): Promise<void> {
    const state = options.state ?? "visible";
    const spec =
      state === "visible"
        ? { kind: "toBeVisible", isNot: false }
        : state === "hidden"
          ? { kind: "toBeHidden", isNot: false }
          : state === "detached"
            ? { kind: "toHaveCount", expected: 0, isNot: false }
            : { kind: "toHaveCount", expected: 0, isNot: true };
    await this.owner.port.requestJson({
      opcode: Opcode.OpLocatorAssert,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: options.timeout ?? this.owner.defaultActionTimeoutMs,
      body: { pwFn: "evalAssertion", pwArgs: [this.steps, spec] },
    });
  }

  async count(): Promise<number> {
    const { value } = await this.owner.port.requestJson<{ result?: { value?: number } }>({
      opcode: Opcode.OpLocatorQuery,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: { pwFn: "count", pwArgs: [this.steps], isolated: true, returnByValue: true },
    });
    return value.result?.value ?? 0;
  }

  async all(): Promise<Locator[]> {
    const n = await this.count();
    const list: Locator[] = [];
    for (let i = 0; i < n; i++) {
      list.push(this.nth(i));
    }
    return list;
  }

  async elementHandles(): Promise<ElementHandle[]> {
    const { value } = await this.owner.port.requestJson<{
      result?: { objectId?: string };
    }>({
      opcode: Opcode.OpLocatorQuery,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: { pwFn: "queryAll", pwArgs: [this.steps], isolated: true, returnByValue: false },
    });
    const arrayObjId = value.result?.objectId;
    if (!arrayObjId) {
      return [];
    }
    const { value: propsRes } = await this.owner.port.requestJson<{
      result?: Array<{
        name: string;
        enumerable?: boolean;
        value?: { objectId?: string; subtype?: string };
      }>;
    }>({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        method: "Runtime.getProperties",
        params: { objectId: arrayObjId, ownProperties: true },
      },
    });
    // Release temporary array handle
    await this.owner.port
      .requestJson({
        opcode: Opcode.OpClose,
        subcode: 2,
        slotId: this.owner.slotId,
        slotGen: this.owner.slotGen,
        body: { objectId: arrayObjId },
      })
      .catch(() => {});

    const handles: Array<{ idx: number; handle: ElementHandle }> = [];
    for (const prop of propsRes.result ?? []) {
      if (/^\d+$/.test(prop.name) && prop.value?.objectId) {
        handles.push({
          idx: Number(prop.name),
          handle: new ElementHandle(this.owner, prop.value.objectId),
        });
      }
    }
    handles.sort((a, b) => a.idx - b.idx);
    return handles.map((h) => h.handle);
  }

  private async queryProp<R>(prop: string, attrName?: string): Promise<R> {
    const { value } = await this.owner.port.requestJson<{
      result?: { value?: R | { __err?: string } };
    }>({
      opcode: Opcode.OpLocatorQuery,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        pwFn: "queryProp",
        pwArgs: [this.steps, prop, attrName ?? ""],
        isolated: true,
        returnByValue: true,
      },
    });
    const out = value.result?.value;
    if (out && typeof out === "object" && "__err" in out && typeof out.__err === "string") {
      throw new Error(out.__err);
    }
    return out as R;
  }

  isVisible(): Promise<boolean> {
    return this.queryProp<boolean>("isVisible");
  }

  isEnabled(): Promise<boolean> {
    return this.queryProp<boolean>("isEnabled");
  }

  isDisabled(): Promise<boolean> {
    return this.queryProp<boolean>("isDisabled");
  }

  isChecked(): Promise<boolean> {
    return this.queryProp<boolean>("isChecked");
  }

  isEditable(): Promise<boolean> {
    return this.queryProp<boolean>("isEditable");
  }

  textContent(): Promise<string | null> {
    return this.queryProp<string | null>("textContent");
  }

  innerText(): Promise<string> {
    return this.queryProp<string>("innerText");
  }

  allTextContents(): Promise<string[]> {
    return this.queryProp<string[]>("allTextContents");
  }

  allInnerTexts(): Promise<string[]> {
    return this.queryProp<string[]>("allInnerTexts");
  }

  inputValue(): Promise<string> {
    return this.queryProp<string>("inputValue");
  }

  getAttribute(name: string): Promise<string | null> {
    return this.queryProp<string | null>("getAttribute", name);
  }

  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    return this.queryProp("boundingBox");
  }

  async evaluate<R, Arg = undefined>(
    pageFunction: (element: HTMLElement, arg: Arg) => R | Promise<R>,
    arg?: Arg,
  ): Promise<R> {
    // Wait until attached & strictly single element first
    await this.waitFor({ state: "attached" });
    const expr = `(() => {
      const els = __pw.queryAll(${JSON.stringify(this.steps)});
      if (els.length !== 1) throw new Error("StrictModeViolationError: resolved to " + els.length + " elements");
      return (${pageFunction.toString()})(els[0], ${JSON.stringify(arg)});
    })()`;
    const { value } = await this.owner.port.requestJson<{ result?: { value?: R } }>({
      opcode: Opcode.OpLocatorQuery,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: { expression: expr, isolated: true, returnByValue: true },
    });
    return value.result?.value as R;
  }

  async evaluateAll<R, Arg = undefined>(
    pageFunction: (elements: Element[], arg: Arg) => R | Promise<R>,
    arg?: Arg,
  ): Promise<R> {
    const expr = `(() => {
      const els = __pw.queryAll(${JSON.stringify(this.steps)});
      return (${pageFunction.toString()})(els, ${JSON.stringify(arg)});
    })()`;
    const { value } = await this.owner.port.requestJson<{ result?: { value?: R } }>({
      opcode: Opcode.OpLocatorQuery,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: { expression: expr, isolated: true, returnByValue: true },
    });
    return value.result?.value as R;
  }

  async dispatchEvent(type: string, eventInit: Record<string, unknown> = {}): Promise<void> {
    await this.evaluate(
      (el, payload) => {
        el.dispatchEvent(new CustomEvent(payload.type, { bubbles: true, ...payload.eventInit }));
      },
      { type, eventInit },
    );
  }
}
