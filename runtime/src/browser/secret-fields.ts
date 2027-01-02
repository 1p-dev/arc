// Which fields hold a secret: password inputs (including fields later toggled to text by
// a "show key" control), `-webkit-text-security` styled fields, one-time codes and card numbers.
//
// The AI snapshot prints a field's value inline (`- textbox "Password" [ref=e5]: hunter2`),
// as a YAML block when props such as `/placeholder` are present
// (`- textbox "API key" [ref=e5]:\n  - /placeholder: ...\n  - text: <value>`),
// or — when a page derives the accessible name from the value — inside the quoted name
// itself (`- textbox "<value>" [ref=e5]`). The answer always comes from the page: the
// element's own `type`, `autocomplete`, computed `-webkit-text-security`, and sticky
// in-page memory of fields once seen as secret — never label-word matching.
//
// The pure half of the Sidekick extension's masking by ref shares SECRET_AUTOCOMPLETE_TOKENS,
// VALUE_ROLES, parseSnapshotValueLine, findSnapshotValueLines, and secretFieldProbeInPage
// with sidekick `browser/chromium/src/agent/masking.ts`. Keep the token list in step.

import { withTimeout } from "../infra/timeout.js";
import { maskKeyShapes } from "./key-shapes.js";
import {
  blockTextValue,
  containsValueDerivedText,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  MASKED_VALUE,
  parseSnapshotValueLine,
  rewriteKeyName,
  scrubTypedText,
  type SnapshotFieldBlock,
  type SnapshotFieldChild,
  type SnapshotValueLine,
  unquoteYamlValue,
  VALUE_ROLES,
} from "./secret-fields.parse.js";

export {
  blockTextValue,
  containsValueDerivedText,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  MASKED_VALUE,
  parseSnapshotValueLine,
  rewriteKeyName,
  scrubTypedText,
  type SnapshotFieldBlock,
  type SnapshotFieldChild,
  type SnapshotValueLine,
  unquoteYamlValue,
  VALUE_ROLES,
};

/** `autocomplete` tokens that name a secret (HTML living standard, 4.10.18.7). */
export const SECRET_AUTOCOMPLETE_TOKENS = [
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
] as const;

/** Refs one probe may ask about: a page with more value fields than this is pathological. */
export const SECRET_FIELDS_MAX_REFS = 200;

/**
 * FIFO cap on Arc-filled pinned secret value hashes per document.
 * Four times the 64-entry page-originated `valueHashes` cap (~32 KB worst-case per document):
 * comfortably covers long-lived single-page sessions of Arc secret fills without allowing
 * unbounded growth, while keeping Arc-filled hashes isolated from page-driven churn.
 */
export const SECRET_FIELDS_MAX_PINNED_VALUE_HASHES = 256;

/** Snapshot text associated with a ref, checked inside the page against the element's live value. */
export type SecretFieldTextContext = {
  name?: string;
  description?: string;
  placeholder?: string;
};

/**
 * Verdict returned by the page probe for one ref. Carries booleans/null ONLY —
 * never the element's value.
 */
export type SecretFieldVerdict = {
  /** Whether this element is a secret field (`null` when the element could not be asked). */
  secret: boolean | null;
  /**
   * True when the accessible name carries text derived from the secret field's live value.
   * Explicitly `false` when the name matched the element's empty-state static label and
   * must remain readable even if the typed value starts with that label.
   */
  maskName?: boolean;
  /** True when the accessible description carries text derived from the secret field's live value. */
  maskDescription?: boolean;
  /** True when the placeholder carries text derived from the secret field's live value. */
  maskPlaceholder?: boolean;
};

export type SecretFieldProbeAnswer = boolean | null | SecretFieldVerdict;

export type SecretFieldInPageInput = {
  tokens: string[];
  name?: string;
  description?: string;
  placeholder?: string;
};

/**
 * Installs an idempotent in-page sticky secret-field tracker. Standalone (closes over
 * nothing) so Playwright/CDP can register it in the dedicated isolated world (standard
 * pages) or fall back to `addInitScript` / `frame.evaluate` on Sidekick CDP relay tabs.
 * Leaves no enumerable or string-keyed `window` globals (`Object.keys`/`Object.getOwnPropertyNames`
 * unchanged), and zero symbols on main-world `window` when running in the isolated world.
 * The per-page salt and bounded hash sets stay inside the factory closure. Makes zero DOM
 * writes, swallows all errors, observes only `type`/`autocomplete` attribute mutations
 * (never `class`, `style`, `childList`, or `characterData`), and attaches passive
 * capture-phase listeners using `composedPath()[0]` to mark shadow-DOM and SPA-mounted
 * `-webkit-text-security` fields on operator input before any snapshot.
 */
