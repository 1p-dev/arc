import { describe, expect, it } from "vitest";
import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { PROJECT_A } from "./apps.test-helpers.js";
import {
  APP_PLACEMENTS_MAX,
  EMPTY_APP_PLACEMENTS,
  fillMissingPageTitles,
  parseAppPlacements,
  placeApp,
  placementsEqual,
  placesOf,
  readAppRef,
  singleAppPage,
  singleAppPageRef,
  unplaceApp,
  type AppPlacements,
} from "./placements.js";
import { APP_PAGE_ITEMS_MAX, APP_PAGES_MAX, type AppPage, type AppRef } from "./types.js";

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
    expect(state.page.map((page) => page.id)).toEqual(["c", "a", "b"]);
    expect(state.page.map((page) => singleAppPageRef(page)?.name)).toEqual(["c", "a", "b"]);
    state = placed(placeApp(state, { ref: arc("b"), place: "page", position: 0 }));
    expect(state.page.map((page) => page.id)).toEqual(["b", "c", "a"]);
    expect(state.tile).toEqual([]);
  });

  it("swaps an app in where the one it replaces stood (the version swap)", () => {
    let state = placed(placeApp(EMPTY_APP_PLACEMENTS, { ref: arc("pulse"), place: "tile" }));
    state = placed(placeApp(state, { ref: arc("other"), place: "tile" }));
    state = placed(placeApp(state, { ref: mine("pulse"), place: "tile", replaces: arc("pulse") }));
    expect(state.tile).toEqual([mine("pulse"), arc("other")]);

    let pageState = placed(placeApp(EMPTY_APP_PLACEMENTS, { ref: arc("pulse"), place: "page" }));
    pageState = placed(placeApp(pageState, { ref: arc("other"), place: "page" }));
    pageState = placed(placeApp(pageState, { ref: mine("pulse"), place: "page", replaces: arc("pulse") }));
    expect(pageState.page.map(singleAppPageRef)).toEqual([mine("pulse"), arc("other")]);
  });

  it("refuses a place that is full", () => {
    let state = EMPTY_APP_PLACEMENTS;
    for (let i = 0; i < APP_PLACEMENTS_MAX; i += 1) {
      state = placed(placeApp(state, { ref: arc(`a${i}`), place: "panel" }));
    }
    expect(placeApp(state, { ref: arc("one-more"), place: "panel" })).toMatchObject({ ok: false, code: "place_full" });
    // Moving one already there is not an addition.
    expect(placeApp(state, { ref: arc("a3"), place: "panel", position: 0 }).ok).toBe(true);

    let pages = EMPTY_APP_PLACEMENTS;
    for (let i = 0; i < APP_PAGES_MAX; i += 1) {
      pages = placed(placeApp(pages, { ref: arc(`p${i}`), place: "page" }));
    }
    expect(placeApp(pages, { ref: arc("one-more"), place: "page" })).toMatchObject({ ok: false, code: "place_full" });
    expect(placeApp(pages, { ref: arc("p3"), place: "page", position: 0 }).ok).toBe(true);
  });

  it("unplaces from one place, or from every place, leaving multi-item pages intact", () => {
    const multi: AppPage = {
      id: "ops",
      title: "Ops",
      onMenu: true,
      items: [
        { id: "dash", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
        { id: "a", title: "App A", scope: "site", what: { kind: "app", ref: arc("a") } },
      ],
    };
    let state: AppPlacements = { ...EMPTY_APP_PLACEMENTS, page: [multi] };
    state = placed(placeApp(state, { ref: arc("a"), place: "page" }));
    state = placed(placeApp(state, { ref: arc("a"), place: "tile" }));
    expect(placesOf(state, arc("a"))).toEqual(["page", "tile"]);
    expect(placesOf(unplaceApp(state, { ref: arc("a"), place: "tile" }), arc("a"))).toEqual(["page"]);
    const afterAll = unplaceApp(state, { ref: arc("a") });
    expect(placesOf(afterAll, arc("a"))).toEqual([]);
    expect(afterAll.page).toEqual([multi]);
  });

  it("reads a v1 stored value as v2: each ref becomes a one-item page in order, nothing dropped", () => {
    for (const garbage of [null, "x", 3, [], { page: "nope" }]) {
      expect(parseAppPlacements(garbage)).toEqual({ v: 2, page: [], panel: [], tile: [], window: [] });
    }
    const stored = {
      v: 1,
      page: [
        arc("a"),
        arc("a"),
        { source: "arc", name: "../x" },
        { source: "project", projectId: "nope", name: "b" },
        mine("a"),
        mine("b"),
      ],
      tile: Array.from({ length: APP_PLACEMENTS_MAX + 5 }, (_, i) => arc(`t${i}`)),
    };
    const read = parseAppPlacements(stored);
    expect(read.v).toBe(2);
    expect(read.page).toEqual([
      singleAppPage(arc("a"), { id: "a", title: "" }),
      singleAppPage(mine("a"), { id: "a-2", title: "" }),
      singleAppPage(mine("b"), { id: "b", title: "" }),
    ]);
    expect(read.tile).toHaveLength(APP_PLACEMENTS_MAX);
    expect(read.panel).toEqual([]);
  });

  it("reads a v2 stored value forgivingly: bad pages/items, repeats, and overflow are dropped on their own", () => {
    const validIcon = ICONS[0];
    const manyItems = Array.from({ length: APP_PAGE_ITEMS_MAX + 3 }, (_, i) => ({
      id: `tab-${i}`,
      title: `Tab ${i}`,
      scope: "project",
      what: { kind: "app", ref: arc(`a${i}`) },
    }));
    const stored = {
      v: 2,
      page: [
        {
          id: "ops",
          title: "Ops",
          icon: validIcon,
          onMenu: true,
          items: [
            { id: "dash", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
            { id: "dash", title: "Dup", scope: "project", what: { kind: "arc", page: "dashboard" } },
            { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: arc("arc-live"), view: "tasks" } },
            {
              id: "bad-view",
              title: "Bad",
              scope: "project",
              what: { kind: "app", ref: arc("arc-live"), view: "Bad!" },
            },
            { id: "bad-scope", title: "Bad", scope: "global", what: { kind: "arc", page: "dashboard" } },
            { id: "bad-title", title: "", scope: "project", what: { kind: "arc", page: "dashboard" } },
            { id: "long-title", title: "t".repeat(25), scope: "project", what: { kind: "arc", page: "dashboard" } },
            { id: "bad-arc", title: "Jobs", scope: "project", what: { kind: "arc", page: "jobs" } },
          ],
        },
        { id: "ops", title: "Duplicate page", onMenu: true, items: [] },
        { id: "empty-page", title: "Empty", icon: "../../etc/passwd", onMenu: false, items: [] },
        { id: "no-title", title: "", onMenu: true, items: [] },
        { id: "too-long", title: "x".repeat(25), onMenu: true, items: [] },
        { id: "BadId", title: "Bad", onMenu: true, items: [] },
        { id: "capped", title: "Capped", onMenu: true, items: manyItems },
      ],
      panel: [arc("arc-live")],
      tile: [],
      window: [],
    };
    const read = parseAppPlacements(stored);
    expect(read.page).toHaveLength(3);
    expect(read.page[0]).toEqual({
      id: "ops",
      title: "Ops",
      icon: validIcon,
      onMenu: true,
      items: [
        { id: "dash", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
        { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: arc("arc-live"), view: "tasks" } },
      ],
    });
    expect(read.page[1]).toEqual({ id: "empty-page", title: "Empty", onMenu: false, items: [] });
    expect(read.page[2]?.items).toHaveLength(APP_PAGE_ITEMS_MAX);
    expect(read.panel).toEqual([arc("arc-live")]);
  });

  it("fills empty titles from manifest titles cut to 24 characters, or falls back to the page id", () => {
    const upgraded = parseAppPlacements({
      v: 1,
      page: [arc("arc-live"), arc("very-long"), arc("missing-app-with-a-very-long-name-0123")],
    });
    const filled = fillMissingPageTitles(upgraded, (ref) => {
      if (ref.name === "arc-live") {
        return "Live arc";
      }
      if (ref.name === "very-long") {
        return "A Manifest Title That Exceeds Twenty Four Chars";
      }
      return undefined;
    });
    expect(filled.page.map((p) => p.title)).toEqual([
      "Live arc",
      "A Manifest Title That Ex",
      "missing-app-with-a-very-",
    ]);
    expect(filled.page.every((p) => p.title.length > 0 && p.title.length <= 24)).toBe(true);
    expect(filled.page.every((p) => p.items.every((i) => i.title.length > 0 && i.title.length <= 24))).toBe(true);
    expect(placementsEqual(parseAppPlacements(filled), filled)).toBe(true);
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
