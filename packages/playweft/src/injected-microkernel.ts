import { EXPECTED_MICROKERNEL_SHA256 } from "./microkernel-hash";

/**
 * Isolated-world DOM & ARIA microkernel (`__playweft_world__`, `docs/03` §3-4).
 *
 * Runs exclusively inside Chromium's isolated execution context so `window.__pw_wake`
 * and `globalThis.__pw` remain completely invisible to the page's main world.
 */
const RAW_MICROKERNEL_SOURCE = `(() => {
  if (globalThis.__pw) return true;

  const observedRoots = new WeakSet();
  const domWakeListeners = new Set();
  const NON_GEOMETRIC_CSS_PROPS = new Set([
    "color",
    "background-color",
    "border-color",
    "border-top-color",
    "border-right-color",
    "border-bottom-color",
    "border-left-color",
    "border-block-start-color",
    "border-block-end-color",
    "border-inline-start-color",
    "border-inline-end-color",
    "outline-color",
    "text-decoration-color",
    "caret-color",
    "column-rule-color",
    "fill",
    "stroke",
    "stop-color",
    "flood-color",
    "lighting-color",
    "opacity",
    "box-shadow",
    "text-shadow",
    "accent-color",
    "mix-blend-mode",
    "background-position",
    "background-position-x",
    "background-position-y",
  ]);
  function isGeometricAnimation(anim) {
    if (!anim) return false;
    const st = anim.playState;
    if (st !== "running" && st !== "pending") return false;
    if (typeof anim.transitionProperty === "string" && anim.transitionProperty.length > 0) {
      const tp = anim.transitionProperty.toLowerCase();
      if (tp !== "all") {
        return !NON_GEOMETRIC_CSS_PROPS.has(tp);
      }
    }
    const eff = anim.effect;
    if (!eff || typeof eff.getKeyframes !== "function") return true;
    let kfs;
    try {
      kfs = eff.getKeyframes();
    } catch {
      return true;
    }
    if (!Array.isArray(kfs) || kfs.length === 0) return true;
    let sawProp = false;
    for (let i = 0; i < kfs.length; i++) {
      const kf = kfs[i];
      if (!kf || typeof kf !== "object") continue;
      for (const key in kf) {
        if (
          key === "offset" ||
          key === "computedOffset" ||
          key === "easing" ||
          key === "composite"
        ) {
          continue;
        }
        sawProp = true;
        const prop = key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
        if (!NON_GEOMETRIC_CSS_PROPS.has(prop)) {
          return true;
        }
      }
    }
    return !sawProp;
  }
  let wakeScheduled = false;
  let domMutationEpoch = 0;
  let cachedDocShadowRoots = null;
  let shadowCacheEpoch = -1;

  function triggerWake() {
    domMutationEpoch += 1;
    if (wakeScheduled) return;
    wakeScheduled = true;
    queueMicrotask(() => {
      wakeScheduled = false;
      for (const fn of [...domWakeListeners]) {
        try { fn(); } catch {}
      }
      try {
        if (typeof globalThis.__pw_wake === "function") {
          globalThis.__pw_wake("dom");
        }
      } catch {}
    });
  }

  function observeRoot(root) {
    // Strictly observe ONLY Document (9) and ShadowRoot (11) boundaries — never ordinary Elements!
    if (!root || (root.nodeType !== 9 && root.nodeType !== 11) || observedRoots.has(root)) return;
    observedRoots.add(root);
    try {
      const mo = new MutationObserver(() => triggerWake());
      mo.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    } catch {}
  }

  if (typeof document !== "undefined") {
    observeRoot(document);
    addEventListener("load", triggerWake, { passive: true });
    addEventListener("DOMContentLoaded", triggerWake, { passive: true });
    addEventListener("hashchange", triggerWake, { passive: true });
    addEventListener("popstate", triggerWake, { passive: true });
    addEventListener("transitionend", triggerWake, { passive: true });
    addEventListener("animationend", triggerWake, { passive: true });
    addEventListener("input", triggerWake, { passive: true });
    addEventListener("change", triggerWake, { passive: true });
    addEventListener("focusin", triggerWake, { passive: true });
    addEventListener("focusout", triggerWake, { passive: true });
  }

  function normWs(s) {
    return String(s ?? "").replace(/\\s+/g, " ").trim();
  }

  function findOpenShadowRootsIn(root) {
    if (root === document && shadowCacheEpoch === domMutationEpoch && cachedDocShadowRoots !== null) {
      return cachedDocShadowRoots;
    }
    const found = [];
    function scanShadow(scope) {
      if (!scope) return;
      observeRoot(scope);
      const walker = document.createTreeWalker(scope, 1);
      let node = walker.nextNode();
      while (node) {
        if (node.shadowRoot) {
          observeRoot(node.shadowRoot);
          found.push(node.shadowRoot);
          scanShadow(node.shadowRoot);
        }
        node = walker.nextNode();
      }
    }
    if (root && root.nodeType === 1 && root.shadowRoot) {
      observeRoot(root.shadowRoot);
      found.push(root.shadowRoot);
      scanShadow(root.shadowRoot);
    }
    scanShadow(root);
    if (root === document) {
      cachedDocShadowRoots = found;
      shadowCacheEpoch = domMutationEpoch;
    }
    return found;
  }

  function collectAllElements(root, out) {
    if (!root) return;
    if (root.nodeType === 9 || root.nodeType === 11) {
      observeRoot(root);
    }
    const children = root.children || root.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (node.nodeType === 1) {
        out.push(node);
        if (node.shadowRoot) {
          collectAllElements(node.shadowRoot, out);
        }
        collectAllElements(node, out);
      }
    }
  }

  function queryCssAll(roots, selector) {
    if (roots.length === 1 && roots[0] === document) {
      const shadowRoots = findOpenShadowRootsIn(document);
      if (shadowRoots.length === 0) {
        return Array.from(document.querySelectorAll(selector));
      }
      const seen = new Set();
      const out = [];
      const docList = document.querySelectorAll(selector);
      for (let i = 0; i < docList.length; i++) {
        seen.add(docList[i]);
        out.push(docList[i]);
      }
      for (let s = 0; s < shadowRoots.length; s++) {
        const sList = shadowRoots[s].querySelectorAll(selector);
        for (let j = 0; j < sList.length; j++) {
          if (!seen.has(sList[j])) {
            seen.add(sList[j]);
            out.push(sList[j]);
          }
        }
      }
      return out;
    }
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      if (!root) continue;
      if (root.nodeType === 9 || root.nodeType === 11) observeRoot(root);
      if (typeof root.querySelectorAll === "function") {
        const list = root.querySelectorAll(selector);
        for (let i = 0; i < list.length; i++) {
          if (!seen.has(list[i])) {
            seen.add(list[i]);
            out.push(list[i]);
          }
        }
      }
      const shadowRoots = findOpenShadowRootsIn(root);
      for (let s = 0; s < shadowRoots.length; s++) {
        const sList = shadowRoots[s].querySelectorAll(selector);
        for (let j = 0; j < sList.length; j++) {
          if (!seen.has(sList[j])) {
            seen.add(sList[j]);
            out.push(sList[j]);
          }
        }
      }
    }
    return out;
  }

  function queryXpathAll(roots, expr) {
    const seen = new Set();
    const out = [];
    for (const r of roots) {
      const ctx = r === document ? document : r;
      const snap = document.evaluate(
        expr,
        ctx,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      );
      for (let i = 0; i < snap.snapshotLength; i++) {
        const node = snap.snapshotItem(i);
        if (node && node.nodeType === 1 && !seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
    }
    return out;
  }

  function isCssHidden(el) {
    if (!el || el.nodeType !== 1) {
      return !(el && (el.nodeType === 9 || el.nodeType === 11));
    }
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute("hidden")) return true;
      const st = getComputedStyle(cur);
      if (st.display === "none") return true;
      const parent = cur.parentElement;
      if (parent) {
        if (parent.tagName === "DETAILS" && !parent.open) {
          if (cur.tagName !== "SUMMARY" || cur !== parent.querySelector(":scope > summary")) {
            return true;
          }
        }
        if (parent.shadowRoot && !cur.assignedSlot) {
          return true;
        }
      }
      cur = parent || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    if (el.tagName.toLowerCase() === "option") {
      const sel = el.closest && el.closest("select");
      if (sel && !sel.hasAttribute("multiple") && Number(sel.getAttribute("size") || 1) <= 1) {
        return false;
      }
    }
    const selfSt = getComputedStyle(el);
    return selfSt.visibility === "hidden" || selfSt.visibility === "collapse";
  }

  function ariaAttrLower(el, name) {
    const v = el && el.getAttribute ? el.getAttribute(name) : null;
    return v === null ? null : v.trim().toLowerCase();
  }

  function isAriaHidden(el) {
    if (isCssHidden(el)) return true;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (ariaAttrLower(cur, "aria-hidden") === "true" || cur.hasAttribute("inert")) {
        return true;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (isCssHidden(el)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  const ROLES_SUPPORTING_DISABLED = new Set([
    "application",
    "button",
    "checkbox",
    "columnheader",
    "combobox",
    "grid",
    "gridcell",
    "group",
    "link",
    "listbox",
    "menu",
    "menubar",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "radiogroup",
    "row",
    "rowheader",
    "scrollbar",
    "searchbox",
    "select",
    "separator",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "tablist",
    "textbox",
    "toolbar",
    "tree",
    "treegrid",
    "treeitem",
  ]);

  const ROLES_ALLOWING_ARIA_READONLY = new Set([
    "checkbox",
    "columnheader",
    "combobox",
    "gridcell",
    "listbox",
    "menuitemcheckbox",
    "menuitemradio",
    "radio",
    "rowheader",
    "searchbox",
    "spinbutton",
    "switch",
    "textbox",
    "treeitem",
  ]);

  const CHECKABLE_ROLES = new Set([
    "checkbox",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "switch",
    "treeitem",
  ]);

  function isElementDisabled(el) {
    if (!el) return true;
    if (isNativelyDisabled(el)) return true;
    const role = computeRole(el);
    if (!ROLES_SUPPORTING_DISABLED.has(role)) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (ariaAttrLower(cur, "aria-disabled") === "true") {
        return true;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function isFillableTargetKind(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      return !["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"].includes(t);
    }
    return false;
  }

  function canBeEditableTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    return ROLES_ALLOWING_ARIA_READONLY.has(computeRole(el));
  }

  function isElementEditable(el) {
    if (!canBeEditableTarget(el)) return false;
    if (isElementDisabled(el)) return false;
    if (el.readOnly) return false;
    if (ariaAttrLower(el, "aria-readonly") === "true") return false;
    return true;
  }

  function isNativelyDisabled(el) {
    if (!el) return true;
    if (el.closest && el.closest("[inert]")) return true;
    const tag = el.tagName.toLowerCase();
    if (["button", "input", "select", "textarea", "option", "optgroup"].includes(tag)) {
      if (el.disabled) return true;
    }
    if (tag === "option" && el.closest && el.closest("optgroup[disabled]")) {
      return true;
    }
    let curFs = el.parentElement;
    while (curFs) {
      if (curFs.tagName.toLowerCase() === "fieldset" && curFs.disabled) {
        const legend = curFs.querySelector(":scope > legend");
        if (!legend || !legend.contains(el)) return true;
      }
      curFs = curFs.parentElement;
    }
    return false;
  }

  function visibleSubtreeText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
      return "";
    }
    if (node.getAttribute("aria-hidden") === "true" || isCssHidden(node)) {
      return "";
    }
    const ariaLabel = node.getAttribute("aria-label");
    if (ariaLabel && (tag === "svg" || tag === "img")) {
      return ariaLabel;
    }
    if (tag === "img") {
      return node.getAttribute("alt") || "";
    }
    let acc = "";
    const childNodes = node.childNodes;
    for (let i = 0; i < childNodes.length; i++) {
      acc += visibleSubtreeText(childNodes[i]);
      if (childNodes[i].nodeType === 1) {
        const cTag = childNodes[i].tagName.toLowerCase();
        if (["div", "p", "li", "tr", "td", "th", "br", "section", "header", "footer", "h1", "h2", "h3", "h4", "h5", "h6"].includes(cTag)) {
          acc += " ";
        }
      }
    }
    return acc;
  }

  function rawVisibleText(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    if (node.nodeType === 1) {
      const tag = node.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
        return "";
      }
      if (tag === "slot" && typeof node.assignedNodes === "function") {
        const assigned = node.assignedNodes();
        if (assigned.length > 0) {
          let slotAcc = "";
          for (let i = 0; i < assigned.length; i++) {
            slotAcc += rawVisibleText(assigned[i]);
          }
          return slotAcc;
        }
      }
      if (node.shadowRoot) {
        return rawVisibleText(node.shadowRoot);
      }
    }
    let acc = "";
    for (let i = 0; i < node.childNodes.length; i++) {
      acc += rawVisibleText(node.childNodes[i]);
    }
    return acc;
  }

  function computeRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) {
      const first = explicit.trim().split(/\\s+/)[0];
      if (first) return first.toLowerCase();
    }
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "button") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "area" && el.hasAttribute("href")) return "link";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      if (t === "hidden") return "";
      return "textbox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "select") {
      return el.hasAttribute("multiple") || Number(el.getAttribute("size") || 1) > 1
        ? "listbox"
        : "combobox";
    }
    if (tag === "option") return "option";
    if (tag === "img") {
      const alt = el.getAttribute("alt");
      if (alt === "" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby")) {
        return "presentation";
      }
      return "img";
    }
    if (tag === "section") {
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "";
    }
    if (tag === "figure") return "figure";
    if (tag === "dialog") return "dialog";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "aside") return "complementary";
    if (tag === "ul" || tag === "ol" || tag === "menu") return "list";
    if (tag === "li") return "listitem";
    if (tag === "table") return "table";
    if (tag === "tr") return "row";
    if (tag === "td") return "cell";
    if (tag === "th") return el.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
    if (tag === "fieldset" || tag === "details") return "group";
    if (tag === "output") return "status";
    if (tag === "progress") return "progressbar";
    if (tag === "hr") return "separator";
    return "";
  }

  const NAME_FROM_CONTENT_ROLES = new Set([
    "button",
    "link",
    "heading",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "checkbox",
    "switch",
    "tab",
    "tooltip",
    "cell",
    "gridcell",
    "columnheader",
    "rowheader",
  ]);

  function computeAccessibleName(el, role, visited = new Set()) {
    if (!el || visited.has(el)) return "";
    visited.add(el);

    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = [];
      for (const id of labelledBy.trim().split(/\\s+/)) {
        const ref = document.getElementById(id);
        if (ref) {
          parts.push(normWs(ref.textContent || ""));
        }
      }
      const joined = normWs(parts.join(" "));
      if (joined) return joined;
    }

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) {
      return normWs(ariaLabel);
    }

    const tag = el.tagName.toLowerCase();
    const associatedLabels =
      el.labels && el.labels.length > 0
        ? Array.from(el.labels)
        : queryCssAll([document], "label").filter((lbl) => resolveLabelAssociatedControl(lbl) === el);
    if (associatedLabels.length > 0) {
      const lparts = [];
      for (let i = 0; i < associatedLabels.length; i++) {
        lparts.push(normWs(extractLabelTextExcludingControl(associatedLabels[i], el)));
      }
      const ljoined = normWs(lparts.join(" "));
      if (ljoined) return ljoined;
    }

    if (tag === "figure") {
      const cap = el.querySelector("figcaption");
      if (cap) return normWs(visibleSubtreeText(cap));
    }
    if (tag === "fieldset") {
      const leg = el.querySelector(":scope > legend");
      if (leg) return normWs(visibleSubtreeText(leg));
    }
    if (tag === "img") {
      return normWs(el.getAttribute("alt") || el.getAttribute("title") || "");
    }
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") {
        return normWs(el.value || t);
      }
    }

    const r = role || computeRole(el);
    if (NAME_FROM_CONTENT_ROLES.has(r)) {
      const content = normWs(visibleSubtreeText(el));
      if (content) return content;
    }

    return normWs(el.getAttribute("title") || el.getAttribute("placeholder") || "");
  }

  function matchStringOrRegex(actual, str, rxSpec, exact) {
    if (rxSpec) {
      return new RegExp(rxSpec.source, rxSpec.flags).test(actual);
    }
    if (str === undefined) return true;
    const normActual = normWs(actual);
    const normTarget = normWs(str);
    if (exact) {
      return normActual === normTarget;
    }
    return normActual.toLowerCase().includes(normTarget.toLowerCase());
  }

  function computeCheckedState(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t === "checkbox" || t === "radio") {
        if (t === "checkbox" && el.indeterminate) return "mixed";
        return Boolean(el.checked);
      }
    }
    const ac = ariaAttrLower(el, "aria-checked");
    if (ac === "mixed") return "mixed";
    if (ac === "true") return true;
    return false;
  }

  function computePressedState(el) {
    const ap = ariaAttrLower(el, "aria-pressed");
    if (ap === "mixed") return "mixed";
    if (ap === "true") return true;
    return false;
  }

  function resolveLabelAssociatedControl(lbl) {
    if (lbl.control) return lbl.control;
    if (lbl.htmlFor) {
      const rootNode = lbl.getRootNode ? lbl.getRootNode() : document;
      return rootNode.getElementById ? rootNode.getElementById(lbl.htmlFor) : document.getElementById(lbl.htmlFor);
    }
    return lbl.querySelector("input:not([type=hidden]),textarea,select,button,output,meter,progress,[role]");
  }

  function extractLabelTextExcludingControl(node, skipEl) {
    if (!node || node === skipEl) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    if (node.nodeType === 1) {
      const tag = node.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
        return "";
      }
      if (node.shadowRoot) {
        return extractLabelTextExcludingControl(node.shadowRoot, skipEl);
      }
    }
    let acc = "";
    for (let i = 0; i < node.childNodes.length; i++) {
      acc += extractLabelTextExcludingControl(node.childNodes[i], skipEl);
    }
    return acc;
  }

  function evalSteps(initialRoots, steps) {
    let current = initialRoots;
    for (const step of steps) {
      if (step.kind === "invalid") {
        throw new Error(step.message);
      }
      if (current.length === 0 && step.kind !== "or") return [];
      switch (step.kind) {
        case "css": {
          current = queryCssAll(current, step.selector);
          break;
        }
        case "xpath": {
          current = queryXpathAll(current, step.expression);
          break;
        }
        case "role": {
          const targetRole = step.role.toLowerCase();
          const candidates = [];
          const seen = new Set();
          for (const root of current) {
            const list = [];
            collectAllElements(root, list);
            for (const el of list) {
              if (seen.has(el)) continue;
              seen.add(el);
              if (el.closest && el.closest("head,script,style,noscript,template")) continue;
              if (!step.includeHidden && isAriaHidden(el)) continue;
              const r = computeRole(el);
              if (r !== targetRole) continue;
              if (step.level !== undefined) {
                const tag = el.tagName.toLowerCase();
                const ariaLvl = el.getAttribute("aria-level");
                const lvl = ariaLvl
                  ? Number(ariaLvl)
                  : /^h([1-6])$/.test(tag)
                    ? Number(tag.slice(1))
                    : 0;
                if (lvl !== step.level) continue;
              }
              if (step.checked !== undefined) {
                if (computeCheckedState(el) !== step.checked) continue;
              }
              if (step.disabled !== undefined) {
                if (isElementDisabled(el) !== step.disabled) continue;
              }
              if (step.expanded !== undefined) {
                const expAttr = ariaAttrLower(el, "aria-expanded");
                if (expAttr !== "true" && expAttr !== "false") continue;
                const exp = expAttr === "true";
                if (exp !== step.expanded) continue;
              }
              if (step.selected !== undefined) {
                const sel =
                  Boolean(el.selected) || ariaAttrLower(el, "aria-selected") === "true";
                if (sel !== step.selected) continue;
              }
              if (step.pressed !== undefined) {
                if (computePressedState(el) !== step.pressed) continue;
              }
              if (step.name !== undefined || step.nameRegex !== undefined) {
                const accName = computeAccessibleName(el, r);
                if (!matchStringOrRegex(accName, step.name, step.nameRegex, Boolean(step.exact))) {
                  continue;
                }
              }
              candidates.push(el);
            }
          }
          current = candidates;
          break;
        }
        case "text": {
          const matchedSet = new Set();
          const allCandidates = [];
          const seen = new Set();
          for (const root of current) {
            const list = [];
            collectAllElements(root, list);
            for (const el of list) {
              if (seen.has(el)) continue;
              seen.add(el);
              const tag = el.tagName.toLowerCase();
              if (["script", "style", "noscript", "template", "html", "head", "title", "meta", "link"].includes(tag)) {
                continue;
              }
              if (el.closest && el.closest("head,script,style,noscript,template")) {
                continue;
              }
              const txt = rawVisibleText(el);
              if (matchStringOrRegex(txt, step.text, step.textRegex, Boolean(step.exact))) {
                matchedSet.add(el);
                allCandidates.push(el);
              }
            }
          }
          // Playwright innermost rule: exclude any element that has a descendant in matchedSet!
          current = allCandidates.filter((el) => {
            for (const other of allCandidates) {
              if (other !== el && el.contains(other)) {
                return false;
              }
            }
            return true;
          });
          break;
        }
        case "label": {
          const out = [];
          const seen = new Set();
          const allDocLabels = [];
          for (const lbl of queryCssAll([document], "label")) {
            const ctrl = resolveLabelAssociatedControl(lbl);
            if (ctrl) allDocLabels.push({ lbl, ctrl });
          }
          for (const root of current) {
            const list = [];
            collectAllElements(root, list);
            for (const el of list) {
              if (seen.has(el)) continue;
              const tag = el.tagName.toLowerCase();
              if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "hidden") {
                continue;
              }
              const isLabelable =
                ["input", "textarea", "select", "button", "output", "meter", "progress"].includes(tag) ||
                el.hasAttribute("aria-labelledby") ||
                el.hasAttribute("aria-label") ||
                el.hasAttribute("role") ||
                allDocLabels.some((entry) => entry.ctrl === el);
              if (!isLabelable) continue;

              // Strict W3C accessible-label priority: aria-labelledby > non-empty aria-label > native <label>
              if (el.hasAttribute("aria-labelledby")) {
                const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).filter(Boolean);
                const rootNode = el.getRootNode ? el.getRootNode() : document;
                const parts = [];
                for (const id of ids) {
                  const ref = rootNode.getElementById ? rootNode.getElementById(id) : document.getElementById(id);
                  if (ref) parts.push(rawVisibleText(ref));
                }
                if (matchStringOrRegex(parts.join(" "), step.text, step.textRegex, Boolean(step.exact))) {
                  seen.add(el);
                  out.push(el);
                }
                continue;
              }
              const al = el.getAttribute("aria-label");
              if (al !== null && al.trim().length > 0) {
                if (matchStringOrRegex(al, step.text, step.textRegex, Boolean(step.exact))) {
                  seen.add(el);
                  out.push(el);
                }
                continue;
              }
              const directLabels = el.labels && el.labels.length > 0
                ? Array.from(el.labels)
                : allDocLabels.filter((entry) => entry.ctrl === el).map((entry) => entry.lbl);
              for (const lbl of directLabels) {
                const lblTxt = extractLabelTextExcludingControl(lbl, el);
                if (matchStringOrRegex(lblTxt, step.text, step.textRegex, Boolean(step.exact))) {
                  seen.add(el);
                  out.push(el);
                  break;
                }
              }
            }
          }
          current = out;
          break;
        }
        case "attr_match": {
          const out = [];
          const seen = new Set();
          for (const root of current) {
            const list = [];
            collectAllElements(root, list);
            for (const el of list) {
              if (seen.has(el)) continue;
              const val = el.getAttribute(step.attr);
              if (val !== null && matchStringOrRegex(val, step.text, step.textRegex, Boolean(step.exact))) {
                seen.add(el);
                out.push(el);
              }
            }
          }
          current = out;
          break;
        }
        case "nth": {
          if (step.index === -1) {
            current = current.length > 0 ? [current[current.length - 1]] : [];
          } else {
            current = step.index >= 0 && step.index < current.length ? [current[step.index]] : [];
          }
          break;
        }
        case "filter": {
          current = current.filter((el) => {
            const txt = rawVisibleText(el);
            if (step.hasText !== undefined || step.hasTextRegex !== undefined) {
              if (!matchStringOrRegex(txt, step.hasText, step.hasTextRegex, false)) return false;
            }
            if (step.hasNotText !== undefined || step.hasNotTextRegex !== undefined) {
              if (matchStringOrRegex(txt, step.hasNotText, step.hasNotTextRegex, false)) return false;
            }
            if (step.hasSteps && evalSteps([el], step.hasSteps).length === 0) {
              return false;
            }
            if (step.hasNotSteps && evalSteps([el], step.hasNotSteps).length > 0) {
              return false;
            }
            return true;
          });
          break;
        }
        case "and": {
          const otherSet = new Set(evalSteps(initialRoots, step.otherSteps));
          current = current.filter((el) => otherSet.has(el));
          break;
        }
        case "or": {
          const otherList = evalSteps(initialRoots, step.otherSteps);
          const unionSet = new Set([...current, ...otherList]);
          const allInScope = [];
          for (const r of initialRoots) {
            collectAllElements(r, allInScope);
          }
          current = allInScope.filter((el) => unionSet.has(el));
          break;
        }
        case "scope": {
          const out = [];
          const seen = new Set();
          for (const root of current) {
            for (const el of evalSteps([root], step.innerSteps)) {
              if (!seen.has(el)) {
                seen.add(el);
                out.push(el);
              }
            }
          }
          current = out;
          break;
        }
      }
    }
    return current;
  }

  function deepElementFromPoint(x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function isInViewport(el) {
    if (!isElementVisible(el)) return false;
    const r = el.getBoundingClientRect();
    return (
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < window.innerHeight &&
      r.left < window.innerWidth
    );
  }

  function isCheckableTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t === "checkbox" || t === "radio") return true;
    }
    return CHECKABLE_ROLES.has(computeRole(el));
  }

  function isChecked(el) {
    if (typeof el.checked === "boolean" && (el.tagName === "INPUT" || el.type === "checkbox" || el.type === "radio")) {
      return el.checked;
    }
    return ariaAttrLower(el, "aria-checked") === "true";
  }

  function isComposedTargetOrDescendant(target, hit) {
    if (!target || !hit) return false;
    if (hit.tagName === "LABEL" && hit.control === target) return true;
    let cur = hit;
    while (cur) {
      if (cur === target) return true;
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function verifyHitAtPoint(steps, x, y, expectedRect) {
    const els = evalSteps([document], steps);
    if (els.length === 0) {
      return { ok: false, message: "target detached before pointer press" };
    }
    if (els.length > 1) {
      return {
        ok: false,
        strictViolation: true,
        message: "strict mode violation: locator resolved to " + els.length + " elements",
      };
    }
    const el = els[0];
    if (!isElementVisible(el)) {
      return { ok: false, message: "target became hidden before pointer press" };
    }
    if (isElementDisabled(el)) {
      return { ok: false, message: "target became disabled before pointer press" };
    }
    if (getComputedStyle(el).pointerEvents === "none") {
      return { ok: false, message: "target has pointer-events: none" };
    }
    const r = el.getBoundingClientRect();
    if (
      expectedRect &&
      (Math.abs(r.left - expectedRect.left) > 0.5 ||
        Math.abs(r.top - expectedRect.top) > 0.5 ||
        Math.abs(r.width - expectedRect.width) > 0.5 ||
        Math.abs(r.height - expectedRect.height) > 0.5)
    ) {
      return { ok: false, message: "target bounding box shifted during pointer hover" };
    }
    if (x < r.left - 0.5 || x > r.right + 0.5 || y < r.top - 0.5 || y > r.bottom + 0.5) {
      return { ok: false, message: "target moved away from hit point before pointer press" };
    }
    const hit = deepElementFromPoint(x, y);
    if (!hit) {
      return { ok: false, message: "elementFromPoint returned null before pointer press" };
    }
    if (!isComposedTargetOrDescendant(el, hit)) {
      return {
        ok: false,
        message: "element is obscured at hit point by <" + hit.tagName.toLowerCase() + ">",
      };
    }
    return { ok: true };
  }

  async function prepareAction(steps, action, opts = {}) {
    const els = evalSteps([document], steps);
    if (els.length === 0) {
      return { status: "retry", message: "waiting for element to be attached" };
    }
    if (els.length > 1) {
      return {
        status: "strict_violation",
        message: "strict mode violation: locator resolved to " + els.length + " elements",
      };
    }
    const el = els[0];
    if (!el.isConnected) {
      return { status: "retry", message: "element detached from DOM" };
    }

    if (action === "scrollIntoViewIfNeeded") {
      if (!isInViewport(el)) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      return { status: "done" };
    }

    if (action === "focus") {
      el.focus();
      return { status: "done" };
    }
    if (action === "blur") {
      el.blur();
      return { status: "done" };
    }

    if (action === "press" || action === "type") {
      el.focus();
      return { status: "ready", x: 0, y: 0 };
    }

    if (!opts.force && !isElementVisible(el)) {
      return { status: "retry", message: "element is not visible" };
    }

    if (action !== "hover" && !opts.force && isElementDisabled(el)) {
      return { status: "retry", message: "element is disabled" };
    }

    if (action === "selectOption") {
      if (el.tagName.toLowerCase() !== "select") {
        return { status: "error", message: "Element is not a <select> element" };
      }
      const dispatchSelectEvents = () => {
        let inputEv;
        let changeEv;
        if (typeof Event === "function") {
          inputEv = new Event("input", { bubbles: true, composed: true });
          changeEv = new Event("change", { bubbles: true });
        } else {
          inputEv = document.createEvent("Event");
          inputEv.initEvent("input", true, false);
          changeEv = document.createEvent("Event");
          changeEv.initEvent("change", true, false);
        }
        el.dispatchEvent(inputEv);
        el.dispatchEvent(changeEv);
      };
      const wanted = Array.isArray(opts.values) ? opts.values : [opts.values];
      const options = Array.from(el.options);
      if (wanted.length === 0) {
        for (const o of options) {
          o.selected = false;
        }
        el.selectedIndex = -1;
        dispatchSelectEvents();
        return { status: "done", values: [] };
      }
      const chosen = [];
      for (const w of wanted) {
        let match = null;
        if (typeof w === "string") {
          match =
            options.find((o) => o.value === w) ||
            options.find((o) => normWs(o.label || o.textContent) === normWs(w)) ||
            null;
        } else if (w && typeof w === "object") {
          match =
            options.find((o, idx) => {
              if (w.index !== undefined && idx !== w.index) return false;
              if (w.value !== undefined && o.value !== w.value) return false;
              if (w.label !== undefined && normWs(o.label || o.textContent) !== normWs(w.label)) {
                return false;
              }
              return w.index !== undefined || w.value !== undefined || w.label !== undefined;
            }) || null;
        }
        if (!match) {
          if (el.multiple) {
            return { status: "retry", message: "waiting for matching <option>" };
          }
          continue;
        }
        if (match.disabled || isNativelyDisabled(match)) {
          return { status: "retry", message: "matching <option> is disabled" };
        }
        chosen.push(match);
        if (!el.multiple) {
          break;
        }
      }
      if (chosen.length === 0) {
        return { status: "retry", message: "waiting for matching <option>" };
      }
      const selectedSet = new Set(chosen);
      for (const o of options) {
        o.selected = selectedSet.has(o);
      }
      dispatchSelectEvents();
      return {
        status: "done",
        values: options.filter((o) => o.selected).map((c) => c.value),
      };
    }

    if (action === "fill" || action === "clear") {
      const tag = el.tagName.toLowerCase();
      const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      if (
        tag === "input" &&
        ["button", "checkbox", "file", "image", "radio", "reset", "submit"].includes(inputType)
      ) {
        return {
          status: "error",
          message: 'Input of type "' + inputType + '" cannot be filled',
        };
      }
      if (!isFillableTargetKind(el)) {
        return {
          status: "error",
          message: "Error: Element is not an <input>, <textarea> or [contenteditable] element\\nCall log: waiting for locator",
        };
      }
      if (el.readOnly || isElementDisabled(el)) {
        return { status: "retry", message: "element is not editable" };
      }
      if (["date", "time", "datetime-local", "month", "week", "color", "range"].includes(inputType)) {
        const nextVal = action === "clear" ? "" : String(opts.text ?? "");
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc && desc.set) {
          desc.set.call(el, nextVal);
        } else {
          el.value = nextVal;
        }
        el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { status: "done" };
      }

      if (!isInViewport(el)) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      el.focus();
      if (typeof el.select === "function") {
        el.select();
      } else if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      const r = el.getBoundingClientRect();
      return { status: "ready", x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }

    if (action === "check" || action === "uncheck") {
      if (!isCheckableTarget(el)) {
        return { status: "error", message: "Not a checkbox or radio button" };
      }
      if (
        action === "uncheck" &&
        el.tagName.toLowerCase() === "input" &&
        (el.getAttribute("type") || "").toLowerCase() === "radio"
      ) {
        return { status: "error", message: "Cannot uncheck radio button" };
      }
      if (!opts.trial) {
        const targetChecked = action === "check";
        if (isChecked(el) === targetChecked) {
          return { status: "done", noop: true };
        }
      }
    }

    if (!isInViewport(el)) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }

    // Fast Web-Animations + 2-frame sub-pixel geometric stability check (docs/03 section 4.1):
    // Static unanimated elements settle in ~1.5ms with 2 layouts instead of 14ms busy-spinning,
    // while active CSS transitions/animations (getAnimations) and JS rAF animations are caught with 0.05px sensitivity!
    const rectMoved = (a, b) =>
      Math.abs(a.left - b.left) > 0.05 ||
      Math.abs(a.top - b.top) > 0.05 ||
      Math.abs(a.width - b.width) > 0.05 ||
      Math.abs(a.height - b.height) > 0.05;
    const hasActiveAnimation = (node) => {
      if (typeof document.getAnimations === "function") {
        const docAnims = document.getAnimations();
        for (let i = 0; i < docAnims.length; i++) {
          if (isGeometricAnimation(docAnims[i])) return true;
        }
      }
      let cur = node;
      while (cur && cur.nodeType === 1) {
        const root = cur.getRootNode ? cur.getRootNode() : null;
        if (root && root !== document && typeof root.getAnimations === "function") {
          const shadowAnims = root.getAnimations();
          for (let i = 0; i < shadowAnims.length; i++) {
            if (isGeometricAnimation(shadowAnims[i])) return true;
          }
        }
        if (typeof cur.getAnimations === "function") {
          const anims = cur.getAnimations();
          for (let i = 0; i < anims.length; i++) {
            if (isGeometricAnimation(anims[i])) return true;
          }
        }
        cur = (root && root.host) || null;
      }
      return false;
    };
    const hasPendingMainWorldRaf = () => {
      try {
        return !window.dispatchEvent(new Event("__pw_raf_active_7f9a__", { cancelable: true }));
      } catch {
        return false;
      }
    };
    const r0 = el.getBoundingClientRect();
    if (!opts.force) {
      let needsFullRafWindow = hasActiveAnimation(el) || hasPendingMainWorldRaf();
      if (!needsFullRafWindow) {
        await Promise.resolve();
        if (!el.isConnected) {
          return { status: "retry", message: "element detached during stability check" };
        }
        const rFast = el.getBoundingClientRect();
        if (rectMoved(r0, rFast)) {
          return { status: "retry", message: "element is still animating" };
        }
        needsFullRafWindow = hasActiveAnimation(el) || hasPendingMainWorldRaf();
      }
      if (needsFullRafWindow) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (!el.isConnected) {
          return { status: "retry", message: "element detached during stability check" };
        }
        const t1 = performance.now();
        const r1 = el.getBoundingClientRect();
        if (rectMoved(r0, r1)) {
          return { status: "retry", message: "element is still animating" };
        }
        if (performance.now() - t1 < 2) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
        if (!el.isConnected) {
          return { status: "retry", message: "element detached during stability check" };
        }
        const rCur = el.getBoundingClientRect();
        if (rectMoved(r0, rCur) || rectMoved(r1, rCur)) {
          return { status: "retry", message: "element is still animating" };
        }
      }
    }
    const r2 = el.getBoundingClientRect();
    if (r2.width <= 0 || r2.height <= 0) {
      return { status: "retry", message: "element has empty bounding box" };
    }

    const vx1 = Math.max(0, r2.left);
    const vy1 = Math.max(0, r2.top);
    const vx2 = Math.min(window.innerWidth, r2.right);
    const vy2 = Math.min(window.innerHeight, r2.bottom);
    if (vx2 - vx1 <= 0.5 || vy2 - vy1 <= 0.5) {
      return { status: "retry", message: "element is outside viewport" };
    }
    let cx = vx1 + (vx2 - vx1) / 2;
    let cy = vy1 + (vy2 - vy1) / 2;

    if (!opts.force) {
      if (getComputedStyle(el).pointerEvents === "none") {
        return { status: "retry", message: "element has pointer-events: none" };
      }
      let hit = deepElementFromPoint(cx, cy);
      if (!hit || !isComposedTargetOrDescendant(el, hit)) {
        // Fallback to individual line-box / client quads (e.g. wrapped inline links across lines)!
        const quads = el.getClientRects ? Array.from(el.getClientRects()) : [];
        for (const q of quads) {
          const qx1 = Math.max(0, q.left);
          const qy1 = Math.max(0, q.top);
          const qx2 = Math.min(window.innerWidth, q.right);
          const qy2 = Math.min(window.innerHeight, q.bottom);
          if (qx2 - qx1 <= 0.5 || qy2 - qy1 <= 0.5) continue;
          const qcx = qx1 + (qx2 - qx1) / 2;
          const qcy = qy1 + (qy2 - qy1) / 2;
          const qHit = deepElementFromPoint(qcx, qcy);
          if (qHit && isComposedTargetOrDescendant(el, qHit)) {
            cx = qcx;
            cy = qcy;
            hit = qHit;
            break;
          }
        }
      }
      if (!hit) {
        return { status: "retry", message: "elementFromPoint returned null at hit point" };
      }
      if (!isComposedTargetOrDescendant(el, hit)) {
        return {
          status: "retry",
          message: "element is obscured at click point by <" + hit.tagName.toLowerCase() + ">",
        };
      }
    }

    if (opts.trial) {
      return { status: "done", trial: true };
    }

    return {
      status: "ready",
      x: cx,
      y: cy,
      rect: { left: r2.left, top: r2.top, width: r2.width, height: r2.height },
    };
  }

  function normHaveText(s) {
    return normWs(String(s ?? "").replace(/[\\u200b\\u00ad]/g, ""));
  }

  function applyIgnoreCaseFlags(flags, ignoreCase) {
    const base = flags || "";
    if (ignoreCase === true) {
      return base.includes("i") ? base : base + "i";
    }
    if (ignoreCase === false) {
      return base.replace(/i/g, "");
    }
    return base;
  }

  function extractTextForAssertion(el, useInnerText) {
    if (useInnerText) {
      return el instanceof HTMLElement ? el.innerText : el.textContent || "";
    }
    return rawVisibleText(el);
  }

  function matchTextAssertionItem(rawActual, item, contains, ignoreCase) {
    if (item && typeof item === "object" && "source" in item) {
      const flags = applyIgnoreCaseFlags(item.flags, ignoreCase);
      return new RegExp(item.source, flags).test(rawActual);
    }
    let act = normHaveText(rawActual);
    let exp = normHaveText(item);
    if (ignoreCase === true) {
      act = act.toLowerCase();
      exp = exp.toLowerCase();
    }
    return contains ? act.includes(exp) : act === exp;
  }

  function matchExpectedValue(actual, item) {
    if (item && typeof item === "object" && "source" in item) {
      return new RegExp(item.source, item.flags || "").test(actual);
    }
    return actual === String(item ?? "");
  }

  function matchContainsValue(actual, item) {
    if (item && typeof item === "object" && "source" in item) {
      return new RegExp(item.source, item.flags || "").test(actual);
    }
    return actual.includes(String(item ?? ""));
  }

  /**
   * Evaluates overloaded Playwright DOM assertions strictly following docs/04 section 2.2:
   * - Scalar mode: strict = true (>1 -> strict_violation; 0 elements -> ONLY .not.toBeVisible,
   *   toBeHidden, and .not.toBeInViewport pass!).
   * - Array collection mode (toHaveText(arr), toContainText(arr) ordered subsequence,
   *   toHaveClass(arr), toContainClass(arr), toHaveCount(n)): multi-element evaluation.
   */
  function evalAssertion(steps, spec) {
    const els = evalSteps([document], steps);
    const kind = spec.kind;
    const isNot = Boolean(spec.isNot);

    if (kind === "toHaveCount") {
      const actual = els.length;
      const expected = Number(spec.expected);
      const ok = isNot ? actual !== expected : actual === expected;
      return ok
        ? { status: "pass", actual }
        : {
            status: "retry",
            message: "Expected locator count " + (isNot ? "not " : "") + expected + ", got " + actual,
          };
    }

    if (spec.isArray) {
      const expectedArr = spec.expectedArray || [];
      if (kind === "toContainText") {
        // Ordered subsequence (docs/04 section 2.2)!
        const rawActuals = els.map((e) => extractTextForAssertion(e, Boolean(spec.useInnerText)));
        let eIdx = 0;
        for (let aIdx = 0; aIdx < rawActuals.length && eIdx < expectedArr.length; aIdx++) {
          if (matchTextAssertionItem(rawActuals[aIdx], expectedArr[eIdx], true, spec.ignoreCase)) {
            eIdx++;
          }
        }
        const matched = eIdx === expectedArr.length;
        const ok = isNot ? !matched : matched;
        return ok
          ? { status: "pass" }
          : { status: "retry", message: "Ordered subsequence mismatch: got " + JSON.stringify(rawActuals.map(normHaveText)) };
      }

      const rawActuals = els.map((e) =>
        kind === "toHaveClass" || kind === "toContainClass"
          ? (e.getAttribute("class") || "")
          : extractTextForAssertion(e, Boolean(spec.useInnerText)),
      );
      let matched = rawActuals.length === expectedArr.length;
      if (matched) {
        for (let i = 0; i < expectedArr.length; i++) {
          if (kind === "toContainClass") {
            const reqTokens = String(expectedArr[i]).trim().split(/\\s+/).filter(Boolean);
            const actTokens = new Set(rawActuals[i].trim().split(/\\s+/).filter(Boolean));
            if (!reqTokens.every((t) => actTokens.has(t))) {
              matched = false;
              break;
            }
          } else if (kind === "toHaveText") {
            if (!matchTextAssertionItem(rawActuals[i], expectedArr[i], false, spec.ignoreCase)) {
              matched = false;
              break;
            }
          } else if (!matchExpectedValue(rawActuals[i], expectedArr[i])) {
            matched = false;
            break;
          }
        }
      }
      const ok = isNot ? !matched : matched;
      return ok
        ? { status: "pass" }
        : { status: "retry", message: "Array assertion mismatch: got " + JSON.stringify(rawActuals) };
    }

    // Scalar single-target mode: strict = true!
    if (els.length > 1) {
      return {
        status: "strict_violation",
        message: "strict mode violation: locator resolved to " + els.length + " elements",
      };
    }

    if (els.length === 0) {
      // ONLY .not.toBeVisible(), toBeHidden() (non-negated), and .not.toBeInViewport() pass on 0 elements!
      if (
        (kind === "toBeVisible" && isNot) ||
        (kind === "toBeHidden" && !isNot) ||
        (kind === "toBeInViewport" && isNot)
      ) {
        return { status: "pass" };
      }
      return { status: "retry", message: "Error: element(s) not found (waiting for locator)" };
    }

    const el = els[0];
    let rawPass = false;
    let detail = "";

    switch (kind) {
      case "toBeVisible":
        rawPass = isElementVisible(el);
        detail = "visible=" + rawPass;
        break;
      case "toBeHidden":
        rawPass = !isElementVisible(el);
        detail = "hidden=" + rawPass;
        break;
      case "toBeInViewport":
        rawPass = isInViewport(el);
        detail = "inViewport=" + rawPass;
        break;
      case "toBeEnabled":
        rawPass = !isElementDisabled(el);
        detail = "enabled=" + rawPass;
        break;
      case "toBeDisabled":
        rawPass = isElementDisabled(el);
        detail = "disabled=" + rawPass;
        break;
      case "toBeEditable":
        if (!canBeEditableTarget(el)) {
          return {
            status: "error",
            message:
              "Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]",
          };
        }
        rawPass = isElementEditable(el);
        detail = "editable=" + rawPass;
        break;
      case "toBeChecked":
        if (!isCheckableTarget(el)) {
          return { status: "error", message: "Not a checkbox or radio button" };
        }
        if (spec.indeterminate === true) {
          rawPass = computeCheckedState(el) === "mixed";
          detail = 'unexpected value "' + (rawPass ? "indeterminate" : isChecked(el) ? "checked" : "unchecked") + '"';
        } else {
          rawPass = isChecked(el);
          detail = 'unexpected value "' + (rawPass ? "checked" : "unchecked") + '"';
        }
        break;
      case "toBeEmpty": {
        const tag = el.tagName.toLowerCase();
        if (tag === "input" || tag === "textarea") {
          rawPass = String(el.value ?? "") === "";
        } else {
          rawPass = el.children.length === 0 && normWs(el.textContent || "") === "";
        }
        detail = "empty=" + rawPass;
        break;
      }
      case "toBeFocused":
        rawPass = document.activeElement === el || (el.getRootNode && el.getRootNode().activeElement === el);
        detail = "focused=" + rawPass;
        break;
      case "toHaveText": {
        const rawTxt = extractTextForAssertion(el, Boolean(spec.useInnerText));
        rawPass = matchTextAssertionItem(rawTxt, spec.expected, false, spec.ignoreCase);
        detail = "Received: " + JSON.stringify(rawTxt);
        break;
      }
      case "toContainText": {
        const rawTxt = extractTextForAssertion(el, Boolean(spec.useInnerText));
        rawPass = matchTextAssertionItem(rawTxt, spec.expected, true, spec.ignoreCase);
        detail = "Received string: " + JSON.stringify(rawTxt);
        break;
      }
      case "toHaveValue": {
        const val = String(el.value ?? "");
        rawPass = matchExpectedValue(val, spec.expected);
        detail = "value=" + JSON.stringify(val);
        break;
      }
      case "toHaveAttribute": {
        const hasAttr = el.hasAttribute(spec.attrName);
        if (spec.expected === undefined) {
          rawPass = hasAttr;
          detail = "hasAttribute(" + spec.attrName + ")=" + hasAttr;
        } else {
          const attrVal = el.getAttribute(spec.attrName);
          rawPass = attrVal !== null && matchExpectedValue(attrVal, spec.expected);
          detail = "attr=" + JSON.stringify(attrVal);
        }
        break;
      }
      case "toHaveCSS": {
        const cssVal = getComputedStyle(el).getPropertyValue(spec.cssProp).trim();
        rawPass = matchExpectedValue(cssVal, spec.expected);
        detail = spec.cssProp + "=" + JSON.stringify(cssVal);
        break;
      }
      case "toHaveClass": {
        const cls = el.getAttribute("class") || "";
        rawPass = matchExpectedValue(cls, spec.expected);
        detail = "class=" + JSON.stringify(cls);
        break;
      }
      case "toContainClass": {
        const cls = el.getAttribute("class") || "";
        const reqTokens = String(spec.expected ?? "").trim().split(/\\s+/).filter(Boolean);
        const actTokens = new Set(cls.trim().split(/\\s+/).filter(Boolean));
        rawPass = reqTokens.every((t) => actTokens.has(t));
        detail = "class=" + JSON.stringify(cls);
        break;
      }
      case "toMatchAriaSnapshot": {
        if (typeof spec.expected === "string") {
          const parsed = parseExpectedAriaTree(spec.expected);
          if (parsed.error) {
            throw new Error("AriaSnapshotParseError: " + parsed.error);
          }
          const actualForest = buildActualAriaTree(el);
          rawPass = matchAriaRootOrContainer(actualForest, parsed.nodes);
          detail = "aria=" + JSON.stringify(formatActualAriaTree(actualForest, 0).join("\\n"));
        } else {
          const snap = formatActualAriaTree(buildActualAriaTree(el), 0).join("\\n");
          rawPass = matchContainsValue(snap, spec.expected);
          detail = "aria=" + JSON.stringify(snap);
        }
        break;
      }
    }

    const finalOk = isNot ? !rawPass : rawPass;
    return finalOk
      ? { status: "pass" }
      : { status: "retry", message: "Assertion " + (isNot ? "not." : "") + kind + " failed (" + detail + ")" };
  }

  function evalAssertionWait(steps, spec, maxWaitMs) {
    const first = evalAssertion(steps, spec);
    if (
      first.status === "pass" ||
      first.status === "strict_violation" ||
      first.status === "error" ||
      !(maxWaitMs > 0)
    ) {
      return first;
    }
    const budgetMs = Math.min(Number(maxWaitMs) || 0, 180);
    if (budgetMs <= 0) return first;
    return new Promise((resolve) => {
      let lastRes = first;
      let settled = false;
      let pollId = null;
      let deadlineId = null;
      const cleanup = () => {
        domWakeListeners.delete(onSignal);
        if (pollId !== null) clearInterval(pollId);
        if (deadlineId !== null) clearTimeout(deadlineId);
      };
      const onSignal = () => {
        if (settled) return;
        try {
          lastRes = evalAssertion(steps, spec);
          if (
            lastRes.status === "pass" ||
            lastRes.status === "strict_violation" ||
            lastRes.status === "error"
          ) {
            settled = true;
            cleanup();
            resolve(lastRes);
          }
        } catch (err) {
          settled = true;
          cleanup();
          throw err;
        }
      };
      domWakeListeners.add(onSignal);
      pollId = setInterval(onSignal, 16);
      deadlineId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          lastRes = evalAssertion(steps, spec);
        } catch (err) {
          resolve({ status: "retry", message: String(err) });
          return;
        }
        resolve(lastRes);
      }, budgetMs);
    });
  }

  function parseScalarOrRegex(raw) {
    const t = raw.trim();
    if (t.startsWith("/") && t.length > 2) {
      const lastSlash = t.lastIndexOf("/");
      if (lastSlash > 0) {
        const pat = t.slice(1, lastSlash);
        const fl = t.slice(lastSlash + 1);
        if (/^[dgimsuvy]*$/.test(fl)) {
          return { regex: new RegExp(pat, fl) };
        }
      }
    }
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      try {
        if (t.startsWith('"')) return { exact: JSON.parse(t) };
      } catch {}
      return { exact: t.slice(1, -1) };
    }
    return { exact: t };
  }

  function matchAriaScalar(actual, matcher, allowSubstring) {
    if (!matcher) return true;
    const s = String(actual ?? "");
    if (matcher.regex) {
      matcher.regex.lastIndex = 0;
      return matcher.regex.test(s);
    }
    return allowSubstring ? s.includes(matcher.exact) : s === matcher.exact;
  }

  function parseExpectedAriaTree(yamlText) {
    const rawLines = yamlText.split(/\\r?\\n/).filter((l) => l.trim().length > 0);
    if (rawLines.length === 0) {
      return { error: "empty ARIA snapshot expectation", nodes: [] };
    }
    let minIndent = Infinity;
    for (const line of rawLines) {
      if (line.includes("\\t")) {
        return { error: "tabs are not supported in ARIA snapshot indentation", nodes: [] };
      }
      const m = line.match(/^( *)/);
      const sp = m ? m[1].length : 0;
      if (sp < minIndent) minIndent = sp;
    }
    const rootList = [];
    const stack = [{ indent: -2, children: rootList }];

    for (const rawLine of rawLines) {
      const m = rawLine.match(/^( *)-\\s+(.+)$/);
      if (!m) {
        return { error: "invalid ARIA snapshot line: " + rawLine.trim(), nodes: [] };
      }
      const indent = m[1].length - minIndent;
      if (indent % 2 !== 0) {
        return { error: "ARIA snapshot indentation must use 2-space increments", nodes: [] };
      }
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (indent > parent.indent + 2) {
        return { error: "invalid ARIA snapshot indentation jump on: " + rawLine.trim(), nodes: [] };
      }

      const body = m[2].trim();
      if (body.startsWith("text:")) {
        const rest = body.slice(5).trim();
        const node = {
          kind: "text",
          matcher: parseScalarOrRegex(rest),
          children: [],
        };
        parent.children.push(node);
        continue;
      }

      const roleMatch = body.match(/^([a-z][a-z0-9_-]*)(.*)$/);
      if (!roleMatch) {
        return { error: "unsupported ARIA snapshot role syntax: " + body, nodes: [] };
      }
      const role = roleMatch[1];
      let rem = roleMatch[2].trim();
      let nameMatcher = null;

      if (rem.startsWith('"')) {
        let endQ = -1;
        let esc = false;
        for (let i = 1; i < rem.length; i++) {
          const ch = rem[i];
          if (esc) esc = false;
          else if (ch === "\\\\") esc = true;
          else if (ch === '"') {
            endQ = i;
            break;
          }
        }
        if (endQ === -1) {
          return { error: "unterminated quoted name in ARIA snapshot: " + body, nodes: [] };
        }
        nameMatcher = parseScalarOrRegex(rem.slice(0, endQ + 1));
        rem = rem.slice(endQ + 1).trim();
      } else if (rem.startsWith("/")) {
        let endS = -1;
        let esc = false;
        let inCharClass = false;
        for (let i = 1; i < rem.length; i++) {
          const ch = rem[i];
          if (esc) esc = false;
          else if (ch === "\\\\") esc = true;
          else if (ch === "[") inCharClass = true;
          else if (ch === "]") inCharClass = false;
          else if (ch === "/" && !inCharClass) {
            endS = i;
            break;
          }
        }
        if (endS === -1) {
          return { error: "unterminated regex name in ARIA snapshot: " + body, nodes: [] };
        }
        let flEnd = endS + 1;
        while (flEnd < rem.length && /[dgimsuvy]/.test(rem[flEnd])) flEnd++;
        nameMatcher = parseScalarOrRegex(rem.slice(0, flEnd));
        rem = rem.slice(flEnd).trim();
      }

      const attrs = {};
      while (rem.startsWith("[")) {
        const closeIdx = rem.indexOf("]");
        if (closeIdx === -1) {
          return { error: "unterminated attribute bracket in ARIA snapshot: " + body, nodes: [] };
        }
        const rawAttr = rem.slice(1, closeIdx).trim();
        const eqIdx = rawAttr.indexOf("=");
        const attrKey = eqIdx === -1 ? rawAttr : rawAttr.slice(0, eqIdx).trim();
        const attrVal = eqIdx === -1 ? "true" : rawAttr.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
        if (
          (attrKey === "checked" || attrKey === "pressed") &&
          !["true", "false", "mixed"].includes(attrVal)
        ) {
          return { error: attrKey + ' attribute must be a boolean or "mixed"', nodes: [] };
        }
        if (
          ["disabled", "expanded", "selected", "active"].includes(attrKey) &&
          !["true", "false"].includes(attrVal)
        ) {
          return { error: attrKey + " attribute must be a boolean", nodes: [] };
        }
        attrs[attrKey] = attrVal;
        rem = rem.slice(closeIdx + 1).trim();
      }

      let inlineTextMatcher = null;
      if (rem.startsWith(":")) {
        const afterColon = rem.slice(1).trim();
        if (afterColon.length > 0) {
          inlineTextMatcher = parseScalarOrRegex(afterColon);
        }
        rem = "";
      }
      if (rem.length > 0) {
        return { error: "unexpected trailing tokens in ARIA snapshot: " + rem, nodes: [] };
      }

      const node = {
        kind: "role",
        role,
        nameMatcher,
        attrs,
        inlineTextMatcher,
        children: [],
      };
      parent.children.push(node);
      stack.push({ indent, children: node.children });
    }
    return { error: null, nodes: rootList };
  }

  function buildActualAriaTree(rootEl) {
    function walkChildren(parent) {
      const acc = [];
      const childNodes = parent.shadowRoot ? parent.shadowRoot.childNodes : parent.childNodes;
      for (let i = 0; i < childNodes.length; i++) {
        const ch = childNodes[i];
        if (ch.nodeType === 3) {
          const t = normWs(ch.nodeValue || "");
          if (t) acc.push({ kind: "text", text: t, children: [] });
        } else if (ch.nodeType === 1) {
          acc.push(...walkElement(ch));
        }
      }
      return acc;
    }

    function walkElement(node) {
      if (!node || node.nodeType !== 1 || isAriaHidden(node)) return [];
      const role = computeRole(node);
      const children = walkChildren(node);
      if (!role || role === "presentation" || role === "none") {
        return children;
      }
      const name = computeAccessibleName(node, role) || "";
      const attrs = {};
      if (role === "heading") {
        const tag = node.tagName.toLowerCase();
        const ariaLvl = node.getAttribute("aria-level");
        if (ariaLvl) attrs.level = ariaLvl;
        else if (/^h[1-6]$/.test(tag)) attrs.level = tag.slice(1);
      }
      const chkState = computeCheckedState(node);
      if (chkState === "mixed") {
        attrs.checked = "mixed";
      } else if (chkState === true) {
        attrs.checked = "true";
      }
      if (isElementDisabled(node)) {
        attrs.disabled = "true";
      }
      if (
        document.activeElement === node ||
        (node.getRootNode && node.getRootNode().activeElement === node)
      ) {
        attrs.active = "true";
      }
      for (const a of ["expanded", "pressed", "selected"]) {
        const v = ariaAttrLower(node, "aria-" + a);
        if (v !== null) attrs[a] = v;
      }
      return [
        {
          kind: "role",
          role,
          name,
          text: normWs(visibleSubtreeText(node)),
          attrs,
          children,
        },
      ];
    }

    const start = rootEl || document.body;
    if (!start) return [];
    return walkElement(start);
  }

  function formatActualAriaTree(nodes, indent) {
    const out = [];
    const pad = " ".repeat(indent);
    for (const n of nodes) {
      if (n.kind === "text") {
        out.push(pad + "- text: " + JSON.stringify(n.text));
      } else {
        let line = pad + "- " + n.role;
        if (n.name) line += " " + JSON.stringify(n.name);
        for (const k of Object.keys(n.attrs)) {
          line += n.attrs[k] === "true" ? " [" + k + "]" : " [" + k + "=" + n.attrs[k] + "]";
        }
        out.push(line);
        if (n.children && n.children.length > 0) {
          out.push(...formatActualAriaTree(n.children, indent + 2));
        }
      }
    }
    return out;
  }

  function matchAriaNode(act, exp) {
    if (exp.kind === "text") {
      if (act.kind === "text") {
        return matchAriaScalar(act.text, exp.matcher, true);
      }
      return matchAriaScalar(act.text || act.name, exp.matcher, true);
    }
    if (act.kind !== "role" || act.role !== exp.role) {
      return false;
    }
    if (exp.nameMatcher && !matchAriaScalar(act.name, exp.nameMatcher, false)) {
      return false;
    }
    for (const k of Object.keys(exp.attrs)) {
      if (String(act.attrs[k] ?? "false") !== String(exp.attrs[k])) {
        return false;
      }
    }
    if (exp.inlineTextMatcher && !matchAriaScalar(act.text || act.name, exp.inlineTextMatcher, true)) {
      return false;
    }
    if (exp.children.length > 0) {
      return matchAriaSequence(act.children, exp.children, 0, 0);
    }
    return true;
  }

  function matchAriaSequence(actList, expList, aStart, eIdx) {
    if (eIdx >= expList.length) return true;
    const exp = expList[eIdx];
    for (let aIdx = aStart; aIdx < actList.length; aIdx++) {
      if (matchAriaNode(actList[aIdx], exp)) {
        if (matchAriaSequence(actList, expList, aIdx + 1, eIdx + 1)) {
          return true;
        }
      }
    }
    return false;
  }

  function matchAriaRootOrContainer(actualForest, expNodes) {
    if (matchAriaSequence(actualForest, expNodes, 0, 0)) {
      return true;
    }
    // If the locator points to a single container element (e.g. <section id="panel">) and the
    // snapshot lists that container's direct children (- heading ... / - button ...), check its children!
    if (actualForest.length === 1 && actualForest[0].kind === "role") {
      if (matchAriaSequence(actualForest[0].children, expNodes, 0, 0)) {
        return true;
      }
    }
    return false;
  }

  function captureAriaNodes(rootEl, maxDepth = 3) {
    const out = [];
    function walk(node, depth) {
      if (!node || out.length >= 12 || depth > maxDepth) return;
      if (node.nodeType !== 1 || isAriaHidden(node)) return;
      const role = computeRole(node);
      if (role && role !== "presentation" && role !== "none") {
        const name = computeAccessibleName(node, role);
        let line = role;
        if (name) line += ' "' + name.slice(0, 80) + '"';
        if (role === "heading") {
          const tag = node.tagName.toLowerCase();
          if (/^h[1-6]$/.test(tag)) line += " [level=" + tag.slice(1) + "]";
        }
        out.push(line);
      }
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i], role ? depth + 1 : depth);
      }
    }
    walk(rootEl || document.querySelector("main") || document.body, 0);
    return out;
  }

  globalThis.__pw = {
    queryAll: (steps) => evalSteps([document], steps),
    count: (steps) => evalSteps([document], steps).length,
    prepareAction,
    verifyHitAtPoint,
    evalAssertion,
    evalAssertionWait,
    isCheckedBySteps: (steps, expected) => {
      const els = evalSteps([document], steps);
      return els.length === 1 && isChecked(els[0]) === expected;
    },
    queryProp: (steps, prop, attrName) => {
      const els = evalSteps([document], steps);
      if (prop === "allTextContents") return els.map((e) => e.textContent || "");
      if (prop === "allInnerTexts") return els.map((e) => e.innerText || "");
      if (els.length === 0) {
        if (prop === "isVisible" || prop === "isChecked") return false;
        return { __err: "waiting for locator: element not found" };
      }
      if (els.length > 1) {
        return {
          __err: "StrictModeViolationError: strict mode violation: resolved to " + els.length + " elements",
        };
      }
      const el = els[0];
      switch (prop) {
        case "isVisible": return isElementVisible(el);
        case "isEnabled": return !isElementDisabled(el);
        case "isDisabled": return isElementDisabled(el);
        case "isChecked": {
          if (!isCheckableTarget(el)) {
            return { __err: "Not a checkbox or radio button" };
          }
          return isChecked(el);
        }
        case "isEditable": {
          if (!canBeEditableTarget(el)) {
            return {
              __err:
                "Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]",
            };
          }
          return isElementEditable(el);
        }
        case "textContent": return el.textContent;
        case "innerHTML": return el.innerHTML;
        case "innerText": {
          if (!(el instanceof HTMLElement)) {
            return { __err: "Node is not an HTMLElement" };
          }
          return el.innerText;
        }
        case "inputValue": {
          if (!["input", "textarea", "select"].includes(el.tagName.toLowerCase())) {
            return { __err: "Node is not an <input>, <textarea> or <select> element" };
          }
          return String(el.value ?? "");
        }
        case "getAttribute": return el.getAttribute(attrName);
        case "boundingBox": {
          if (!isElementVisible(el)) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }
        default: return null;
      }
    },
    captureAriaNodes,
  };
  return true;
})();`;

export const MICROKERNEL_SOURCE = RAW_MICROKERNEL_SOURCE.replace(/^[ \t]*\/\/.*$/gm, "")
  .replace(/\n[ \t]+/g, "\n")
  .trim();

export const MICROKERNEL_SHA256 = new Bun.CryptoHasher("sha256")
  .update(MICROKERNEL_SOURCE)
  .digest("hex");

if (MICROKERNEL_SHA256 !== EXPECTED_MICROKERNEL_SHA256) {
  throw new Error(
    `MICROKERNEL_SHA256 drift: expected ${EXPECTED_MICROKERNEL_SHA256}, computed ${MICROKERNEL_SHA256}`,
  );
}
