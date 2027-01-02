/**
 * Which fields hold a secret, decided from the element and not from its label:
 * the labels below are in German and Japanese, and a word match on "Password"
 * would miss every one of them. The probe is the extension's own function
 * (sidekick browser/chromium/src/agent/masking.ts), run here over stand-in
 * elements.
 */
import { describe, expect, it } from "vitest";
import {
  containsValueDerivedText,
  ensureStickySecretFieldTrackerOnPage,
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  inspectSecretFieldInPage,
  installStickySecretFieldTrackerInPage,
  markPageCdpRelayStickyTracker,
  markSecretFieldIfApplicableInPage,
  parseSnapshotValueLine,
  scrubTypedText,
  SECRET_AUTOCOMPLETE_TOKENS,
  SECRET_FIELDS_MAX_PINNED_VALUE_HASHES,
  secretFieldProbeInPage,
} from "./secret-fields.js";

const element = (tag: string, attrs: Record<string, string>, value = "") =>
  ({
    tagName: tag.toUpperCase(),
    getAttribute: (name: string) => attrs[name] ?? null,
    value,
  }) as unknown as Element;
const probe = (el: Element | null) => secretFieldProbeInPage(el, [...SECRET_AUTOCOMPLETE_TOKENS]);

describe("the secret-field probe asks the element, not its label", () => {
  it.each([
    ["a password input", element("input", { type: "password" })],
    ["a password input in capitals", element("input", { type: " PASSWORD " })],
    ["a one-time-code field with a plain text type", element("input", { type: "text", autocomplete: "one-time-code" })],
    ["a card number", element("input", { type: "text", autocomplete: "cc-number" })],
    [
      "a card number after a section token",
      element("input", { type: "tel", autocomplete: "section-pay billing cc-number" }),
    ],
    ["a card security code", element("input", { autocomplete: "cc-csc" })],
    ["a card expiry month", element("input", { autocomplete: "cc-exp-month" })],
    ["a new password in a text input", element("input", { type: "text", autocomplete: "new-password" })],
  ])("%s is secret", (_name, el) => {
    expect(probe(el)).toBe(true);
  });

  it.each([
    ["an email field", element("input", { type: "email", autocomplete: "username" })],
    ["a name field", element("input", { type: "text", autocomplete: "given-name" })],
    ["a field with no autocomplete", element("input", { type: "text" })],
    ["a search box", element("input", { type: "search", autocomplete: "off" })],
  ])("%s is not", (_name, el) => {
    expect(probe(el)).toBe(false);
  });

  it("answers null for no element, which the caller treats as secret", () => {
    expect(probe(null)).toBeNull();
  });
});

describe("snapshot value lines", () => {
  it("finds the filled fields and their refs whatever the language of the label", () => {
    const snapshot = [
      "- form:",
      '  - textbox "Passwort" [ref=e5]: hunter2',
      '  - textbox "Einmalcode" [ref=e6]: 123456',
      '  - textbox "カード番号" [ref=e7]: 4242424242424242',
      '  - textbox "E-Mail" [ref=e8]',
      '  - button "Weiter" [ref=e9]',
    ].join("\n");
    expect(findSnapshotValueLines(snapshot).map((line) => [line.ref, line.value])).toEqual([
      ["e5", "hunter2"],
      ["e6", "123456"],
      ["e7", "4242424242424242"],
    ]);
  });

  it("reads the node's own ref when a value looks like a ref", () => {
    expect(parseSnapshotValueLine('- textbox "Code" [ref=e3]: [ref=e99]')).toMatchObject({
      ref: "e3",
      value: "[ref=e99]",
    });
  });

  it("reads a quoted key and ignores other roles", () => {
    expect(parseSnapshotValueLine("- 'textbox \"a: b\" [ref=e4]': x")).toMatchObject({ ref: "e4", value: "x" });
    expect(parseSnapshotValueLine('- link "Passwort vergessen" [ref=e2]: text')).toBeNull();
  });

  it("extracts block-form text values when Playwright emits /placeholder alongside the typed value", () => {
    const syntheticKey = ["sk", "test", "block0123456789abcdef0123456789abcdef"].join("-"); // secret-scan-ok: synthetic test key
    const snapshot = [
      '- dialog "Add an account" [ref=e23]:',
      '  - textbox "Router address" [ref=e973]:',
      "    - /placeholder: https://router.example.com",
      "    - text: https://router.example.test/v1",
      '  - textbox "API key" [ref=e978]:',
      "    - /placeholder: CLIProxyAPI client key",
      `    - text: ${syntheticKey}`,
    ].join("\n");
    expect(findSnapshotValueLines(snapshot).map((line) => [line.ref, line.value])).toEqual([
      ["e973", "https://router.example.test/v1"],
      ["e978", syntheticKey],
    ]);
    const blocks = findSnapshotFieldBlocks(snapshot);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toMatchObject({ ref: "e978", name: "API key", isBlock: true });
    expect(blocks[1]?.children.map((c) => [c.kind, c.propName, c.text])).toEqual([
      ["prop", "placeholder", "CLIProxyAPI client key"],
      ["text", undefined, syntheticKey],
    ]);
  });
});

