/**
 * A tab switch holds the track on screen (planning/ui-cards/lanes/tabs-2.md). Each panel is its own height, so a
 * short tab leaves no space under it; instead the switch keeps the track where it was. The track's top is read
 * before the panels swap, and after the swap, in the same frame, the scroller is moved back by however far the
 * track moved, the thread's follow-to-bottom skips that frame, and when the scroller cannot move far enough (the
 * card is last and the new panel is shorter, so the range shrank and the bottom rose) the thread adds the missing
 * height as a spacer under the last message (`lib/keep-in-place.ts`).
 *
 * jsdom lays nothing out, so the scroller here is a fake with a browser's rules: its range is the content's height
 * less its own, `scrollTop` is clamped to that range, and the content's height follows whichever panel is shown.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerScrollerHold } from "@/lib/keep-in-place";
import Tabs from "./Tabs";
import { host } from "./test-host";

/** The Tabs section of the real stylesheet: jsdom's parser stops at the rest of the family's modern syntax. */
const COMPONENTS = readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8");
const TABS_START = COMPONENTS.indexOf("/* ── Tabs");
const STYLES = COMPONENTS.slice(TABS_START, COMPONENTS.indexOf("/* ── ", TABS_START + 1));

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  sheet.textContent = STYLES;
  document.head.appendChild(sheet);
});
afterAll(() => sheet.remove());
afterEach(() => vi.restoreAllMocks());

const TABS = [{ title: "Explore" }, { title: "Iniala" }, { title: "Casa Ellul" }];
/** Each panel's height: the overview is tall, a hotel short. */
const PANEL = [400, 150, 260];
/** The card's track sits 900 px down the content; the content ends 46 px under the chosen panel. */
const TRACK_Y = 900;
const VIEW = 600;

/** A scroller that behaves as a browser's: the range follows the shown panel and the spacer, `scrollTop` is clamped. */
function fakeScroller(scroller: HTMLElement, startAt: "bottom" | number) {
  let stored = 0;
  let spacer = 0;
  const shown = () => {
    const panels = [...scroller.querySelectorAll('[role="tabpanel"]')];
    return PANEL[Math.max(0, panels.findIndex((panel) => !panel.hasAttribute("hidden")))];
  };
  const max = () => Math.max(0, TRACK_Y + 34 + 14 + shown() + 46 + spacer - VIEW);
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => max() + VIEW });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => Math.min(stored, max()),
    set: (value: number) => {
      stored = Math.max(0, Math.min(value, max()));
    },
  });
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: VIEW, left: 0, right: 720, width: 720, height: VIEW, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  const track = scroller.querySelector<HTMLElement>(".uc-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockImplementation(() => {
    const top = TRACK_Y - scroller.scrollTop;
    return { top, bottom: top + 34, left: 0, right: 300, width: 300, height: 34, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  scroller.scrollTop = startAt === "bottom" ? max() : startAt;
  return {
    track,
    extend: (px: number) => {
      spacer += px;
    },
    spacer: () => spacer,
  };
}

function draw() {
  render(
    <div data-testid="scroller" style={{ overflowY: "auto" }}>
      <div className="ui-card">
        <Tabs {...host()} tabs={TABS} accessibility={{ label: "Hotels" }}>
          <p>Five stays, side by side.</p>
          <p>Iniala: harbour palazzos.</p>
          <p>Casa Ellul: a quiet townhouse.</p>
        </Tabs>
      </div>
    </div>,
  );
  return screen.getByTestId("scroller");
}

const choose = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });

it("reads the Tabs section of the stylesheet", () => {
  expect(TABS_START).toBeGreaterThan(0);
  expect(STYLES).toContain(".ui-card .uc-tabs {");
});

describe("each panel is its own height", () => {
  it("draws only the chosen panel; the others are not laid out, so a short tab leaves no space under it", () => {
    draw();
    const all = screen.getAllByRole("tabpanel", { hidden: true });
    const stack = all[0].parentElement!;
    expect(getComputedStyle(stack).display).toBe("flex");
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    for (const panel of all.slice(1)) {
      expect(panel).toHaveAttribute("hidden");
      expect(getComputedStyle(panel).display).toBe("none");
    }
  });
});

describe("a tab switch holds the track on screen", () => {
  it("the last card, a shorter panel: the range shrinks, so the thread adds the missing height under the last message", () => {
    const scroller = draw();
    const fake = fakeScroller(scroller, "bottom");
    const skipFollow = vi.fn();
    const off = registerScrollerHold(scroller, { skipFollow, extendBottom: fake.extend });
    const before = fake.track.getBoundingClientRect().top;
    choose("Iniala");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Iniala");
    // 250 px less panel at the bottom of the range: the browser would let the track fall 250 px; it stays.
    expect(fake.track.getBoundingClientRect().top).toBe(before);
    expect(fake.spacer()).toBe(250);
    expect(skipFollow).toHaveBeenCalledTimes(1);
    // Back to the taller panel: the range has room, nothing is added, the track stays.
    choose("Explore");
    expect(fake.track.getBoundingClientRect().top).toBe(before);
    expect(fake.spacer()).toBe(250);
    expect(skipFollow).toHaveBeenCalledTimes(2);
    off();
  });

  it("a card in the middle of the thread: nothing below the track moves the track, and the follow skips the frame", () => {
    const scroller = draw();
    const fake = fakeScroller(scroller, 300);
    const skipFollow = vi.fn();
    const off = registerScrollerHold(scroller, { skipFollow, extendBottom: fake.extend });
    const before = fake.track.getBoundingClientRect().top;
    choose("Iniala");
    choose("Casa Ellul");
    expect(fake.track.getBoundingClientRect().top).toBe(before);
    expect(fake.spacer()).toBe(0);
    expect(skipFollow).toHaveBeenCalledTimes(2);
    off();
  });

  it("in a scroller the thread does not own, still moves it back as far as it can, and asks nothing of a follow", () => {
    const scroller = draw();
    const fake = fakeScroller(scroller, "bottom");
    const before = fake.track.getBoundingClientRect().top;
    choose("Casa Ellul");
    // 140 px less panel at the bottom with no spacer to add: the track falls by what the range lost, and no further.
    expect(fake.track.getBoundingClientRect().top).toBe(before + 140);
    expect(fake.spacer()).toBe(0);
  });
});
