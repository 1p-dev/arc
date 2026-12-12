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
const FIELD_KINDS: Record<string, boolean | null> = { e5: true, e6: true, e7: true, e8: false, e9: false, e10: true }; // secret-scan-ok: test data, not credentials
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

  it("asks about value-bearing and named fields once each, of the tab it was given, with filled fields first", async () => {
    const probe = probeOf(FIELD_KINDS);
    await maskSecretValues(PAGE, probe, "tab-1");
    expect(probe).toHaveBeenCalledWith(
      ["e5", "e6", "e7", "e8", "e10", "e9"],
      "tab-1",
      expect.objectContaining({ e5: { name: "Passwort" }, e9: { name: "Leer" } }),
    );
  });

  it("blanks a value the loop typed itself, because it reads the page and not who wrote the value", async () => {
    const typed = '- textbox "Passwort" [ref=e5]: secret_sauce';
    expect((await maskSecretValues(typed, probeOf({ e5: true }))).snapshot).toBe(
      '- textbox "Passwort" [ref=e5]: [masked]',
    );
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

  it("leaves a snapshot alone where the browser masks its own, and skips unnamed empty fields", async () => {
    expect((await maskSecretValues(PAGE, async () => null)).snapshot).toBe(PAGE);
    const probe = probeOf({});
    expect((await maskSecretValues("- textbox [ref=e9]", probe)).masked).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  describe("block-form fields (Playwright /placeholder YAML blocks) and value-derived accessible names", () => {
    const SYNTHETIC_SK = ["sk", "test", "router9f8e7d6c5b4a3210fedcba9876543210"].join("-"); // secret-scan-ok: synthetic test key
    const SYNTHETIC_AIZA = ["AIza", "SyTestSynthetic0123456789abcdefghijk"].join(""); // secret-scan-ok: synthetic test key
    const SYNTHETIC_HEX40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"; // secret-scan-ok: synthetic test key

    const ROUTER_CARD = [
      '- dialog "Add an account" [ref=e23]:',
      '  - textbox "Router address" [ref=e973]:',
      "    - /placeholder: https://router.example.com",
      "    - text: https://router.example.test/v1",
      '  - textbox "API key" [ref=e978]:',
      "    - /placeholder: CLIProxyAPI client key",
      `    - text: ${SYNTHETIC_SK}`,
      '  - button "Show" [ref=e979]',
    ].join("\n");

    it.each([
      ["sk-shaped key", SYNTHETIC_SK],
      ["AIza-shaped key", SYNTHETIC_AIZA],
      ["40-hex key", SYNTHETIC_HEX40],
    ])(
      "masks a router-card block password field (%s) while keeping static labels and non-secret blocks",
      async (_kind, key) => {
        const page = ROUTER_CARD.replace(SYNTHETIC_SK, key);
        const { snapshot, masked } = await maskSecretValues(page, probeOf({ e973: false, e978: true }));
        expect(masked).toBe(1);
        expect(snapshot).not.toContain(key);
        expect(snapshot).not.toContain(key.slice(0, 8));
        expect(snapshot).toContain('- textbox "API key" [ref=e978]:');
        expect(snapshot).toContain("    - /placeholder: CLIProxyAPI client key");
        expect(snapshot).toContain("    - text: [masked]");
        expect(snapshot).toContain("    - text: https://router.example.test/v1");
      },
    );

    it("fails closed on block-form fields when the probe throws, returns null, or exceeds the ref cap", async () => {
      const broken = await maskSecretValues(ROUTER_CARD, async () => {
        throw new Error("501");
      });
      expect(broken.masked).toBe(2);
      expect(broken.snapshot).not.toContain(SYNTHETIC_SK);
      expect(broken.snapshot).not.toContain("https://router.example.test/v1");
      expect(broken.snapshot).toContain('- textbox "API key" [ref=e978]:');

      const unknown = await maskSecretValues(ROUTER_CARD, probeOf({ e973: false, e978: null }));
      expect(unknown.snapshot).not.toContain(SYNTHETIC_SK);
      expect(unknown.snapshot).toContain("https://router.example.test/v1");

      const many = [
        ...Array.from({ length: 202 }, (_, i) => `- textbox "Feld ${i}" [ref=e${i + 1}]: wert${i}`),
        '- textbox "API key" [ref=e205]:',
        "  - /placeholder: CLIProxyAPI client key",
        `  - text: ${SYNTHETIC_SK}`,
      ].join("\n");
      const capped = await maskSecretValues(many, async (refs) => Object.fromEntries(refs.map((ref) => [ref, false])));
      expect(capped.snapshot).toContain("wert0");
      expect(capped.snapshot).not.toContain(SYNTHETIC_SK);
      expect(capped.snapshot).toContain("  - text: [masked]");
    });

    it("masks a secret field's accessible name when computed from its value, including bare deduplicated lines", async () => {
      const bareDeduplicated = `- textbox "${SYNTHETIC_SK}" [ref=e5]`;
      const maskedBare = await maskSecretValues(bareDeduplicated, async () => ({
        e5: { secret: true, maskName: true },
      }));
      expect(maskedBare.masked).toBe(1);
      expect(maskedBare.snapshot).toBe('- textbox "[masked]" [ref=e5]');
      expect(maskedBare.snapshot).not.toContain(SYNTHETIC_SK);

      const prefixedInline = `- 'textbox "API key: ${SYNTHETIC_AIZA.slice(0, 14)}…" [ref=e6]': ${SYNTHETIC_AIZA}`;
      const maskedInline = await maskSecretValues(prefixedInline, async () => ({
        e6: { secret: true, maskName: true },
      }));
      expect(maskedInline.masked).toBe(1);
      expect(maskedInline.snapshot).toBe('- textbox "[masked]" [ref=e6]: [masked]');
      expect(maskedInline.snapshot).not.toContain(SYNTHETIC_AIZA.slice(0, 8));

      const blockWithDerivedPlaceholder = [
        `- textbox "API key ${SYNTHETIC_HEX40.slice(0, 12)}" [ref=e7]:`,
        `  - /placeholder: ${SYNTHETIC_HEX40}`,
        `  - text: ${SYNTHETIC_HEX40}`,
      ].join("\n");
      const maskedBlock = await maskSecretValues(blockWithDerivedPlaceholder, async () => ({
        e7: { secret: true, maskName: true, maskPlaceholder: true },
      }));
      expect(maskedBlock.masked).toBe(1);
      expect(maskedBlock.snapshot).not.toContain(SYNTHETIC_HEX40.slice(0, 8));
      expect(maskedBlock.snapshot).toContain('- textbox "[masked]" [ref=e7]:');
      expect(maskedBlock.snapshot).toContain("  - /placeholder: [masked]");
      expect(maskedBlock.snapshot).toContain("  - text: [masked]");
    });

    it("preserves a confirmed static label (maskName: false) even when the typed value starts with that label", async () => {
      const valueStartingWithLabel = `Password-${SYNTHETIC_SK}`;
      const snap = `- textbox "Password" [ref=e5]: ${valueStartingWithLabel}`;
      const kept = await maskSecretValues(snap, async () => ({
        e5: { secret: true, maskName: false },
      }));
      expect(kept.masked).toBe(1);
      expect(kept.snapshot).toBe('- textbox "Password" [ref=e5]: [masked]');
      expect(kept.snapshot).not.toContain(SYNTHETIC_SK);

      // Without an explicit maskName: false clearance (e.g. probe failed closed), still masks the label.
      const failClosed = await maskSecretValues(snap, async () => ({ e5: null }));
      expect(failClosed.snapshot).toBe('- textbox "[masked]" [ref=e5]: [masked]');
    });
  });

  it("masks the fields past the probe's cap rather than read them", async () => {
    const many = Array.from({ length: 205 }, (_, i) => `- textbox "Feld ${i}" [ref=e${i + 1}]: wert${i}`).join("\n");
    const { snapshot } = await maskSecretValues(many, async (refs) =>
      Object.fromEntries(refs.map((ref) => [ref, false])),
    );
    expect(snapshot).toContain("wert0");
    expect(snapshot).not.toContain("wert204");
  });

  describe("the existing-session (Chrome MCP) format, which prints the value after the ref", () => {
    const MCP = [
      '- textbox "Code" [ref=e5] value="123456"',
      '- textbox "Karte: Nummer" [ref=e6] value="4242: 4242" description="16 digits"',
      '- textbox "Vorname" [ref=e7] value="Ada"',
      '- textbox "Leer" [ref=e8]',
      '- heading "Willkommen" [ref=e9] value="Konto"',
    ].join("\n");

    it("masks every value of a value role, with no probe to ask, and keeps the rest", async () => {
      const probe = vi.fn(async () => ({}));
      const { snapshot, masked } = await maskSecretValues(MCP, probe);
      expect(masked).toBe(3);
      expect(snapshot).not.toMatch(/123456|4242|"Ada"/);
      expect(snapshot).toContain('- textbox "Code" [ref=e5] value="[masked]"');
      expect(snapshot).toContain('- textbox "Karte: Nummer" [ref=e6] value="[masked]" description="16 digits"');
      expect(snapshot).toContain('- heading "Willkommen" [ref=e9] value="Konto"');
      expect(snapshot).toContain('- textbox "Leer" [ref=e8]');
    });

    it("also masks Chrome MCP name and description when they echo text derived from value", async () => {
      const synthetic = ["sk", "test", "mcp0123456789abcdef0123456789abcdef"].join("-"); // secret-scan-ok: synthetic test key
      const derived = `- textbox "API key ${synthetic.slice(0, 14)}" [ref=e5] value="${synthetic}" description="Entered ${synthetic.slice(-10)}"`;
      const { snapshot, masked } = await maskSecretValues(
        derived,
        vi.fn(async () => ({})),
      );
      expect(masked).toBe(1);
      expect(snapshot).not.toContain(synthetic.slice(0, 8));
      expect(snapshot).not.toContain(synthetic.slice(-8));
      expect(snapshot).toBe('- textbox "[masked]" [ref=e5] value="[masked]" description="[masked]"');
    });
  });
});
