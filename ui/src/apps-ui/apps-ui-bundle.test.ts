/** @vitest-environment node */
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { describe, expect, it, vi } from "vitest";
import tailwind from "../../tailwind.apps-ui.config";

/**
 * The org chart bundle apps load (`runtime/assets/apps/org-chart.js` and `.css`, built by `vite.apps-ui.config.ts`) is
 * committed, like the SDK beside it, so the runtime serves it with no build of its own. This pins what an app relies on:
 * it is there, it is one classic script that sets `PlayerOneUI.orgChart` and the question readers beside it, it reaches
 * for nothing the app's CSP refuses and nothing outside its own root, it stays inside its size budget, and it is the
 * build of today's sources.
 */

const assets = path.join(process.cwd(), "../runtime/assets/apps");
const read = (file: string) => readFileSync(path.join(assets, file));

/**
 * The most the script and the stylesheet may weigh gzipped together, in bytes. The 60 KB the plan named was a guess that
 * React alone (45.5 KB gzipped) already takes three quarters of; Preact would save about 40 KB and is not done (23 Nov
 * 2026, asked of the arc UI manager). Raise it only knowing why: 92 KB became 96 KB on 26 Nov 2026 (A-1126-29), when the
 * bundle took the question readers Live arc draws its question cards with (`question-readers.ts`) and the links'
 * allow-list they check against, about 4 KB, for 95.1 KB in all.
 */
const BUDGET_GZIP_BYTES = 96_000;

/** The bundle's own source files that Tailwind need not scan, since none carries a class name (a hook, a number, a helper). */
const CLASS_FREE: string[] = [
  "src/components/pan-zoom.ts",
  "src/components/usePanZoom.ts",
  "src/components/name-popup-intent.ts",
  "src/components/ui/fresh-hover-intent.ts",
  "src/hooks/use-viewport.ts",
  "src/lib/reduced-motion.ts",
  "src/lib/utils.ts",
  // The question readers (`question-readers.ts`) and the cards' link allow-list they ask.
  "src/lib/question-text.ts",
  "src/lib/question-choices.ts",
  "src/components/ui-cards/components/link-policy.ts",
];

