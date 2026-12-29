/**
 * The notice surface (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 65, private-repo/1p/plans/ui-cards/): one rule in
 * `src/index.css` for every notice, warning, error and status message, reached through components/ui/notice.tsx.
 * The rule is the cards' quiet row (private-repo/1p/plans/ui-cards/ `.row`): the surface tier's shadow and
 * no ring, a 12 px radius, 12 by 14 px of padding and 13 px type; a tone colours an accent bar and the icon, never a
 * fill; light and dark.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Notice, NoticeEnd, NoticeText, NoticeTitle, noticeClassName } from "@/components/ui/notice";

const css = readFileSync(path.resolve(__dirname, "../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The body of the first rule whose selector list starts with `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`${selector}`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}
/** The first `:root {` and `.dark {` token blocks. */
const light = rule(":root {");
const dark = rule(".dark {");

describe("the notice component", () => {
  it("names the surface, the tone, the bar and the placement, and nothing else", () => {
    expect(noticeClassName()).toBe("notice");
    expect(noticeClassName({}, false)).toBe("notice-surface");
    expect(noticeClassName({ tone: "warning", accent: true, thread: true })).toBe("notice notice-warning notice-accent notice-thread");
    expect(noticeClassName({ tone: "danger", compact: true })).toBe("notice notice-danger notice-compact");
    expect(noticeClassName({ tone: "info", floating: true }, false)).toBe("notice-surface notice-info notice-floating");
  });

  it("draws its parts in the notice's slots, keeps the caller's role and says its tone", () => {
    render(
      <Notice tone="success" accent role="status" className="mt-2">
        <svg data-testid="icon" />
        <NoticeTitle>Backup finished</NoticeTitle>
        <NoticeText>Saved to the workspace.</NoticeText>
        <NoticeEnd>
          <button type="button">Dismiss</button>
        </NoticeEnd>
      </Notice>,
    );
    const box = screen.getByRole("status");
    expect(box).toHaveClass("notice", "notice-success", "notice-accent", "mt-2");
    expect(box).toHaveAttribute("data-notice", "success");
    expect(screen.getByText("Backup finished")).toHaveClass("notice-title");
    expect(screen.getByText("Saved to the workspace.")).toHaveClass("notice-text");
    expect(screen.getByRole("button", { name: "Dismiss" }).parentElement).toHaveClass("notice-end");
  });

  it("is neutral with no bar by default", () => {
    render(<Notice>Nothing to see</Notice>);
    const box = screen.getByText("Nothing to see");
    expect(box).toHaveAttribute("data-notice", "neutral");
    expect(box.className).toBe("notice");
  });

});

