/**
 * Masking a snapshot by what the page says its fields are: a prefilled
 * password, a one-time code and a card number, with labels in other
 * languages, are blanked as the extension blanks them, and nothing else is.
 */
import { describe, expect, it, vi } from "vitest";
import { maskSecretValues, type SecretFieldProbe } from "./secret-fields.js";

const PAGE = [
  "- form:",
  '  - textbox "Passwort" [ref=e5]: hunter2!',
  '  - textbox "Einmalcode" [ref=e6]: 123456',
  '  - textbox "カード番号" [ref=e7]: 4242424242424242',
  '  - textbox "Vorname" [ref=e8]: Ada',
  '  - textbox "Leer" [ref=e9]',
  "  - 'textbox \"Code: PIN\" [ref=e10]': 9999",
  '  - button "Weiter" [ref=e11]',
].join("\n");
const FIELD_KINDS: Record<string, boolean | null> = { e5: true, e6: true, e7: true, e8: false, e10: true }; // secret-scan-ok: test data, not credentials
const probeOf = (answers: Record<string, boolean | null>): SecretFieldProbe => vi.fn(async () => answers);

describe("masking the secret fields of a snapshot", () => {
  it("blanks a password, a one-time code and a card number, whatever their labels say, and nothing else", async () => {
    const { snapshot, masked } = await maskSecretValues(PAGE, probeOf(FIELD_KINDS));
    expect(masked).toBe(4);
    for (const secret of ["hunter2!", "123456", "4242424242424242", "9999"]) {
      expect(snapshot).not.toContain(secret);
    }
    expect(snapshot).toContain('- textbox "Passwort" [ref=e5]: [masked]');
    expect(snapshot).toContain('- textbox "Einmalcode" [ref=e6]: [masked]');
    expect(snapshot).toContain('- textbox "カード番号" [ref=e7]: [masked]');
    expect(snapshot).toContain("- 'textbox \"Code: PIN\" [ref=e10]': [masked]");
    expect(snapshot).toContain('- textbox "Vorname" [ref=e8]: Ada');
    expect(snapshot).toContain('- textbox "Leer" [ref=e9]');
    expect(snapshot).toContain('- button "Weiter" [ref=e11]');
  });

  it("asks only about fields that hold a value, once each, of the tab it was given", async () => {
    const probe = probeOf(FIELD_KINDS);
    await maskSecretValues(PAGE, probe, "tab-1");
    expect(probe).toHaveBeenCalledWith(["e5", "e6", "e7", "e8", "e10"], "tab-1");
  });

  it("blanks a value the loop typed itself, because it reads the page and not who wrote the value", async () => {
    const typed = '- textbox "Passwort" [ref=e5]: secret_sauce';
    expect((await maskSecretValues(typed, probeOf({ e5: true }))).snapshot).toBe('- textbox "Passwort" [ref=e5]: [masked]');
  });

  it("masks a field the page could not be asked about, and every filled field when the probe fails", async () => {
    const unknown = await maskSecretValues(PAGE, probeOf({ e5: null, e6: false, e7: false, e8: false, e10: false }));
    expect(unknown.snapshot).not.toContain("hunter2!");
    expect(unknown.snapshot).toContain("123456");
    const broken = await maskSecretValues(PAGE, async () => {
      throw new Error("501");
    });
    expect(broken.masked).toBe(5);
    expect(broken.snapshot).not.toMatch(/hunter2|123456|4242|9999|: Ada/);
  });

  it("leaves a snapshot alone where the browser masks its own, and a page with nothing filled", async () => {
    expect((await maskSecretValues(PAGE, async () => null)).snapshot).toBe(PAGE);
    const probe = probeOf({});
    expect((await maskSecretValues('- textbox "Leer" [ref=e9]', probe)).masked).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("masks the fields past the probe's cap rather than read them", async () => {
    const many = Array.from({ length: 205 }, (_, i) => `- textbox "Feld ${i}" [ref=e${i + 1}]: wert${i}`).join("\n");
    const { snapshot } = await maskSecretValues(many, async (refs) => Object.fromEntries(refs.map((ref) => [ref, false])));
    expect(snapshot).toContain("wert0");
    expect(snapshot).not.toContain("wert204");
  });
});