describe("the org chart bundle for apps", () => {
  it("is shipped beside the SDK: a script and its styles", () => {
    expect(existsSync(path.join(assets, "org-chart.js"))).toBe(true);
    expect(existsSync(path.join(assets, "org-chart.css"))).toBe(true);
    expect(existsSync(path.join(assets, "sdk.js"))).toBe(true);
  });

  it("is a classic script that sets PlayerOneUI.orgChart and the question readers, with no import, no export and no eval", () => {
    const js = read("org-chart.js").toString("utf8");
    expect(js).toContain("PlayerOneUI");
    expect(js).toContain("orgChart");
    // Live arc's question cards read these (`arc-live/question.js`); without them they fall back to plain text.
    expect(js).toContain("questionText");
    expect(js).toContain("questionChoices");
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

  // Frank, 25 Nov 2026: in an app a node had no padding, so the line under a division touched its text. `.pou button`
  // and `.pou ul` outranked the chart's own `p-2` and `p-3`; the reset is at no specificity now.
  it("resets under the chart's classes, never over them: every reset rule is at no specificity", () => {
    const css = read("org-chart.css").toString("utf8");
    expect(css).not.toMatch(/\.pou\s+(button|ul|img)\s*[{,]/);
    // Every selector of the rule that sets box-sizing and the border reset is wrapped in :where.
    const boxRules = [...css.matchAll(/([^{}]+)\{[^}]*box-sizing:border-box/g)].map((match) => match[1]);
    expect(boxRules.length).toBeGreaterThan(0);
    for (const selectors of boxRules) for (const selector of selectors.split(/,(?![^(]*\))/)) expect(selector.trim()).toMatch(/^:where\(/);
    expect(css).toMatch(/:where\([^)]*\.pou[^)]*\)\s*:where\(button\)\s*\{[^}]*padding:0/);
    expect(css).toMatch(/:where\([^)]*\.pou[^)]*\)\s*:where\(ul\)\s*\{[^}]*padding:0/);
  });

  // Frank, 25 Nov 2026, 15:03 and 15:04: in an app the connectors were stubs that never joined, and the browser's own
  // scroll bars showed round the thin overlay one. Both rules are the web UI's base and index.css, which apps lack.
  it("gives the chart's pseudo-elements their content, so the connectors are drawn in an app", () => {
    const css = read("org-chart.css").toString("utf8");
    expect(css).toMatch(/:before[^{]*\{[^}]*--tw-content:\s*""/);
  });

  it("hides the browser's scroll bars as the web UI does, with the same rule as index.css", () => {
    const css = read("org-chart.css").toString("utf8");
    expect(css).toMatch(/\.scrollbar-none[^{]*\{[^}]*scrollbar-width:none/);
    expect(css).toMatch(/\.scrollbar-none::-webkit-scrollbar[^{]*\{[^}]*display:none/);
    const web = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8");
    expect(web).toMatch(/\.scrollbar-none \{\s*-ms-overflow-style: none;\s*scrollbar-width: none;\s*\}/);
    expect(web).toMatch(/\.scrollbar-none::-webkit-scrollbar \{\s*display: none;\s*\}/);
  });

  it("draws every corner as a squircle, and leaves a circle a circle (dev-skills/ui-tokens, ui-surfaces)", () => {
    const css = read("org-chart.css").toString("utf8");
    const squircle = css.indexOf("corner-shape:squircle");
    const round = css.indexOf("corner-shape:round");
    expect(squircle, "the squircle rule is in the stylesheet").toBeGreaterThan(-1);
    expect(round, "the faces' round opt-out is too").toBeGreaterThan(-1);
    // The utilities come after the base rule, so a face that says round wins over the squircle.
    expect(squircle).toBeLessThan(round);
    // Under the chart's root and the modal layer the full page lives in, for every element and pseudo-element.
    expect(css).toMatch(/\.pou\s*\*\s*,[^{]*\[data-player-one-modal-layer\][^{]*\{[^}]*corner-shape:squircle/);
  });

  it("stays inside its size budget, JS and CSS gzipped together", () => {
    const total = gzipSync(read("org-chart.js"), { level: 9 }).length + gzipSync(read("org-chart.css"), { level: 9 }).length;
    expect(total).toBeLessThanOrEqual(BUDGET_GZIP_BYTES);
  });

  it("is the build of the sources as they are, and styles every file that has a class", async () => {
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
    type Output = { fileName: string; type: string; code?: string; source?: string | Uint8Array; modules?: Record<string, { renderedLength?: number }> };
    const outputs = (Array.isArray(result) ? result : [result as { output: Output[] }]).flatMap((r) => ("output" in r ? (r.output as Output[]) : []));
    const built = (name: string) => {
      const out = outputs.find((o) => o.fileName === name);
      if (!out) throw new Error(`the build made no ${name}`);
      return Buffer.from(out.type === "chunk" ? (out.code ?? "") : (out.source as string | Uint8Array));
    };
    const stale = "The committed org chart bundle is not the build of the sources. From ui/ run `npm run build:apps-ui` and commit runtime/assets/apps/org-chart.js and org-chart.css.";
    expect(built("org-chart.js").equals(read("org-chart.js")), stale).toBe(true);
    expect(built("org-chart.css").equals(read("org-chart.css")), stale).toBe(true);

    // The stylesheet is made from the class names Tailwind finds in `tailwind.apps-ui.config.ts`'s content list, which is
    // kept by hand: a file the chart comes to import that is in neither list would ship unstyled, and the byte check
    // above would still pass. So every source file in the bundle is either scanned, or named here as one with no class.
    const scanned = new Set(
      (tailwind.content as string[]).flatMap((pattern) => globSync(pattern, { cwd: process.cwd() }).map((file) => path.resolve(process.cwd(), file))),
    );
    const src = path.join(process.cwd(), "src") + path.sep;
    const inBundle = outputs
      .filter((o) => o.type === "chunk")
      // A module that renders nothing into the bundle (a barrel of re-exports, such as `ui-cards/host/canon.ts`) has no
      // class to scan.
      .flatMap((o) => Object.entries(o.modules ?? {}).filter(([, rendered]) => (rendered.renderedLength ?? 1) > 0).map(([id]) => id))
      .filter((id) => id.startsWith(src))
      .map((id) => id.split("?")[0])
      // The stylesheet's own source is not scanned for classes: it is the rules.
      .filter((file) => /\.tsx?$/.test(file));
    const unscanned = [...new Set(inBundle)].filter((file) => !scanned.has(file)).map((file) => path.relative(process.cwd(), file));
    expect(
      unscanned.filter((file) => !CLASS_FREE.includes(file)),
      "a file in the bundle that Tailwind does not scan: add it to `content` in tailwind.apps-ui.config.ts if it has class names, or to CLASS_FREE in this test if it has none",
    ).toEqual([]);
    expect(
      CLASS_FREE.filter((file) => !unscanned.includes(file)),
      "CLASS_FREE names a file that is no longer in the bundle, or is scanned now: drop it",
    ).toEqual([]);
  }, 120_000);
});
