import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import { onAppsChanged } from "./events.js";
import {
  APP_PAGES_PREFS_KEY,
  fillMissingPageTitles,
  mirrorPageRefs,
  pagesEqual,
  pagesFromRefs,
  parseAppPages,
  reconcilePagesWithRefs,
  singleAppPage,
  type AppPagesState,
} from "./pages.js";
import {
  APP_PLACEMENTS_PREFS_KEY,
  parseAppPlacements,
  placeApp,
  readAppPages,
  readAppPlacements,
  unplaceApp,
  updateAppPages,
  updateAppPlacements,
  type AppPlacements,
} from "./placements.js";
import { APP_PAGE_ITEMS_MAX, type AppPage, type AppRef } from "./types.js";

const arc = (name: string): AppRef => ({ source: "arc", name });
const mine = (name: string): AppRef => ({ source: "project", projectId: PROJECT_A, name });

const MULTI_PAGE: AppPage = {
  id: "ops",
  title: "Ops",
  onMenu: true,
  items: [
    { id: "dash", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
    { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: arc("arc-live"), view: "tasks" } },
  ],
};

let db: DatabaseSync;
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-pages-"));
  db = new (requireNodeSqlite().DatabaseSync)(join(directory, "1p.db"));
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("configurable pages pure parsing, mirroring and reconciliation", () => {
  it("parses stored apps.pages forgivingly: drops bad pages, bad items, repeats and overflow", () => {
    const validIcon = ICONS[0];
    const manyItems = Array.from({ length: APP_PAGE_ITEMS_MAX + 3 }, (_, i) => ({
      id: `tab-${i}`,
      title: `Tab ${i}`,
      scope: "project",
      what: { kind: "app", ref: arc(`a${i}`) },
    }));
    const parsed = parseAppPages({
      v: 1,
      pages: [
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
        { id: "ops", title: "Duplicate", onMenu: true, items: [] },
        { id: "empty-page", title: "Empty", icon: "../../etc/passwd", onMenu: false, items: [] },
        { id: "no-title", title: "", onMenu: true, items: [] },
        { id: "too-long", title: "x".repeat(25), onMenu: true, items: [] },
        { id: "BadId", title: "Bad", onMenu: true, items: [] },
        { id: "capped", title: "Capped", onMenu: true, items: manyItems },
      ],
    });
    expect(parsed.v).toBe(1);
    expect(parsed.pages).toHaveLength(3);
    expect(parsed.pages[0]).toEqual({
      id: "ops",
      title: "Ops",
      icon: validIcon,
      onMenu: true,
      items: [
        { id: "dash", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
        { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: arc("arc-live"), view: "tasks" } },
      ],
    });
    expect(parsed.pages[1]).toEqual({ id: "empty-page", title: "Empty", onMenu: false, items: [] });
    expect(parsed.pages[2]?.items).toHaveLength(APP_PAGE_ITEMS_MAX);
  });

  it("derives one-item pages from v1 refs in order with collision-safe slug ids and empty titles", () => {
    const derived = pagesFromRefs([arc("pulse"), mine("pulse"), mine("board")]);
    expect(derived).toEqual([
      singleAppPage(arc("pulse"), { id: "pulse", title: "" }),
      singleAppPage(mine("pulse"), { id: "pulse-2", title: "" }),
      singleAppPage(mine("board"), { id: "board", title: "" }),
    ]);
  });

  it("mirrors only onMenu one-item whole-app pages in page order", () => {
    const pages: AppPage[] = [
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
      { ...singleAppPage(arc("hidden"), { id: "hidden", title: "Hidden" }), onMenu: false },
      { id: "empty", title: "Empty", onMenu: true, items: [] },
      {
        id: "tasks-only",
        title: "Tasks",
        onMenu: true,
        items: [
          { id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: arc("arc-live"), view: "tasks" } },
        ],
      },
      singleAppPage(mine("standup"), { id: "standup", title: "Standup" }),
    ];
    expect(mirrorPageRefs(pages)).toEqual([arc("arc-live"), mine("standup")]);
  });

  it("reconciles stored pages with v1 refs: appends old places, removes old unplaces, never touches multi-item or hidden pages", () => {
    const hidden = { ...singleAppPage(arc("hidden"), { id: "hidden", title: "Hidden" }), onMenu: false };
    const stored: AppPage[] = [
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
      singleAppPage(arc("removed-by-old"), { id: "removed-by-old", title: "Removed" }),
      hidden,
    ];
    const reconciled = reconcilePagesWithRefs(stored, [arc("arc-live"), arc("added-by-old")]);
    expect(reconciled).toEqual([
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
      hidden,
      singleAppPage(arc("added-by-old"), { id: "added-by-old", title: "" }),
    ]);
  });

  it("fills empty titles from manifest titles cut to 24 characters, or falls back to the page id", () => {
    const derived = pagesFromRefs([arc("arc-live"), arc("very-long"), arc("missing-app-with-a-very-long-name-0123")]);
    const filled = fillMissingPageTitles(derived, (ref) => {
      if (ref.name === "arc-live") {
        return "Live arc";
      }
      if (ref.name === "very-long") {
        return "A Manifest Title That Exceeds Twenty Four Chars";
      }
      return undefined;
    });
    expect(filled.map((p) => p.title)).toEqual(["Live arc", "A Manifest Title That Ex", "missing-app-with-a-very-"]);
    expect(filled.every((p) => p.title.length > 0 && p.title.length <= 24)).toBe(true);
    expect(filled.every((p) => p.items.every((i) => i.title.length > 0 && i.title.length <= 24))).toBe(true);
    expect(pagesEqual(parseAppPages({ v: 1, pages: filled }).pages, filled)).toBe(true);
  });
});

