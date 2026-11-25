import { afterEach, describe, expect, it } from "vitest";
import { clearArcLiveGlobals, pinTimeZone, runArcLiveScripts } from "@/components/apps/arc-live.test-helpers";
import { humanStamp, humanTime } from "@/lib/human-time";

/**
 * Human time has two homes that cannot import one another: the UI's `src/lib/human-time.ts` (the Organisation pop-up)
 * and the live arc app's `dom.js` (plain script, served unbuilt). This runs the app's own file in the test's window and
 * holds both to the same words for every moment of one table, at a fixed now in a fixed zone.
 */

// Frank's zone. The moments are made from local fields too, so the table holds in a zone the pin did not reach.
pinTimeZone("Europe/Malta");

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** Wednesday 25 Nov 2026, 14:21:05, local. */
const NOW = new Date(2026, 10, 25, 14, 21, 5).getTime();

type Dom = {
  when: (ms: number, now: number) => string;
  stamp: (ms: number) => string;
  span: (ms: number, now: number) => string;
  time: (ms: number, now: number, prefix?: string) => HTMLTimeElement;
  setTime: (el: Element, ms: number | null, now: number, prefix?: string) => Element;
  retime: (root: ParentNode, now: number) => void;
};

function appDom(): Dom {
  runArcLiveScripts(["dom.js"]);
  return (window as unknown as { ArcLiveDom: Dom }).ArcLiveDom;
}

afterEach(() => {
  document.body.innerHTML = "";
  clearArcLiveGlobals();
});

/** [what, the moment, now, the words]. */
const TABLE: Array<[string, number, number, string]> = [
  ["30 s ago", NOW - 30 * SEC, NOW, "just now"],
  ["1 min ago", NOW - MIN, NOW, "1 min ago"],
  ["just short of 2 min", NOW - 2 * MIN + 1, NOW, "1 min ago"],
  ["59 min ago", NOW - 59 * MIN, NOW, "59 min ago"],
  ["just short of an hour", NOW - HOUR + 1, NOW, "59 min ago"],
  ["60 min ago", NOW - HOUR, NOW, "an hour ago"],
  ["119 min ago", NOW - 119 * MIN, NOW, "an hour ago"],
  ["3 h ago, the same day", NOW - 3 * HOUR, NOW, "today 11:21"],
  ["early this morning", new Date(2026, 10, 25, 0, 5).getTime(), NOW, "today 00:05"],
  ["yesterday", new Date(2026, 10, 24, 9, 40).getTime(), NOW, "yesterday 09:40"],
  ["two days back", new Date(2026, 10, 23, 18, 0).getTime(), NOW, "Mon 23 Nov"],
  ["6 days ago", new Date(2026, 10, 19, 14, 21, 5).getTime(), NOW, "Thu 19 Nov"],
  ["New Year's Day", new Date(2026, 0, 1, 10, 0).getTime(), NOW, "Thu 1 Jan"],
  ["last year", new Date(2025, 10, 23, 8, 0).getTime(), NOW, "23 Nov 2025"],
  ["a minute ahead (clock skew)", NOW + MIN, NOW, "just now"],
  ["a day ahead (clock skew)", NOW + 24 * HOUR, NOW, "just now"],
  // An hour and more crosses midnight: the hour comes first, then the day.
  ["80 min back, over midnight", new Date(2026, 10, 24, 23, 10).getTime(), new Date(2026, 10, 25, 0, 30).getTime(), "an hour ago"],
  ["150 min back, over midnight", new Date(2026, 10, 24, 22, 0).getTime(), new Date(2026, 10, 25, 0, 30).getTime(), "yesterday 22:00"],
  ["New Year's Eve, on New Year's Day", new Date(2025, 11, 31, 20, 0).getTime(), new Date(2026, 0, 1, 10, 0).getTime(), "yesterday 20:00"],
  ["the day before New Year's Eve", new Date(2025, 11, 30, 20, 0).getTime(), new Date(2026, 0, 1, 10, 0).getTime(), "30 Dec 2025"],
];

describe("human time, in the UI and in the live arc app", () => {
  it("is the viewer's own zone, pinned for this file", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Europe/Malta");
  });

  it.each(TABLE)("says %s the same in both", (_what, ms, now, words) => {
    const dom = appDom();
    expect(humanTime(ms, now)).toBe(words);
    expect(dom.when(ms, now)).toBe(words);
  });

  it("gives the same exact moment for the hover in both", () => {
    const dom = appDom();
    expect(humanStamp(NOW)).toBe("Wed 25 Nov 2026, 14:21:05");
    expect(dom.stamp(NOW)).toBe("Wed 25 Nov 2026, 14:21:05");
    for (const [, ms] of TABLE) expect(dom.stamp(ms)).toBe(humanStamp(ms));
  });

  it("says nothing for what is not a moment, in both", () => {
    const dom = appDom();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e20, null, undefined, "12"] as unknown as number[]) {
      expect([bad, humanTime(bad, NOW), humanStamp(bad)]).toEqual([bad, "", ""]);
      expect([bad, dom.when(bad, NOW), dom.stamp(bad)]).toEqual([bad, "", ""]);
    }
  });
});

describe("the live arc app's moments and spans", () => {
  it("draws a moment as a <time> with the moment, the exact stamp on hover, and its words after a prefix", () => {
    const dom = appDom();
    const at = NOW - 12 * MIN;
    const el = dom.time(at, NOW, "started ");
    expect(el.tagName).toBe("TIME");
    expect(el.textContent).toBe("started 12 min ago");
    expect(el.getAttribute("datetime")).toBe(new Date(at).toISOString());
    expect(el.getAttribute("title")).toBe("Wed 25 Nov 2026, 14:09:05");
  });

  it("says its moments again as the clock moves on, and leaves a <time> with no moment empty", () => {
    const dom = appDom();
    const box = document.createElement("div");
    box.append(dom.time(NOW - 30 * SEC, NOW), dom.time(NOW - 58 * MIN, NOW, "moved "));
    document.body.appendChild(box);
    expect([...box.querySelectorAll("time")].map((el) => el.textContent)).toEqual(["just now", "moved 58 min ago"]);
    dom.retime(document, NOW + 3 * MIN);
    expect([...box.querySelectorAll("time")].map((el) => el.textContent)).toEqual(["3 min ago", "moved an hour ago"]);
    const first = box.querySelector("time") as HTMLTimeElement;
    dom.setTime(first, null, NOW);
    expect([first.textContent, first.hasAttribute("datetime"), first.hasAttribute("title")]).toEqual(["", false, false]);
    dom.retime(document, NOW + 10 * MIN);
    expect(first.textContent).toBe("");
  });

  it("keeps a span a span: how long, never when", () => {
    const dom = appDom();
    expect(dom.span(NOW - 20 * SEC, NOW)).toBe("under a minute");
    expect(dom.span(NOW - 41 * MIN, NOW)).toBe("41 min");
    expect(dom.span(NOW - 3 * HOUR, NOW)).toBe("3 h");
    expect(dom.span(NOW - 50 * HOUR, NOW)).toBe("2 d");
    expect(dom.span(NOW + MIN, NOW)).toBe("under a minute");
  });
});
