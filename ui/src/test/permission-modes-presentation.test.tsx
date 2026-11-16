/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { Container, FileCode2, Film, GitBranch, Globe, Package, ShieldCheck, ShieldHalf, SlidersHorizontal, SquareTerminal, Trash2, Zap } from "lucide-react";
import { afterEach, describe, expect, it } from "vitest";
import {
  PERMISSION_MODE_ICONS,
  PERMISSION_MODE_TONES,
  PROGRAM_ICONS,
  PermissionModeBadge,
  ProgramIcon,
} from "@/components/permissions/PermissionModeBadge";
import {
  PERMISSION_MODE_PRESENTATION,
  PERMISSION_MODES,
  PROGRAM_ICON_NAMES,
  describeProgram,
  permissionModeLabel,
  permissionTabPath,
  type PermissionModeChoice,
} from "@/lib/permissionModes";

// How the permission modes look, wherever they appear (the Permissions tab,
// the approval card, the notifications panel): section 5 of
// private-repo/1p/plans/exec-approvals/sections/01-the-modes.md. The words and the program
// map are pinned to the runtime canon by
// runtime/src/canon/exec-permission-modes.ui-parity.test.ts; this file pins the
// presentation the plan fixed and checks it reads in both themes.

const CHOICES: PermissionModeChoice[] = [...PERMISSION_MODES, "custom"];

afterEach(() => cleanup());

describe("each mode's icon and colour (plan section 5)", () => {
  it("is the table the operator approved, with darker green and orange in light mode", () => {
    expect(PERMISSION_MODE_PRESENTATION).toEqual({
      conservative: { icon: "ShieldCheck", token: "--permission-conservative", hue: "--status-done", lightHue: "--status-done-600" },
      "most-things": { icon: "ShieldHalf", token: "--permission-most-things", hue: "--status-running", lightHue: "--status-running" },
      everything: { icon: "Zap", token: "--permission-everything", hue: "--accent-orange", lightHue: "--accent-orange-600" },
      custom: { icon: "SlidersHorizontal", token: "--permission-custom", hue: "--accent-purple-400", lightHue: "--accent-purple" },
    });
    expect(PERMISSION_MODE_ICONS).toEqual({
      conservative: ShieldCheck,
      "most-things": ShieldHalf,
      everything: Zap,
      custom: SlidersHorizontal,
    });
  });

  it.each(CHOICES)("colours %s's icon, tint and chosen tile with its own token, and nothing else", (mode) => {
    const token = PERMISSION_MODE_PRESENTATION[mode].token;
    const tone = PERMISSION_MODE_TONES[mode];
    expect(tone).toEqual({
      icon: `text-[hsl(var(${token}))]`,
      tint: `bg-[hsl(var(${token})/0.1)]`,
      // An opaque mix with the card, never an alpha fill under the label, and
      // the ring on top of the surface tier the tile keeps.
      selected: `bg-[color-mix(in_srgb,hsl(var(${token}))_10%,hsl(var(--card)))] shadow-surface ring-[1.5px] ring-[hsl(var(${token})/0.35)]`,
    });
    // An arbitrary shadow with a comma compiles to a shadow colour, so the ring
    // would not draw (found on the dev host, 2026-11-11).
    expect(tone.selected).not.toMatch(/shadow-\[/);
  });

  it("points each mode at the plan's hue in dark mode and its light shade in light mode", () => {
    const { light, dark, palette } = stylesheets();
    const index = readFileSync("src/index.css", "utf8");
    for (const mode of CHOICES) {
      const { token, hue, lightHue } = PERMISSION_MODE_PRESENTATION[mode];
      expect(referenceOf(token, [light]), `light ${mode}`).toBe(lightHue);
      expect(referenceOf(token, [dark, light]), `dark ${mode}`).toBe(hue);
      // The hues themselves are the shared palette's, defined once and never
      // redefined by a theme: only the mode's own variable changes per theme.
      for (const name of new Set([hue, lightHue])) {
        expect(palette.has(name), `${name} is in the palette`).toBe(true);
        expect(index, `${name} is redefined`).not.toMatch(new RegExp(`${name}:`));
      }
    }
  });
});

describe("the mode badge", () => {
  it.each(PERMISSION_MODES)("names %s and colours only its icon", (mode) => {
    render(<PermissionModeBadge mode={mode} />);
    const label = screen.getByText(permissionModeLabel(mode));
    expect(label.className).not.toMatch(/hsl\(var/);
    const icon = label.parentElement?.querySelector(`[data-permission-mode-icon="${mode}"]`);
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("class")).toContain(PERMISSION_MODE_TONES[mode].icon);
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
  });

  it("names the preset a Custom mode came from", () => {
    render(<PermissionModeBadge mode="custom" customFrom="most-things" />);
    expect(screen.getByText("Custom (from Most things)")).toBeInTheDocument();
    expect(permissionModeLabel("custom")).toBe("Custom");
  });

  it("puts the tint behind a chip and nowhere else", () => {
    const { container } = render(<PermissionModeBadge mode="everything" variant="chip" />);
    expect(container.firstElementChild?.className).toContain(PERMISSION_MODE_TONES.everything.tint);
    cleanup();
    const plain = render(<PermissionModeBadge mode="everything" />);
    expect(plain.container.firstElementChild?.className).not.toContain("bg-[");
  });

  it("links to the agent's Permissions tab the same way everywhere", () => {
    expect(permissionTabPath("nova")).toBe("/agents/nova/settings/permissions");
  });
});

describe("program icons", () => {
  it("draws every icon the program map can name", () => {
    expect(Object.keys(PROGRAM_ICONS).sort()).toEqual([...PROGRAM_ICON_NAMES].sort());
    expect(PROGRAM_ICONS).toEqual({ FileCode2, GitBranch, Globe, Film, Container, Package, Trash2, SquareTerminal });
  });

  it.each([
    ["python3", "FileCode2"],
    ["/usr/local/bin/node", "FileCode2"],
    ["gh", "GitBranch"],
    ["rsync", "Globe"],
    ["ffprobe", "Film"],
    ["kubectl", "Container"],
    ["pnpm", "Package"],
    ["rm", "Trash2"],
    ["htop", "SquareTerminal"],
  ])("draws %s as %s", (program, icon) => {
    expect(describeProgram(program).icon).toBe(icon);
    const { container } = render(<ProgramIcon program={program} />);
    expect(container.querySelector(`[data-program-icon="${icon}"]`)).not.toBeNull();
  });
});

// -- Stylesheets and contrast -----------------------------------------------
//
// The operator asked for labels at full contrast in light and dark mode, with
// colour only on icons and tints. This reads the real token values out of the
// stylesheets and measures what a mode's chip draws: the label in the
// foreground colour over the card with the mode's 10% tint.

type Hsl = [number, number, number];

function block(css: string, selector: RegExp): string {
  const start = css.search(selector);
  expect(start, String(selector)).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`unterminated block for ${selector}`);
}

