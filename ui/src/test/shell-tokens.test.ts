import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The shell's neutrals (private-repo/1p/plans/ui-shell/decisions/2026-oct/03-sidebar.md, rulings 6 and 7, B23
 * to B27): every token is the per-channel midpoint of ChatGPT's and Claude's
 * values, as an integer-percent HSL triplet consumed as hsl(var(--x)). The
 * navy, the cyan and the indigo accent are retired, so index.css must not
 * reach for them outside a comment.
 */

const css = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8");

/** The first `<selector> {` block at two-space indent (inside @layer base). */
function block(selector: string): string {
  const start = css.indexOf(`\n  ${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThan(-1);
  const end = css.indexOf("\n  }", start);
  return css.slice(start, end);
}

function token(body: string, name: string): string {
  const match = body.match(new RegExp(`--${name}:\\s*([^;]+);`));
  expect(match, `--${name}`).not.toBeNull();
  return match![1].trim();
}

const light = block(":root");
const dark = block(".dark");

describe("the shell's light tokens", () => {
  it.each([
    ["background", "60 25% 98%"],
    ["page", "60 25% 98%"],
    ["card", "0 0% 100%"],
    ["primary", "40 4% 14%"],
    // The soft focus grey, not the primary (operator 2026-10-13, B71).
    ["ring", "40 4% 46%"],
    ["sidebar-background", "48 20% 95%"],
    ["sidebar-primary", "50 10% 88%"],
    ["brand-icon", "40 4% 14%"],
  ])("--%s is %s", (name, value) => {
    expect(token(light, name)).toBe(value);
  });
});

describe("the shell's dark tokens", () => {
  it.each([
    ["background", "60 3% 14%"],
    ["page", "60 3% 14%"],
    ["card", "60 1% 19%"],
    ["primary", "45 10% 92%"],
    ["ring", "45 4% 55%"],
    ["sidebar-background", "60 4% 10%"],
    ["sidebar-primary", "40 3% 22%"],
    ["brand-icon", "45 10% 92%"],
  ])("--%s is %s", (name, value) => {
    expect(token(dark, name)).toBe(value);
  });
});

describe("the retired colours", () => {
  // A comment may still name them (history, a pointer to this test); a
  // declaration may not.
  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("never declares the cyan primary", () => {
    expect(declarations).not.toContain("197 100% 50%");
  });

  it("never reads the navy ramp step", () => {
    expect(declarations).not.toContain("var(--brand-950)");
  });

  it("checks declarations and not comments", () => {
    // Guards the strip above: a comment naming a retired colour must not fail
    // the two checks, so the strip has to take comments out.
    expect("/* 197 100% 50% */ --x: 1;".replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("197 100% 50%");
  });
});
