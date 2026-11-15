import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Who may name the room a phone keeps for itself (private-repo/1p/plans/mobile-shell/, section 02, "who may use
 * them"). The phone's value is read once, into four tokens in index.css (`--safe-top`, `--safe-right`, `--safe-bottom`,
 * `--safe-left`, and Tailwind's `safe-*` spacing keys over them), so the keyboard can zero one for the whole frame and
 * a test can set all four. Three kinds of code then use the tokens: the phone's frame, the overlay primitives, and the
 * full-screen surfaces outside the frame. Everything else sits inside one of those and is already clear, so it names
 * none: about fifty lines in twenty-six files once worked the room out by hand, in six spellings, and the page, the
 * composer and the bar each reserved the bottom inset on their own, which is how sums of one distance drift apart.
 */

/**
 * Where the phone's own value is read: the tokens; the boot splash, which paints before index.css has loaded; and the
 * Viewport card's measure on Development Testing, which reads the insets only to print them.
 */
const READS_THE_PHONE = new Set(["src/index.css", "index.html", "src/lib/viewport-facts.ts"]);

/** The three kinds of code that place things against the phone's room (section 02), and the token file. */
const OWNERS: readonly RegExp[] = [
  // The tokens, html's own paddings for the pages outside the frame, and the installed app's root.
  /^src\/index\.css$/,
  // The phone's frame: its rows, its Menu and its stylesheet.
  /^src\/mobile\//,
  // The overlay primitives: the sheets, the full-screen dialog, the side sheet and the toasts.
  /^src\/components\/ui\/(sheet|drawer|dialog|sonner|modal-portal-layer)\.tsx$/,
  // Full-screen surfaces outside the frame.
  /^src\/components\/ui-cards\/styles\/components\.css$/,
  /^src\/pages\/teams\/TeamChartFullPage\.tsx$/,
  /^src\/components\/CompactLayout\.tsx$/,
  /^src\/pages\/SidekickPanel\.tsx$/,
  /^src\/components\/setup\/GateScreen\.tsx$/,
];

/**
 * Not yet moved: each still spells the phone's room by hand. The list only shrinks, and each entry goes in the commit
 * that moves it onto a token or onto the frame.
 */
const STILL_BY_HAND = new Set([
  "src/components/Layout.tsx",
  "src/components/mobile/BottomTabBar.tsx",
  "src/components/mobile/MobileSidebarDrawer.tsx",
  "src/components/mobile/StatusBarFill.tsx",
  "src/site-assist/SiteAssistMobileTabs.tsx",
  "src/site-assist/SiteAssistPanel.tsx",
  "src/site-assist/SiteAssistButton.tsx",
  "src/components/assistant-ui/thread/composer.tsx",
  "src/components/assistant-ui/thread/chat-controls-placement.ts",
  "src/components/assistant-ui/thread/Thread.tsx",
  "src/components/assistant-ui/thread/RibbonBand.tsx",
  "src/components/ui/sheet.tsx",
  "src/components/ui/sonner.tsx",
  "src/components/RowActionsMenu.tsx",
  "src/components/routing-list/EffortButton.tsx",
  "src/components/chat/model-picker/ModelUseBar.tsx",
  "src/components/memory-providers/ConnectMemorySheet.tsx",
  "src/components/memory-providers/MemoryLastStep.tsx",
  "src/components/settings/used-for/AddProviderLastStep.tsx",
  "src/components/chat-settings/frame-layout.ts",
  "src/pages/projects/FoldSourcesPanel.tsx",
  "src/pages/Index.tsx",
  "src/components/sidebar/account-panel/AccountPanel.tsx",
  "src/components/ui-cards/styles/components.css",
  "src/pages/teams/TeamChartFullPage.tsx",
  "src/components/CompactLayout.tsx",
  "src/pages/SidekickPanel.tsx",
]);

/**
 * Sheets and panels that open over a page and pad themselves, until the sheet primitive with its safe areas built in
 * reaches them (the mobile shell's phase 3, one sheet). They use the tokens meanwhile. The list only shrinks.
 */
const SHEETS_NOT_YET_ON_THE_PRIMITIVE = new Set<string>([]);

const PHONE_VALUE = /env\(\s*safe-area-inset-/;
/** A token by its CSS name, or a Tailwind utility over one of the spacing keys (`pb-safe-bottom`, `top-safe-top`). */
const NAMES_THE_ROOM = /--safe-(?:top|right|bottom|left)\b|[a-z\]]-safe-(?:top|right|bottom|left)\b/;

function sources(): string[] {
  return [
    ...globSync("src/**/*.{ts,tsx,css}", { cwd: process.cwd() }),
    "index.html",
  ]
    .map((file) => file.split("\\").join("/"))
    .filter((file) => !file.startsWith("src/test/") && !/\.test\.tsx?$/.test(file))
    .sort();
}

const isOwner = (file: string) => OWNERS.some((owner) => owner.test(file));

describe("the phone's room", () => {
  const files = sources().map((file) => ({ file, text: readFileSync(file, "utf8") }));

  it("is read from the phone in the token file alone", () => {
    const readers = files
      .filter(({ file, text }) => PHONE_VALUE.test(text) && !READS_THE_PHONE.has(file) && !STILL_BY_HAND.has(file))
      .map(({ file }) => file);
    expect(readers, "read the room through var(--safe-*) or the safe-* spacing keys").toEqual([]);
  });

  it("is named only by the frame, the overlay primitives and the full-screen surfaces", () => {
    const namers = files
      .filter(({ file, text }) => NAMES_THE_ROOM.test(text) || PHONE_VALUE.test(text))
      .map(({ file }) => file)
      .filter((file) => !isOwner(file) && !READS_THE_PHONE.has(file))
      .filter((file) => !SHEETS_NOT_YET_ON_THE_PRIMITIVE.has(file) && !STILL_BY_HAND.has(file));
    expect(namers, "inside the frame a surface is already clear of the phone's room: drop the inset").toEqual([]);
  });

  it("keeps its lists of files not yet moved true, so they only shrink", () => {
    const byFile = new Map(files.map(({ file, text }) => [file, text]));
    for (const file of STILL_BY_HAND) {
      expect(PHONE_VALUE.test(byFile.get(file) ?? ""), `${file} no longer spells it by hand: take it off the list`).toBe(true);
    }
    for (const file of SHEETS_NOT_YET_ON_THE_PRIMITIVE) {
      expect(NAMES_THE_ROOM.test(byFile.get(file) ?? ""), `${file} no longer names a token: take it off the list`).toBe(true);
    }
  });

  it("has its tokens in index.css and its spacing keys in tailwind.config.ts", () => {
    const css = readFileSync("src/index.css", "utf8");
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(css).toContain(`--safe-${side}: env(safe-area-inset-${side}, 0px);`);
    }
    const tailwind = readFileSync("tailwind.config.ts", "utf8");
    for (const side of ["top", "right", "bottom", "left"]) {
      expect(tailwind).toContain(`"safe-${side}": "var(--safe-${side})"`);
    }
  });
});
