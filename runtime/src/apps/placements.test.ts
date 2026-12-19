import { describe, expect, it } from "vitest";
import { PROJECT_A } from "./apps.test-helpers.js";
import {
  APP_PLACEMENTS_MAX,
  EMPTY_APP_PLACEMENTS,
  parseAppPlacements,
  placeApp,
  placesOf,
  readAppRef,
  unplaceApp,
  type AppPlacements,
} from "./placements.js";
import type { AppRef } from "./types.js";

const arc = (name: string): AppRef => ({ source: "arc", name });
const mine = (name: string): AppRef => ({ source: "project", projectId: PROJECT_A, name });

function placed(result: ReturnType<typeof placeApp>): AppPlacements {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.placements;
}

describe("app placements", () => {
  it("places at the end by default, at a position when given, and moves an app already there", () => {
    let state = placed(placeApp(EMPTY_APP_PLACEMENTS, { ref: arc("a"), place: "page" }));
    state = placed(placeApp(state, { ref: arc("b"), place: "page" }));
    state = placed(placeApp(state, { ref: arc("c"), place: "page", position: 0 }));
    expect(state.page.map((ref) => ref.name)).toEqual(["c", "a", "b"]);
    state = placed(placeApp(state, { ref: arc("b"), place: "page", position: 0 }));
    expect(state.page.map((ref) => ref.name)).toEqual(["b", "c", "a"]);
    expect(state.tile).toEqual([]);
  });

  it("swaps an app in where the one it replaces stood (the version swap)", () => {
    let state = placed(placeApp(EMPTY_APP_PLACEMENTS, { ref: arc("pulse"), place: "tile" }));
    state = placed(placeApp(state, { ref: arc("other"), place: "tile" }));
    state = placed(placeApp(state, { ref: mine("pulse"), place: "tile", replaces: arc("pulse") }));
    expect(state.tile).toEqual([mine("pulse"), arc("other")]);
  });

  it("refuses a place that is full", () => {
    let state = EMPTY_APP_PLACEMENTS;
    for (let i = 0; i < APP_PLACEMENTS_MAX; i += 1) {
      state = placed(placeApp(state, { ref: arc(`a${i}`), place: "panel" }));
    }
    expect(placeApp(state, { ref: arc("one-more"), place: "panel" })).toMatchObject({ ok: false, code: "place_full" });
    // Moving one already there is not an addition.
    expect(placeApp(state, { ref: arc("a3"), place: "panel", position: 0 }).ok).toBe(true);
  });

  it("unplaces from one place, or from every place", () => {
    let state = placed(placeApp(EMPTY_APP_PLACEMENTS, { ref: arc("a"), place: "page" }));
    state = placed(placeApp(state, { ref: arc("a"), place: "tile" }));
    expect(placesOf(state, arc("a"))).toEqual(["page", "tile"]);
    expect(placesOf(unplaceApp(state, { ref: arc("a"), place: "tile" }), arc("a"))).toEqual(["page"]);
    expect(placesOf(unplaceApp(state, { ref: arc("a") }), arc("a"))).toEqual([]);
  });

  it("reads a stored value forgivingly: garbage is nothing placed, bad lines and repeats are dropped", () => {
    for (const garbage of [null, "x", 3, [], { page: "nope" }]) {
      expect(parseAppPlacements(garbage)).toEqual({ v: 1, page: [], panel: [], tile: [], window: [] });
    }
    const stored = {
      v: 1,
      page: [
        arc("a"),
        arc("a"),
        { source: "arc", name: "../x" },
        { source: "project", projectId: "nope", name: "b" },
        mine("b"),
      ],
      tile: Array.from({ length: APP_PLACEMENTS_MAX + 5 }, (_, i) => arc(`t${i}`)),
    };
    const read = parseAppPlacements(stored);
    expect(read.page).toEqual([arc("a"), mine("b")]);
    expect(read.tile).toHaveLength(APP_PLACEMENTS_MAX);
    expect(read.panel).toEqual([]);
  });

  it("reads a value stored before Windows existed, and places a Window beside it", () => {
    const before = parseAppPlacements({ v: 1, page: [arc("a")], panel: [], tile: [] });
    expect(before.window).toEqual([]);
    const after = placed(placeApp(before, { ref: arc("a"), place: "window" }));
    expect(placesOf(after, arc("a"))).toEqual(["page", "window"]);
  });

  it("reads a ref only in one of its two shapes", () => {
    expect(readAppRef({ source: "arc", name: "pulse", projectId: PROJECT_A })).toEqual(arc("pulse"));
    expect(readAppRef({ source: "builtin", name: "pulse" })).toBeNull();
    expect(readAppRef({ source: "project", name: "pulse" })).toBeNull();
    expect(readAppRef({ source: "project", projectId: "../x", name: "pulse" })).toBeNull();
  });
});