describe("rich in-page secret inspection never returns or logs values", () => {
  const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens
  const syntheticSk = ["sk", "test", "probe9f8e7d6c5b4a3210fedcba9876543210"].join("-"); // secret-scan-ok: synthetic test key

  it("keeps static labels readable while flagging value-derived accessible names, descriptions and placeholders", () => {
    const staticPw = element("input", { type: "password", "aria-label": "API key" }, syntheticSk);
    const staticVerdict = inspectSecretFieldInPage(staticPw, {
      tokens,
      name: "API key",
      placeholder: "CLIProxyAPI client key",
    });
    expect(staticVerdict).toEqual({ secret: true });
    expect(JSON.stringify(staticVerdict)).not.toContain(syntheticSk);
    expect(JSON.stringify(staticVerdict)).not.toContain(syntheticSk.slice(0, 8));

    const echoedNamePw = element(
      "input",
      { type: "password", "aria-label": `API key ${syntheticSk.slice(0, 14)}…` },
      syntheticSk,
    );
    const echoedVerdict = inspectSecretFieldInPage(echoedNamePw, {
      tokens,
      name: `API key ${syntheticSk.slice(0, 14)}…`,
      description: `Entered ${syntheticSk.slice(-10)}`,
      placeholder: syntheticSk,
    });
    expect(echoedVerdict).toEqual({
      secret: true,
      maskName: true,
      maskDescription: true,
      maskPlaceholder: true,
    });
    expect(JSON.stringify(echoedVerdict)).not.toContain(syntheticSk);
    expect(JSON.stringify(echoedVerdict)).not.toContain(syntheticSk.slice(0, 8));
  });

  it("flags value-derived names on autocomplete=one-time-code fields and ignores ordinary non-secret fields", () => {
    const otp = element("input", { type: "text", autocomplete: "one-time-code" }, "749201");
    expect(inspectSecretFieldInPage(otp, { tokens, name: "Code 749201" })).toEqual({
      secret: true,
      maskName: true,
    });

    const url = element(
      "input",
      { type: "url", "aria-label": "https://router.example.test/v1" },
      "https://router.example.test/v1",
    );
    expect(inspectSecretFieldInPage(url, { tokens, name: "https://router.example.test/v1" })).toEqual({
      secret: false,
    });
  });

  it("matches value-derived text without false positives on static labels", () => {
    expect(containsValueDerivedText("API key", syntheticSk)).toBe(false);
    expect(containsValueDerivedText("Passwort", "hunter2!")).toBe(false);
    expect(containsValueDerivedText(`API key ${syntheticSk.slice(0, 12)}…`, syntheticSk)).toBe(true);
    expect(containsValueDerivedText("abc", "abc")).toBe(true);
    expect(containsValueDerivedText("Card 4242-4242", "4242424242424242")).toBe(true);
  });

  it("scrubs typed text from Playwright error logs without touching unrelated text", () => {
    const raw = `locator.fill: Timeout 5000ms exceeded.\nCall log:\n  - filling "${syntheticSk}" into locator('aria-ref=e5')`;
    const scrubbed = scrubTypedText(raw, [syntheticSk]);
    expect(scrubbed).not.toContain(syntheticSk);
    expect(scrubbed).toContain("[masked]");
    expect(scrubbed).toContain("locator('aria-ref=e5')");
  });

  it("remembers a password field after its type switches to text (show key toggle)", () => {
    const attrs: Record<string, string> = { type: "password", "aria-label": "API key" };
    const toggleable = {
      tagName: "INPUT",
      getAttribute: (name: string) => attrs[name] ?? null,
      value: syntheticSk,
    } as unknown as Element;

    // First seen as password (either via probe or fill-time mark).
    expect(inspectSecretFieldInPage(toggleable, { tokens, name: "API key" })).toEqual({ secret: true });

    // Toggle "Show key": type becomes text, no DOM password signal remains.
    attrs.type = "text";
    expect(secretFieldProbeInPage(toggleable, tokens)).toBe(true);
    expect(inspectSecretFieldInPage(toggleable, { tokens, name: "API key" })).toEqual({ secret: true });
  });

  it("marks password and styled fields at fill time so a subsequent show-key toggle stays masked", () => {
    const attrs: Record<string, string> = { type: "password", "aria-label": "API key" };
    const input = {
      tagName: "INPUT",
      getAttribute: (name: string) => attrs[name] ?? null,
      value: "",
    } as unknown as Element;

    expect(markSecretFieldIfApplicableInPage(input, tokens)).toBe(true);
    (input as unknown as { value: string }).value = syntheticSk;
    attrs.type = "text";

    expect(inspectSecretFieldInPage(input, { tokens, name: "API key" })).toEqual({ secret: true });

    const plain = element("input", { type: "text", "aria-label": "Name" }, "Ada");
    expect(markSecretFieldIfApplicableInPage(plain, tokens)).toBe(false);
    expect(inspectSecretFieldInPage(plain, { tokens, name: "Name" })).toEqual({ secret: false });

    const fakeWin: Record<string, unknown> = {};
    const opaqueValue = "cobalt-otter-9876-passphrase";
    const forced = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "Code" : null),
      value: opaqueValue,
      ownerDocument: { defaultView: fakeWin },
    } as unknown as Element;
    expect(markSecretFieldIfApplicableInPage(forced, { tokens, pin: true, force: true })).toBe(true);
    expect(inspectSecretFieldInPage(forced, { tokens, name: "Code" })).toEqual({ secret: true });
    const swapped = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "Code" : null),
      value: opaqueValue,
      ownerDocument: { defaultView: fakeWin },
    } as unknown as Element;
    expect(inspectSecretFieldInPage(swapped, { tokens, name: "Code" })).toEqual({ secret: true });
    const unrelated = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "Note" : null),
      value: "ordinary-workspace-note",
      ownerDocument: { defaultView: fakeWin },
    } as unknown as Element;
    expect(inspectSecretFieldInPage(unrelated, { tokens, name: "Note" })).toEqual({ secret: false });
  });

  it("masks text fields styled with -webkit-text-security via computed style or inline style", () => {
    const computedStyled = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "PIN" : null),
      value: syntheticSk,
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({
            getPropertyValue: (prop: string) => (prop === "-webkit-text-security" ? "disc" : ""),
          }),
        },
      },
    } as unknown as Element;

    expect(secretFieldProbeInPage(computedStyled, tokens)).toBe(true);
    expect(inspectSecretFieldInPage(computedStyled, { tokens, name: "PIN" })).toEqual({ secret: true });

    // Sticky even if the computed style is later switched back to "none".
    (
      computedStyled as unknown as {
        ownerDocument: { defaultView: { getComputedStyle: () => { getPropertyValue: () => string } } };
      }
    ).ownerDocument.defaultView.getComputedStyle = () => ({ getPropertyValue: () => "none" });
    expect(inspectSecretFieldInPage(computedStyled, { tokens, name: "PIN" })).toEqual({ secret: true });

    // Inline fallback when getComputedStyle is unavailable.
    const inlineStyled = element(
      "input",
      { type: "text", style: "color: black; -webkit-text-security: circle;" },
      "99",
    );
    expect(secretFieldProbeInPage(inlineStyled, tokens)).toBe(true);

    // Explicit -webkit-text-security: none is not a secret field.
    const unstyled = element("input", { type: "text", style: "-webkit-text-security: none;" }, "hello");
    expect(secretFieldProbeInPage(unstyled, tokens)).toBe(false);
  });

  it("keeps a static empty-state label readable when a typed value starts with that label (P3 3), while failing safe on prefilled or mutated labels", () => {
    const attrs: Record<string, string> = { type: "password", "aria-label": "Password" };
    const field = {
      tagName: "INPUT",
      getAttribute: (name: string) => attrs[name] ?? null,
      value: "",
    } as unknown as Element;

    // Seen empty first (at fill time or initial probe) -> records static label "Password".
    expect(markSecretFieldIfApplicableInPage(field, tokens)).toBe(true);
    (field as unknown as { value: string }).value = `Password-${syntheticSk}`;

    expect(inspectSecretFieldInPage(field, { tokens, name: "Password" })).toEqual({
      secret: true,
      maskName: false,
    });

    // If the page mutates aria-label to include the typed suffix, it is NOT a static label and must mask.
    attrs["aria-label"] = `Password-${syntheticSk.slice(0, 8)}`;
    expect(inspectSecretFieldInPage(field, { tokens, name: attrs["aria-label"] })).toEqual({
      secret: true,
      maskName: true,
    });

    // A field loaded already prefilled (never seen empty) fails safe and masks the label.
    const prefilled = element("input", { type: "password", "aria-label": "Password" }, `Password-${syntheticSk}`);
    expect(inspectSecretFieldInPage(prefilled, { tokens, name: "Password" })).toEqual({
      secret: true,
      maskName: true,
    });
  });

  it("leaves no enumerable or string-keyed properties on its host window and freezes the symbol state", () => {
    const fakeWin: Record<string, unknown> = {};
    const field = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "password" : null),
      value: "",
      ownerDocument: { defaultView: fakeWin },
    } as unknown as Element;
    const keysBefore = Object.keys(fakeWin);
    const namesBefore = Object.getOwnPropertyNames(fakeWin);

    markSecretFieldIfApplicableInPage(field, tokens);
    secretFieldProbeInPage(field, tokens);
    inspectSecretFieldInPage(field, { tokens, name: "API key" });

    expect(Object.keys(fakeWin)).toEqual(keysBefore);
    expect(Object.getOwnPropertyNames(fakeWin)).toEqual(namesBefore);

    const sym = Symbol.for("__arcSecretFieldsState__");
    const desc = Object.getOwnPropertyDescriptor(fakeWin, sym);
    expect(desc).toMatchObject({ enumerable: false, configurable: false, writable: false });
    expect(Object.isFrozen(desc?.value)).toBe(true);
  });

  it("mitigates DOM node replacement via closure-salted bounded value hashes while keeping ordinary non-secret fields unmasked", () => {
    const fakeWin: Record<string, unknown> = {};
    const makeEl = (attrs: Record<string, string>, value: string) =>
      ({
        tagName: "INPUT",
        getAttribute: (name: string) => attrs[name] ?? null,
        value,
        ownerDocument: { defaultView: fakeWin },
      }) as unknown as Element;

    const originalPw = makeEl({ type: "password", "aria-label": "API key" }, syntheticSk);
    expect(markSecretFieldIfApplicableInPage(originalPw, tokens)).toBe(true);

    // Brand-new text input node carrying the same secret (cloneNode / React key change / Show swap).
    const replacementText = makeEl({ type: "text", "aria-label": "API key" }, syntheticSk);
    expect(inspectSecretFieldInPage(replacementText, { tokens, name: "API key" })).toEqual({ secret: true });
    expect(secretFieldProbeInPage(replacementText, tokens)).toBe(true);

    // Ordinary text in a non-secret field that never matched a secret stays unmasked.
    const ordinary = makeEl({ type: "text", "aria-label": "Display name" }, "ordinary-workspace-name");
    expect(inspectSecretFieldInPage(ordinary, { tokens, name: "Display name" })).toEqual({ secret: false });
    expect(secretFieldProbeInPage(ordinary, tokens)).toBe(false);

    // The salt and hash sets stay inside the factory closure (no raw hashes or salt on state
    // properties; on standard pages the isolated world keeps the state off main-world window).
    const sym = Symbol.for("__arcSecretFieldsState__");
    const stateObj = (fakeWin as Record<symbol, Record<string, unknown>>)[sym];
    expect(JSON.stringify(stateObj)).not.toContain(syntheticSk);
    expect(Object.keys(stateObj)).not.toContain("salt");
    expect(Object.keys(stateObj)).not.toContain("valueHashes");

    // A separate window has its own isolated state and random salt.
    const otherWin: Record<string, unknown> = {};
    const otherPageText = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : null),
      value: syntheticSk,
      ownerDocument: { defaultView: otherWin },
    } as unknown as Element;
    expect(secretFieldProbeInPage(otherPageText, tokens)).toBe(false);

    // Bounded eviction: adding > 64 distinct evictable secrets evicts the oldest hash,
    // while a pinned Arc-filled secret is never evicted by 70+ page-churn entries.
    const evictWin: Record<string, unknown> = {};
    const makeEvictEl = (type: string, value: string) =>
      ({
        tagName: "INPUT",
        getAttribute: (name: string) => (name === "type" ? type : null),
        value,
        ownerDocument: { defaultView: evictWin },
      }) as unknown as Element;
    const pinnedSecret = "pinned-arc-secret-0000"; // secret-scan-ok: synthetic test value
    const firstSecret = "secret-value-0000"; // secret-scan-ok: synthetic test value
    expect(markSecretFieldIfApplicableInPage(makeEvictEl("password", pinnedSecret), { tokens, pin: true })).toBe(true);
    expect(markSecretFieldIfApplicableInPage(makeEvictEl("password", firstSecret), tokens)).toBe(true);
    for (let i = 1; i <= 70; i += 1) {
      markSecretFieldIfApplicableInPage(makeEvictEl("password", `secret-value-${String(i).padStart(4, "0")}`), tokens);
    }
    expect(secretFieldProbeInPage(makeEvictEl("text", firstSecret), tokens)).toBe(false);
    expect(secretFieldProbeInPage(makeEvictEl("text", "secret-value-0070"), tokens)).toBe(true);
    expect(secretFieldProbeInPage(makeEvictEl("text", pinnedSecret), tokens)).toBe(true);

    // Length cap (> 512 chars): long values are skipped in both record and match paths,
    // and elements exposing textLength > 512 never even have .value accessed.
    const longWin: Record<string, unknown> = {};
    const longVal = "x".repeat(600);
    let valueReads = 0;
    const longPw = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "password" : null),
      value: longVal,
      ownerDocument: { defaultView: longWin },
    } as unknown as Element;
    expect(markSecretFieldIfApplicableInPage(longPw, { tokens, pin: true })).toBe(true);
    const shortSecret = "short-secret-cap-test"; // secret-scan-ok: synthetic test value
    expect(
      markSecretFieldIfApplicableInPage(
        {
          tagName: "INPUT",
          getAttribute: (name: string) => (name === "type" ? "password" : null),
          value: shortSecret,
          ownerDocument: { defaultView: longWin },
        } as unknown as Element,
        { tokens, pin: true },
      ),
    ).toBe(true);
    const longTextarea = {
      tagName: "TEXTAREA",
      getAttribute: () => null,
      textLength: 1_000_000,
      get value() {
        valueReads += 1;
        return longVal;
      },
      ownerDocument: { defaultView: longWin },
    } as unknown as Element;
    expect(secretFieldProbeInPage(longTextarea, tokens)).toBe(false);
    expect(valueReads).toBe(0);
    expect(
      secretFieldProbeInPage(
        {
          tagName: "TEXTAREA",
          getAttribute: () => null,
          value: longVal,
          ownerDocument: { defaultView: longWin },
        } as unknown as Element,
        tokens,
      ),
    ).toBe(false);
  });

  it("caps pinnedValueHashes FIFO while preventing page-originated churn from evicting Arc-filled secrets across all state factories", () => {
    const cap = SECRET_FIELDS_MAX_PINNED_VALUE_HASHES;
    const seedFactories: Array<[string, (win: Record<string, unknown>) => void]> = [
      [
        "installStickySecretFieldTrackerInPage",
        (win) => {
          const g = globalThis as unknown as { window?: unknown; document?: unknown };
          const hadWin = "window" in g;
          const hadDoc = "document" in g;
          const prevWin = g.window;
          const prevDoc = g.document;
          try {
            g.window = win;
            g.document = { readyState: "complete", querySelectorAll: () => [] };
            installStickySecretFieldTrackerInPage(tokens);
          } finally {
            if (hadWin) {
              g.window = prevWin;
            } else {
              delete g.window;
            }
            if (hadDoc) {
              g.document = prevDoc;
            } else {
              delete g.document;
            }
          }
        },
      ],
      [
        "markSecretFieldIfApplicableInPage",
        (win) => {
          markSecretFieldIfApplicableInPage(
            {
              tagName: "INPUT",
              getAttribute: (name: string) => (name === "type" ? "text" : null),
              value: "",
              ownerDocument: { defaultView: win },
            } as unknown as Element,
            tokens,
          );
        },
      ],
      [
        "secretFieldProbeInPage",
        (win) => {
          secretFieldProbeInPage(
            {
              tagName: "INPUT",
              getAttribute: (name: string) => (name === "type" ? "text" : null),
              value: "",
              ownerDocument: { defaultView: win },
            } as unknown as Element,
            tokens,
          );
        },
      ],
      [
        "inspectSecretFieldInPage",
        (win) => {
          inspectSecretFieldInPage(
            {
              tagName: "INPUT",
              getAttribute: (name: string) => (name === "type" ? "text" : null),
              value: "",
              ownerDocument: { defaultView: win },
            } as unknown as Element,
            { tokens },
          );
        },
      ],
    ];

    for (const [factoryName, initState] of seedFactories) {
      const win: Record<string, unknown> = {};
      initState(win);
      const makeEl = (type: string, value: string) =>
        ({
          tagName: "INPUT",
          getAttribute: (name: string) => (name === "type" ? type : null),
          value,
          ownerDocument: { defaultView: win },
        }) as unknown as Element;

      // 1. Fill cap + 5 distinct pinned Arc secrets: oldest 5 age out FIFO; re-pinning an existing
      //    entry does not evict anything or perturb FIFO order.
      for (let i = 0; i < cap; i += 1) {
        expect(
          markSecretFieldIfApplicableInPage(makeEl("password", `pinned-fifo-${String(i).padStart(4, "0")}`), {
            tokens,
            pin: true,
          }),
          factoryName,
        ).toBe(true);
      }
      // Re-pinning entry 0 at exact cap must not evict entry 0 or entry 1.
      // Check via read-only matchesSecretValue so we do not copy entry 0 into valueHashes.
      expect(
        markSecretFieldIfApplicableInPage(makeEl("password", "pinned-fifo-0000"), { tokens, pin: true }),
        factoryName,
      ).toBe(true);
      const stateObj = (win as Record<symbol, { matchesSecretValue?: (v: string) => boolean }>)[
        Symbol.for("__arcSecretFieldsState__")
      ];
      expect(stateObj?.matchesSecretValue?.("pinned-fifo-0000"), factoryName).toBe(true);
      expect(stateObj?.matchesSecretValue?.("pinned-fifo-0001"), factoryName).toBe(true);

      // Adding 5 more distinct pinned secrets ages out 0..4 FIFO and retains 5..(cap + 4).
      for (let i = cap; i < cap + 5; i += 1) {
        expect(
          markSecretFieldIfApplicableInPage(makeEl("password", `pinned-fifo-${String(i).padStart(4, "0")}`), {
            tokens,
            pin: true,
          }),
          factoryName,
        ).toBe(true);
      }
      for (let i = 0; i < 5; i += 1) {
        expect(
          secretFieldProbeInPage(makeEl("text", `pinned-fifo-${String(i).padStart(4, "0")}`), tokens),
          `${factoryName}: aged-out pinned index ${i}`,
        ).toBe(false);
      }
      expect(secretFieldProbeInPage(makeEl("text", "pinned-fifo-0005"), tokens), factoryName).toBe(true);
      expect(
        secretFieldProbeInPage(makeEl("text", `pinned-fifo-${String(cap + 4).padStart(4, "0")}`), tokens),
        factoryName,
      ).toBe(true);

      // 2. Heavy page-originated churn (cap + 50 entries, well past both 64 and cap) only ages out
      //    page-originated entries and NEVER evicts any pinned Arc-filled secret.
      for (let i = 0; i < cap + 50; i += 1) {
        markSecretFieldIfApplicableInPage(makeEl("password", `page-churn-${String(i).padStart(4, "0")}`), tokens);
      }
      expect(secretFieldProbeInPage(makeEl("text", "page-churn-0000"), tokens), factoryName).toBe(false);
      expect(
        secretFieldProbeInPage(makeEl("text", `page-churn-${String(cap + 49).padStart(4, "0")}`), tokens),
        factoryName,
      ).toBe(true);
      expect(secretFieldProbeInPage(makeEl("text", "pinned-fifo-0005"), tokens), factoryName).toBe(true);
      expect(
        secretFieldProbeInPage(makeEl("text", `pinned-fifo-${String(cap + 4).padStart(4, "0")}`), tokens),
        factoryName,
      ).toBe(true);
    }
  });
});