function declarations(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of text.matchAll(/(--[\w-]+):\s*([^;]+);/gu)) {
    map.set(match[1], match[2].replace(/\/\*.*?\*\//gu, "").trim());
  }
  return map;
}

function stylesheets() {
  const palette = declarations(readFileSync("src/styles/figma-tokens.css", "utf8"));
  const index = readFileSync("src/index.css", "utf8");
  return {
    palette,
    light: declarations(block(index, /:root\s*\{/u)),
    dark: declarations(block(index, /\.dark\s*\{/u)),
  };
}

/** `--permission-everything: var(--accent-orange-600)` -> `--accent-orange-600`, in the first scope that sets it. */
function referenceOf(name: string, scopes: Map<string, string>[]): string | null {
  for (const scope of scopes) {
    const value = scope.get(name);
    if (value) return /^var\((--[\w-]+)\)$/u.exec(value)?.[1] ?? null;
  }
  return null;
}

function resolveToken(name: string, scopes: Map<string, string>[]): Hsl {
  for (const scope of scopes) {
    const value = scope.get(name);
    if (!value) continue;
    const reference = /^var\((--[\w-]+)\)$/u.exec(value);
    if (reference) return resolveToken(reference[1], scopes);
    const parts = value.replace(/%/gu, "").split(/\s+/u).map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) return parts as Hsl;
  }
  throw new Error(`cannot resolve ${name}`);
}

function toRgb([h, s, l]: Hsl): [number, number, number] {
  const saturation = s / 100;
  const lightness = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = saturation * Math.min(lightness, 1 - lightness);
  const f = (n: number) => lightness - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}

function luminance(rgb: [number, number, number]): number {
  const channel = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function over(colour: [number, number, number], ground: [number, number, number], alpha: number) {
  return colour.map((c, index) => c * alpha + ground[index] * (1 - alpha)) as [number, number, number];
}

describe("contrast in light and dark mode", () => {
  const { palette, light, dark } = stylesheets();
  const themes = {
    light: [light, palette],
    dark: [dark, light, palette],
  } as const;

  it.each(Object.keys(themes) as Array<keyof typeof themes>)("labels on every mode's tinted chip read at full contrast (%s)", (theme) => {
    const scopes = [...themes[theme]];
    const card = toRgb(resolveToken("--card", scopes));
    const text = toRgb(resolveToken("--foreground", scopes));
    for (const mode of CHOICES) {
      const hue = toRgb(resolveToken(PERMISSION_MODE_PRESENTATION[mode].token, scopes));
      const selected = over(hue, card, 0.1);
      // WCAG AA for normal text is 4.5:1; the labels clear it several times over.
      expect(contrast(text, selected), `${theme} ${mode}`).toBeGreaterThanOrEqual(7);
    }
  });

  it("icons reach 3:1 on the card and on their own tint, in both themes", () => {
    // WCAG asks 3:1 of meaningful graphics. The shared green and orange sat near
    // 2.5:1 on the light card, so light mode draws them a shade darker.
    for (const [theme, scopes] of Object.entries(themes)) {
      const card = toRgb(resolveToken("--card", [...scopes]));
      for (const mode of CHOICES) {
        const hue = toRgb(resolveToken(PERMISSION_MODE_PRESENTATION[mode].token, [...scopes]));
        expect(contrast(hue, card), `${theme} ${mode} on the card`).toBeGreaterThanOrEqual(3);
        expect(contrast(hue, over(hue, card, 0.1)), `${theme} ${mode} on its tint`).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