describe("the notice stylesheet", () => {
  it("is the cards' quiet row: the surface tier's shadow, no ring, 12 px round, 12 by 14 px, 13 px type", () => {
    expect(rule(".notice,")).toMatch(/--notice-shadow:\s*var\(--shadow-surface\)/);
    const surface = rule(".toaster [data-sonner-toast].notice-surface");
    expect(surface).toMatch(/box-shadow:\s*var\(--notice-shadow\)/);
    expect(surface).toMatch(/border:\s*0;/);
    expect(surface).toMatch(/border-radius:\s*12px/);
    expect(surface).toMatch(/background:\s*hsl\(var\(--background\)\)/);
    expect(surface).toMatch(/font-size:\s*13px/);
    expect(surface).toMatch(/line-height:\s*1\.5/);
    expect(rule(".notice {")).toMatch(/padding:\s*12px 14px/);
  });

  it("lifts a step in the dark theme, as the cards' surfaces do", () => {
    expect(rule(".dark .notice-surface,")).toMatch(/background:\s*hsl\(var\(--card\)\)/);
  });

  it("colours the bar and the icon by tone, and never fills the box", () => {
    expect(rule(".notice-accent {")).toMatch(/box-shadow:\s*inset 3px 0 0 hsl\(var\(--notice-tone\)\), var\(--notice-shadow\)/);
    for (const tone of ["info", "success", "warning", "danger"]) {
      const body = rule(`.notice-${tone} {`);
      expect(body, tone).toMatch(new RegExp(`--notice-tone:\\s*var\\(--tone-${tone}\\)`));
      expect(body, tone).toMatch(new RegExp(`--notice-icon:\\s*var\\(--tone-${tone}-fg\\)`));
      expect(body, tone).not.toMatch(/background/);
    }
    expect(rule(".notice > svg:first-child,")).toMatch(/color:\s*hsl\(var\(--notice-icon\)\)/);
  });

  it("lets only the first line share its row with the end slot, so the lines under it run to the edge", () => {
    expect(rule(".notice > * {")).toMatch(/grid-column:\s*2 \/ -1/);
    const first = rule(".notice > :first-child:not(svg, .notice-icon, .notice-end),");
    expect(first).toMatch(/grid-column:\s*2;/);
    expect(first).toMatch(/grid-row:\s*1/);
    expect(css).toContain(".notice > :is(svg, .notice-icon):first-child + .notice-end + *");
    expect(rule(".notice > .notice-end {")).toMatch(/grid-column:\s*3/);
  });

  it("takes the floating tier for a toast and the cards' 12 px rhythm in the thread", () => {
    expect(rule(".notice-floating {")).toMatch(/--notice-shadow:\s*var\(--shadow-floating\)/);
    expect(rule(".notice-thread {")).toMatch(/margin-block:\s*12px/);
  });

  it("stacks one-line notices in the thread, where two of them flowed side by side like words", () => {
    expect(rule(".notice-compact.notice-thread {")).toMatch(/display:\s*grid;/);
    // Elsewhere one still sizes to its words within a line.
    expect(rule(".notice-compact {")).toMatch(/display:\s*inline-grid;/);
  });

  it("defines each tone's hue once and its shade for both themes, as the cards' tone text", () => {
    for (const tone of ["info", "success", "warning", "danger"]) {
      expect(light, tone).toMatch(new RegExp(`--tone-${tone}:`));
      expect(light, tone).toMatch(new RegExp(`--tone-${tone}-fg:`));
      expect(dark, tone).toMatch(new RegExp(`--tone-${tone}-fg:`));
      expect(dark, tone).not.toMatch(new RegExp(`--tone-${tone}:`));
    }
    // The cards' 700 shades in light and 400 / lifted warning red in dark (ui-cards/styles/tokens.css, ruling 59)
    expect(light).toMatch(/--tone-info-fg:\s*224\.3 76\.3% 48%/);
    expect(dark).toMatch(/--tone-danger-fg:\s*0 100% 77%/);
  });

  it("keeps the tone defaults off the selector that out-ranks Sonner, so a tone class can replace them", () => {
    expect(rule(".notice,")).toMatch(/--notice-icon:\s*var\(--muted-foreground\)/);
    expect(rule(".toaster [data-sonner-toast].notice-surface")).not.toMatch(/--notice-(tone|icon|shadow):/);
    // Sonner stacks its toasts as absolutely positioned items; a position here out-ranks that and spreads the stack
    expect(rule(".toaster [data-sonner-toast].notice-surface")).not.toMatch(/position:/);
  });

  it("is written once: no second notice rule anywhere in the stylesheet", () => {
    expect(css.match(/^\s*\.notice \{/gm)).toHaveLength(1);
    expect(css.match(/\.notice-accent \{/g)).toHaveLength(1);
  });

  it("spaces consecutive notices in a thread 12 px apart without changing gaps to other rows", () => {
    expect(rule("[data-notice-row] > .notice-thread {")).toMatch(/margin-block:\s*0/);
    expect(rule(".space-y-4 > :is([data-notice-row], .notice-thread) + :is([data-notice-row], .notice-thread) {")).toMatch(
      /margin-top:\s*12px/,
    );
  });
});
