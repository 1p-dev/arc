/**
 * Which fields hold a secret, decided from the element and not from its label:
 * the labels below are in German and Japanese, and a word match on "Password"
 * would miss every one of them. The probe is the extension's own function
 * (sidekick browser/chromium/src/agent/masking.ts), run here over stand-in
 * elements.
 */
import { describe, expect, it } from "vitest";
import {
  findSnapshotValueLines,
  parseSnapshotValueLine,
  SECRET_AUTOCOMPLETE_TOKENS,
  secretFieldProbeInPage,
} from "./secret-fields.js";

const element = (tag: string, attrs: Record<string, string>) =>
  ({ tagName: tag.toUpperCase(), getAttribute: (name: string) => attrs[name] ?? null }) as unknown as Element;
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
});
