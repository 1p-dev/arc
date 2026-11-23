/** @vitest-environment node */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { describe, expect, it, vi } from "vitest";

/**
 * The org chart bundle apps load (`runtime/assets/apps/org-chart.js` and `.css`, built by `vite.apps-ui.config.ts`) is
 * committed, like the SDK beside it, so the runtime serves it with no build of its own. This pins what an app relies on:
 * it is there, it is one classic script that sets `PlayerOneUI.orgChart`, it reaches for nothing the app's CSP refuses
 * and nothing outside its own root, it stays inside its size budget, and it is the build of today's sources.
 */

const assets = path.join(process.cwd(), "../runtime/assets/apps");
const read = (file: string) => readFileSync(path.join(assets, file));

/**
 * The most the script and the stylesheet may weigh gzipped together, in bytes. The 60 KB the plan named was a guess that
 * React alone (45.5 KB gzipped) already takes three quarters of; Preact would save about 40 KB and is not done (23 Nov
 * 2026, asked of the arc UI manager). Raise it only knowing why.
 */
const BUDGET_GZIP_BYTES = 92_000;

describe("the org chart bundle for apps", () => {
  it("is shipped beside the SDK: a script and its styles", () => {
    expect(existsSync(path.join(assets, "org-chart.js"))).toBe(true);
    expect(existsSync(path.join(assets, "org-chart.css"))).toBe(true);
    expect(existsSync(path.join(assets, "sdk.js"))).toBe(true);
  });

  it("is a classic script that sets PlayerOneUI.orgChart, with no import, no export and no eval", () => {
    const js = read("org-chart.js").toString("utf8");
    expect(js).toContain("PlayerOneUI");
    expect(js).toContain("orgChart");
    expect(js).not.toMatch(/^\s*(import|export)\s/m);
    // The app's CSP has no 'unsafe-eval': a script that needs one would break in the frame and nowhere else.
    expect(js).not.toMatch(/\beval\s*\(/);
    expect(js).not.toMatch(/new Function\s*\(/);
    // It reaches for no network of its own (the CSP has `connect-src 'none'` too): the page's app does the talking.
    expect(js).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/);
  });

  it("styles only its own root: no rule on the page's html, body or :root, no reset of every element", () => {
    const css = read("org-chart.css").toString("utf8");
    expect(css).not.toMatch(/(^|[}\s,])(html|body|:root)\s*[{,]/);
    expect(css).not.toMatch(/(^|[}])\*\s*[{,]/);
    expect(css).toContain(".pou");
    // It sets no colour of its own: the tokens are the app's.
    expect(css).not.toMatch(/--(background|foreground|card|muted)\s*:/);
    expect(css).not.toContain("@import");
    expect(css).not.toMatch(/url\(\s*["']?https?:/);
  });

  it("stays inside its size budget, JS and CSS gzipped together", () => {
    const total = gzipSync(read("org-chart.js"), { level: 9 }).length + gzipSync(read("org-chart.css"), { level: 9 }).length;
    expect(total).toBeLessThanOrEqual(BUDGET_GZIP_BYTES);
  });

  it("is the build of the sources as they are: rebuild with `npm run build:apps-ui` after changing the chart", async () => {
    // Vitest runs with NODE_ENV=test, and a build under it takes React's development build (274 KB, not 258 KB, with the
    // dev warnings in), so it would never match what `npm run build:apps-ui` writes. Build as the command does.
    vi.stubEnv("NODE_ENV", "production");
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build({
        configFile: path.join(process.cwd(), "vite.apps-ui.config.ts"),
        logLevel: "silent",
        build: { write: false },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const outputs = (Array.isArray(result) ? result : [result as { output: Array<{ fileName: string; type: string; code?: string; source?: string | Uint8Array }> }]).flatMap((r) => ("output" in r ? r.output : []));
    const built = (name: string) => {
      const out = outputs.find((o) => o.fileName === name);
      if (!out) throw new Error(`the build made no ${name}`);
      return Buffer.from(out.type === "chunk" ? (out.code ?? "") : (out.source as string | Uint8Array));
    };
    expect(built("org-chart.js").equals(read("org-chart.js"))).toBe(true);
    expect(built("org-chart.css").equals(read("org-chart.css"))).toBe(true);
  }, 120_000);
});
