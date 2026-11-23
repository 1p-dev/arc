import { existsSync, readFileSync } from "node:fs";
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
// Read from disk: vitest hands a stylesheet to a test as an empty string, `?raw` or not.
const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const app = read("../runtime/assets/apps/arc-live/tokens.css");
const figmaTokens = read("src/styles/figma-tokens.css");
const uiTokens = read("src/index.css");
const appLight = block(app, ROOT);
/** The app's dark rule: on `data-theme`, which the SDK sets from Arc's own theme (`sdk.js`). */
const APP_DARK = /:root\[data-theme="dark"\]\s*\{/;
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

  it("are loaded by the page, with every stylesheet it names", () => {
    const page = read("../runtime/assets/apps/arc-live/index.html");
    const sheets = [...page.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => match[1]);
    expect(sheets[0]).toBe("tokens.css");
    for (const sheet of sheets) expect([sheet, existsSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live", sheet))]).toEqual([sheet, true]);
  });

  it("ship Inter in the app, the face the stylesheet names, with its licence beside it", () => {
    const named = /src:\s*url\("([^"]+\.woff2)"\)/.exec(app)?.[1];
    expect(named).toBe("inter-latin.woff2");
    const font = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live", named as string));
    expect(font.subarray(0, 4).toString("latin1")).toBe("wOF2");
    // The app's files are served up to 1 MB each; a latin subset is a small part of that.
    expect(font.length).toBeLessThan(150_000);
    const licence = read("../runtime/assets/apps/arc-live/inter-OFL.txt");
    expect(licence).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(licence).toContain("The Inter Project Authors");
    expect(/--font:\s*Inter,/.test(app)).toBe(true);
  });
});