export function installStickySecretFieldTrackerInPage(tokens: string[]): void {
  try {
    const win = typeof window !== "undefined" ? window : globalThis;
    const doc = typeof document !== "undefined" ? document : null;
    if (!win || !doc) {
      return;
    }
    const stateKey = Symbol.for("__arcSecretFieldsState__");
    const MAX_HASHED_VALUE_LEN = 512;
    type StickyState = {
      readonly secrets: WeakSet<Element>;
      readonly seenNonEmpty: WeakSet<Element>;
      readonly staticNames: WeakMap<Element, string[]>;
      readonly observedDocs: WeakSet<Document>;
      readonly recordSecretValue?: (el: Element, rawValue: string, pin?: boolean) => void;
      readonly matchesSecretValue?: (rawValue: string) => boolean;
      readonly hasRecordedSecrets?: () => boolean;
      readonly trackSecretElement?: (el: Element) => void;
      readonly snapshotTrackedSecrets?: () => void;
    };
    const readElementValueBounded = (el: Element): string => {
      if ("value" in el) {
        const tl = (el as { textLength?: unknown }).textLength;
        if (typeof tl === "number" && tl > MAX_HASHED_VALUE_LEN) {
          return "";
        }
        const v = (el as { value?: unknown }).value;
        if (typeof v === "string") {
          return v.length <= MAX_HASHED_VALUE_LEN ? v : "";
        }
      }
      if ((el as { isContentEditable?: boolean }).isContentEditable) {
        const first = el.firstChild;
        const firstLen = first && first.nodeType === 3 ? (first as unknown as { length?: unknown }).length : undefined;
        if (typeof firstLen === "number" && firstLen > MAX_HASHED_VALUE_LEN) {
          return "";
        }
        const txt = el.textContent ?? "";
        return txt.length <= MAX_HASHED_VALUE_LEN ? txt : "";
      }
      return "";
    };
    let state = (win as Record<symbol, StickyState | undefined>)[stateKey];
    if (!state) {
      const salt = [0, 0, 0, 0];
      try {
        const cryptoObj = (win as unknown as { crypto?: { getRandomValues?: (arr: Uint32Array) => unknown } }).crypto;
        if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
          const buf = new Uint32Array(4);
          cryptoObj.getRandomValues(buf);
          salt[0] = buf[0] >>> 0;
          salt[1] = buf[1] >>> 0;
          salt[2] = buf[2] >>> 0;
          salt[3] = buf[3] >>> 0;
        } else {
          for (let i = 0; i < 4; i += 1) {
            salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
          }
        }
      } catch {
        for (let i = 0; i < 4; i += 1) {
          salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
        }
      }
      const MAX_SECRET_VALUE_HASHES = 64;
      const MAX_PINNED_VALUE_HASHES = 256;
      const MIN_SECRET_VALUE_LEN = 4;
      const MAX_TRACKED_REFS = 64;
      const pinnedValueHashes = new Set<string>();
      const valueHashes = new Set<string>();
      const valueRefCounts = new Map<string, number>();
      const lastHashByEl = new WeakMap<Element, string>();
      const trackedRefs: Array<WeakRef<Element>> = [];
      const trackedSet = new WeakSet<Element>();
      const hashValue = (trimmed: string): string => {
        let h0 = (0x811c9dc5 ^ salt[0]) >>> 0;
        let h1 = (0x9e3779b1 ^ salt[1]) >>> 0;
        let h2 = (0x85ebca77 ^ salt[2]) >>> 0;
        let h3 = (0xc2b2ae3d ^ salt[3]) >>> 0;
        const len = trimmed.length;
        for (let i = 0; i < len; i += 1) {
          const c = trimmed.charCodeAt(i);
          h0 = Math.imul(h0 ^ c, 0x01000193) >>> 0;
          h1 = Math.imul(h1 ^ (c + i), 0x85ebca6b) >>> 0;
          h2 = Math.imul(h2 ^ ((c << 7) ^ (i + 1)), 0xc2b2ae35) >>> 0;
          h3 = Math.imul(h3 ^ (c * 31 + len), 0x27d4eb2d) >>> 0;
        }
        h0 = Math.imul(h0 ^ len, 0x85ebca6b) >>> 0;
        h1 = Math.imul(h1 ^ (h0 >>> 13), 0xc2b2ae35) >>> 0;
        h2 = Math.imul(h2 ^ (h1 >>> 16), 0x27d4eb2d) >>> 0;
        h3 = Math.imul(h3 ^ (h2 >>> 15), 0x01000193) >>> 0;
        return `${len}:${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}`;
      };
      const trackSecretElement = (el: Element): void => {
        if (typeof WeakRef !== "function" || trackedSet.has(el)) {
          return;
        }
        trackedSet.add(el);
        for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
          if (!trackedRefs[i]?.deref()) {
            trackedRefs.splice(i, 1);
          }
        }
        if (trackedRefs.length >= MAX_TRACKED_REFS) {
          trackedRefs.shift();
        }
        trackedRefs.push(new WeakRef(el));
      };
      const recordSecretValue = (el: Element, rawValue: string, pin?: boolean): void => {
        if (typeof rawValue !== "string" || rawValue.length > MAX_HASHED_VALUE_LEN) {
          return;
        }
        const trimmed = rawValue.trim();
        if (trimmed.length < MIN_SECRET_VALUE_LEN) {
          return;
        }
        const hash = hashValue(trimmed);
        if (pin === true) {
          pinnedValueHashes.add(hash);
          while (pinnedValueHashes.size > MAX_PINNED_VALUE_HASHES) {
            const oldest = pinnedValueHashes.values().next().value;
            if (oldest === undefined) {
              break;
            }
            pinnedValueHashes.delete(oldest);
          }
          return;
        }
        const prev = lastHashByEl.get(el);
        if (prev === hash) {
          if (valueHashes.has(hash)) {
            valueHashes.delete(hash);
            valueHashes.add(hash);
          }
          return;
        }
        if (prev) {
          const nextCount = (valueRefCounts.get(prev) ?? 1) - 1;
          if (nextCount <= 0) {
            valueRefCounts.delete(prev);
            valueHashes.delete(prev);
          } else {
            valueRefCounts.set(prev, nextCount);
          }
        }
        lastHashByEl.set(el, hash);
        valueRefCounts.set(hash, (valueRefCounts.get(hash) ?? 0) + 1);
        if (valueHashes.has(hash)) {
          valueHashes.delete(hash);
        }
        valueHashes.add(hash);
        while (valueHashes.size > MAX_SECRET_VALUE_HASHES) {
          const oldest = valueHashes.values().next().value;
          if (oldest === undefined) {
            break;
          }
          valueHashes.delete(oldest);
          valueRefCounts.delete(oldest);
        }
      };
      const hasRecordedSecrets = (): boolean => pinnedValueHashes.size > 0 || valueHashes.size > 0;
      const matchesSecretValue = (rawValue: string): boolean => {
        if (
          typeof rawValue !== "string" ||
          (pinnedValueHashes.size === 0 && valueHashes.size === 0) ||
          rawValue.length > MAX_HASHED_VALUE_LEN
        ) {
          return false;
        }
        const trimmed = rawValue.trim();
        if (trimmed.length < MIN_SECRET_VALUE_LEN) {
          return false;
        }
        const hash = hashValue(trimmed);
        return pinnedValueHashes.has(hash) || valueHashes.has(hash);
      };
      const snapshotTrackedSecrets = (): void => {
        for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
          const el = trackedRefs[i]?.deref();
          if (!el) {
            trackedRefs.splice(i, 1);
            continue;
          }
          const val = readElementValueBounded(el);
          if (val) {
            recordSecretValue(el, val);
          }
        }
      };
      state = Object.freeze({
        secrets: new WeakSet<Element>(),
        seenNonEmpty: new WeakSet<Element>(),
        staticNames: new WeakMap<Element, string[]>(),
        observedDocs: new WeakSet<Document>(),
        recordSecretValue,
        matchesSecretValue,
        hasRecordedSecrets,
        trackSecretElement,
        snapshotTrackedSecrets,
      });
      Object.defineProperty(win, stateKey, {
        value: state,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    if (state.observedDocs.has(doc)) {
      return;
    }
    state.observedDocs.add(doc);

    const normText = (raw: string | null | undefined): string =>
      typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().toLowerCase() : "";
    const hasSecretToken = (attr: string | null | undefined): boolean => {
      const ac = (attr ?? "").trim().toLowerCase();
      if (!ac) {
        return false;
      }
      return ac.split(/\s+/).some((token) => tokens.includes(token));
    };
    const isStyledSecret = (el: Element): boolean => {
      let textSecurity = "";
      if (typeof win.getComputedStyle === "function") {
        try {
          const computed = win.getComputedStyle(el);
          textSecurity = (
            computed.getPropertyValue("-webkit-text-security") ||
            (computed as unknown as Record<string, string>).webkitTextSecurity ||
            ""
          )
            .trim()
            .toLowerCase();
        } catch {
          textSecurity = "";
        }
      }
      if (!textSecurity) {
        const inlineStyle = (el.getAttribute("style") ?? "").toLowerCase();
        const match = /(?:^|;)\s*-webkit-text-security\s*:\s*([^;!]+)/.exec(inlineStyle);
        if (match?.[1]) {
          textSecurity = match[1].trim();
        }
      }
      return textSecurity !== "" && textSecurity !== "none";
    };
    const recordStaticNamesIfEmpty = (el: Element): void => {
      const rawVal =
        "value" in el && typeof (el as { value?: unknown }).value === "string" ? (el as { value: string }).value : "";
      if (rawVal.trim() !== "") {
        state.seenNonEmpty.add(el);
        return;
      }
      if (state.seenNonEmpty.has(el)) {
        return;
      }
      const existing = state.staticNames.get(el) ?? [];
      const push = (raw: string | null | undefined) => {
        const n = normText(raw);
        if (n && !existing.includes(n)) {
          existing.push(n);
        }
      };
      push(el.getAttribute("aria-label"));
      push(el.getAttribute("title"));
      const labels = (el as { labels?: ArrayLike<{ textContent?: string | null }> | null }).labels;
      if (labels && typeof labels.length === "number") {
        const parts: string[] = [];
        for (let i = 0; i < labels.length; i += 1) {
          const t = normText(labels[i]?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      const labelledBy = (el.getAttribute("aria-labelledby") ?? "").trim();
      if (labelledBy && typeof doc.getElementById === "function") {
        const parts: string[] = [];
        for (const id of labelledBy.split(/\s+/)) {
          const refEl = doc.getElementById(id);
          const t = normText(refEl?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      if (existing.length > 0) {
        state.staticNames.set(el, existing);
      }
    };
    const rememberIfSecret = (el: Element): void => {
      if (typeof el.getAttribute !== "function") {
        return;
      }
      if (state.secrets.has(el)) {
        state.trackSecretElement?.(el);
        state.recordSecretValue?.(el, readElementValueBounded(el));
        recordStaticNamesIfEmpty(el);
        return;
      }
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      const type = (el.getAttribute("type") ?? "").trim().toLowerCase();
      let isSecret =
        (tag === "input" && type === "password") ||
        hasSecretToken(el.getAttribute("autocomplete")) ||
        isStyledSecret(el);
      let rawVal = "";
      if (isSecret) {
        rawVal = readElementValueBounded(el);
      } else if (state.hasRecordedSecrets?.()) {
        rawVal = readElementValueBounded(el);
        if (rawVal && state.matchesSecretValue?.(rawVal)) {
          isSecret = true;
        }
      }
      if (isSecret) {
        state.secrets.add(el);
        state.trackSecretElement?.(el);
        state.recordSecretValue?.(el, rawVal);
        recordStaticNamesIfEmpty(el);
      }
    };
    const observedRoots = new WeakSet<Node>();
    let observer: MutationObserver | null = null;
    const obs = { subtree: true, attributes: true, attributeFilter: ["type", "autocomplete"], attributeOldValue: true };
    const scanRoots = (roots: readonly (Document | ShadowRoot)[], sel: string, rem: number): void => {
      for (const root of roots) {
        if (observer && !observedRoots.has(root)) {
          observedRoots.add(root);
          try {
            observer.observe(root, obs);
          } catch {}
        }
        const nodes = rem > 0 && typeof root.querySelectorAll === "function" ? root.querySelectorAll(sel) : [];
        for (let i = 0; i < nodes.length && rem > 0; i += 1, rem -= 1) {
          rememberIfSecret(nodes[i]);
        }
      }
    };
    const shadows = (p: readonly (EventTarget | undefined)[]) =>
      p.filter((n): n is ShadowRoot => !!n && typeof n === "object" && (n as Node).nodeType === 11 && "host" in n);
    const scanExisting = (): void => {
      try {
        const queue: Array<Document | ShadowRoot> = [doc];
        for (let q = 0, seen = 0; q < queue.length && seen < 6000; q += 1) {
          const w = typeof doc.createTreeWalker === "function" ? doc.createTreeWalker(queue[q], 1) : null;
          for (let r = 0, cur = w?.nextNode(); cur && r < 2000 && seen < 6000; cur = w?.nextNode(), r += 1, seen += 1) {
            const sr = (cur as Element).shadowRoot;
            if (sr && queue.length <= 128) {
              queue.push(sr);
            }
          }
        }
        scanRoots(queue.slice(1), "input, textarea, [contenteditable]", 500);
        scanRoots([doc], "input, textarea, [contenteditable]", 500);
      } catch {
        // never let exceptions escape to the page
      }
    };

    if (doc.readyState === "loading") {
      doc.addEventListener("DOMContentLoaded", scanExisting, { once: true });
    }

    if (typeof doc.addEventListener === "function") {
      const onElementEvent = (event: Event) => {
        try {
          const path = typeof event.composedPath === "function" ? event.composedPath() : [];
          scanRoots(shadows(path), "", 0);
          const target = (path[0] ?? event.target) as Element | null;
          if (target && target.nodeType === 1) {
            rememberIfSecret(target);
          }
        } catch {
          // never let exceptions escape to the page
        }
      };
      doc.addEventListener("input", onElementEvent, { capture: true, passive: true });
      doc.addEventListener("change", onElementEvent, { capture: true, passive: true });
      doc.addEventListener("focusin", onElementEvent, { capture: true, passive: true });
      doc.addEventListener("focusout", onElementEvent, { capture: true, passive: true });
      const onPress = (event: Event) => {
        try {
          state.snapshotTrackedSecrets?.();
          const path = typeof event.composedPath === "function" ? event.composedPath() : [];
          scanRoots([...shadows(path), doc], 'input[type="password"]', 50);
        } catch {}
      };
      doc.addEventListener("pointerdown", onPress, { capture: true, passive: true });
      doc.addEventListener("click", onPress, { capture: true, passive: true });
    }

    if (typeof MutationObserver === "function") {
      observer = new MutationObserver((records) => {
        try {
          for (let i = 0; i < records.length; i += 1) {
            const record = records[i];
            const target = record.target;
            if (!target || target.nodeType !== 1) {
              continue;
            }
            const el = target as Element;
            const tag = el.tagName ? el.tagName.toLowerCase() : "";
            if (record.attributeName === "type") {
              if (tag !== "input") {
                continue;
              }
              const oldType = (record.oldValue ?? "").trim().toLowerCase();
              const curType = (el.getAttribute("type") ?? "").trim().toLowerCase();
              if (oldType === "password" || curType === "password") {
                state.secrets.add(el);
                state.trackSecretElement?.(el);
                state.recordSecretValue?.(el, readElementValueBounded(el));
                recordStaticNamesIfEmpty(el);
              }
            } else if (record.attributeName === "autocomplete") {
              if (hasSecretToken(record.oldValue) || hasSecretToken(el.getAttribute("autocomplete"))) {
                state.secrets.add(el);
                state.trackSecretElement?.(el);
                state.recordSecretValue?.(el, readElementValueBounded(el));
                recordStaticNamesIfEmpty(el);
              }
            }
          }
        } catch {
          // never let exceptions escape to the page
        }
      });
      scanRoots([doc], "", 0);
    }
    if (doc.readyState !== "loading") {
      scanExisting();
    }
  } catch {
    // never let exceptions escape to the page
  }
}

export type MarkSecretFieldInPageInput = string[] | { tokens: string[]; pin?: boolean; force?: boolean };

/**
 * Fill-time mark run inside the page on the target element right before and after
 * Arc types/fills into it. Standalone (closes over nothing). When `pin: true` is passed
 * (post-fill), the element's salted value hash is stored in a FIFO-capped pinned set
 * (`MAX_PINNED_VALUE_HASHES = 256`) separate from page-originated `valueHashes`, so
 * page-driven churn can never evict a secret Arc itself filled while memory stays bounded.
 * Returns boolean only, never the value.
 */
export function markSecretFieldIfApplicableInPage(element: Element | null, input: MarkSecretFieldInPageInput): boolean {
  try {
    if (!element || typeof element.getAttribute !== "function") {
      return false;
    }
    const tokens = Array.isArray(input) ? input : input.tokens;
    const pin = !Array.isArray(input) && input.pin === true;
    const force = !Array.isArray(input) && input.force === true;
    const view = element.ownerDocument?.defaultView ?? null;
    const host = view ?? globalThis;
    const stateKey = Symbol.for("__arcSecretFieldsState__");
    const MAX_HASHED_VALUE_LEN = 512;
    type StickyState = {
      readonly secrets: WeakSet<Element>;
      readonly seenNonEmpty: WeakSet<Element>;
      readonly staticNames: WeakMap<Element, string[]>;
      readonly observedDocs: WeakSet<Document>;
      readonly recordSecretValue?: (el: Element, rawValue: string, pin?: boolean) => void;
      readonly matchesSecretValue?: (rawValue: string) => boolean;
      readonly hasRecordedSecrets?: () => boolean;
      readonly trackSecretElement?: (el: Element) => void;
      readonly snapshotTrackedSecrets?: () => void;
    };
    const readElementValueBounded = (el: Element): string => {
      if ("value" in el) {
        const tl = (el as { textLength?: unknown }).textLength;
        if (typeof tl === "number" && tl > MAX_HASHED_VALUE_LEN) {
          return "";
        }
        const v = (el as { value?: unknown }).value;
        if (typeof v === "string") {
          return v.length <= MAX_HASHED_VALUE_LEN ? v : "";
        }
      }
      if ((el as { isContentEditable?: boolean }).isContentEditable) {
        const first = el.firstChild;
        const firstLen = first && first.nodeType === 3 ? (first as unknown as { length?: unknown }).length : undefined;
        if (typeof firstLen === "number" && firstLen > MAX_HASHED_VALUE_LEN) {
          return "";
        }
        const txt = el.textContent ?? "";
        return txt.length <= MAX_HASHED_VALUE_LEN ? txt : "";
      }
      return "";
    };
    let state = (host as Record<symbol, StickyState | undefined>)[stateKey];
    if (!state) {
      const salt = [0, 0, 0, 0];
      try {
        const cryptoObj = (host as unknown as { crypto?: { getRandomValues?: (arr: Uint32Array) => unknown } }).crypto;
        if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
          const buf = new Uint32Array(4);
          cryptoObj.getRandomValues(buf);
          salt[0] = buf[0] >>> 0;
          salt[1] = buf[1] >>> 0;
          salt[2] = buf[2] >>> 0;
          salt[3] = buf[3] >>> 0;
        } else {
          for (let i = 0; i < 4; i += 1) {
            salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
          }
        }
      } catch {
        for (let i = 0; i < 4; i += 1) {
          salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
        }
      }
      const MAX_SECRET_VALUE_HASHES = 64;
      const MAX_PINNED_VALUE_HASHES = 256;
      const MIN_SECRET_VALUE_LEN = 4;
      const MAX_TRACKED_REFS = 64;
      const pinnedValueHashes = new Set<string>();
      const valueHashes = new Set<string>();
      const valueRefCounts = new Map<string, number>();
      const lastHashByEl = new WeakMap<Element, string>();
      const trackedRefs: Array<WeakRef<Element>> = [];
      const trackedSet = new WeakSet<Element>();
      const hashValue = (trimmed: string): string => {
        let h0 = (0x811c9dc5 ^ salt[0]) >>> 0;
        let h1 = (0x9e3779b1 ^ salt[1]) >>> 0;
        let h2 = (0x85ebca77 ^ salt[2]) >>> 0;
        let h3 = (0xc2b2ae3d ^ salt[3]) >>> 0;
        const len = trimmed.length;
        for (let i = 0; i < len; i += 1) {
          const c = trimmed.charCodeAt(i);
          h0 = Math.imul(h0 ^ c, 0x01000193) >>> 0;
          h1 = Math.imul(h1 ^ (c + i), 0x85ebca6b) >>> 0;
          h2 = Math.imul(h2 ^ ((c << 7) ^ (i + 1)), 0xc2b2ae35) >>> 0;
          h3 = Math.imul(h3 ^ (c * 31 + len), 0x27d4eb2d) >>> 0;
        }
        h0 = Math.imul(h0 ^ len, 0x85ebca6b) >>> 0;
        h1 = Math.imul(h1 ^ (h0 >>> 13), 0xc2b2ae35) >>> 0;
        h2 = Math.imul(h2 ^ (h1 >>> 16), 0x27d4eb2d) >>> 0;
        h3 = Math.imul(h3 ^ (h2 >>> 15), 0x01000193) >>> 0;
        return `${len}:${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}`;
      };
      const trackSecretElement = (el: Element): void => {
        if (typeof WeakRef !== "function" || trackedSet.has(el)) {
          return;
        }
        trackedSet.add(el);
        for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
          if (!trackedRefs[i]?.deref()) {
            trackedRefs.splice(i, 1);
          }
        }
        if (trackedRefs.length >= MAX_TRACKED_REFS) {
          trackedRefs.shift();
        }
        trackedRefs.push(new WeakRef(el));
      };
      const recordSecretValue = (el: Element, rawValue: string, pinHash?: boolean): void => {
        if (typeof rawValue !== "string" || rawValue.length > MAX_HASHED_VALUE_LEN) {
          return;
        }
        const trimmed = rawValue.trim();
        if (trimmed.length < MIN_SECRET_VALUE_LEN) {
          return;
        }
        const hash = hashValue(trimmed);
        if (pinHash === true) {
          pinnedValueHashes.add(hash);
          while (pinnedValueHashes.size > MAX_PINNED_VALUE_HASHES) {
            const oldest = pinnedValueHashes.values().next().value;
            if (oldest === undefined) {
              break;
            }
            pinnedValueHashes.delete(oldest);
          }
          return;
        }
        const prev = lastHashByEl.get(el);
        if (prev === hash) {
          if (valueHashes.has(hash)) {
            valueHashes.delete(hash);
            valueHashes.add(hash);
          }
          return;
        }
        if (prev) {
          const nextCount = (valueRefCounts.get(prev) ?? 1) - 1;
          if (nextCount <= 0) {
            valueRefCounts.delete(prev);
            valueHashes.delete(prev);
          } else {
            valueRefCounts.set(prev, nextCount);
          }
        }
        lastHashByEl.set(el, hash);
        valueRefCounts.set(hash, (valueRefCounts.get(hash) ?? 0) + 1);
        if (valueHashes.has(hash)) {
          valueHashes.delete(hash);
        }
        valueHashes.add(hash);
        while (valueHashes.size > MAX_SECRET_VALUE_HASHES) {
          const oldest = valueHashes.values().next().value;
          if (oldest === undefined) {
            break;
          }
          valueHashes.delete(oldest);
          valueRefCounts.delete(oldest);
        }
      };
      const hasRecordedSecrets = (): boolean => pinnedValueHashes.size > 0 || valueHashes.size > 0;
      const matchesSecretValue = (rawValue: string): boolean => {
        if (
          typeof rawValue !== "string" ||
          (pinnedValueHashes.size === 0 && valueHashes.size === 0) ||
          rawValue.length > MAX_HASHED_VALUE_LEN
        ) {
          return false;
        }
        const trimmed = rawValue.trim();
        if (trimmed.length < MIN_SECRET_VALUE_LEN) {
          return false;
        }
        const hash = hashValue(trimmed);
        return pinnedValueHashes.has(hash) || valueHashes.has(hash);
      };
      const snapshotTrackedSecrets = (): void => {
        for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
          const el = trackedRefs[i]?.deref();
          if (!el) {
            trackedRefs.splice(i, 1);
            continue;
          }
          const val = readElementValueBounded(el);
          if (val) {
            recordSecretValue(el, val);
          }
        }
      };
      state = Object.freeze({
        secrets: new WeakSet<Element>(),
        seenNonEmpty: new WeakSet<Element>(),
        staticNames: new WeakMap<Element, string[]>(),
        observedDocs: new WeakSet<Document>(),
        recordSecretValue,
        matchesSecretValue,
        hasRecordedSecrets,
        trackSecretElement,
        snapshotTrackedSecrets,
      });
      try {
        Object.defineProperty(host, stateKey, {
          value: state,
          enumerable: false,
          configurable: false,
          writable: false,
        });
      } catch {
        // ignore if host is non-extensible
      }
    }
    const tag = element.tagName ? element.tagName.toLowerCase() : "";
    const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
    const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
    let textSecurity = "";
    if (view && typeof view.getComputedStyle === "function") {
      try {
        const computed = view.getComputedStyle(element);
        textSecurity = (
          computed.getPropertyValue("-webkit-text-security") ||
          (computed as unknown as Record<string, string>).webkitTextSecurity ||
          ""
        )
          .trim()
          .toLowerCase();
      } catch {
        textSecurity = "";
      }
    }
    if (!textSecurity) {
      const inlineStyle = (element.getAttribute("style") ?? "").toLowerCase();
      const match = /(?:^|;)\s*-webkit-text-security\s*:\s*([^;!]+)/.exec(inlineStyle);
      if (match?.[1]) {
        textSecurity = match[1].trim();
      }
    }
    let isSecret =
      force ||
      state.secrets.has(element) ||
      (tag === "input" && type === "password") ||
      (autocomplete !== "" && autocomplete.split(/\s+/).some((token) => tokens.includes(token))) ||
      (textSecurity !== "" && textSecurity !== "none");
    let rawVal = "";
    if (isSecret) {
      rawVal = readElementValueBounded(element);
    } else if (state.hasRecordedSecrets?.()) {
      rawVal = readElementValueBounded(element);
      if (rawVal && state.matchesSecretValue?.(rawVal)) {
        isSecret = true;
      }
    }
    if (!isSecret) {
      return false;
    }
    state.secrets.add(element);
    state.trackSecretElement?.(element);
    state.recordSecretValue?.(element, rawVal, pin);
    if (rawVal.trim() !== "") {
      state.seenNonEmpty.add(element);
    } else if (!state.seenNonEmpty.has(element)) {
      const normText = (raw: string | null | undefined): string =>
        typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().toLowerCase() : "";
      const existing = state.staticNames.get(element) ?? [];
      const push = (raw: string | null | undefined) => {
        const n = normText(raw);
        if (n && !existing.includes(n)) {
          existing.push(n);
        }
      };
      push(element.getAttribute("aria-label"));
      push(element.getAttribute("title"));
      const labels = (element as { labels?: ArrayLike<{ textContent?: string | null }> | null }).labels;
      if (labels && typeof labels.length === "number") {
        const parts: string[] = [];
        for (let i = 0; i < labels.length; i += 1) {
          const t = normText(labels[i]?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      const labelledBy = (element.getAttribute("aria-labelledby") ?? "").trim();
      const doc = element.ownerDocument;
      if (labelledBy && doc && typeof doc.getElementById === "function") {
        const parts: string[] = [];
        for (const id of labelledBy.split(/\s+/)) {
          const refEl = doc.getElementById(id);
          const t = normText(refEl?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      if (existing.length > 0) {
        state.staticNames.set(element, existing);
      }
    }
    return true;
  } catch {
    return false;
  }
}

type TrackerInstallablePage = {
  addInitScript?: (fn: (tokens: string[]) => void, arg: string[]) => Promise<unknown>;
  frames?: () => Array<{
    evaluate?: (fn: (tokens: string[]) => void, arg: string[]) => Promise<unknown>;
  }>;
};

export const STICKY_TRACKER_INSTALL_TIMEOUT_MS = 1500;
/**
 * Short eager-frame deadline for Sidekick CDP relay pages: a relay connect
 * finishes `frame.evaluate` in ~5 ms (protecting pages already loaded before
 * Arc connected). The relay has the page's contexts listed to later clients
 * too; should one still be missing, this times out once instead of hanging
 * `navigate` or stalling later calls.
 */
export const STICKY_TRACKER_RELAY_FRAME_TIMEOUT_MS = 300;

export type EnsureStickySecretFieldTrackerOptions = {
  /** Skip eager `frame.evaluate` on already-open frames (e.g. before `navigate`, which replaces the document). */
  skipExistingFrames?: boolean;
  /** Bound each `addInitScript` / `frame.evaluate` call so an unresponsive or reconnected session never hangs callers. */
  timeoutMs?: number;
  /**
   * When true (default for Sidekick CDP relay pages), mark a frame attempted
   * even if eager `frame.evaluate` times out so a stale reconnected session
   * pays the short deadline once instead of on every subsequent call.
   */
  markFrameDoneOnTimeout?: boolean;
};

const stickyTrackerInitScriptDone = new WeakSet<object>();
const stickyTrackerInitScriptInFlight = new WeakMap<object, Promise<void>>();
const stickyTrackerEvaluatedFrames = new WeakSet<object>();
const stickyTrackerCdpRelayPages = new WeakSet<object>();

async function runStickyTrackerStep(promise: Promise<unknown>, timeoutMs: number, label: string): Promise<boolean> {
  try {
    await withTimeout(() => promise, { timeoutMs, label });
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark a `Page` reached over a Sidekick CDP relay so eager `frame.evaluate`
 * still runs (protecting already-loaded pages on a fresh relay connect), but
 * uses `STICKY_TRACKER_RELAY_FRAME_TIMEOUT_MS` and marks timed-out frames
 * attempted once so a stale reconnected session neither hangs `navigate` nor
 * stalls subsequent calls.
 */
export function markPageCdpRelayStickyTracker(page: unknown): void {
  if (page && typeof page === "object") {
    stickyTrackerCdpRelayPages.add(page);
  }
}

export function isPageCdpRelayStickyTracker(page: unknown): boolean {
  return Boolean(page && typeof page === "object" && stickyTrackerCdpRelayPages.has(page));
}

/**
 * Idempotently installs the sticky secret-field tracker on a Playwright `Page`
 * so both future navigations/iframes (`addInitScript`) and already-loaded frames
 * receive it. Each step is bounded by a short timeout and never caches a hung
 * `frame.evaluate` promise across callers. No-op on minimal test page stubs.
 */
export async function ensureStickySecretFieldTrackerOnPage(
  page: unknown,
  opts?: EnsureStickySecretFieldTrackerOptions,
): Promise<void> {
  if (!page || typeof page !== "object") {
    return;
  }
  const candidate = page as TrackerInstallablePage;
  if (typeof candidate.addInitScript !== "function" || typeof candidate.frames !== "function") {
    return;
  }
  const isRelayPage = stickyTrackerCdpRelayPages.has(candidate);
  const initTimeoutMs = Math.max(1, opts?.timeoutMs ?? STICKY_TRACKER_INSTALL_TIMEOUT_MS);
  const frameTimeoutMs = Math.max(
    1,
    opts?.timeoutMs ?? (isRelayPage ? STICKY_TRACKER_RELAY_FRAME_TIMEOUT_MS : STICKY_TRACKER_INSTALL_TIMEOUT_MS),
  );
  const markFrameDoneOnTimeout = opts?.markFrameDoneOnTimeout ?? isRelayPage;
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials

  if (!stickyTrackerInitScriptDone.has(candidate)) {
    let initPromise = stickyTrackerInitScriptInFlight.get(candidate);
    if (!initPromise) {
      initPromise = runStickyTrackerStep(
        candidate.addInitScript(installStickySecretFieldTrackerInPage, tokens),
        initTimeoutMs,
        "sticky secret-field tracker addInitScript",
      ).then(() => {
        stickyTrackerInitScriptDone.add(candidate);
        stickyTrackerInitScriptInFlight.delete(candidate);
      });
      stickyTrackerInitScriptInFlight.set(candidate, initPromise);
    }
    await initPromise;
  }

  if (opts?.skipExistingFrames) {
    return;
  }

  const frames = candidate.frames();
  await Promise.all(
    frames.map(async (frame) => {
      if (!frame || typeof frame !== "object" || typeof frame.evaluate !== "function") {
        return;
      }
      if (stickyTrackerEvaluatedFrames.has(frame)) {
        return;
      }
      const ok = await runStickyTrackerStep(
        frame.evaluate(installStickySecretFieldTrackerInPage, tokens),
        frameTimeoutMs,
        "sticky secret-field tracker frame evaluate",
      );
      if (ok || markFrameDoneOnTimeout) {
        stickyTrackerEvaluatedFrames.add(frame);
      }
    }),
  );
}

/**
 * Asked inside the page, of the one element a ref resolves to. A standalone
 * function because Playwright sends it to the page as source text: it closes
 * over nothing, and the token list is passed in. `null` means there was no
 * element to ask, which the caller treats as a secret.
 */
export function secretFieldProbeInPage(element: Element | null, tokens: string[]): boolean | null {
  if (!element || typeof element.getAttribute !== "function") {
    return null;
  }
  const view = element.ownerDocument?.defaultView ?? null;
  const host = view ?? globalThis;
  const stateKey = Symbol.for("__arcSecretFieldsState__");
  const MAX_HASHED_VALUE_LEN = 512;
  type StickyState = {
    readonly secrets: WeakSet<Element>;
    readonly seenNonEmpty: WeakSet<Element>;
    readonly staticNames: WeakMap<Element, string[]>;
    readonly observedDocs: WeakSet<Document>;
    readonly recordSecretValue?: (el: Element, rawValue: string, pin?: boolean) => void;
    readonly matchesSecretValue?: (rawValue: string) => boolean;
    readonly hasRecordedSecrets?: () => boolean;
    readonly trackSecretElement?: (el: Element) => void;
    readonly snapshotTrackedSecrets?: () => void;
  };
  const readElementValueBounded = (el: Element): string => {
    if ("value" in el) {
      const tl = (el as { textLength?: unknown }).textLength;
      if (typeof tl === "number" && tl > MAX_HASHED_VALUE_LEN) {
        return "";
      }
      const v = (el as { value?: unknown }).value;
      if (typeof v === "string") {
        return v.length <= MAX_HASHED_VALUE_LEN ? v : "";
      }
    }
    if ((el as { isContentEditable?: boolean }).isContentEditable) {
      const first = el.firstChild;
      const firstLen = first && first.nodeType === 3 ? (first as unknown as { length?: unknown }).length : undefined;
      if (typeof firstLen === "number" && firstLen > MAX_HASHED_VALUE_LEN) {
        return "";
      }
      const txt = el.textContent ?? "";
      return txt.length <= MAX_HASHED_VALUE_LEN ? txt : "";
    }
    return "";
  };
  let state = (host as Record<symbol, StickyState | undefined>)[stateKey];
  if (!state) {
    const salt = [0, 0, 0, 0];
    try {
      const cryptoObj = (host as unknown as { crypto?: { getRandomValues?: (arr: Uint32Array) => unknown } }).crypto;
      if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
        const buf = new Uint32Array(4);
        cryptoObj.getRandomValues(buf);
        salt[0] = buf[0] >>> 0;
        salt[1] = buf[1] >>> 0;
        salt[2] = buf[2] >>> 0;
        salt[3] = buf[3] >>> 0;
      } else {
        for (let i = 0; i < 4; i += 1) {
          salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
        }
      }
    } catch {
      for (let i = 0; i < 4; i += 1) {
        salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
      }
    }
    const MAX_SECRET_VALUE_HASHES = 64;
    const MAX_PINNED_VALUE_HASHES = 256;
    const MIN_SECRET_VALUE_LEN = 4;
    const MAX_TRACKED_REFS = 64;
    const pinnedValueHashes = new Set<string>();
    const valueHashes = new Set<string>();
    const valueRefCounts = new Map<string, number>();
    const lastHashByEl = new WeakMap<Element, string>();
    const trackedRefs: Array<WeakRef<Element>> = [];
    const trackedSet = new WeakSet<Element>();
    const hashValue = (trimmed: string): string => {
      let h0 = (0x811c9dc5 ^ salt[0]) >>> 0;
      let h1 = (0x9e3779b1 ^ salt[1]) >>> 0;
      let h2 = (0x85ebca77 ^ salt[2]) >>> 0;
      let h3 = (0xc2b2ae3d ^ salt[3]) >>> 0;
      const len = trimmed.length;
      for (let i = 0; i < len; i += 1) {
        const c = trimmed.charCodeAt(i);
        h0 = Math.imul(h0 ^ c, 0x01000193) >>> 0;
        h1 = Math.imul(h1 ^ (c + i), 0x85ebca6b) >>> 0;
        h2 = Math.imul(h2 ^ ((c << 7) ^ (i + 1)), 0xc2b2ae35) >>> 0;
        h3 = Math.imul(h3 ^ (c * 31 + len), 0x27d4eb2d) >>> 0;
      }
      h0 = Math.imul(h0 ^ len, 0x85ebca6b) >>> 0;
      h1 = Math.imul(h1 ^ (h0 >>> 13), 0xc2b2ae35) >>> 0;
      h2 = Math.imul(h2 ^ (h1 >>> 16), 0x27d4eb2d) >>> 0;
      h3 = Math.imul(h3 ^ (h2 >>> 15), 0x01000193) >>> 0;
      return `${len}:${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}`;
    };
    const trackSecretElement = (el: Element): void => {
      if (typeof WeakRef !== "function" || trackedSet.has(el)) {
        return;
      }
      trackedSet.add(el);
      for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
        if (!trackedRefs[i]?.deref()) {
          trackedRefs.splice(i, 1);
        }
      }
      if (trackedRefs.length >= MAX_TRACKED_REFS) {
        trackedRefs.shift();
      }
      trackedRefs.push(new WeakRef(el));
    };
    const recordSecretValue = (el: Element, rawValue: string, pinHash?: boolean): void => {
      if (typeof rawValue !== "string" || rawValue.length > MAX_HASHED_VALUE_LEN) {
        return;
      }
      const trimmed = rawValue.trim();
      if (trimmed.length < MIN_SECRET_VALUE_LEN) {
        return;
      }
      const hash = hashValue(trimmed);
      if (pinHash === true) {
        pinnedValueHashes.add(hash);
        while (pinnedValueHashes.size > MAX_PINNED_VALUE_HASHES) {
          const oldest = pinnedValueHashes.values().next().value;
          if (oldest === undefined) {
            break;
          }
          pinnedValueHashes.delete(oldest);
        }
        return;
      }
      const prev = lastHashByEl.get(el);
      if (prev === hash) {
        if (valueHashes.has(hash)) {
          valueHashes.delete(hash);
          valueHashes.add(hash);
        }
        return;
      }
      if (prev) {
        const nextCount = (valueRefCounts.get(prev) ?? 1) - 1;
        if (nextCount <= 0) {
          valueRefCounts.delete(prev);
          valueHashes.delete(prev);
        } else {
          valueRefCounts.set(prev, nextCount);
        }
      }
      lastHashByEl.set(el, hash);
      valueRefCounts.set(hash, (valueRefCounts.get(hash) ?? 0) + 1);
      if (valueHashes.has(hash)) {
        valueHashes.delete(hash);
      }
      valueHashes.add(hash);
      while (valueHashes.size > MAX_SECRET_VALUE_HASHES) {
        const oldest = valueHashes.values().next().value;
        if (oldest === undefined) {
          break;
        }
        valueHashes.delete(oldest);
        valueRefCounts.delete(oldest);
      }
    };
    const hasRecordedSecrets = (): boolean => pinnedValueHashes.size > 0 || valueHashes.size > 0;
    const matchesSecretValue = (rawValue: string): boolean => {
      if (
        typeof rawValue !== "string" ||
        (pinnedValueHashes.size === 0 && valueHashes.size === 0) ||
        rawValue.length > MAX_HASHED_VALUE_LEN
      ) {
        return false;
      }
      const trimmed = rawValue.trim();
      if (trimmed.length < MIN_SECRET_VALUE_LEN) {
        return false;
      }
      const hash = hashValue(trimmed);
      return pinnedValueHashes.has(hash) || valueHashes.has(hash);
    };
    const snapshotTrackedSecrets = (): void => {
      for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
        const el = trackedRefs[i]?.deref();
        if (!el) {
          trackedRefs.splice(i, 1);
          continue;
        }
        const val = readElementValueBounded(el);
        if (val) {
          recordSecretValue(el, val);
        }
      }
    };
    state = Object.freeze({
      secrets: new WeakSet<Element>(),
      seenNonEmpty: new WeakSet<Element>(),
      staticNames: new WeakMap<Element, string[]>(),
      observedDocs: new WeakSet<Document>(),
      recordSecretValue,
      matchesSecretValue,
      hasRecordedSecrets,
      trackSecretElement,
      snapshotTrackedSecrets,
    });
    try {
      Object.defineProperty(host, stateKey, {
        value: state,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    } catch {
      // ignore if host is non-extensible
    }
  }
  const tag = element.tagName ? element.tagName.toLowerCase() : "";
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
  let textSecurity = "";
  if (view && typeof view.getComputedStyle === "function") {
    try {
      const computed = view.getComputedStyle(element);
      textSecurity = (
        computed.getPropertyValue("-webkit-text-security") ||
        (computed as unknown as Record<string, string>).webkitTextSecurity ||
        ""
      )
        .trim()
        .toLowerCase();
    } catch {
      textSecurity = "";
    }
  }
  if (!textSecurity) {
    const inlineStyle = (element.getAttribute("style") ?? "").toLowerCase();
    const match = /(?:^|;)\s*-webkit-text-security\s*:\s*([^;!]+)/.exec(inlineStyle);
    if (match?.[1]) {
      textSecurity = match[1].trim();
    }
  }
  let isSecret =
    state.secrets.has(element) ||
    (tag === "input" && type === "password") ||
    (autocomplete !== "" && autocomplete.split(/\s+/).some((token) => tokens.includes(token))) ||
    (textSecurity !== "" && textSecurity !== "none");
  let rawVal = "";
  if (isSecret) {
    rawVal = readElementValueBounded(element);
  } else if (state.hasRecordedSecrets?.()) {
    rawVal = readElementValueBounded(element);
    if (rawVal && state.matchesSecretValue?.(rawVal)) {
      isSecret = true;
    }
  }
  if (isSecret) {
    state.secrets.add(element);
    state.trackSecretElement?.(element);
    state.recordSecretValue?.(element, rawVal);
  }
  return isSecret;
}

/**
 * Rich in-page probe for one element. Standalone (closes over nothing) so Playwright
 * and CDP can serialize it directly into the page. Checks whether the element is a secret
 * field (by `type="password"`, secret `autocomplete`, computed `-webkit-text-security`, or
 * sticky in-page memory of fields once seen as secret) and whether its rendered accessible
 * name, description, or placeholder carries text derived from its live value. NEVER returns
 * or logs the element's value.
 */
export function inspectSecretFieldInPage(element: Element | null, input: SecretFieldInPageInput): SecretFieldVerdict {
  if (!element || typeof element.getAttribute !== "function") {
    return { secret: null };
  }
  const view = element.ownerDocument?.defaultView ?? null;
  const host = view ?? globalThis;
  const stateKey = Symbol.for("__arcSecretFieldsState__");
  const MAX_HASHED_VALUE_LEN = 512;
  type StickyState = {
    readonly secrets: WeakSet<Element>;
    readonly seenNonEmpty: WeakSet<Element>;
    readonly staticNames: WeakMap<Element, string[]>;
    readonly observedDocs: WeakSet<Document>;
    readonly recordSecretValue?: (el: Element, rawValue: string, pin?: boolean) => void;
    readonly matchesSecretValue?: (rawValue: string) => boolean;
    readonly hasRecordedSecrets?: () => boolean;
    readonly trackSecretElement?: (el: Element) => void;
    readonly snapshotTrackedSecrets?: () => void;
  };
  const readElementValue = (el: Element): string => {
    if ("value" in el && typeof (el as { value?: unknown }).value === "string") {
      return (el as { value: string }).value;
    }
    if ((el as { isContentEditable?: boolean }).isContentEditable) {
      return el.textContent ?? "";
    }
    return "";
  };
  const readElementValueBounded = (el: Element): string => {
    if ("value" in el) {
      const tl = (el as { textLength?: unknown }).textLength;
      if (typeof tl === "number" && tl > MAX_HASHED_VALUE_LEN) {
        return "";
      }
      const v = (el as { value?: unknown }).value;
      if (typeof v === "string") {
        return v.length <= MAX_HASHED_VALUE_LEN ? v : "";
      }
    }
    if ((el as { isContentEditable?: boolean }).isContentEditable) {
      const first = el.firstChild;
      const firstLen = first && first.nodeType === 3 ? (first as unknown as { length?: unknown }).length : undefined;
      if (typeof firstLen === "number" && firstLen > MAX_HASHED_VALUE_LEN) {
        return "";
      }
      const txt = el.textContent ?? "";
      return txt.length <= MAX_HASHED_VALUE_LEN ? txt : "";
    }
    return "";
  };
  let state = (host as Record<symbol, StickyState | undefined>)[stateKey];
  if (!state) {
    const salt = [0, 0, 0, 0];
    try {
      const cryptoObj = (host as unknown as { crypto?: { getRandomValues?: (arr: Uint32Array) => unknown } }).crypto;
      if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
        const buf = new Uint32Array(4);
        cryptoObj.getRandomValues(buf);
        salt[0] = buf[0] >>> 0;
        salt[1] = buf[1] >>> 0;
        salt[2] = buf[2] >>> 0;
        salt[3] = buf[3] >>> 0;
      } else {
        for (let i = 0; i < 4; i += 1) {
          salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
        }
      }
    } catch {
      for (let i = 0; i < 4; i += 1) {
        salt[i] = Math.floor(Math.random() * 0x100000000) >>> 0;
      }
    }
    const MAX_SECRET_VALUE_HASHES = 64;
    const MAX_PINNED_VALUE_HASHES = 256;
    const MIN_SECRET_VALUE_LEN = 4;
    const MAX_TRACKED_REFS = 64;
    const pinnedValueHashes = new Set<string>();
    const valueHashes = new Set<string>();
    const valueRefCounts = new Map<string, number>();
    const lastHashByEl = new WeakMap<Element, string>();
    const trackedRefs: Array<WeakRef<Element>> = [];
    const trackedSet = new WeakSet<Element>();
    const hashValue = (trimmed: string): string => {
      let h0 = (0x811c9dc5 ^ salt[0]) >>> 0;
      let h1 = (0x9e3779b1 ^ salt[1]) >>> 0;
      let h2 = (0x85ebca77 ^ salt[2]) >>> 0;
      let h3 = (0xc2b2ae3d ^ salt[3]) >>> 0;
      const len = trimmed.length;
      for (let i = 0; i < len; i += 1) {
        const c = trimmed.charCodeAt(i);
        h0 = Math.imul(h0 ^ c, 0x01000193) >>> 0;
        h1 = Math.imul(h1 ^ (c + i), 0x85ebca6b) >>> 0;
        h2 = Math.imul(h2 ^ ((c << 7) ^ (i + 1)), 0xc2b2ae35) >>> 0;
        h3 = Math.imul(h3 ^ (c * 31 + len), 0x27d4eb2d) >>> 0;
      }
      h0 = Math.imul(h0 ^ len, 0x85ebca6b) >>> 0;
      h1 = Math.imul(h1 ^ (h0 >>> 13), 0xc2b2ae35) >>> 0;
      h2 = Math.imul(h2 ^ (h1 >>> 16), 0x27d4eb2d) >>> 0;
      h3 = Math.imul(h3 ^ (h2 >>> 15), 0x01000193) >>> 0;
      return `${len}:${h0.toString(16)}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}`;
    };
    const trackSecretElement = (el: Element): void => {
      if (typeof WeakRef !== "function" || trackedSet.has(el)) {
        return;
      }
      trackedSet.add(el);
      for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
        if (!trackedRefs[i]?.deref()) {
          trackedRefs.splice(i, 1);
        }
      }
      if (trackedRefs.length >= MAX_TRACKED_REFS) {
        trackedRefs.shift();
      }
      trackedRefs.push(new WeakRef(el));
    };
    const recordSecretValue = (el: Element, rawValue: string, pinHash?: boolean): void => {
      if (typeof rawValue !== "string" || rawValue.length > MAX_HASHED_VALUE_LEN) {
        return;
      }
      const trimmed = rawValue.trim();
      if (trimmed.length < MIN_SECRET_VALUE_LEN) {
        return;
      }
      const hash = hashValue(trimmed);
      if (pinHash === true) {
        pinnedValueHashes.add(hash);
        while (pinnedValueHashes.size > MAX_PINNED_VALUE_HASHES) {
          const oldest = pinnedValueHashes.values().next().value;
          if (oldest === undefined) {
            break;
          }
          pinnedValueHashes.delete(oldest);
        }
        return;
      }
      const prev = lastHashByEl.get(el);
      if (prev === hash) {
        if (valueHashes.has(hash)) {
          valueHashes.delete(hash);
          valueHashes.add(hash);
        }
        return;
      }
      if (prev) {
        const nextCount = (valueRefCounts.get(prev) ?? 1) - 1;
        if (nextCount <= 0) {
          valueRefCounts.delete(prev);
          valueHashes.delete(prev);
        } else {
          valueRefCounts.set(prev, nextCount);
        }
      }
      lastHashByEl.set(el, hash);
      valueRefCounts.set(hash, (valueRefCounts.get(hash) ?? 0) + 1);
      if (valueHashes.has(hash)) {
        valueHashes.delete(hash);
      }
      valueHashes.add(hash);
      while (valueHashes.size > MAX_SECRET_VALUE_HASHES) {
        const oldest = valueHashes.values().next().value;
        if (oldest === undefined) {
          break;
        }
        valueHashes.delete(oldest);
        valueRefCounts.delete(oldest);
      }
    };
    const hasRecordedSecrets = (): boolean => pinnedValueHashes.size > 0 || valueHashes.size > 0;
    const matchesSecretValue = (rawValue: string): boolean => {
      if (
        typeof rawValue !== "string" ||
        (pinnedValueHashes.size === 0 && valueHashes.size === 0) ||
        rawValue.length > MAX_HASHED_VALUE_LEN
      ) {
        return false;
      }
      const trimmed = rawValue.trim();
      if (trimmed.length < MIN_SECRET_VALUE_LEN) {
        return false;
      }
      const hash = hashValue(trimmed);
      return pinnedValueHashes.has(hash) || valueHashes.has(hash);
    };
    const snapshotTrackedSecrets = (): void => {
      for (let i = trackedRefs.length - 1; i >= 0; i -= 1) {
        const el = trackedRefs[i]?.deref();
        if (!el) {
          trackedRefs.splice(i, 1);
          continue;
        }
        const val = readElementValueBounded(el);
        if (val) {
          recordSecretValue(el, val);
        }
      }
    };
    state = Object.freeze({
      secrets: new WeakSet<Element>(),
      seenNonEmpty: new WeakSet<Element>(),
      staticNames: new WeakMap<Element, string[]>(),
      observedDocs: new WeakSet<Document>(),
      recordSecretValue,
      matchesSecretValue,
      hasRecordedSecrets,
      trackSecretElement,
      snapshotTrackedSecrets,
    });
    try {
      Object.defineProperty(host, stateKey, {
        value: state,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    } catch {
      // ignore if host is non-extensible
    }
  }
  const doc = element.ownerDocument;
  if (doc && !state.observedDocs.has(doc)) {
    state.observedDocs.add(doc);
    try {
      const obsTokens = input.tokens;
      const obsHasToken = (attr: string | null | undefined): boolean => {
        const ac = (attr ?? "").trim().toLowerCase();
        return ac !== "" && ac.split(/\s+/).some((token) => obsTokens.includes(token));
      };
      const obsIsStyled = (el: Element): boolean => {
        let ts = "";
        if (view && typeof view.getComputedStyle === "function") {
          try {
            const c = view.getComputedStyle(el);
            ts = (
              c.getPropertyValue("-webkit-text-security") ||
              (c as unknown as Record<string, string>).webkitTextSecurity ||
              ""
            )
              .trim()
              .toLowerCase();
          } catch {
            ts = "";
          }
        }
        if (!ts) {
          const inline = (el.getAttribute("style") ?? "").toLowerCase();
          const m = /(?:^|;)\s*-webkit-text-security\s*:\s*([^;!]+)/.exec(inline);
          if (m?.[1]) {
            ts = m[1].trim();
          }
        }
        return ts !== "" && ts !== "none";
      };
      const obsRemember = (target: Element): void => {
        if (typeof target.getAttribute !== "function") {
          return;
        }
        if (state.secrets.has(target)) {
          state.trackSecretElement?.(target);
          state.recordSecretValue?.(target, readElementValueBounded(target));
          return;
        }
        const tTag = target.tagName ? target.tagName.toLowerCase() : "";
        const tType = (target.getAttribute("type") ?? "").trim().toLowerCase();
        let isObsSecret =
          (tTag === "input" && tType === "password") ||
          obsHasToken(target.getAttribute("autocomplete")) ||
          obsIsStyled(target);
        let tVal = "";
        if (isObsSecret) {
          tVal = readElementValueBounded(target);
        } else if (state.hasRecordedSecrets?.()) {
          tVal = readElementValueBounded(target);
          if (tVal && state.matchesSecretValue?.(tVal)) {
            isObsSecret = true;
          }
        }
        if (isObsSecret) {
          state.secrets.add(target);
          state.trackSecretElement?.(target);
          state.recordSecretValue?.(target, tVal);
        }
      };
      if (typeof doc.addEventListener === "function") {
        const onObsEvent = (event: Event) => {
          try {
            const path = typeof event.composedPath === "function" ? event.composedPath() : [];
            const target = (path[0] ?? event.target) as Element | null;
            if (target && target.nodeType === 1) {
              obsRemember(target);
            }
          } catch {
            // never let exceptions escape to the page
          }
        };
        doc.addEventListener("input", onObsEvent, { capture: true, passive: true });
        doc.addEventListener("change", onObsEvent, { capture: true, passive: true });
        doc.addEventListener("focusin", onObsEvent, { capture: true, passive: true });
        doc.addEventListener("focusout", onObsEvent, { capture: true, passive: true });
        doc.addEventListener(
          "click",
          () => {
            try {
              state.snapshotTrackedSecrets?.();
              if (typeof doc.querySelectorAll === "function") {
                const pws = doc.querySelectorAll('input[type="password"]');
                const cap = Math.min(pws.length, 50);
                for (let i = 0; i < cap; i += 1) {
                  obsRemember(pws[i]);
                }
              }
            } catch {
              // never let exceptions escape to the page
            }
          },
          { capture: true, passive: true },
        );
      }
      if (typeof MutationObserver === "function") {
        const observer = new MutationObserver((records) => {
          try {
            for (let i = 0; i < records.length; i += 1) {
              const record = records[i];
              const target = record.target;
              if (!target || target.nodeType !== 1) {
                continue;
              }
              const el = target as Element;
              const tTag = el.tagName ? el.tagName.toLowerCase() : "";
              if (record.attributeName === "type") {
                if (tTag !== "input") {
                  continue;
                }
                const oldType = (record.oldValue ?? "").trim().toLowerCase();
                const curType = (el.getAttribute("type") ?? "").trim().toLowerCase();
                if (oldType === "password" || curType === "password") {
                  state.secrets.add(el);
                  state.trackSecretElement?.(el);
                  state.recordSecretValue?.(el, readElementValueBounded(el));
                }
              } else if (record.attributeName === "autocomplete") {
                if (obsHasToken(record.oldValue) || obsHasToken(el.getAttribute("autocomplete"))) {
                  state.secrets.add(el);
                  state.trackSecretElement?.(el);
                  state.recordSecretValue?.(el, readElementValueBounded(el));
                }
              }
            }
          } catch {
            // never let exceptions escape to the page
          }
        });
        observer.observe(doc, {
          subtree: true,
          attributes: true,
          attributeFilter: ["type", "autocomplete"],
          attributeOldValue: true,
        });
      }
    } catch {
      // ignore if document cannot be observed
    }
  }
  const tag = element.tagName ? element.tagName.toLowerCase() : "";
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
  let textSecurity = "";
  if (view && typeof view.getComputedStyle === "function") {
    try {
      const computed = view.getComputedStyle(element);
      textSecurity = (
        computed.getPropertyValue("-webkit-text-security") ||
        (computed as unknown as Record<string, string>).webkitTextSecurity ||
        ""
      )
        .trim()
        .toLowerCase();
    } catch {
      textSecurity = "";
    }
  }
  if (!textSecurity) {
    const inlineStyle = (element.getAttribute("style") ?? "").toLowerCase();
    const match = /(?:^|;)\s*-webkit-text-security\s*:\s*([^;!]+)/.exec(inlineStyle);
    if (match?.[1]) {
      textSecurity = match[1].trim();
    }
  }
  let isSecret =
    state.secrets.has(element) ||
    (tag === "input" && type === "password") ||
    (autocomplete !== "" && autocomplete.split(/\s+/).some((token) => input.tokens.includes(token))) ||
    (textSecurity !== "" && textSecurity !== "none");
  if (!isSecret && state.hasRecordedSecrets?.()) {
    const bounded = readElementValueBounded(element);
    if (bounded && state.matchesSecretValue?.(bounded)) {
      isSecret = true;
    }
  }
  if (!isSecret) {
    return { secret: false };
  }
  const rawValue = readElementValue(element);
  state.secrets.add(element);
  state.trackSecretElement?.(element);
  state.recordSecretValue?.(element, rawValue);

  const normText = (raw: string | null | undefined): string =>
    typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().toLowerCase() : "";
  const val = normText(rawValue);
  if (!val) {
    if (!state.seenNonEmpty.has(element)) {
      const existing = state.staticNames.get(element) ?? [];
      const push = (raw: string | null | undefined) => {
        const n = normText(raw);
        if (n && !existing.includes(n)) {
          existing.push(n);
        }
      };
      push(input.name);
      push(element.getAttribute("aria-label"));
      push(element.getAttribute("title"));
      const labels = (element as { labels?: ArrayLike<{ textContent?: string | null }> | null }).labels;
      if (labels && typeof labels.length === "number") {
        const parts: string[] = [];
        for (let i = 0; i < labels.length; i += 1) {
          const t = normText(labels[i]?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      const labelledBy = (element.getAttribute("aria-labelledby") ?? "").trim();
      if (labelledBy && doc && typeof doc.getElementById === "function") {
        const parts: string[] = [];
        for (const id of labelledBy.split(/\s+/)) {
          const refEl = doc.getElementById(id);
          const t = normText(refEl?.textContent);
          if (t) {
            parts.push(t);
          }
        }
        push(parts.join(" "));
      }
      if (existing.length > 0) {
        state.staticNames.set(element, existing);
      }
    }
    return { secret: true };
  }
  state.seenNonEmpty.add(element);

  const compactVal = val.replace(/[\s-]+/g, "");
  const leaksValue = (candidate: string | null | undefined): boolean => {
    if (!candidate) {
      return false;
    }
    const text = normText(candidate);
    if (!text) {
      return false;
    }
    if (text === val) {
      return true;
    }
    if (val.length >= 4 && text.includes(val)) {
      return true;
    }
    if (val.length >= 6) {
      if (text.includes(val.slice(0, 6)) || text.includes(val.slice(-6))) {
        return true;
      }
      for (let i = 3; i <= val.length - 6; i += 3) {
        if (text.includes(val.slice(i, i + 6))) {
          return true;
        }
      }
      const compactText = text.replace(/[\s-]+/g, "");
      if (compactVal.length >= 6 && compactText.includes(compactVal.slice(0, 6))) {
        return true;
      }
    }
    return false;
  };
  const isSafeStaticName = (candidate: string | null | undefined): boolean => {
    const n = normText(candidate);
    if (!n) {
      return true;
    }
    const recorded = state.staticNames.get(element);
    return Boolean(recorded && recorded.includes(n));
  };
  const nameCandidates = [input.name, element.getAttribute("aria-label"), element.getAttribute("title")];
  const anyNameLeaks = nameCandidates.some((c) => leaksValue(c));
  const allLeakingNamesAreStatic = anyNameLeaks && nameCandidates.every((c) => !leaksValue(c) || isSafeStaticName(c));
  const maskName = anyNameLeaks && !allLeakingNamesAreStatic;
  const preserveStaticName = anyNameLeaks && allLeakingNamesAreStatic;
  const maskDescription = leaksValue(input.description) || leaksValue(element.getAttribute("aria-description"));
  const maskPlaceholder = leaksValue(input.placeholder) || leaksValue(element.getAttribute("placeholder"));
  return {
    secret: true,
    ...(maskName ? { maskName: true } : preserveStaticName ? { maskName: false } : {}),
    ...(maskDescription ? { maskDescription: true } : {}),
    ...(maskPlaceholder ? { maskPlaceholder: true } : {}),
  };
}

/**
 * Asks which snapshot refs are secret fields. `null` answers where the browser
 * masks its own snapshot (the Sidekick extension prints `[masked]` itself).
 * `targetId` is the tab the snapshot was taken of. `texts`, when supplied, lets
 * the page check whether a secret field's rendered name, description or placeholder
 * carries text derived from its live value.
 */
export type SecretFieldProbe = (
  refs: string[],
  targetId?: string,
  texts?: Record<string, SecretFieldTextContext>,
) => Promise<Record<string, SecretFieldProbeAnswer> | null>;

function normalizeVerdict(answer: SecretFieldProbeAnswer | undefined): SecretFieldVerdict {
  if (answer === undefined || answer === null) {
    return { secret: null };
  }
  if (typeof answer === "boolean") {
    return { secret: answer };
  }
  return answer;
}

/**
 * The snapshot with the value (inline or YAML block children) and any value-derived
 * accessible name, description, or placeholder of every secret field (password,
 * one-time code, card) replaced by `[masked]`. Static labels ("API key", "Passwort")
 * remain readable. Fails closed on `null`, probe errors, and refs past the cap.
 * Text shaped like a known key is masked wherever it stands (`key-shapes.ts`),
 * in a browser that masks its own fields too; `masked` counts the fields.
 */
export async function maskSecretValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  const mcp = maskChromeMcpValues(snapshot);
  const result = await maskPlaywrightValues(mcp.snapshot, probe, targetId);
  return { snapshot: maskKeyShapes(result.snapshot), masked: result.masked + mcp.masked };
}

const MCP_VALUE_LINE = new RegExp(
  `^(\\s*- (?:${[...VALUE_ROLES].join("|")})\\b)(.*?)( value="((?:[^"\\\\]|\\\\.)*)")((?: description="((?:[^"\\\\]|\\\\.)*)")?)$`,
);

function maskChromeMcpValues(snapshot: string): { snapshot: string; masked: number } {
  let masked = 0;
  const lines = snapshot.split("\n").map((line) => {
    const match = MCP_VALUE_LINE.exec(line);
    if (!match || match[4] === "" || match[4] === MASKED_VALUE) {
      return line;
    }
    const rawValue = unquoteYamlValue(`"${match[4]}"`);
    let head = `${match[1]}${match[2]}`;
    const nameMatch = /^(\s*- [A-Za-z]+ )"((?:[^"\\]|\\.)*)"([\s\S]*)$/.exec(head);
    if (nameMatch) {
      const nameText = unquoteYamlValue(`"${nameMatch[2]}"`);
      if (containsValueDerivedText(nameText, rawValue)) {
        head = `${nameMatch[1]}"${MASKED_VALUE}"${nameMatch[3]}`;
      }
    }
    let descPart = match[5] ?? "";
    if (match[6] !== undefined) {
      const descText = unquoteYamlValue(`"${match[6]}"`);
      if (containsValueDerivedText(descText, rawValue)) {
        descPart = ` description="${MASKED_VALUE}"`;
      }
    }
    masked += 1;
    return `${head} value="${MASKED_VALUE}"${descPart}`;
  });
  return masked > 0 ? { snapshot: lines.join("\n"), masked } : { snapshot, masked: 0 };
}

const TYPING_BLOCK_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);

function hasUnmaskedValue(block: SnapshotFieldBlock): boolean {
  if (!block.isBlock) {
    return block.value !== null && block.value.trim() !== "" && block.value !== MASKED_VALUE;
  }
  const hasTextChild = block.children.some(
    (child) => child.kind === "text" && child.text.trim() !== "" && child.text !== MASKED_VALUE,
  );
  if (hasTextChild) {
    return true;
  }
  if (TYPING_BLOCK_ROLES.has(block.role)) {
    return block.children.some((child) => child.kind === "other" && child.text.trim() !== "");
  }
  return false;
}

function placeholderOf(block: SnapshotFieldBlock): string | undefined {
  const found = block.children.find((child) => child.kind === "prop" && child.propName === "placeholder");
  return found && found.text !== "" && found.text !== MASKED_VALUE ? found.text : undefined;
}

function descriptionOf(block: SnapshotFieldBlock): string | undefined {
  const found = block.children.find((child) => child.kind === "prop" && child.propName === "description");
  return found && found.text !== "" && found.text !== MASKED_VALUE ? found.text : undefined;
}

function rawBlockValue(block: SnapshotFieldBlock): string | undefined {
  if (!block.isBlock) {
    if (block.value === null || block.value.trim() === "" || block.value === MASKED_VALUE) {
      return undefined;
    }
    return unquoteYamlValue(block.value);
  }
  const textVal = blockTextValue(block);
  if (textVal && textVal !== MASKED_VALUE) {
    return textVal;
  }
  return undefined;
}

async function maskPlaywrightValues(
  snapshot: string,
  probe: SecretFieldProbe,
  targetId?: string,
): Promise<{ snapshot: string; masked: number }> {
  const blocks = findSnapshotFieldBlocks(snapshot);
  const candidates = blocks.filter(
    (block) =>
      hasUnmaskedValue(block) ||
      (block.name !== null && block.name.trim() !== "" && block.name !== MASKED_VALUE) ||
      placeholderOf(block) !== undefined ||
      descriptionOf(block) !== undefined,
  );
  if (candidates.length === 0) {
    return { snapshot, masked: 0 };
  }
  // Prioritize value-carrying fields ahead of bare named fields so the cap always covers filled inputs first.
  const ordered = [
    ...candidates.filter((block) => hasUnmaskedValue(block)),
    ...candidates.filter((block) => !hasUnmaskedValue(block)),
  ];
  const refs = [...new Set(ordered.map((block) => block.ref))];
  const asked = refs.slice(0, SECRET_FIELDS_MAX_REFS);
  const beyondCap = new Set(refs.slice(SECRET_FIELDS_MAX_REFS));
  const texts: Record<string, SecretFieldTextContext> = {};
  for (const block of ordered) {
    if (!asked.includes(block.ref) || texts[block.ref]) {
      continue;
    }
    const name = block.name && block.name !== MASKED_VALUE ? block.name : undefined;
    const placeholder = placeholderOf(block);
    const description = descriptionOf(block);
    if (name || placeholder || description) {
      texts[block.ref] = {
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
        ...(placeholder ? { placeholder } : {}),
      };
    }
  }

  let verdicts: Map<string, SecretFieldVerdict>;
  try {
    const answers = await probe(asked, targetId, Object.keys(texts).length > 0 ? texts : undefined);
    if (answers === null) {
      return { snapshot, masked: 0 };
    }
    verdicts = new Map<string, SecretFieldVerdict>();
    for (const ref of asked) {
      verdicts.set(ref, normalizeVerdict(answers[ref]));
    }
    for (const ref of beyondCap) {
      verdicts.set(ref, { secret: null });
    }
  } catch {
    verdicts = new Map(refs.map((ref) => [ref, { secret: null }]));
  }

  const lines = snapshot.split("\n");
  let masked = 0;

  for (const block of candidates) {
    const verdict = verdicts.get(block.ref) ?? { secret: null };
    if (verdict.secret === false) {
      continue;
    }
    const rawVal = rawBlockValue(block);
    let fieldMasked = false;
    let key = block.key;

    const shouldMaskName =
      block.name !== null &&
      block.name !== MASKED_VALUE &&
      (verdict.maskName === true ||
        (verdict.maskName !== false && rawVal !== undefined && containsValueDerivedText(block.name, rawVal)));
    if (shouldMaskName) {
      key = rewriteKeyName(key, MASKED_VALUE);
      fieldMasked = true;
    }

    if (!block.isBlock) {
      if (hasUnmaskedValue(block)) {
        lines[block.index] = `${block.indent}- ${key}: ${MASKED_VALUE}`;
        fieldMasked = true;
      } else if (shouldMaskName) {
        lines[block.index] = `${block.indent}- ${key}`;
      }
    } else {
      if (shouldMaskName) {
        lines[block.index] = `${block.indent}- ${key}:`;
      }
      for (const child of block.children) {
        if (child.kind === "text") {
          if (child.text.trim() !== "" && child.text !== MASKED_VALUE) {
            lines[child.index] = `${child.indent}- text: ${MASKED_VALUE}`;
            fieldMasked = true;
          }
          continue;
        }
        if (child.kind === "prop") {
          const isPlaceholder = child.propName === "placeholder";
          const isDescription = child.propName === "description";
          const maskProp =
            child.text !== "" &&
            child.text !== MASKED_VALUE &&
            ((isPlaceholder && verdict.maskPlaceholder === true) ||
              (isDescription && verdict.maskDescription === true) ||
              (rawVal !== undefined && containsValueDerivedText(child.text, rawVal)));
          if (maskProp && child.propName) {
            lines[child.index] = `${child.indent}- /${child.propName}: ${MASKED_VALUE}`;
            fieldMasked = true;
          }
          continue;
        }
        if (TYPING_BLOCK_ROLES.has(block.role) && child.text.trim() !== "") {
          lines[child.index] = `${child.indent}- text: ${MASKED_VALUE}`;
          fieldMasked = true;
        } else if (child.text.includes("[selected]") && verdict.secret === true) {
          lines[child.index] = `${child.indent}- option "${MASKED_VALUE}" [selected]`;
          fieldMasked = true;
        }
      }
    }

    if (fieldMasked) {
      masked += 1;
    }
  }

  return masked > 0 ? { snapshot: lines.join("\n"), masked } : { snapshot, masked: 0 };
}
