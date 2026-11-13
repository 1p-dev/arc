import { describe, expect, it } from "vitest";
import { fingerprint, hostAllowed, hostOf, isWebAddress, labelOf, structuralValues } from "./view.js";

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

  it("leaves other roles and their text alone", () => {
    expect(structuralValues(LOGIN)).toContain('- link "Hilfe: Konto" [ref=e6]: text');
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
