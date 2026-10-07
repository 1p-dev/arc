/**
 * The S8 token namespace (BUILD.md, S8 amendment of 2026-10-08): the card
 * tokens live under `.ui-card` with the `--uc-` prefix, with dark values, and
 * no rule reads an un-prefixed app token. Plus the rules the lane file names
 * as the ones that bite: nothing uses `transition: all`, no `will-change` is
 * left on a settled element, text is never dimmed through opacity, and the
 * only loops are the live badge's pulse and the busy spinner.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const raw = readFileSync(path.join(__dirname, "cards.css"), "utf8");
const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");

function block(selector: string): string {
  const start = css.indexOf(selector);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open, close);
}

/** The stylesheet with every `@keyframes` block removed (an animation may fade a decorative ring). */
function withoutKeyframes(text: string): string {
  let out = "";
  let index = 0;
  for (;;) {
    const at = text.indexOf("@keyframes", index);
    if (at < 0) return out + text.slice(index);
    out += text.slice(index, at);
    let depth = 0;
    let cursor = text.indexOf("{", at);
    for (; cursor < text.length; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    index = cursor + 1;
  }
}

/** The names the S8 amendment lists. */
const SEAM = [
  "--uc-bg",
  "--uc-fg",
  "--uc-surface",
  "--uc-muted",
  "--uc-muted-fg",
  "--uc-primary",
  "--uc-primary-fg",
  "--uc-ring",
  "--uc-sh-surface",
  "--uc-sh-raised",
  "--uc-sh-floating",
  "--uc-sh-inner",
  "--uc-sh-chip",
  "--uc-sh-input",
  "--uc-sel-ring",
  "--uc-ease",
  "--uc-radius",
  "--uc-radius-sm",
];
const DARK_ONLY = ["--uc-sh-surface", "--uc-sh-raised", "--uc-sh-floating", "--uc-sh-inner", "--uc-sh-chip", "--uc-sh-input", "--uc-hair", "--uc-hair-strong", "--uc-bg", "--uc-surface"];

describe("cards.css tokens", () => {
  const light = block("\n.ui-card {");
  const dark = block(".dark .ui-card,");

  it("defines every seam token under the .ui-card root", () => {
    for (const token of SEAM) expect(light, token).toContain(`${token}:`);
    expect(light).toMatch(/--uc-radius:\s*17px/);
    expect(light).toMatch(/--uc-radius-sm:\s*12px/);
  });

  it("gives the surfaces, hairlines and tones dark values under the app's theme class and the demo's attribute", () => {
    expect(css).toContain('[data-theme="dark"] .ui-card');
    for (const token of DARK_ONLY) expect(dark, token).toContain(`${token}:`);
  });

  it("derives every colour from the app's semantic variables, never a raw hue", () => {
    const declarations = css.match(/^\s*--uc-(bg|surface|fg|muted|muted-fg|primary|primary-fg|ring|brand|success|warning|info|danger)(-fg|-soft)?\s*:[^;]*;/gm) ?? [];
    expect(declarations.length).toBeGreaterThan(10);
    for (const line of declarations) expect(line).toMatch(/hsl\(var\(--|color-mix\(/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("reads an un-prefixed app token only where the --uc- tokens are defined", () => {
    const outside = css.replace(light, "{}").replace(dark, "{}");
    const reads = outside.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? [];
    expect(reads).toEqual([]);
    const inside = light.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? [];
    expect(inside.length).toBeGreaterThan(5);
  });

  it("scopes every top-level rule under .ui-card", () => {
    const selectors = css.match(/^[^@\s{}][^{}]*\{/gm) ?? [];
    expect(selectors.length).toBeGreaterThan(50);
    for (const selector of selectors) {
      expect(selector.trim(), selector).toMatch(/\.ui-card/);
    }
  });

  it("never uses transition: all, will-change or opacity to dim text", () => {
    expect(css).not.toMatch(/transition:\s*all/);
    expect(css).not.toMatch(/will-change/);
    const dims = withoutKeyframes(css).match(/^\s*opacity:\s*0?\.\d+;/gm) ?? [];
    expect(dims).toEqual([]);
  });

  it("loops only on the live badge's pulse and the busy spinner, and stops under reduced motion", () => {
    const loops = css.match(/animation:[^;]*infinite/g) ?? [];
    expect(loops).toHaveLength(2);
    expect(css).toMatch(/\[data-pulse="true"\][^{]*\{[^}]*animation:[^;]*uc-pulse/);
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toContain("animation: none");
  });

  it("keeps the squircle global and rounds only what must stay a circle", () => {
    expect(css).not.toMatch(/corner-shape:\s*squircle/);
    expect(css).toMatch(/\.uc-round[^{]*\{[^}]*corner-shape: round/);
  });
});
