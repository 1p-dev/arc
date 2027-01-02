import { describe, expect, it } from "vitest";
import { block, contrast, indexCss as css, luminance, rgb, token } from "@/test/helpers/token-contrast";

/**
 * The global keyboard ring (`:focus-visible` in index.css) reaches the 3:1 a
 * focus indicator needs against what it sits on (WCAG 1.4.11). It was --ring
 * at 30%, about 1.9:1 in light and 2.4:1 in dark (the 2026-10-13 audit,
 * dev-skills/accessibility); it is now a solid mid-grey, --focus-ring,
 * measured here from the tokens against the page, the card and the sidebar,
 * and the sidebar's hover and active rows, in both themes. Solid, so nothing
 * is blended (private-repo/1p/plans/ui-shell/ ruling 4).
 */

const light = block(":root");
const dark = block(".dark");

describe("the global focus ring", () => {
  it("is drawn solid in --focus-ring, never --ring with alpha", () => {
    const rule = css.match(/\n {2}:focus-visible \{([^}]*)\}/);
    expect(rule, ":focus-visible rule").not.toBeNull();
    expect(rule![1]).toMatch(/outline:\s*2px solid hsl\(var\(--focus-ring\)\);/);
    expect(rule![1]).not.toMatch(/\/\s*0?\.\d/);
  });

  // --accent is a focused menu item's fill, which the ring sits on inside the
  // item (dropdown-menu.tsx, MENU_ITEM_FOCUS); the sidebar's hover and active
  // tones are the fills it sits on inside a sidebar row.
  it.each([
    ["light", light, ["background", "card", "popover", "accent", "sidebar-background", "sidebar-accent", "sidebar-primary"]],
    ["dark", dark, ["background", "card", "popover", "accent", "sidebar-background", "sidebar-accent", "sidebar-primary"]],
  ] as const)("reaches 3:1 against every surface it sits on in %s", (_theme, body, surfaces) => {
    const ring = token(body, "focus-ring");
    for (const surface of surfaces) {
      expect(contrast(ring, token(body, surface)), `--focus-ring on --${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("measures what the comments and the skill state", () => {
    // index.css and dev-skills/accessibility quote these figures; keep them true.
    const ratio = (body: string, surface: string) => Math.round(contrast(token(body, "focus-ring"), token(body, surface)) * 10) / 10;
    expect([ratio(light, "background"), ratio(light, "card"), ratio(light, "sidebar-background")]).toEqual([4.3, 4.5, 4.1]);
    expect([ratio(dark, "background"), ratio(dark, "card"), ratio(dark, "sidebar-background")]).toEqual([4.7, 4, 5.3]);
  });

  it("is needed on a menu item and still clears 3:1 over the visible highlight fill", () => {
    // The focused item's --accent against the menu's --popover: 1.2:1 in both
    // themes so pointer hover reads clearly, while the focus ring keeps 3:1+.
    const fill = (body: string) => contrast(token(body, "accent"), token(body, "popover"));
    expect(Math.round(fill(light) * 10) / 10).toBe(1.2);
    expect(Math.round(fill(dark) * 10) / 10).toBe(1.2);
    const ring = (body: string) => Math.round(contrast(token(body, "focus-ring"), token(body, "accent")) * 10) / 10;
    expect([ring(light), ring(dark)]).toEqual([3.7, 3.3]);
  });

  it("stays softer than the text, so it reads as a ring and not a frame", () => {
    for (const body of [light, dark]) {
      const ring = token(body, "focus-ring");
      expect(contrast(ring, token(body, "background"))).toBeLessThan(contrast(token(body, "foreground"), token(body, "background")) / 2);
    }
  });

  it("reaches 3:1 on the Admin menu's ground and its toggle's hover, in both themes", () => {
    // The Admin menu takes its ground and hover tone from --admin-surface and
    // keeps the theme's own ring (operator, 2026-11-15: no dark surface).
    const admin = block('[data-nav-variant="admin"]');
    expect(token(admin, "sidebar-background")).toBe("var(--admin-surface)");
    expect(token(admin, "sidebar-accent")).toBe("var(--admin-surface-hover)");
    expect(admin).not.toMatch(/--focus-ring:/);
    for (const [theme, body] of [["light", light], ["dark", dark]] as const) {
      for (const surface of ["admin-surface", "admin-surface-hover"]) {
        expect(contrast(token(body, "focus-ring"), token(body, surface)), `${theme} --${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("is redefined for the phone login's dark scope", () => {
    const auth = block(".auth-mobile-dark", "    ");
    for (const surface of ["background", "card"]) {
      expect(contrast(token(auth, "focus-ring"), token(auth, surface)), `auth --${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("was under 3:1 as --ring at 30%, which is why it changed", () => {
    // The old ring, blended over each theme's page, as the audit measured it.
    const blend = (ring: string, surface: string) => {
      const [r, s] = [rgb(ring), rgb(surface)];
      return r.map((v, i) => Math.round(v * 0.3 + s[i] * 0.7)) as [number, number, number];
    };
    const old = (body: string) => {
      const mix = blend(token(body, "ring"), token(body, "background"));
      const [hi, lo] = [luminance(mix), luminance(rgb(token(body, "background")))].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    expect(old(light)).toBeLessThan(3);
    expect(old(dark)).toBeLessThan(3);
  });
});

describe("the Admin menu's text", () => {
  // Operator, 2026-11-15: "the text is a bit faint". A page's row reads
  // comfortably on the menu's ground in both themes, and the current page,
  // in the full text colour, stays the strongest.
  it.each([
    ["light", light],
    ["dark", dark],
  ] as const)("reads at 4.5:1 or better in %s, under the current page's contrast", (_theme, body) => {
    const ground = token(body, "admin-surface");
    const row = contrast(token(body, "admin-row-foreground"), ground);
    const current = contrast(token(body, "sidebar-foreground"), ground);
    expect(row).toBeGreaterThanOrEqual(4.5);
    expect(current).toBeGreaterThan(row);
  });
});
