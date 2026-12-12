/**
 * The stop before a click while a secret field holds a value the loop did not
 * type. The fields are named in German and Japanese on purpose: the answer
 * comes from the page (the probe) or from the extension's `[masked]`, and a
 * word match on "Password" would find none of them.
 */
import { describe, expect, it, vi } from "vitest";
import { SECRET_AUTOCOMPLETE_TOKENS, secretFieldProbeInPage } from "../secret-fields.js";
import { secretFieldsHeld, type SecretProbe } from "./secret-gate.js";

const PAGE = [
  "- form:",
  '  - textbox "Passwort" [ref=e5]: hunter2',
  '  - textbox "Einmalcode" [ref=e6]: 123456',
  '  - textbox "カード番号" [ref=e7]: 4242424242424242',
  '  - textbox "Vorname" [ref=e8]: Ada',
  '  - textbox "Leer" [ref=e9]',
  '  - button "Weiter" [ref=e10]',
].join("\n");

/** What the page says about each ref: the first three are password, one-time-code and card fields. */
const PAGE_ANSWERS: Record<string, boolean | null> = { e5: true, e6: true, e7: true, e8: false };
/** The person's browser: the extension masks its own snapshot and the page is not asked. */
const maskedOnly: SecretProbe = async () => null;
const probeOf = (answers: Record<string, boolean | null>): SecretProbe => vi.fn(async () => answers);

describe("a secret field filled by something other than the loop", () => {
  it.each([
    ["a password field", "Passwort"],
    ["a one-time-code field", "Einmalcode"],
    ["a card field", "カード番号"],
  ])("%s is held, by what the page says it is", async (_name, label) => {
    const held = await secretFieldsHeld({ snapshot: PAGE, typedRefs: new Set(), probe: probeOf({ ...PAGE_ANSWERS }) });
    expect(held.fields).toContain(label);
    expect(held.unchecked).toBe(false);
  });

  it("does not hold an ordinary field, or an empty one", async () => {
    const held = await secretFieldsHeld({ snapshot: PAGE, typedRefs: new Set(), probe: probeOf({ ...PAGE_ANSWERS }) });
    expect(held.fields).not.toContain("Vorname");
    expect(held.fields).not.toContain("Leer");
  });

  it("asks only about fields that hold a value", async () => {
    const probe = probeOf({ ...PAGE_ANSWERS });
    await secretFieldsHeld({ snapshot: PAGE, typedRefs: new Set(), probe });
    expect(probe).toHaveBeenCalledWith(["e5", "e6", "e7", "e8"]);
  });
});

describe("a login where the loop types the password it was given", () => {
  it("is not held, and is not even asked about", async () => {
    const probe = probeOf({ e5: true });
    const held = await secretFieldsHeld({
      snapshot: ['- textbox "Passwort" [ref=e5]: hunter2', '- button "Anmelden" [ref=e6]'].join("\n"),
      typedRefs: new Set(["e5"]),
      probe,
    });
    expect(held.fields).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("is held when something else wrote into another secret field beside it", async () => {
    const held = await secretFieldsHeld({
      snapshot: PAGE,
      typedRefs: new Set(["e5"]),
      probe: probeOf({ ...PAGE_ANSWERS }),
    });
    expect(held.fields).toEqual(["Einmalcode", "カード番号"]);
  });
});

describe("a field that cannot be shown to be safe", () => {
  it("counts as held when the page could not be asked about its element", async () => {
    const held = await secretFieldsHeld({
      snapshot: PAGE,
      typedRefs: new Set(),
      probe: probeOf({ e5: false, e6: null, e7: false, e8: false }),
    });
    expect(held.fields).toEqual(["Einmalcode"]);
  });

  it("counts every filled field as held when the probe itself fails", async () => {
    const probe: SecretProbe = async () => {
      throw new Error("501");
    };
    const held = await secretFieldsHeld({ snapshot: PAGE, typedRefs: new Set(), probe });
    expect(held.unchecked).toBe(true);
    expect(held.fields).toEqual(["Passwort", "Einmalcode", "カード番号", "Vorname"]);
  });
});

describe("the person's browser, whose extension masks its own snapshot", () => {
  const MASKED = [
    '- textbox "Passwort" [ref=e5]: [masked]',
    '- textbox "Vorname" [ref=e8]: Ada',
    '- textbox "Einmalcode" [ref=e6]: [masked]',
  ].join("\n");

  it("holds a masked field the loop did not type, with no probe", async () => {
    const held = await secretFieldsHeld({ snapshot: MASKED, typedRefs: new Set(), probe: maskedOnly });
    expect(held.fields).toEqual(["Passwort", "Einmalcode"]);
  });

  it("does not hold a masked field the loop typed itself", async () => {
    const held = await secretFieldsHeld({ snapshot: MASKED, typedRefs: new Set(["e5", "e6"]), probe: maskedOnly });
    expect(held.fields).toEqual([]);
  });
});

describe("with the page's own answers, from the elements' type and autocomplete", () => {
  const element = (tag: string, attrs: Record<string, string>) =>
    ({ tagName: tag.toUpperCase(), getAttribute: (name: string) => attrs[name] ?? null }) as unknown as Element;
  /** The page behind PAGE: e5 a password input, e6 a one-time code, e7 a card number, e8 a given name. */
  const dom: Record<string, Element> = {
    e5: element("input", { type: "password" }),
    e6: element("input", { type: "text", autocomplete: "one-time-code" }),
    e7: element("input", { type: "tel", autocomplete: "cc-number" }),
    e8: element("input", { type: "text", autocomplete: "given-name" }),
  };
  const realProbe: SecretProbe = async (refs) =>
    Object.fromEntries(
      refs.map((ref) => [ref, secretFieldProbeInPage(dom[ref] ?? null, [...SECRET_AUTOCOMPLETE_TOKENS])]),
    );

  it("holds the password, the one-time code and the card number, whatever their labels say", async () => {
    const held = await secretFieldsHeld({ snapshot: PAGE, typedRefs: new Set(), probe: realProbe });
    expect(held.fields).toEqual(["Passwort", "Einmalcode", "カード番号"]);
  });

  it("holds a field of that kind even when its label says nothing of the sort", async () => {
    const held = await secretFieldsHeld({
      snapshot: '- textbox "Kód" [ref=e6]: 99',
      typedRefs: new Set(),
      probe: realProbe,
    });
    expect(held.fields).toEqual(["Kód"]);
  });

  it("goes ahead on a login where the loop typed the password it was given", async () => {
    const held = await secretFieldsHeld({
      snapshot: PAGE,
      typedRefs: new Set(["e5", "e6", "e7", "e8"]),
      probe: realProbe,
    });
    expect(held.fields).toEqual([]);
  });

  it("holds a block-form password field (with /placeholder) and understands rich SecretFieldVerdict probes", async () => {
    const synthetic = ["sk", "test", "gate0123456789abcdef0123456789abcd"].join("-"); // secret-scan-ok: synthetic test key
    const blockPage = [
      '- textbox "Router address" [ref=e8]:',
      "  - /placeholder: https://router.example.com",
      "  - text: https://router.example.test/v1",
      '- textbox "API key" [ref=e5]:',
      "  - /placeholder: CLIProxyAPI client key",
      `  - text: ${synthetic}`,
    ].join("\n");
    const held = await secretFieldsHeld({
      snapshot: blockPage,
      typedRefs: new Set(),
      probe: async () => ({ e8: { secret: false }, e5: { secret: true } }),
    });
    expect(held.fields).toEqual(["API key"]);
    expect(held.unchecked).toBe(false);
  });
});
