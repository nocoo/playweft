import type { PortClient } from "./ffi-client";
import { Opcode } from "./protocol";
import type { ScreenshotOptions, SelectorStep, SetInputFilesInput } from "./types";

export interface RoleOptions {
  name?: string | RegExp;
  exact?: boolean;
  level?: number;
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean | "mixed";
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

export interface SelectOptionDescriptor {
  value?: string;
  label?: string;
  index?: number;
}

export type SelectOptionInput =
  | null
  | string
  | ElementHandle
  | SelectOptionDescriptor
  | Array<string | ElementHandle | SelectOptionDescriptor>;

export interface LocatorOwner {
  readonly port: PortClient;
  readonly slotId: number;
  readonly slotGen: number;
  readonly defaultActionTimeoutMs: number;
  readonly defaultExpectTimeoutMs: number;
  page?: () => any;
  hasConsoleOrErrorListeners?: () => boolean;
  resolveElementFrames?: (objectId: string) => Promise<ResolvedElementFrames<any>>;
}

function splitTopLevelSelectorChain(selector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (
      bracketDepth === 0 &&
      parenDepth === 0 &&
      ch === ">" &&
      selector[i + 1] === ">" &&
      selector[i + 2] !== ">"
    ) {
      parts.push(selector.slice(start, i));
      i += 1;
      start = i + 1;
    }
  }
  parts.push(selector.slice(start));
  return parts;
}

function unquoteSelectorString(raw: string): { value: string; wasQuoted: boolean } {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const q = t[0]!;
    let inner = t.slice(1, -1);
    inner = inner.replace(/\\(.)/g, "$1");
    if (q === '"' || q === "'") {
      return { value: inner, wasQuoted: true };
    }
  }
  return { value: t, wasQuoted: false };
}

