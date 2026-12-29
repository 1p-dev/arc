import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import resolveConfig from "tailwindcss/resolveConfig";
import { describe, expect, it } from "vitest";
import config from "../../tailwind.config";

// T-09607214975c: Tailwind's content globs previously scanned *.test.ts files,
// turning regexes like `/uc-track[^{]*:focus(?!-visible|-within)/` in cards.test.ts
// into a selectorless `{ visibility: visible !important }` rule that caused an
// esbuild `[css-syntax-error]` warning on every UI production build.
describe("tailwind production utilities CSS", () => {
  it("emits no selectorless CSS rules", async () => {
    const configPath = path.resolve(process.cwd(), "tailwind.config.ts");
    const result = await postcss([tailwindcss(configPath)]).process("@tailwind utilities;", {
      from: path.resolve(process.cwd(), "src/index.css"),
    });

    const bareBraceRules = result.css
      .split("\n")
      .map((line, idx) => ({ line: idx + 1, text: line }))
      .filter(({ text }) => /^\s*\{/.test(text));

    expect(bareBraceRules, "selectorless CSS rules trigger esbuild css-syntax-error warnings").toEqual([]);

    // One-spot text tone mapping: text-destructive/success/warning use --tone-*-fg,
    // while solid fills, borders and *-foreground labels keep their base tokens.
    expect(result.css).toMatch(/\.text-destructive\s*\{[^}]*color:\s*hsl\(var\(--tone-danger-fg\)\)/);
    expect(result.css).toMatch(/\.text-success\s*\{[^}]*color:\s*hsl\(var\(--tone-success-fg\)\)/);
    expect(result.css).toMatch(/\.text-warning\s*\{[^}]*color:\s*hsl\(var\(--tone-warning-fg\)\)/);
    expect(result.css).toMatch(/\.text-destructive-foreground\s*\{[^}]*color:\s*hsl\(var\(--destructive-foreground\)\)/);
    expect(result.css).toMatch(/\.bg-destructive\s*\{[^}]*background-color:\s*hsl\(var\(--destructive\)\)/);
    expect(result.css).toMatch(/\.border-destructive\s*\{[^}]*border-color:\s*hsl\(var\(--destructive\)\)/);
    expect(result.css).toMatch(/\.bg-success\s*\{[^}]*background-color:\s*hsl\(var\(--success\)\)/);
    expect(result.css).toMatch(/\.bg-warning\s*\{[^}]*background-color:\s*hsl\(var\(--warning\)\)/);
  }, 30_000);
});

/**
 * A colour's strength that gives no colour. Neither form is an error anywhere: the badge just has no tint.
 * - `bg-red-600/12`: the theme has no step 12, so Tailwind writes no rule. Write `/[0.12]`.
 * - `bg-[hsl(var(--status-done))/0.12]`: the strength is outside `hsl()`, so the browser drops the value. Write
 *   `bg-[hsl(var(--status-done)/0.12)]`.
 */
const STEPS = new Set(Object.keys(resolveConfig(config).theme.opacity));
const COLOUR_WITH_STEP =
  /(?<![\w-])(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|from|via|to|fill|stroke|divide|outline|shadow|decoration|accent|caret|placeholder)-(?:\[[^\]\s]+\]|[a-z]+(?:-[a-z0-9]+)*)\/(\d+)(?![\w./%])/g;
const FONT_SIZE = /^text-(?:xs|sm|base|lg|\d*xl)\//;
const STRENGTH_OUTSIDE = /-\[(?:hsl|rgb)a?\(var\([^)]*\)\)\s*\/\s*[\d.]+%?\]/g;

function withoutColour(source: string): string[] {
  const noStep = [...source.matchAll(COLOUR_WITH_STEP)].filter((m) => !STEPS.has(m[1]) && !FONT_SIZE.test(m[0]));
  return [...noStep, ...source.matchAll(STRENGTH_OUTSIDE)].map((m) => m[0]);
}

/** Still to fix: kept empty once every colour opacity uses a valid Tailwind step or bracketed alpha. */
const WAITING = new Set<string>([]);

describe("a colour's strength", () => {
  it("finds both forms that give no colour, and leaves the ones that do", () => {
    expect(withoutColour('"bg-red-600/12 hover:bg-brand-icon/8"')).toEqual(["bg-red-600/12", "bg-brand-icon/8"]);
    expect(withoutColour('"bg-[hsl(var(--status-done))/0.12]"')).toEqual(["-[hsl(var(--status-done))/0.12]"]);
    expect(withoutColour('"bg-red-600/15 bg-red-600/[0.12] bg-[hsl(var(--status-done)/0.12)] text-sm/6"')).toEqual([]);
  });

  it("gives a colour wherever the app uses one", () => {
    const src = path.resolve(process.cwd(), "src");
    const found = readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => /\.(tsx?|css)$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file) && !file.startsWith("test/"))
      .filter((file) => !WAITING.has(file))
      .flatMap((file) => withoutColour(readFileSync(path.join(src, file), "utf8")).map((cls) => `${file}: ${cls}`));
    expect(found).toEqual([]);
  });
});
