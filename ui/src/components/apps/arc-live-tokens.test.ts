import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The live arc app's frame is its own document and cannot read the UI's stylesheet, so its `tokens.css` copies the
 * UI's values. A copy drifts silently; this fails when one does, in either theme.
 */

/** The app's own values, which the UI has no token for. */
const APP_ONLY = new Set(["--av-bg-l", "--av-fg-l", "--ease", "--font"]);

/** The declarations of the first rule opened by `opener` (`:root {`, `.dark {`), by brace depth. */
function block(css: string, opener: RegExp): Map<string, string> {
  const start = css.search(opener);
  if (start < 0) throw new Error(`no ${opener} block in: ${JSON.stringify(css.slice(0, 160))}`);
  let depth = 0;
  let end = start;
  for (let i = css.indexOf("{", start); i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    if (css[i] === "}" && (depth -= 1) === 0) {
      end = i;
      break;
    }
  }
  const body = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim().replace(/\s+/g, " ")]));
}

/** A rule's selector standing alone, however the file is spaced. */
const ROOT = /(?:^|[\s{};]):root\s*\{/;
const DARK = /(?:^|[\s{};])\.dark\s*\{/;
/** The app's dark rule: Arc's theme where the app is open, as the SDK sets it on `<html data-theme>`. */
const APP_DARK = /(?:^|[\s{};]):root\[data-theme="dark"\]\s*\{/;
// Read from disk: vitest hands a stylesheet to a test as an empty string, `?raw` or not.
const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const app = read("../runtime/assets/apps/arc-live/tokens.css");
const figmaTokens = read("src/styles/figma-tokens.css");
const uiTokens = read("src/index.css");
const appLight = block(app, ROOT);
const appDark = block(app, APP_DARK);
const uiLight = new Map([...block(figmaTokens, ROOT), ...block(uiTokens, ROOT)]);
const uiDark = block(uiTokens, DARK);

describe("the live arc app's tokens", () => {
  it("are the UI's in the light theme", () => {
    const shared = [...appLight.keys()].filter((name) => !APP_ONLY.has(name));
    expect(shared.length).toBeGreaterThan(20);
    for (const name of shared) expect([name, appLight.get(name)]).toEqual([name, uiLight.get(name)]);
  });

  it("are the UI's in the dark theme", () => {
    const shared = [...appDark.keys()].filter((name) => !APP_ONLY.has(name));
    expect(shared.length).toBeGreaterThan(15);
    for (const name of shared) expect([name, appDark.get(name)]).toEqual([name, uiDark.get(name)]);
  });

  it("follow Arc's theme where the app is open, never the device's own colour scheme", () => {
    // Frank, 25 Nov 2026, 18:57: on a phone whose system is dark and whose Arc is light, the app was dark.
    const sheets = [
      ...readdirSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live"))
        .filter((name) => name.endsWith(".css"))
        .map((name) => `../runtime/assets/apps/arc-live/${name}`),
      "../runtime/assets/apps/org-chart.css",
    ];
    expect(sheets.length).toBeGreaterThanOrEqual(4);
    for (const sheet of sheets) expect([sheet, /prefers-color-scheme/.test(read(sheet))]).toEqual([sheet, false]);
  });

  it("are loaded by the page, with every stylesheet it names", () => {
    const page = read("../runtime/assets/apps/arc-live/index.html");
    const sheets = [...page.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => match[1]);
    expect(sheets[0]).toBe("tokens.css");
    // A sheet under `__ui/` is one Arc ships to every app (`runtime/src/apps/app-ui-assets.ts`), from `runtime/assets/apps/`.
    const where = (sheet: string) =>
      sheet.startsWith("__ui/") ? path.join(process.cwd(), "../runtime/assets/apps", sheet.slice("__ui/".length)) : path.join(process.cwd(), "../runtime/assets/apps/arc-live", sheet);
    for (const sheet of sheets) expect([sheet, existsSync(where(sheet))]).toEqual([sheet, true]);

    // Shipped self-hosted fonts referenced in `tokens.css` (`url("__ui/...")`) must exist in `runtime/assets/apps/`.
    const fonts = [...app.matchAll(/url\(["']?(__ui\/[^"')]+)["']?\)/g)].map((match) => match[1]);
    expect(fonts).toContain("__ui/inter-latin.woff2");
    for (const font of fonts) expect([font, existsSync(where(font))]).toEqual([font, true]);
  });
});
