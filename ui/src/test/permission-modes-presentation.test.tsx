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
// planning/exec-approvals/agent-permission-modes.md. The words and the program
// map are pinned to the runtime canon by
// runtime/src/canon/exec-permission-modes.ui-parity.test.ts; this file pins the
// presentation the plan fixed and checks it reads in both themes.

const CHOICES: PermissionModeChoice[] = [...PERMISSION_MODES, "custom"];

afterEach(() => cleanup());

describe("each mode's icon and colour (plan section 5)", () => {
  it("is the table the operator approved", () => {
    expect(PERMISSION_MODE_PRESENTATION).toEqual({
      conservative: { icon: "ShieldCheck", token: "--status-done" },
      "most-things": { icon: "ShieldHalf", token: "--status-running" },
      everything: { icon: "Zap", token: "--accent-orange" },
      custom: { icon: "SlidersHorizontal", token: "--accent-purple" },
    });
    expect(PERMISSION_MODE_ICONS).toEqual({
      conservative: ShieldCheck,
      "most-things": ShieldHalf,
      everything: Zap,
      custom: SlidersHorizontal,
    });
  });

  it.each(CHOICES)("colours %s's icon, ring and tint with its own token, and nothing else", (mode) => {
    const token = PERMISSION_MODE_PRESENTATION[mode].token;
    const tone = PERMISSION_MODE_TONES[mode];
    expect(tone.icon).toBe(`text-[hsl(var(${token}))]`);
    expect(tone.ring).toBe(`ring-[hsl(var(${token}))]`);
    expect(tone.tint).toBe(`bg-[hsl(var(${token})/0.1)]`);
  });

  it("uses fixed hues that dark mode does not redefine", () => {
    const css = readFileSync("src/styles/figma-tokens.css", "utf8");
    const index = readFileSync("src/index.css", "utf8");
    for (const mode of CHOICES) {
      const token = PERMISSION_MODE_PRESENTATION[mode].token;
      expect(css.match(new RegExp(`${token}:\\s*\\d`, "gu")), `${token} is defined once`).toHaveLength(1);
      expect(index, `${token} is redefined`).not.toMatch(new RegExp(`${token}:`));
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
    expect(permissionTabPath("nova")).toBe("/agents/nova/advanced/permissions");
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

// -- Contrast ---------------------------------------------------------------
//
// The operator asked for labels at full contrast in light and dark mode, with
// colour only on icons, rings and tints. This reads the real token values out
// of the stylesheets and measures what a selected segment draws: the label in
// the foreground colour over the card with the mode's 10% tint.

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
  const tokens = declarations(readFileSync("src/styles/figma-tokens.css", "utf8"));
  const index = readFileSync("src/index.css", "utf8");
  const light = declarations(block(index, /:root\s*\{/u));
  const dark = declarations(block(index, /\.dark\s*\{/u));
  const themes = {
    light: [light, tokens],
    dark: [dark, light, tokens],
  } as const;

  it.each(Object.keys(themes) as Array<keyof typeof themes>)("labels on every selected segment read at full contrast (%s)", (theme) => {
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

  it("icons stand out from the card in dark mode, and never carry the meaning alone in light mode", () => {
    for (const [theme, scopes] of Object.entries(themes)) {
      const card = toRgb(resolveToken("--card", [...scopes]));
      for (const mode of CHOICES) {
        const hue = toRgb(resolveToken(PERMISSION_MODE_PRESENTATION[mode].token, [...scopes]));
        const ratio = contrast(hue, card);
        // Dark mode: every icon clears the 3:1 WCAG asks of meaningful graphics.
        // Light mode: green and orange sit near 2.5:1 on the pale card, which is
        // acceptable only because the icon is always drawn beside its label (the
        // badge tests above) and the selected segment also changes weight and
        // aria-checked. The floor catches a paler token creeping in.
        expect(ratio, `${theme} ${mode}`).toBeGreaterThanOrEqual(theme === "dark" ? 3 : 2.2);
      }
    }
  });
});
