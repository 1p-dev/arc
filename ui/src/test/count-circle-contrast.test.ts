import { describe, expect, it } from "vitest";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { block, contrast, over, rgb, token, type Rgb } from "@/test/helpers/token-contrast";

/**
 * The soft count circle (app rail entries, chat list rows and folders, and the
 * Inbox's regular read count): a quiet warm fill built from existing tokens so
 * the number reads at 4.5:1 or better and the circle stays visibly apart from
 * every surface it sits on in both themes, without the stark near-black or
 * near-white primary pill.
 */

const light = block(":root");
const dark = block(".dark");
const THEMES = [
  ["light", light],
  ["dark", dark],
] as const;

/** Parses `bg-[color-mix(in_srgb,hsl(var(--a))_N%,hsl(var(--b)))]` and resolves its opaque sRGB colour. */
function resolveFill(body: string, cls: string): Rgb {
  const match = cls.match(
    /bg-\[color-mix\(in_srgb,hsl\(var\(--([a-z0-9-]+)\)\)_(\d+)%,hsl\(var\(--([a-z0-9-]+)\)\)\)\]/,
  );
  expect(match, "COUNT_CIRCLE_FILL must mix two existing CSS tokens in sRGB").not.toBeNull();
  const [, first, pct, second] = match!;
  return over(rgb(token(body, first)), rgb(token(body, second)), Number(pct) / 100);
}

describe("the soft count circle", () => {
  it("shares one opaque fill with the Inbox's read waiting badge and keeps red for unread", () => {
    expect(INBOX_BADGE_FILL.waiting).toBe(COUNT_CIRCLE_FILL);
    expect(INBOX_BADGE_FILL.unread).toBe("bg-destructive text-destructive-foreground");
    expect(COUNT_CIRCLE_FILL).toContain("text-foreground");
    expect(COUNT_CIRCLE_FILL).not.toMatch(/bg-primary|text-primary-foreground|transparent|opacity|\/\d/);
  });

  it.each(THEMES)("keeps its number at 4.5:1 or better in %s", (_theme, body) => {
    const fill = resolveFill(body, COUNT_CIRCLE_FILL);
    const ink = rgb(token(body, "foreground"));
    expect(contrast(fill, ink)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(THEMES)(
    "stands visibly apart from the sidebar, pale tile, hovered row, lit entry/selected row, and Inbox button in %s",
    (_theme, body) => {
      const fill = resolveFill(body, COUNT_CIRCLE_FILL);
      const surfaces = [
        "sidebar-background",
        "tile-chip",
        "sidebar-accent",
        "sidebar-primary",
        "card",
        "background",
        "accent",
      ];
      for (const surface of surfaces) {
        expect(contrast(fill, token(body, surface)), `circle on --${surface}`).toBeGreaterThanOrEqual(1.3);
      }
    },
  );

  it.each(THEMES)("is genuinely quiet compared to the old primary fill in %s", (_theme, body) => {
    const fill = resolveFill(body, COUNT_CIRCLE_FILL);
    const oldPrimary = contrast(token(body, "primary"), token(body, "sidebar-background"));
    const soft = contrast(fill, token(body, "sidebar-background"));
    expect(oldPrimary).toBeGreaterThan(10);
    expect(soft).toBeLessThan(3);
  });
});