function parseRoleSelectorStep(body: string, fullSelector: string): SelectorStep {
  const trimmed = body.trim();
  const roleMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9_-]*)([\s\S]*)$/);
  if (!roleMatch) {
    return { kind: "invalid", message: `Invalid role selector in ${fullSelector}` };
  }
  const step: Extract<SelectorStep, { kind: "role" }> = {
    kind: "role",
    role: roleMatch[1]!,
  };
  let rem = (roleMatch[2] ?? "").trim();
  while (rem.startsWith("[")) {
    let quote: "'" | '"' | null = null;
    let inRegex = false;
    let closeIdx = -1;
    for (let i = 1; i < rem.length; i++) {
      const ch = rem[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < rem.length) i += 1;
        else if (ch === quote) quote = null;
      } else if (inRegex) {
        if (ch === "\\" && i + 1 < rem.length) i += 1;
        else if (ch === "/") inRegex = false;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "/") {
        inRegex = true;
      } else if (ch === "]") {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx === -1) {
      return { kind: "invalid", message: `Unterminated role attribute in ${fullSelector}` };
    }
    const attrExpr = rem.slice(1, closeIdx).trim();
    rem = rem.slice(closeIdx + 1).trim();
    const eqIdx = attrExpr.indexOf("=");
    let rawKey = (eqIdx === -1 ? attrExpr : attrExpr.slice(0, eqIdx)).trim().toLowerCase();
    let op = "=";
    if (rawKey.endsWith("*") || rawKey.endsWith("^") || rawKey.endsWith("$")) {
      op = `${rawKey.slice(-1)}=`;
      rawKey = rawKey.slice(0, -1).trim();
    }
    const rawVal = eqIdx === -1 ? "true" : attrExpr.slice(eqIdx + 1).trim();
    const parseBool = (v: string): boolean | undefined => {
      const u = unquoteSelectorString(v).value.toLowerCase();
      if (u === "true") return true;
      if (u === "false") return false;
      return undefined;
    };
    const parseTristate = (v: string): boolean | "mixed" | undefined => {
      const u = unquoteSelectorString(v).value.toLowerCase();
      if (u === "mixed") return "mixed";
      return parseBool(v);
    };
    switch (rawKey) {
      case "selected":
        step.selected = parseBool(rawVal);
        break;
      case "checked":
        step.checked = parseTristate(rawVal);
        break;
      case "pressed":
        step.pressed = parseTristate(rawVal);
        break;
      case "expanded":
        step.expanded = parseBool(rawVal);
        break;
      case "disabled":
        step.disabled = parseBool(rawVal);
        break;
      case "include-hidden":
      case "includehidden":
        step.includeHidden = parseBool(rawVal);
        break;
      case "exact":
        step.exact = parseBool(rawVal);
        break;
      case "level":
        step.level = Number(unquoteSelectorString(rawVal).value);
        break;
      case "name": {
        if (rawVal.startsWith("/")) {
          const lastSlash = rawVal.lastIndexOf("/");
          if (lastSlash > 0) {
            const flags = rawVal.slice(lastSlash + 1);
            step.nameRegex = { source: rawVal.slice(1, lastSlash), flags };
            break;
          }
        }
        const hasISuffix = /^(['"]).*\1\s*i$/i.test(rawVal);
        const hasSSuffix = /^(['"]).*\1\s*s$/i.test(rawVal);
        const stripped = hasISuffix || hasSSuffix ? rawVal.replace(/\s*[is]$/i, "") : rawVal;
        const val = unquoteSelectorString(stripped).value;
        const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const flags = hasISuffix ? "i" : "";
        if (op === "*=") {
          step.nameRegex = { source: escaped, flags };
        } else if (op === "^=") {
          step.nameRegex = { source: `^${escaped}`, flags };
        } else if (op === "$=") {
          step.nameRegex = { source: `${escaped}$`, flags };
        } else if (hasISuffix) {
          step.nameRegex = { source: `^${escaped}$`, flags: "i" };
        } else {
          step.name = val;
          step.exact = step.exact ?? true;
        }
        break;
      }
    }
  }
  return step;
}

function parseSingleSelectorSegment(segment: string, fullSelector: string): SelectorStep[] {
  const trimmed = segment.trim();
  if (!trimmed) {
    return [{ kind: "invalid", message: `Empty selector segment in ${fullSelector}` }];
  }
  if (trimmed.startsWith("*")) {
    const afterStar = trimmed.slice(1).trim();
    if (/^[a-zA-Z_][a-zA-Z0-9_-]*\s*=/.test(afterStar)) {
      return [
        {
          kind: "invalid",
          message: `Can't query n-th element or capture selector '${fullSelector}'`,
        },
      ];
    }
  }
  if (trimmed === ".." || trimmed === "../.." || /^\.\.(\/\.\.)+$/.test(trimmed)) {
    return [{ kind: "xpath", expression: trimmed }];
  }
  const pseudoText = trimmed.match(/^:(text|text-is|has-text)\(([\s\S]*)\)$/);
  if (pseudoText) {
    const kindName = pseudoText[1]!;
    const arg = unquoteSelectorString(pseudoText[2] ?? "").value;
    if (kindName === "has-text") {
      return [
        { kind: "css", selector: "*" },
        { kind: "filter", hasText: arg },
      ];
    }
    return [{ kind: "text", text: arg, exact: kindName === "text-is" }];
  }

  const engineMatch = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*=([\s\S]*)$/);
  if (engineMatch) {
    const engine = engineMatch[1]!;
    const body = engineMatch[2] ?? "";
    switch (engine) {
      case "xpath":
        return [{ kind: "xpath", expression: body.trim() }];
      case "css":
        return [{ kind: "css", selector: body.trim() }];
      case "text": {
        const u = unquoteSelectorString(body);
        return [{ kind: "text", text: u.value, exact: u.wasQuoted }];
      }
      case "role":
        return [parseRoleSelectorStep(body, fullSelector)];
      case "data-testid": {
        const u = unquoteSelectorString(body);
        return [{ kind: "attr_match", attr: "data-testid", text: u.value, exact: true }];
      }
      case "id": {
        const u = unquoteSelectorString(body);
        return [{ kind: "css", selector: `[id=${JSON.stringify(u.value)}]` }];
      }
      default:
        return [
          {
            kind: "invalid",
            message: `Unknown engine "${engine}" while parsing selector ${fullSelector}`,
          },
        ];
    }
  }
  return [{ kind: "css", selector: trimmed }];
}

export function parseSelectorToSteps(selector: string): SelectorStep[] {
  const segments = splitTopLevelSelectorChain(selector);
  const out: SelectorStep[] = [];
  for (const seg of segments) {
    out.push(...parseSingleSelectorSegment(seg, selector));
  }
  return out;
}

export function parseSelectorToStep(selector: string): SelectorStep {
  return parseSelectorToSteps(selector)[0] ?? { kind: "css", selector: selector.trim() };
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

function quoteSingle(val: string): string {
  return `'${val.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function formatStepPreview(step: SelectorStep): string {
  switch (step.kind) {
    case "css":
      return `locator(${quoteSingle(step.selector)})`;
    case "xpath":
      return `locator(${quoteSingle(`xpath=${step.expression}`)})`;
    case "invalid":
      return `locator(${quoteSingle(step.message)})`;
    case "role": {
      const opts: string[] = [];
      if (step.nameRegex) {
        opts.push(`name: /${step.nameRegex.source}/${step.nameRegex.flags}`);
      } else if (step.name !== undefined) {
        opts.push(`name: ${quoteSingle(step.name)}`);
      }
      if (step.exact !== undefined) opts.push(`exact: ${step.exact}`);
      if (step.level !== undefined) opts.push(`level: ${step.level}`);
      if (step.checked !== undefined) {
        opts.push(
          `checked: ${typeof step.checked === "string" ? quoteSingle(step.checked) : step.checked}`,
        );
      }
      if (step.disabled !== undefined) opts.push(`disabled: ${step.disabled}`);
      if (step.expanded !== undefined) opts.push(`expanded: ${step.expanded}`);
      if (step.selected !== undefined) opts.push(`selected: ${step.selected}`);
      if (step.pressed !== undefined) {
        opts.push(
          `pressed: ${typeof step.pressed === "string" ? quoteSingle(step.pressed) : step.pressed}`,
        );
      }
      if (step.includeHidden !== undefined) opts.push(`includeHidden: ${step.includeHidden}`);
      return opts.length > 0
        ? `getByRole(${quoteSingle(step.role)}, { ${opts.join(", ")} })`
        : `getByRole(${quoteSingle(step.role)})`;
    }
    case "text": {
      const arg = step.textRegex
        ? `/${step.textRegex.source}/${step.textRegex.flags}`
        : quoteSingle(step.text ?? "");
      return step.exact ? `getByText(${arg}, { exact: true })` : `getByText(${arg})`;
    }
    case "label": {
      const arg = step.textRegex
        ? `/${step.textRegex.source}/${step.textRegex.flags}`
        : quoteSingle(step.text ?? "");
      return step.exact ? `getByLabel(${arg}, { exact: true })` : `getByLabel(${arg})`;
    }
    case "attr_match": {
      const arg = step.textRegex
        ? `/${step.textRegex.source}/${step.textRegex.flags}`
        : quoteSingle(step.text ?? "");
      if (step.attr === "data-testid") return `getByTestId(${arg})`;
      const fn =
        step.attr === "placeholder"
          ? "getByPlaceholder"
          : step.attr === "alt"
            ? "getByAltText"
            : "getByTitle";
      return step.exact ? `${fn}(${arg}, { exact: true })` : `${fn}(${arg})`;
    }
    case "nth":
      return step.index === 0 ? "first()" : step.index === -1 ? "last()" : `nth(${step.index})`;
    case "filter":
      return "filter(...)";
    case "and":
      return `and(${step.otherSteps.map(formatStepPreview).join(".")})`;
    case "or":
      return `or(${step.otherSteps.map(formatStepPreview).join(".")})`;
    case "scope":
      return step.innerSteps.map(formatStepPreview).join(".");
  }
}

export class Locator {
  readonly owner: LocatorOwner;
  readonly steps: SelectorStep[];
  private readonly customDescription: string | null;
  private readonly explicitPreviewParts: string[] | null;

  constructor(
    owner: LocatorOwner,
    steps: SelectorStep[],
    customDescription: string | null = null,
    explicitPreviewParts: string[] | null = null,
  ) {
    this.owner = owner;
    this.steps = steps;
    this.customDescription = customDescription;
    this.explicitPreviewParts = explicitPreviewParts;
  }

  private append(step: SelectorStep, previewPart?: string): Locator {
    const nextParts =
      this.explicitPreviewParts !== null
        ? [...this.explicitPreviewParts, previewPart ?? formatStepPreview(step)]
        : previewPart
          ? [...this.steps.map(formatStepPreview), previewPart]
          : null;
    return new Locator(this.owner, [...this.steps, step], null, nextParts);
  }

  page(): any {
    if (typeof this.owner.page === "function") {
      return this.owner.page();
    }
    return this.owner;
  }

  describe(description: string): Locator {
    return new Locator(this.owner, this.steps, description, this.explicitPreviewParts);
  }

  description(): string | null {
    return this.customDescription;
  }

  toString(): string {
    if (this.customDescription !== null) {
      return this.customDescription;
    }
    if (this.explicitPreviewParts !== null && this.explicitPreviewParts.length > 0) {
      return this.explicitPreviewParts.join(".");
    }
    return this.steps.map(formatStepPreview).join(".");
  }

  locator(selector: string | Locator, options?: FilterOptions): Locator {
    let next: Locator;
    if (selector instanceof Locator) {
      const nextParts = [
        ...(this.explicitPreviewParts ?? this.steps.map(formatStepPreview)),
        selector.toString(),
      ];
      const nextSteps: SelectorStep[] =
        this.steps.length === 0
          ? [...selector.steps]
          : [...this.steps, { kind: "scope", innerSteps: selector.steps }];
      next = new Locator(this.owner, nextSteps, null, nextParts);
    } else {
      const parsed = parseSelectorToSteps(selector);
      const baseParts = this.explicitPreviewParts ?? this.steps.map(formatStepPreview);
      next = new Locator(this.owner, [...this.steps, ...parsed], null, [
        ...baseParts,
        `locator(${quoteSingle(selector)})`,
      ]);
    }
    return options ? next.filter(options) : next;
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
    const postVerifySteps =
      !options.trial && (action === "check" || action === "uncheck") ? this.steps : undefined;
    const needsPointerHitVerify =
      !options.force &&
      !options.trial &&
      (action === "click" || action === "dblclick" || action === "check" || action === "uncheck");
    const verifyHitSteps = needsPointerHitVerify ? this.steps : undefined;

    const flushConsole = this.owner.hasConsoleOrErrorListeners?.() ?? false;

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
        ...(flushConsole ? { flushConsole: true } : {}),
        ...extra,
      },
    });
    this.owner.port.drainOnce();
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
    if (typeof value !== "string") {
      throw new Error(`value: expected string, got ${typeof value}`);
    }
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

  async setChecked(checked: boolean, options: ActionOptions = {}): Promise<void> {
    if (checked) {
      await this.check(options);
    } else {
      await this.uncheck(options);
    }
  }

  async selectOption(values: SelectOptionInput, options: ActionOptions = {}): Promise<string[]> {
    const normalized: Array<string | SelectOptionDescriptor> = [];
    if (values !== null) {
      const list = Array.isArray(values) ? values : [values];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item === null) {
          throw new Error(`options[${i}]: expected object, got null`);
        }
        if (typeof item === "string") {
          normalized.push(item);
        } else if (item instanceof ElementHandle) {
          const optIndex = await item.evaluate((el) => {
            if (!(el instanceof HTMLOptionElement) || !el.parentElement) return -1;
            const sel = el.closest("select");
            return sel ? Array.from(sel.options).indexOf(el) : -1;
          });
          normalized.push({ index: optIndex });
        } else if (typeof item === "object") {
          if (item.value !== undefined && typeof item.value !== "string") {
            throw new Error(`options[${i}].value: expected string, got ${typeof item.value}`);
          }
          if (item.label !== undefined && typeof item.label !== "string") {
            throw new Error(`options[${i}].label: expected string, got ${typeof item.label}`);
          }
          if (
            item.index !== undefined &&
            (typeof item.index !== "number" || !Number.isInteger(item.index))
          ) {
            throw new Error(`options[${i}].index: expected integer, got ${typeof item.index}`);
          }
          normalized.push({
            ...(item.value !== undefined ? { value: item.value } : {}),
            ...(item.label !== undefined ? { label: item.label } : {}),
            ...(item.index !== undefined ? { index: item.index } : {}),
          });
        } else {
          throw new Error(`options[${i}]: expected object, got ${typeof item}`);
        }
      }
    }
    const res = await this.runAction("selectOption", { values: normalized }, options);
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
    try {
      const { value } = await this.owner.port.requestJson<{ result?: { value?: number } }>({
        opcode: Opcode.OpLocatorQuery,
        slotId: this.owner.slotId,
        slotGen: this.owner.slotGen,
        timeoutMs: this.owner.defaultActionTimeoutMs,
        body: { pwFn: "count", pwArgs: [this.steps], isolated: true, returnByValue: true },
      });
      return value.result?.value ?? 0;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      if (
        m.includes("Cannot find context") ||
        m.includes("Execution context was destroyed") ||
        m.includes("Inspected target navigated or closed")
      ) {
        return 0;
      }
      throw err;
    }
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

  async isVisible(): Promise<boolean> {
    try {
      return await this.queryProp<boolean>("isVisible");
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      if (
        m.includes("Cannot find context") ||
        m.includes("Execution context was destroyed") ||
        m.includes("Inspected target navigated or closed")
      ) {
        return false;
      }
      throw err;
    }
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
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

  innerHTML(): Promise<string> {
    return this.queryProp<string>("innerHTML");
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
    await this.waitFor({ state: "attached" });
    const hasArg = arguments.length >= 2 && arg !== undefined;
    const { value } = await this.owner.port.requestJson<{ result?: { value?: R } }>({
      opcode: Opcode.OpLocatorQuery,
      subcode: 2,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        steps: this.steps,
        functionDeclaration: pageFunction.toString(),
        hasArg,
        arg: hasArg ? arg : null,
        returnByValue: true,
      },
    });
    this.owner.port.drainOnce();
    return value.result?.value as R;
  }

  async evaluateHandle<T = any, Arg = undefined>(
    pageFunction: (element: HTMLElement, arg: Arg) => T | Promise<T>,
    arg?: Arg,
  ): Promise<JSHandle<T>> {
    await this.waitFor({ state: "attached" });
    const hasArg = arguments.length >= 2 && arg !== undefined;
    const { value } = await this.owner.port.requestJson<{
      result?: { objectId?: string; subtype?: string };
    }>({
      opcode: Opcode.OpLocatorQuery,
      subcode: 2,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        steps: this.steps,
        functionDeclaration: pageFunction.toString(),
        hasArg,
        arg: hasArg ? arg : null,
        returnByValue: false,
      },
    });
    this.owner.port.drainOnce();
    const objId = value.result?.objectId ?? "";
    if (value.result?.subtype === "node") {
      return new ElementHandle(this.owner, objId) as unknown as JSHandle<T>;
    }
    return new JSHandle<T>(this.owner, objId);
  }

  async evaluateAll<R, Arg = undefined>(
    pageFunction: (elements: Element[], arg: Arg) => R | Promise<R>,
    arg?: Arg,
  ): Promise<R> {
    const hasArg = arguments.length >= 2 && arg !== undefined;
    const { value } = await this.owner.port.requestJson<{ result?: { value?: R } }>({
      opcode: Opcode.OpLocatorQuery,
      subcode: 3,
      slotId: this.owner.slotId,
      slotGen: this.owner.slotGen,
      timeoutMs: this.owner.defaultActionTimeoutMs,
      body: {
        steps: this.steps,
        functionDeclaration: pageFunction.toString(),
        hasArg,
        arg: hasArg ? arg : null,
        returnByValue: true,
      },
    });
    this.owner.port.drainOnce();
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

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    await this.scrollIntoViewIfNeeded({ timeout: options.timeout });
    const box = await this.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new Error("Locator.screenshot failed: element is not visible or has zero size");
    }
    const page = typeof this.owner.page === "function" ? this.owner.page() : (this.owner as any);
    if (!page || typeof page.screenshot !== "function") {
      throw new Error("Locator.screenshot is unavailable on this owner");
    }
    return await page.screenshot({ ...options, clip: box });
  }

  async setInputFiles(files: SetInputFilesInput, options: ActionOptions = {}): Promise<void> {
    await this.waitFor({ state: "attached", timeout: options.timeout });
    const handle = await this.evaluateHandle((el) => el);
    const page = typeof this.owner.page === "function" ? this.owner.page() : (this.owner as any);
    try {
      const resolvedPaths: string[] =
        page && typeof page._materializeInputFiles === "function"
          ? page._materializeInputFiles(files)
          : (Array.isArray(files) ? files : [files]).filter(
              (f): f is string => typeof f === "string",
            );
      const hadFilesBeforeClear =
        resolvedPaths.length === 0
          ? await this.evaluate((el) => ((el as HTMLInputElement).files?.length ?? 0) > 0).catch(
              () => false,
            )
          : false;
      await this.owner.port.requestJson({
        opcode: Opcode.OpCdpPassthrough,
        slotId: this.owner.slotId,
        slotGen: this.owner.slotGen,
        timeoutMs: options.timeout ?? this.owner.defaultActionTimeoutMs,
        body: {
          method: "DOM.setFileInputFiles",
          params: {
            objectId: handle.objectId,
            files: resolvedPaths,
          },
        },
      });
      if (resolvedPaths.length === 0 && hadFilesBeforeClear) {
        await this.evaluate((el) => {
          const inp = el as HTMLInputElement;
          inp.value = "";
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      this.owner.port.drainOnce();
    } finally {
      await handle.dispose().catch(() => {});
    }
  }
}
