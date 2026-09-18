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
    // the chat, and the example prompts with it.
    for (const selector of [".chat-thread-reveal", ".fade-in-soft"]) {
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

  it("every header popover is marked, and the mark backs its content", () => {
    expect(css).toMatch(/:where\(\[data-header-popover\]\) > \* \{\s*background-color: hsl\(var\(--popover\)\);/);
    const users = sourceFiles("src").filter((file) => {
      const source = readFileSync(file, "utf8");
      return source.includes("sideOffset={HEADER_POPOVER_SIDE_OFFSET}");
    });
    expect(users.length).toBeGreaterThanOrEqual(4);
    for (const file of users) expect(readFileSync(file, "utf8"), file).toContain("{...HEADER_POPOVER_MARKER}");
  });

  it("every popup is backed by a square opaque wrapper", () => {
    // Chrome renders subpixel text on a non-root layer only when the layer's
    // background is fully opaque and square. Radix portals every menu,
    // popover, select and tooltip through this one wrapper, so these three
    // declarations together are what keep popup text sharp: the fill on the
    // wrapper, no radius on the content, and no competing background on the
    // content (an opaque one there is measured instead of the wrapper's, and
    // the text goes grey again).
    expect(css).toMatch(/\[data-radix-popper-content-wrapper\] \{\s*background-color: hsl\(var\(--popover\)\);/);
    const content = css.match(/\[data-radix-popper-content-wrapper\] > \[class\] \{([\s\S]*?)\}/);
    expect(content).not.toBeNull();
    expect(content![1]).toContain("background-color: transparent");
    expect(content![1]).toContain("border-radius: 0");
  });

  it("the helper rows dim their description through colour, not element opacity", () => {
    const source = readFileSync("src/components/sidebar/recent-chats/SidebarTeamRows.tsx", "utf8");
    expect(source).toContain("color-mix(in_srgb,currentColor_70%,transparent)");
    expect(source).not.toMatch(/leading-4[^\n]*opacity-/);
  });
});
