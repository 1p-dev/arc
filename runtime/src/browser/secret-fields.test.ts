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
  findSnapshotFieldBlocks,
  findSnapshotValueLines,
  inspectSecretFieldInPage,
  parseSnapshotValueLine,
  scrubTypedText,
  SECRET_AUTOCOMPLETE_TOKENS,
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
});
