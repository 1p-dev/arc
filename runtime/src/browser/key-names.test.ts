import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrowserValidationError } from "./errors.js";
import { normalizePressKey, PLAYWRIGHT_NAMED_KEYS } from "./key-names.js";

describe("normalizePressKey: the aliases an agent writes", () => {
  // The fault on mai (2026-10-08 22:47): act press with key "ESC" failed with
  // Playwright's `Unknown key: "ESC"`; the agent had to guess "Escape".
  it.each([
    ["ESC", "Escape"],
    ["Esc", "Escape"],
    ["esc", "Escape"],
    ["Return", "Enter"],
    ["RETURN", "Enter"],
    ["Del", "Delete"],
    ["del", "Delete"],
    ["Spacebar", "Space"],
    ["Space", "Space"],
    ["space", "Space"],
    ["PgUp", "PageUp"],
    ["PgDn", "PageDown"],
    ["pgdn", "PageDown"],
    ["Ctrl", "Control"],
    ["CTRL", "Control"],
    ["Cmd", "Meta"],
    ["Command", "Meta"],
    ["Opt", "Alt"],
    ["Option", "Alt"],
  ])("%s presses %s", (raw, expected) => {
    expect(normalizePressKey(raw)).toBe(expected);
  });

  it.each([
    ["escape", "Escape"],
    ["ENTER", "Enter"],
    ["pagedown", "PageDown"],
    ["arrowdown", "ArrowDown"],
    ["f5", "F5"],
    ["tab", "Tab"],
    ["backspace", "Backspace"],
    ["control", "Control"],
  ])("reads Playwright's own names in any case: %s presses %s", (raw, expected) => {
    expect(normalizePressKey(raw)).toBe(expected);
  });

  it("leaves Playwright's exact spellings and single characters as they are", () => {
    for (const key of [
      "Escape",
      "Enter",
      "ArrowLeft",
      "Control+A",
      "Shift+Tab",
      "a",
      "A",
      "/",
      "+",
      "ControlOrMeta+c",
    ]) {
      expect(normalizePressKey(key)).toBe(key);
    }
  });
});

describe("normalizePressKey: chords", () => {
  it.each([
    ["ctrl+a", "Control+a"],
    ["Ctrl+Shift+T", "Control+Shift+T"],
    ["CMD+SHIFT+p", "Meta+Shift+p"],
    ["opt+ArrowLeft", "Alt+ArrowLeft"],
    ["ctrl + a", "Control+a"],
    ["ctrl+esc", "Control+Escape"],
    ["Ctrl++", "Control++"],
    ["shift+return", "Shift+Enter"],
  ])("%s presses %s", (raw, expected) => {
    expect(normalizePressKey(raw)).toBe(expected);
  });
});

describe("normalizePressKey: a key nothing knows", () => {
  it("fails naming the accepted spelling it most likely meant", () => {
    const attempt = () => normalizePressKey("Escpe");
    expect(attempt).toThrow(BrowserValidationError);
    expect(attempt).toThrow(/^Unknown key "Escpe"\. Did you mean "Escape"\?/);
    expect(attempt).toThrow(/Name keys as Playwright does: Escape, Enter, Tab/);
  });

  it("names the chord the unknown key sat in, before any modifier is pressed", () => {
    expect(() => normalizePressKey("ctrl+Escpe")).toThrow(
      /^Unknown key "Escpe" in "ctrl\+Escpe"\. Did you mean "Escape"\?/,
    );
  });

  it("still names the accepted spelling when nothing is close", () => {
    const attempt = () => normalizePressKey("Hyperdrive");
    expect(attempt).toThrow(/^Unknown key "Hyperdrive"\. Name keys as Playwright does/);
    expect(attempt).not.toThrow(/Did you mean/);
  });

  it("refuses a chord with an empty part and an empty key", () => {
    expect(() => normalizePressKey("ctrl+")).toThrow(/^Key "ctrl\+" has an empty part\. Name keys as Playwright does/);
    expect(() => normalizePressKey("   ")).toThrow(/^key is required$/);
  });

  it("refuses a character the US layout cannot press", () => {
    expect(() => normalizePressKey("é")).toThrow(/^Unknown key "é"/);
  });
});

describe("PLAYWRIGHT_NAMED_KEYS", () => {
  // Read from the playwright-core this runtime runs, so an upgrade that adds,
  // drops or renames a key fails here instead of refusing a real key.
  it("matches the named keys of the installed playwright-core", () => {
    const require = createRequire(import.meta.url);
    const packageRoot = path.dirname(require.resolve("playwright-core/package.json"));
    const bundle = fs.readFileSync(path.join(packageRoot, "lib", "coreBundle.js"), "utf8");
    const start = bundle.indexOf("USKeyboardLayout = {");
    const end = bundle.indexOf("};", start);
    expect(start, "playwright-core no longer bundles USKeyboardLayout where this test looks").toBeGreaterThan(-1);
    const codes = [...bundle.slice(start, end).matchAll(/^\s*"([A-Za-z0-9]+)": \{/gm)].map((match) => match[1]);
    expect(codes.length).toBeGreaterThan(100);
    expect(bundle).toContain('["ShiftLeft", ["Shift"]]');
    expect(bundle).toContain('key === "ControlOrMeta"');

    const expected = [...codes, "Shift", "Control", "Alt", "Meta", "ControlOrMeta"].toSorted();
    expect([...PLAYWRIGHT_NAMED_KEYS].toSorted()).toEqual(expected);
  });
});
