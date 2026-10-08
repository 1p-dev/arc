import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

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

  it("popups over the header overlay are marked and square; the nub is not painted over", () => {
    expect(css).toMatch(/\[data-radix-popper-content-wrapper\]:has\(> \[data-header-popover\]\) > \[class\] \{\s*border-radius: 0;/);
    // A rule that backed every direct child of a marked popup painted the nub's
    // wrapper span as a white rectangle. The wrapper fill made it redundant.
    expect(css).not.toMatch(/\[data-header-popover\]\) > \*/);
    const users = sourceFiles("src").filter((file) => /sideOffset=\{HEADER_POPOVER_SIDE_OFFSET\}/.test(readFileSync(file, "utf8")));
    expect(users.length).toBeGreaterThanOrEqual(4);
    for (const file of [...users, "src/components/ProjectSelector.tsx"]) {
      expect(readFileSync(file, "utf8"), file).toContain("{...HEADER_POPOVER_MARKER}");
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
});
