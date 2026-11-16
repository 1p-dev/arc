/**
 * The Viewport card's facts in words: the groups the card draws and the text
 * its Copy button gives, from one list so the two never disagree.
 */
import type { BoxFact, ViewportFacts } from "@/lib/viewport-facts";

export type FactRow = { label: string; value: string };
export type FactGroup = { title: string; rows: FactRow[] };

/** Whole pixels, with one decimal where the phone reports a fraction. */
export function px(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "unknown";
  return String(Math.round(value * 10) / 10);
}

function box(fact: BoxFact): string {
  if (!fact) return "not on this page";
  return `${px(fact.top)} to ${px(fact.bottom)}, ${px(fact.height)} tall`;
}

function yesNo(value: boolean | null): string {
  if (value === null) return "not reported";
  return value ? "true" : "false";
}

export function viewportFactGroups(facts: ViewportFacts): FactGroup[] {
  const vv = facts.visualViewport;
  return [
    {
      title: "How it runs",
      rows: [
        { label: "Display mode", value: facts.displayMode },
        { label: "navigator.standalone", value: yesNo(facts.navigatorStandalone) },
        { label: "Installed-app class on html", value: yesNo(facts.installedAppClass) },
        { label: "Status-bar style tag", value: facts.statusBarStyle ?? "none" },
        { label: "theme-color", value: facts.themeColours.join(", ") || "none" },
        { label: "App theme", value: facts.appTheme },
        { label: "Phone's light or dark setting", value: facts.phoneScheme },
        { label: "Orientation", value: facts.orientation },
        { label: "Pixel ratio", value: px(facts.pixelRatio) },
      ],
    },
    {
      title: "Screen and window",
      rows: [
        { label: "Screen", value: `${px(facts.screen.width)} by ${px(facts.screen.height)}` },
        { label: "Screen, available height", value: px(facts.screen.availHeight) },
        { label: "window.innerHeight", value: px(facts.inner.height) },
        { label: "window.innerWidth", value: px(facts.inner.width) },
        { label: "html clientHeight", value: px(facts.clientHeight) },
        { label: "html scrollHeight", value: px(facts.scrollHeight) },
        { label: "Visual viewport height", value: vv ? px(vv.height) : "not reported" },
        { label: "Visual viewport offsetTop", value: vv ? px(vv.offsetTop) : "not reported" },
        { label: "Visual viewport pageTop", value: vv ? px(vv.pageTop) : "not reported" },
        { label: "Visual viewport scale", value: vv ? px(vv.scale) : "not reported" },
      ],
    },
    {
      title: "Viewport units",
      rows: [
        { label: "100vh", value: px(facts.units.vh) },
        { label: "100svh", value: px(facts.units.svh) },
        { label: "100lvh", value: px(facts.units.lvh) },
        { label: "100dvh", value: px(facts.units.dvh) },
        { label: "A fixed inset: 0 box", value: box(facts.fixedBox) },
      ],
    },
    {
      title: "Safe-area insets",
      rows: [
        { label: "Top", value: px(facts.insets.top) },
        { label: "Bottom", value: px(facts.insets.bottom) },
        { label: "Left", value: px(facts.insets.left) },
        { label: "Right", value: px(facts.insets.right) },
      ],
    },
    {
      title: "The shell",
      rows: [
        { label: "#root", value: box(facts.root) },
        { label: "The shell", value: box(facts.shell) },
        { label: "The page (main)", value: box(facts.main) },
        { label: "The bottom bar", value: box(facts.bottomBar) },
      ],
    },
  ];
}

/** Plain text for the clipboard, with where and when it was read, to paste into a chat or a note. */
export function formatViewportFacts(facts: ViewportFacts): string {
  const lines = [
    `Viewport facts, ${facts.measuredAt}`,
    `Address: ${facts.address}`,
    `Browser: ${facts.userAgent}`,
  ];
  for (const group of viewportFactGroups(facts)) {
    lines.push("", group.title);
    for (const row of group.rows) lines.push(`${row.label}: ${row.value}`);
  }
  return lines.join("\n");
}
