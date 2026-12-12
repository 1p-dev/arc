import { describe, expect, it } from "vitest";
import {
  fieldHolds,
  fingerprint,
  hostAllowed,
  hostOf,
  isWebAddress,
  labelOf,
  refSignatures,
  structuralValues,
} from "./view.js";

const LOGIN = [
  "- main [ref=e1]:",
  '  - textbox "Email" [active] [ref=e2]: ada@example.com',
  '  - textbox "Passwort" [ref=e3]: hunter2!',
  '  - textbox "Code" [ref=e4]',
  '  - textbox "Karte" [ref=e5]: [masked]',
  '  - link "Hilfe: Konto" [ref=e6]: text',
  '  - button "Weiter" [ref=e7]',
].join("\n");

describe("what the decision model sees of a typed value", () => {
  it("is filled or empty and never the text, whatever the field is called", () => {
    const view = structuralValues(LOGIN);
    expect(view).not.toContain("hunter2!");
    expect(view).not.toContain("ada@example.com");
    expect(view).toContain('- textbox "Email" [active] [ref=e2]: (filled)');
    expect(view).toContain('- textbox "Passwort" [ref=e3]: (filled)');
    expect(view).toContain('- textbox "Code" [ref=e4]: (empty)');
  });

  it("reads a value the extension masked as filled", () => {
    expect(structuralValues(LOGIN)).toContain('- textbox "Karte" [ref=e5]: (filled)');
  });

  it("hides a typed value in an editable combobox too, and leaves a select's options alone", () => {
    const view = structuralValues(
      [
        '- combobox "Land" [ref=e8]: Deutschland',
        '- combobox "Größe" [ref=e9]:',
        '  - option "M" [selected] [ref=e10]',
      ].join("\n"),
    );
    expect(view).not.toContain("Deutschland");
    expect(view).toContain('- combobox "Land" [ref=e8]: (filled)');
    expect(view).toContain('option "M"');
  });

  it("leaves other roles and their text alone", () => {
    expect(structuralValues(LOGIN)).toContain('- link "Hilfe: Konto" [ref=e6]: text');
  });

  it("replaces block-form textbox values (with /placeholder) with (filled) or (empty)", () => {
    const synthetic = ["sk", "test", "goalview0123456789abcdef0123456789"].join("-"); // secret-scan-ok: synthetic test key
    const blockPage = [
      '- dialog "Add an account" [ref=e23]:',
      '  - textbox "API key" [ref=e978]:',
      "    - /placeholder: CLIProxyAPI client key",
      `    - text: ${synthetic}`,
      '  - textbox "Empty with placeholder" [ref=e979]:',
      "    - /placeholder: Paste here",
    ].join("\n");
    const view = structuralValues(blockPage);
    expect(view).not.toContain(synthetic);
    expect(view).toContain('- textbox "API key" [ref=e978]: (filled)');
    expect(view).toContain('- textbox "Empty with placeholder" [ref=e979]: (empty)');
  });
});

describe("whether a click moved the page", () => {
  it("is the address and the structure, not a typed value", () => {
    const typed = LOGIN.replace("hunter2!", "other");
    expect(fingerprint("https://shop.example/login", typed)).toBe(fingerprint("https://shop.example/login", LOGIN));
    expect(fingerprint("https://shop.example/other", LOGIN)).not.toBe(fingerprint("https://shop.example/login", LOGIN));
    expect(fingerprint("https://shop.example/login", `${LOGIN}\n  - paragraph [ref=e9]: error`)).not.toBe(
      fingerprint("https://shop.example/login", LOGIN),
    );
  });
});

describe("which sites the call may work on", () => {
  const start = hostOf("https://shop.example/login");

  it("is the start page's host and the sites it names, with their subdomains", () => {
    expect(hostAllowed("shop.example", start, [])).toBe(true);
    expect(hostAllowed("accounts.shop.example", start, [])).toBe(false);
    expect(hostAllowed("accounts.shop.example", start, ["shop.example"])).toBe(true);
    expect(hostAllowed("evilshop.example", start, ["shop.example"])).toBe(false);
    expect(hostAllowed("", start, ["shop.example"])).toBe(false);
  });

  it("knows a web address from the rest", () => {
    expect(isWebAddress("https://shop.example/")).toBe(true);
    expect(isWebAddress("about:blank")).toBe(false);
    expect(isWebAddress("chrome://settings")).toBe(false);
  });

  it("names an element without its value marker", () => {
    expect(labelOf({ role: "textbox", label: "Email (filled)" })).toBe('textbox "Email"');
  });
});

describe("which line a ref names", () => {
  it("is the role and name, with or without a value, so a renumbered ref is told apart", () => {
    const before = refSignatures('- textbox "Passwort" [ref=e3]\n- button "Weiter" [ref=e4]');
    const after = refSignatures('- textbox "Passwort" [active] [ref=e3]: hunter2');
    const renumbered = refSignatures('- textbox "Kartennummer" [ref=e3]: 4242');
    expect(after.get("e3")).toBe(before.get("e3"));
    expect(renumbered.get("e3")).not.toBe(before.get("e3"));
    expect(before.get("e4")).toBe('button "Weiter"');
  });
});

describe("whether a field already holds the text", () => {
  const PAGE = [
    "- main [ref=e1]:",
    '  - searchbox "Search" [ref=e2]: renew passport',
    '  - textbox "Other" [ref=e3]: renew passports',
    '  - textbox "Empty" [ref=e4]',
    "  - textbox \"Quoted\" [ref=e5]: 'a: b'",
    '  - textbox "Password" [ref=e6]: [masked]',
  ].join("\n");

  it("is true when the page's own value is exactly the text", () => {
    expect(fieldHolds(PAGE, "e2", "renew passport")).toBe(true);
    expect(fieldHolds(PAGE, "e2", "  renew passport ")).toBe(true);
  });

  it("is false for a different value, a longer one, an empty field or a ref the page does not have", () => {
    expect(fieldHolds(PAGE, "e2", "renew")).toBe(false);
    expect(fieldHolds(PAGE, "e3", "renew passport")).toBe(false);
    expect(fieldHolds(PAGE, "e4", "renew passport")).toBe(false);
    expect(fieldHolds(PAGE, "e9", "renew passport")).toBe(false);
  });

  it("reads a value the browser quoted as the text it holds", () => {
    expect(fieldHolds(PAGE, "e5", "a: b")).toBe(true);
  });

  it("never counts a masked value, or an empty text, as held", () => {
    expect(fieldHolds(PAGE, "e6", "[masked]")).toBe(false);
    expect(fieldHolds(PAGE, "e4", "")).toBe(false);
  });
});
