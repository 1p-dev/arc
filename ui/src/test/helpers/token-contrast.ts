import { readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";

/**
 * Contrast measured from the tokens in index.css, as WCAG computes it, for
 * the tests that hold a colour rule (the focus ring, a switch's track, a
 * skeleton) in both themes without rendering anything.
 */

export const indexCss = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8");

/** The first `<selector> {` block at the given indent. */
export function block(selector: string, indent = "  "): string {
  const start = indexCss.indexOf(`\n${indent}${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThan(-1);
  const end = indexCss.indexOf(`\n${indent}}`, start);
  return indexCss.slice(start, end);
}

export function token(body: string, name: string): string {
  const match = body.match(new RegExp(`--${name}:\\s*([^;]+);`));
  expect(match, `--${name}`).not.toBeNull();
  return match![1].trim();
}

export type Rgb = [number, number, number];

/** An integer-percent HSL triplet ("40 4% 46%") as 0-255 sRGB channels. */
export function rgb(triplet: string): Rgb {
  const [h, s, l] = triplet.replace(/%/g, "").split(/\s+/).map(Number);
  const sat = s / 100;
  const light = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((x) => Math.round(x * 255)) as Rgb;
}

/** `colour` at `alpha` painted over `ground`, as the browser blends it. */
export function over(colour: Rgb, ground: Rgb, alpha: number): Rgb {
  return colour.map((v, i) => Math.round(v * alpha + ground[i] * (1 - alpha))) as Rgb;
}

export function luminance([r, g, b]: Rgb): number {
  const c = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
}

/** The WCAG contrast ratio of two triplets or two sRGB colours. */
export function contrast(a: string | Rgb, b: string | Rgb): number {
  const toRgb = (x: string | Rgb) => (typeof x === "string" ? rgb(x) : x);
  const [hi, lo] = [luminance(toRgb(a)), luminance(toRgb(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
