import { readFileSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { GlobalSettingsDivider } from "@/components/chat-settings/all-chats/GlobalSettingsDivider";
import { block, contrast, over, rgb, token } from "@/test/helpers/token-contrast";

/**
 * Three shared parts that vanished in dark (the page redesigns, 2026-11-15):
 * an unchecked switch, whose track was the --input hairline, 1.2:1 on a dark
 * card; a skeleton, whose opaque --muted is the dark card's own tone; and an
 * outline button, whose --border edge sits under the dark card.
 * Measured here from the tokens, in both themes, on every surface the parts
 * sit on: the page, a card or dialog (--card, --popover), a hovered row
 * (--accent), the sidebar and the Admin menu's ground.
 */

const light = block(":root");
const dark = block(".dark");
const THEMES = [
  ["light", light],
  ["dark", dark],
] as const;
const SURFACES = ["background", "card", "popover", "accent", "sidebar-background", "sidebar-accent", "admin-surface"];

describe("an unchecked switch", () => {
  it("draws its track in --switch-off, not the --input hairline", () => {
    const { getByRole } = render(<Switch aria-label="Off" />);
    const track = getByRole("switch");
    expect(track).toHaveAttribute("data-state", "unchecked");
    expect(track.className).toContain("data-[state=unchecked]:bg-[hsl(var(--switch-off))]");
    expect(track.className).not.toContain("bg-input");
  });

  it.each(THEMES)("reaches 3:1 against every surface it sits on in %s (WCAG 1.4.11)", (_theme, body) => {
    for (const surface of SURFACES) {
      expect(contrast(token(body, "switch-off"), token(body, surface)), `--switch-off on --${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(THEMES)("keeps its thumb readable on the track in %s", (_theme, body) => {
    // The default thumb is the page's tone, the small one the popup's.
    for (const thumb of ["background", "popover"]) {
      expect(contrast(token(body, "switch-off"), token(body, thumb)), `--${thumb} thumb`).toBeGreaterThanOrEqual(3);
    }
  });

  it("measures what index.css states", () => {
    const ratio = (body: string, surface: string) => Math.round(contrast(token(body, "switch-off"), token(body, surface)) * 10) / 10;
    expect(["background", "card", "sidebar-background", "accent"].map((s) => ratio(light, s))).toEqual([4.3, 4.5, 4.1, 3.7]);
    expect(["background", "card", "sidebar-background"].map((s) => ratio(dark, s))).toEqual([4.7, 4, 5.3]);
  });

  it("is drawn in --switch-off by the hand-made Auto pick switch too", () => {
    const source = readFileSync(path.join(process.cwd(), "src/components/settings/AutoPickToggle.tsx"), "utf8");
    expect(source).toContain('"bg-[hsl(var(--switch-off))]"');
    expect(source).not.toContain("bg-input");
  });

  it("was under 3:1 on a card as --input, which is why it changed", () => {
    expect(contrast(token(light, "input"), token(light, "card"))).toBeLessThan(1.3);
    expect(contrast(token(dark, "input"), token(dark, "card"))).toBeLessThan(1.2);
  });
});

describe("an empty checkbox", () => {
  const draw = (disabled = false) => render(<Checkbox aria-label="Auto send" disabled={disabled} />).getByRole("checkbox");

  it("draws its edge in the off switch's --switch-off, not the --input hairline", () => {
    const box = draw();
    expect(box).toHaveAttribute("data-state", "unchecked");
    expect(box.className).toContain("border-[hsl(var(--switch-off))]");
    expect(box.className).not.toContain("border-input");
  });

  it.each(THEMES)("reaches 3:1 against every surface it sits on in %s (WCAG 1.4.11)", (_theme, body) => {
    for (const surface of SURFACES) {
      expect(contrast(token(body, "switch-off"), token(body, surface)), `the edge on --${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(THEMES)("can still be seen when it is disabled in %s, and is fainter than one that can be pressed", (_theme, body) => {
    expect(draw(true).className).toContain("disabled:opacity-50");
    for (const surface of SURFACES) {
      const ground = rgb(token(body, surface));
      const faded = contrast(over(rgb(token(body, "switch-off")), ground, 0.5), ground);
      expect(faded, `the faded edge on --${surface}`).toBeGreaterThanOrEqual(1.7);
      expect(faded, `the faded edge on --${surface}`).toBeLessThan(2.5);
    }
  });

  it.each(THEMES)("shows keyboard focus in %s as a ring of its own, with a gap between it and the edge", (_theme, body) => {
    const box = draw();
    for (const part of ["focus-visible:ring-2", "focus-visible:ring-ring", "focus-visible:ring-offset-2"]) expect(box.className).toContain(part);
    for (const surface of SURFACES) {
      expect(contrast(token(body, "ring"), token(body, surface)), `the ring on --${surface}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("a skeleton", () => {
  const skeletonClass = () => render(<Skeleton />).container.firstElementChild!.className;
  const tintAlpha = () => Number(skeletonClass().match(/\bbg-muted-foreground\/\[(0\.\d+)\]/)?.[1]);

  it("is a tint of the muted text, so it is a step off whatever it sits on", () => {
    expect(tintAlpha(), "bg-muted-foreground/[alpha]").toBeGreaterThan(0);
    expect(skeletonClass()).not.toMatch(/\bbg-muted(\s|$)/);
  });

  it.each(THEMES)("reads on every surface in %s, by about the same step", (_theme, body) => {
    const alpha = tintAlpha();
    const steps = SURFACES.map((surface) => {
      const ground = rgb(token(body, surface));
      return contrast(over(rgb(token(body, "muted-foreground")), ground, alpha), ground);
    });
    for (const [i, step] of steps.entries()) expect(step, `on --${SURFACES[i]}`).toBeGreaterThanOrEqual(1.2);
    expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(0.1);
  });

  it("vanished on a dark card as the opaque --muted, which is why it changed", () => {
    expect(contrast(token(dark, "muted"), token(dark, "card"))).toBeLessThan(1.05);
  });
});

describe("an outline button", () => {
  it("draws its edge in --button-border and its label in the text colour", () => {
    const { getByRole } = render(<Button variant="outline">Flush caches</Button>);
    const button = getByRole("button");
    expect(button.className).toContain("border-[hsl(var(--button-border))]");
    expect(button.className).toContain("text-foreground");
    expect(button.className).not.toMatch(/\bborder-border\b/);
  });

  it("keeps an edge on a card and on the page in both themes", () => {
    const ratio = (body: string, surface: string) => Math.round(contrast(token(body, "button-border"), token(body, surface)) * 10) / 10;
    // Light keeps the inputs' hairline; dark needs the larger step a dark surface asks for.
    expect([ratio(light, "card"), ratio(light, "background")]).toEqual([1.3, 1.2]);
    expect([ratio(dark, "card"), ratio(dark, "popover"), ratio(dark, "background")]).toEqual([1.7, 1.7, 2]);
  });

  it("hovers in --button-hover, not --accent", () => {
    const { getByRole } = render(<Button variant="outline">Flush caches</Button>);
    expect(getByRole("button").className).toContain("hover:bg-[hsl(var(--button-hover))]");
    expect(getByRole("button").className).not.toMatch(/hover:bg-accent\b/);
  });

  it("shows its hover on a card and a dialog in dark, by 1.3:1 or more", () => {
    const ratio = (body: string, surface: string) => Math.round(contrast(token(body, "button-hover"), token(body, surface)) * 10) / 10;
    expect(ratio(dark, "card")).toBeGreaterThanOrEqual(1.3);
    expect(ratio(dark, "popover")).toBeGreaterThanOrEqual(1.3);
    expect([ratio(dark, "card"), ratio(dark, "background")]).toEqual([1.4, 1.7]);
    // Light keeps the Hover tone every other hover takes.
    expect(token(light, "button-hover")).toBe(token(light, "accent"));
    expect(ratio(light, "card")).toBe(1.2);
  });

  it("keeps its hover quieter than its edge in dark, so the edge stays the outline", () => {
    expect(contrast(token(dark, "button-hover"), token(dark, "card"))).toBeLessThan(contrast(token(dark, "button-border"), token(dark, "card")));
  });

  it("keeps its hover stronger than the menu highlight on a dark card, while still quieter than its edge", () => {
    expect(contrast(token(dark, "accent"), token(dark, "card"))).toBeGreaterThanOrEqual(1.2);
    expect(contrast(token(dark, "button-hover"), token(dark, "card"))).toBeGreaterThan(contrast(token(dark, "accent"), token(dark, "card")));
  });

  it("had no edge on a dark card as --border, which is why it changed", () => {
    expect(contrast(token(dark, "border"), token(dark, "card"))).toBeLessThan(1.1);
  });
});

describe("the Global settings divider", () => {
  it("draws its line in --divider, not --border", () => {
    const { container } = render(<GlobalSettingsDivider />);
    const lines = container.querySelectorAll("[data-global-settings-divider] > span.h-px");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.className).toContain("bg-[hsl(var(--divider))]");
      expect(line.className).not.toMatch(/\bbg-border\b/);
    }
  });

  it("reaches 1.5:1 on the chat settings modal's surface in dark, and stays under the edge of a button", () => {
    // The modal is bg-background (frame-layout.ts FRAME_DESKTOP); a card or popover inside it is the lighter step.
    expect(contrast(token(dark, "divider"), token(dark, "background"))).toBeGreaterThanOrEqual(1.5);
    const ratio = (body: string, surface: string) => Math.round(contrast(token(body, "divider"), token(body, surface)) * 10) / 10;
    expect([ratio(dark, "background"), ratio(dark, "card")]).toEqual([1.7, 1.4]);
    expect(contrast(token(dark, "divider"), token(dark, "background"))).toBeLessThan(contrast(token(dark, "button-border"), token(dark, "background")));
  });

  it("is a step past --border in both themes, and was about 1.1:1 on the dark modal as --border", () => {
    for (const body of [light, dark]) {
      expect(contrast(token(body, "divider"), token(body, "background"))).toBeGreaterThan(contrast(token(body, "border"), token(body, "background")));
    }
    expect(contrast(token(dark, "border"), token(dark, "background"))).toBeLessThan(1.15);
  });
});
