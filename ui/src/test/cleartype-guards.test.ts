import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";

/**
 * Operator report, 2026-09-18: text across the UI looked blurry in Brave on
 * Windows. Zoomed screenshots showed ClearType on some surfaces and greyscale
 * antialiasing on the rest, and a Playwright probe driving the real Windows
 * browser measured each one. Every cause was a way of putting text on a
 * compositor layer without a square-cornered opaque backing. These pin the
 * fixes; the rules are in dev-skills/ui-design, "Text that must look like the
 * page's text".
 */
const css = readFileSync("src/index.css", "utf8");

/** The `animation:` declaration of one class rule. */
function animationOf(selector: string): string {
  const rule = css.match(new RegExp(`\\n${selector.replace(".", "\\.")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1].match(/animation:\s*([^;]+);/)![1];
}

describe("ClearType guards", () => {
  it("entrance fades that wrap text do not hold their layer after they end", () => {
    // `both` kept the whole transcript on a transparent layer for the life of
    // the chat, and the example prompts with it; the progress line's blur-in
    // did the same to the running reply's line (2026-10-08).
    for (const selector of [".chat-thread-reveal", ".fade-in-soft", ".progress-line--appear"]) {
      const animation = animationOf(selector);
      expect(animation).toContain("backwards");
      expect(animation).not.toMatch(/\b(both|forwards)\b/);
    }
  });

  it("the sidebar scrollers carry the sidebar's own solid colour", () => {
    for (const file of ["src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "src/components/sidebar/AdminSidebar.tsx"]) {
      const scrollers = readFileSync(file, "utf8").split("\n").filter((line) => /className="[^"]*overflow-y-auto/.test(line));
      expect(scrollers.length, `${file} scrollers`).toBeGreaterThan(0);
      for (const line of scrollers) expect(line, file).toContain("bg-sidebar");
    }
  });

  it("the floating composer has a square opaque backing inside its pill", () => {
    const rule = css.match(/\.composer-root\[data-composer-active-frame\]::before \{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain("background-color: inherit");
    expect(rule![1]).toContain("z-index: -1");
    expect(css).toMatch(/\.composer-root\[data-composer-active-frame\] \{\s*isolation: isolate;/);
  });

  it("popups are backed from their wrapper by a static fill that waits out the entrance", () => {
    // The wrapper is the layer Chrome measures, so the fill lives there, and it
    // has to be a plain static colour held off by an animation that simply
    // ends. The three ways this went wrong before, each of which shipped or
    // nearly did: a transition (does not run on a freshly inserted element, so
    // the fill stood still behind a zooming panel), a forwards-filling
    // animation (never finishes in Chrome's eyes, text goes grey), and a zoom on
    // the wrapper (scales Radix's positioning offset, popups drift sideways).
    const hold = css.match(/@keyframes popup-fill-hold \{([\s\S]*?)\n\}/);
    expect(hold).not.toBeNull();
    expect(hold![1]).toContain("background-color: transparent");
    const open = css.match(/\[data-radix-popper-content-wrapper\]:has\(> \[data-state="open"\]\) \{([^}]*)\}/);
    expect(open).not.toBeNull();
    expect(open![1]).toContain("background-color: hsl(var(--popover))");
    expect(open![1]).toMatch(/animation: popup-fill-hold \d+ms linear;/);
    for (const rule of css.matchAll(/\[data-radix-popper-content-wrapper\][^{]*\{([^}]*)\}/g)) {
      expect(rule[1]).not.toMatch(/transition|forwards|border-radius: [1-9]|\bscale\b|clip-path/);
    }
  });

  it("the content's own entrance and face are left alone", () => {
    // Nothing may retarget the content's animation or blank its background:
    // the first silently changed how every popup opens, the second made popups
    // see-through while they animated.
    expect(css).not.toMatch(/\[data-radix-popper-content-wrapper\][^{]*> \[[^{]*\{[^}]*(animation-name|--tw-enter-scale|background-color: transparent)/);
  });

  it("popups from the floating row are marked and backed, and keep their rounding", () => {
    // The top bar they squared up against is gone (private-repo/1p/plans/ui-shell/, B1 as
    // overturned), so nothing is square any more and no nub outline is hidden.
    expect(css).not.toContain(":not([data-shell-corner])");
    expect(css).not.toContain("[data-header-popover] [data-popup-arrow]");
    // Their content is backed as well as their wrapper, divs only: a rule that
    // backed every direct child painted the nub's wrapper span as a white
    // rectangle.
    expect(css).toMatch(/:where\(\[data-header-popover\]\) > div \{\s*background-color: hsl\(var\(--popover\)\);/);
    expect(css).not.toMatch(/\[data-header-popover\]\) > \*/);
    for (const file of [
      "src/components/shell/provider-status/ProviderStatusIndicator.tsx",
      "src/components/system-resources/SystemResourcesChip.tsx",
      "src/components/notes/NotesPopover.tsx",
      // The project picker left this list: a popover only on a phone, it is the one sheet there now (mobile shell).
      // The bell left it too: the corner's Inbox icon opens the Inbox panel, not a popover.
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("{...HEADER_POPOVER_MARKER}");
      expect(source, file).toContain('data-shell-corner=""');
      // The corner's own popups hang at its placement, with the nub (B45).
      expect(source, file).toContain(
        "{...CORNER_POPUP_PLACEMENT}",
      );
    }
  });

  it("the corner's popups keep the opaque square wrapper fill, in the page's colour, so their rounding shows (B45)", () => {
    // Any opaque square fill on the wrapper keeps the text sharp; the
    // popover's own colour stood as a pale square at every corner in the dark
    // theme. Measured on 2026-10-12 (headed Chrome, LCD text, both themes):
    // the same ClearType verdict for every run in all five corner popups with
    // the popover-coloured fill and with this one.
    const rule = css.match(/\[data-radix-popper-content-wrapper\]:has\(> \[data-shell-corner\]\[data-state="open"\]\) \{([^}]*)\}/);
    expect(rule, "the corner wrapper rule").not.toBeNull();
    expect(rule![1].trim()).toBe("background-color: hsl(var(--background));");
    // The backed children take the content's rounding at the outer edges:
    // the first div its top corners, the last div (the nub's span comes
    // after it) its bottom ones. Zero specificity, so a child's own wins.
    expect(css).toMatch(/:where\(\[data-shell-corner\]\) > div:first-child \{\s*border-top-left-radius: inherit;\s*border-top-right-radius: inherit;\s*\}/);
    expect(css).toMatch(/:where\(\[data-shell-corner\]\) > div:last-of-type \{\s*border-bottom-left-radius: inherit;\s*border-bottom-right-radius: inherit;\s*\}/);
  });

  it("alert motion plays three times and ends, holding no layer at rest (B50)", () => {
    // .alert-dot-pulse: the provider tile's unread dot (B61).
    for (const selector of [".alert-bell-ripple", ".alert-bell-icon-flash", ".alert-text-pulse", ".alert-dot-pulse"]) {
      const animation = animationOf(selector);
      expect(animation, selector).toMatch(/ 3$/);
      expect(animation, selector).not.toContain("infinite");
      expect(animation, selector).not.toMatch(/\b(both|forwards)\b/);
    }
    const ripple = css.match(/\n\.alert-bell-ripple \{([^}]*)\}/)![1];
    expect(ripple).not.toContain("will-change");
    // The control's ::after ring is gone: nothing can restart a pseudo-element.
    expect(css).not.toContain(".alert-bell-flash");
    for (const file of [
      "src/components/OperatorInbox.tsx",
      "src/components/shell/provider-status/ProviderStatusIndicator.tsx",
      "src/components/system-resources/SystemResourcesChip.tsx",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toContain("alert-bell-flash");
      expect(source, file).not.toContain("animate-pulse");
    }
  });

  it("a popover with an arrow still honours the offset its caller passes", () => {
    // It used to force 0 whenever `arrow` was set, which silently discarded the
    // project dropdown's offset and left it four pixels up inside the header.
    const source = readFileSync("src/components/ui/popover.tsx", "utf8");
    expect(source).toContain("sideOffset={sideOffset ?? (arrow ? 0 : 4)}");
  });

  it("the helper rows dim their description through colour, not element opacity", () => {
    const source = readFileSync("src/components/sidebar/recent-chats/SidebarTeamRows.tsx", "utf8");
    expect(source).toContain("color-mix(in_srgb,currentColor_70%,transparent)");
    expect(source).not.toMatch(/leading-4[^\n]*opacity-/);
  });

  it("the progress line's words are not pinned to a layer at rest", () => {
    // will-change-transform kept the running reply's line greyscale for as
    // long as it showed (measured 2026-10-08); the motion promotes it only while it runs.
    const source = readFileSync("src/components/assistant-ui/thread/ProgressLine.tsx", "utf8");
    const words = source.match(/"progress-line__words[^"]*"/);
    expect(words, "the words' class list").not.toBeNull();
    expect(words![0]).not.toContain("will-change");
  });

  it("the sidebar column's text sits on opaque paint and dims through opaque tones (private-repo/1p/plans/ui-shell/ ruling 4)", () => {
    // The Dashboard row's flow-run count (once on Automations) drew its digits on status-running at 12%.
    const nav = readFileSync("src/components/nav/NavMenu.tsx", "utf8");
    // The Inbox's badge shares the span, with a fill of its own (inbox-badge.ts); every fill is opaque.
    const badge = nav.match(/<span\s+className=\{cn\(\s*"[^"]*min-w-\[18px\][^"]*",[^}]*\)\}\s*>\s*\{badge\.text\}/);
    expect(badge, "the run-count badge").not.toBeNull();
    expect(badge![0]).toContain("badge.fill");
    expect(nav).toContain('fill: "bg-primary text-primary-foreground"');
    expect(Object.values(INBOX_BADGE_FILL)).toEqual(["bg-destructive text-destructive-foreground", "bg-primary text-primary-foreground"]);
    expect(badge![0]).not.toMatch(/bg-\[[^\]]*\/0?\.\d+\)\]|bg-[a-z-]+\/\d+/);
    // The New chat row's scoped-agent suffix (" – Mai") dimmed by alpha on
    // the active row; it takes the opaque muted tone in every state.
    const sidebar = readFileSync("src/components/sidebar/Sidebar.tsx", "utf8");
    expect(sidebar).not.toContain("text-sidebar-primary-foreground/70");
    // Both places that name the agent (the nav node, the pinned row) keep the tone; the pinned row's name is null under All projects.
    expect(sidebar.match(/<span className="text-muted-foreground"> – \{(?:scopedAgentName|newChatAgentName)\}<\/span>/g)).toHaveLength(2);
  });
});