describe("apps.pages storage, transactional v1 mirror, and rollback survival", () => {
  it("derives from DEFAULT_APP_PLACEMENTS when neither key is stored, and fills titles on first write", () => {
    // Nothing stored yet: Live arc derives as a one-item page with empty title left for the service/writer.
    expect(readAppPages(db)).toEqual([singleAppPage(arc("arc-live"), { id: "arc-live", title: "" })]);

    // First write through updateAppPlacements writes both keys with zero empty titles.
    updateAppPlacements((current) => ({ ok: true, placements: current }), db, {
      resolveTitle: (ref) => (ref.name === "arc-live" ? "Live arc" : undefined),
    });

    const prefs = readUiPrefs(db);
    expect(prefs[APP_PLACEMENTS_PREFS_KEY]).toMatchObject({ v: 1, page: [arc("arc-live")] });
    const storedPages = prefs[APP_PAGES_PREFS_KEY] as AppPagesState;
    expect(storedPages).toEqual({
      v: 1,
      pages: [singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" })],
    });
  });

  it("never writes empty titles back when an upgraded v1 value is written once", () => {
    updateUiPref(
      APP_PLACEMENTS_PREFS_KEY,
      () => ({
        v: 1,
        page: [arc("arc-live"), arc("long-title-app"), arc("gone-app")],
        panel: [],
        tile: [],
        window: [],
      }),
      db,
    );
    expect(readAppPages(db).map((p) => p.title)).toEqual(["", "", ""]);

    updateAppPlacements((current) => ({ ok: true, placements: current }), db, {
      resolveTitle: (ref) => {
        if (ref.name === "arc-live") {
          return "Live arc";
        }
        if (ref.name === "long-title-app") {
          return "Extremely Long Manifest Title Over 24";
        }
        return undefined;
      },
    });

    const storedPages = readUiPrefs(db)[APP_PAGES_PREFS_KEY] as AppPagesState;
    expect(storedPages.v).toBe(1);
    expect(storedPages.pages.map((p) => p.title)).toEqual(["Live arc", "Extremely Long Manifest", "gone-app"]);
    expect(storedPages.pages.every((p) => p.title.length > 0 && p.title.length <= 24)).toBe(true);
    expect(storedPages.pages.every((p) => p.items.every((i) => i.title.length > 0 && i.title.length <= 24))).toBe(true);
    expect(readAppPages(db)).toEqual(storedPages.pages);
  });

  it("survives an older build's v1 parse-and-write place and unplace on apps.placements without losing multi-item pages", () => {
    const revs: number[] = [];
    const off = onAppsChanged((change) => revs.push(change.rev));
    try {
      // New build writes a multi-item page beside Live arc's one-item page.
      updateAppPages((current) => ({ ok: true, pages: [MULTI_PAGE, ...current] }), db, {
        resolveTitle: (ref) => (ref.name === "arc-live" ? "Live arc" : undefined),
      });
    } finally {
      off();
    }
    expect(revs).toHaveLength(1);
    expect(readAppPlacements(db).page).toEqual([arc("arc-live")]);

    // Simulate an older rolled-back build: it only reads and writes `apps.placements` using v1 parseAppPlacements.
    updateUiPref(
      APP_PLACEMENTS_PREFS_KEY,
      (stored) => {
        const oldParsed = parseAppPlacements(stored);
        const placed = placeApp(oldParsed, { ref: arc("standup"), place: "page" });
        if (!placed.ok) {
          throw new Error(placed.message);
        }
        return placed.placements;
      },
      db,
    );

    // After the old build placed standup, reading pages sees multi-item page intact + standup appended.
    expect(readAppPages(db)).toEqual([
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
      singleAppPage(arc("standup"), { id: "standup", title: "" }),
    ]);

    // Old build now unplaces standup using its own v1 parse-and-write path.
    updateUiPref(
      APP_PLACEMENTS_PREFS_KEY,
      (stored) => unplaceApp(parseAppPlacements(stored), { ref: arc("standup"), place: "page" }),
      db,
    );

    // Multi-item page is unchanged, standup is gone, and Live arc's row is still in both apps.pages and v1 placements.
    expect(readAppPages(db)).toEqual([
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
    ]);
    expect(readAppPlacements(db).page).toEqual([arc("arc-live")]);
  });

  it("updates both apps.placements and apps.pages in one transaction on placeApp and unplaceApp", () => {
    updateAppPages((current) => ({ ok: true, pages: [MULTI_PAGE, ...current] }), db, {
      resolveTitle: (ref) => (ref.name === "arc-live" ? "Live arc" : undefined),
    });

    updateAppPlacements((current) => placeApp(current, { ref: arc("standup"), place: "page", position: 0 }), db, {
      resolveTitle: (ref) => (ref.name === "standup" ? "Standup" : undefined),
    });

    const prefsAfterPlace = readUiPrefs(db);
    expect((prefsAfterPlace[APP_PLACEMENTS_PREFS_KEY] as AppPlacements).page).toEqual([
      arc("standup"),
      arc("arc-live"),
    ]);
    expect((prefsAfterPlace[APP_PAGES_PREFS_KEY] as AppPagesState).pages).toEqual([
      MULTI_PAGE,
      singleAppPage(arc("standup"), { id: "standup", title: "Standup" }),
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
    ]);

    updateAppPlacements(
      (current) => ({ ok: true, placements: unplaceApp(current, { ref: arc("standup"), place: "page" }) }),
      db,
    );

    const prefsAfterUnplace = readUiPrefs(db);
    expect((prefsAfterUnplace[APP_PLACEMENTS_PREFS_KEY] as AppPlacements).page).toEqual([arc("arc-live")]);
    expect((prefsAfterUnplace[APP_PAGES_PREFS_KEY] as AppPagesState).pages).toEqual([
      MULTI_PAGE,
      singleAppPage(arc("arc-live"), { id: "arc-live", title: "Live arc" }),
    ]);
  });
});