describe("ensureStickySecretFieldTrackerOnPage bounds stalled frames and relay pages", () => {
  it("does not hang navigate/skipExistingFrames callers when an existing frame.evaluate never resolves", async () => {
    let addInitCalls = 0;
    let frameEvalCalls = 0;
    const hungFrame = {
      evaluate: () => {
        frameEvalCalls += 1;
        return new Promise<void>(() => {});
      },
    };
    const fakePage = {
      addInitScript: async () => {
        addInitCalls += 1;
      },
      frames: () => [hungFrame],
    };

    const firstStart = Date.now();
    await ensureStickySecretFieldTrackerOnPage(fakePage, { timeoutMs: 25 });
    expect(Date.now() - firstStart).toBeLessThan(500);
    expect(addInitCalls).toBe(1);
    expect(frameEvalCalls).toBe(1);

    // A subsequent navigate call skips existing frames and must return immediately
    // rather than awaiting the hung frame.evaluate promise.
    const navStart = Date.now();
    await ensureStickySecretFieldTrackerOnPage(fakePage, { skipExistingFrames: true, timeoutMs: 25 });
    expect(Date.now() - navStart).toBeLessThan(20);
    expect(addInitCalls).toBe(1);
    expect(frameEvalCalls).toBe(1);
  });

  it("runs eager frame.evaluate on fresh Sidekick CDP relay pages and bounds a stale reconnect once", async () => {
    let freshAddInit = 0;
    let freshFrameEval = 0;
    const freshFrame = {
      evaluate: async () => {
        freshFrameEval += 1;
      },
    };
    const freshRelayPage = {
      addInitScript: async () => {
        freshAddInit += 1;
      },
      frames: () => [freshFrame],
    };

    markPageCdpRelayStickyTracker(freshRelayPage);
    await ensureStickySecretFieldTrackerOnPage(freshRelayPage);
    await ensureStickySecretFieldTrackerOnPage(freshRelayPage);

    expect(freshAddInit).toBe(1);
    expect(freshFrameEval).toBe(1);

    // On a stale reconnected relay session where frame.evaluate never resolves,
    // the relay page times out once and marks that frame attempted so later calls cost 0 ms.
    let staleAddInit = 0;
    let staleFrameEval = 0;
    const staleFrame = {
      evaluate: () => {
        staleFrameEval += 1;
        return new Promise<void>(() => {});
      },
    };
    const staleRelayPage = {
      addInitScript: async () => {
        staleAddInit += 1;
      },
      frames: () => [staleFrame],
    };

    markPageCdpRelayStickyTracker(staleRelayPage);
    const firstStart = Date.now();
    await ensureStickySecretFieldTrackerOnPage(staleRelayPage, { timeoutMs: 25 });
    expect(Date.now() - firstStart).toBeLessThan(500);
    expect(staleAddInit).toBe(1);
    expect(staleFrameEval).toBe(1);

    const secondStart = Date.now();
    await ensureStickySecretFieldTrackerOnPage(staleRelayPage, { timeoutMs: 25 });
    expect(Date.now() - secondStart).toBeLessThan(20);
    expect(staleAddInit).toBe(1);
    expect(staleFrameEval).toBe(1);
  });

  it("bounds a hung or rejecting addInitScript and does not re-stall subsequent calls", async () => {
    let hungInitCalls = 0;
    const hungInitPage = {
      addInitScript: () => {
        hungInitCalls += 1;
        return new Promise<void>(() => {});
      },
      frames: () => [],
    };

    const start = Date.now();
    await ensureStickySecretFieldTrackerOnPage(hungInitPage, { timeoutMs: 25 });
    expect(Date.now() - start).toBeLessThan(500);
    expect(hungInitCalls).toBe(1);

    const secondStart = Date.now();
    await ensureStickySecretFieldTrackerOnPage(hungInitPage, { timeoutMs: 25 });
    expect(Date.now() - secondStart).toBeLessThan(20);
    expect(hungInitCalls).toBe(1);

    let rejectingInitCalls = 0;
    const rejectingInitPage = {
      addInitScript: async () => {
        rejectingInitCalls += 1;
        throw new Error("addScriptToEvaluateOnNewDocument refused");
      },
      frames: () => [],
    };
    await ensureStickySecretFieldTrackerOnPage(rejectingInitPage);
    await ensureStickySecretFieldTrackerOnPage(rejectingInitPage);
    expect(rejectingInitCalls).toBe(1);
  });

  it("scans and observes open shadow roots during initial install and click events", () => {
    const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
    const observed: unknown[] = [];
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const fakeWin: Record<string, unknown> = {};
    const opaquePrefill = "quartz-shadow-2468-passphrase"; // secret-scan-ok: synthetic test value
    let pwType = "password";
    const shadowPw = {
      nodeType: 1,
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? pwType : name === "aria-label" ? "Shadow key" : null),
      value: opaquePrefill,
      ownerDocument: { defaultView: fakeWin },
    };
    const shadowOrdinary = {
      nodeType: 1,
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "Shadow note" : null),
      value: "ordinary-shadow-note",
      ownerDocument: { defaultView: fakeWin },
    };
    const shadowRoot = {
      nodeType: 11,
      host: {},
      querySelectorAll: (sel: string) => (sel.includes("password") ? [shadowPw] : [shadowPw, shadowOrdinary]),
    };
    const hostEl = { nodeType: 1, shadowRoot };
    const fakeDoc = {
      readyState: "complete",
      querySelectorAll: (): unknown[] => [],
      createTreeWalker: (root: unknown) => {
        let done = root !== fakeDoc;
        return {
          nextNode: () => {
            if (done) {
              return null;
            }
            done = true;
            return hostEl;
          },
        };
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    const origWin = globalThis.window;
    const origDoc = globalThis.document;
    const origMo = globalThis.MutationObserver;
    class FakeMutationObserver {
      observe(target: unknown) {
        observed.push(target);
      }
    }
    try {
      Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true, writable: true });
      Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "MutationObserver", {
        value: FakeMutationObserver,
        configurable: true,
        writable: true,
      });

      installStickySecretFieldTrackerInPage(tokens);
      expect(observed).toContain(fakeDoc);
      expect(observed).toContain(shadowRoot);

      // Flipping the prefilled open shadow-DOM password to text keeps it marked as secret,
      // while the ordinary open shadow-DOM field remains non-secret.
      pwType = "text";
      expect(inspectSecretFieldInPage(shadowPw as unknown as Element, { tokens, name: "Shadow key" })).toEqual({
        secret: true,
      });
      expect(inspectSecretFieldInPage(shadowOrdinary as unknown as Element, { tokens, name: "Shadow note" })).toEqual({
        secret: false,
      });

      // Dynamically mounted open shadow root discovered on pointerdown/click composedPath() ahead of 50 light-DOM passwords.
      const dynOpaque = "topaz-orbit-1357-passphrase"; // secret-scan-ok: synthetic test value
      let dynType = "password";
      const dynPw = {
        nodeType: 1,
        tagName: "INPUT",
        getAttribute: (name: string) => (name === "type" ? dynType : name === "aria-label" ? "Dynamic key" : null),
        value: dynOpaque,
        ownerDocument: { defaultView: fakeWin },
      };
      const dynOrdinary = {
        nodeType: 1,
        tagName: "INPUT",
        getAttribute: (name: string) => (name === "type" ? "text" : name === "aria-label" ? "Dynamic note" : null),
        value: "ordinary-dynamic-note",
        ownerDocument: { defaultView: fakeWin },
      };
      const dynShadow = {
        nodeType: 11,
        host: {},
        querySelectorAll: (sel: string) => (sel.includes("password") ? [dynPw] : [dynPw, dynOrdinary]),
      };
      const lightDecoys = Array.from({ length: 55 }, (_, i) => ({
        nodeType: 1,
        tagName: "INPUT",
        getAttribute: (name: string) => (name === "type" ? "password" : null),
        value: `decoy-${i}`,
        ownerDocument: { defaultView: fakeWin },
      }));
      fakeDoc.querySelectorAll = () => lightDecoys;
      for (const fn of listeners.get("pointerdown") ?? []) {
        fn({ composedPath: () => [{ nodeType: 1 }, dynShadow, fakeDoc] });
      }
      expect(observed).toContain(dynShadow);
      dynType = "text";
      expect(inspectSecretFieldInPage(dynPw as unknown as Element, { tokens, name: "Dynamic key" })).toEqual({
        secret: true,
      });
      expect(inspectSecretFieldInPage(dynOrdinary as unknown as Element, { tokens, name: "Dynamic note" })).toEqual({
        secret: false,
      });
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWin, configurable: true, writable: true });
      Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "MutationObserver", { value: origMo, configurable: true, writable: true });
    }
  });
});
