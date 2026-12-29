import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { readUiPrefs, updateUiPrefs } from "../ui-prefs/store.js";
import {
  APP_PAGES_PREFS_KEY,
  applyDashboardBoardUpgrade,
  DASHBOARD_PAGE_ID,
  isStoredAppPagesBoardMigrated,
  isStoredAppPagesReadable,
  parseAppPages,
} from "./pages.js";
import {
  migrateDashboardBoardPageAtStartup,
  placeApp,
  readAppPages,
  unplaceApp,
  updateAppPages,
  updateAppPlacements,
} from "./placements.js";
import type { AppPage } from "./types.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-board-mig-"));
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const legacyDashboardPages: AppPage[] = [
  {
    id: DASHBOARD_PAGE_ID,
    title: "Dashboard",
    onMenu: true,
    items: [
      { id: "dashboard", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
      {
        id: "sales",
        title: "Sales",
        scope: "project",
        what: { kind: "app", ref: { source: "arc", name: "sales" } },
      },
    ],
  },
];

describe("board configurable page and startup migration", () => {
  it("keeps readAppPages strictly read-only and writes nothing on startup when no saved pages exist", () => {
    const db = getPlayerOneDb();
    const pages = readAppPages(db);
    expect(pages[0]?.items.slice(0, 2)).toEqual([
      { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
      { id: "running", title: "Running", scope: "project", what: { kind: "arc", page: "dashboard" } },
    ]);
    expect(readUiPrefs(db)[APP_PAGES_PREFS_KEY]).toBeUndefined();

    // Startup does nothing when apps.pages is absent (default already has Board).
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(false);
    expect(readUiPrefs(db)[APP_PAGES_PREFS_KEY]).toBeUndefined();
  });

  it("upgrades an older backup's apps.pages written over marked pages on next startup", () => {
    const db = getPlayerOneDb();
    // Simulate an Arc already marked as migrated (e.g. Board removed earlier).
    updateAppPages((pages) => ({ ok: true, pages }), db);
    expect(isStoredAppPagesBoardMigrated(readUiPrefs(db)[APP_PAGES_PREFS_KEY])).toBe(true);

    // Older backup restores `apps.pages` via INSERT OR REPLACE without `boardMigrated`.
    updateUiPrefs(() => ({ [APP_PAGES_PREFS_KEY]: { v: 1, pages: legacyDashboardPages } }), db, { emit: false });
    expect(isStoredAppPagesBoardMigrated(readUiPrefs(db)[APP_PAGES_PREFS_KEY])).toBe(false);

    // Next startup adds Board first and renames untouched Dashboard to Running (keeping id "dashboard").
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(true);
    const stored = readUiPrefs(db)[APP_PAGES_PREFS_KEY];
    expect(isStoredAppPagesBoardMigrated(stored)).toBe(true);
    expect(isStoredAppPagesReadable(stored)).toBe(true);
    expect(parseAppPages(stored).pages[0]?.items).toEqual([
      { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
      { id: "dashboard", title: "Running", scope: "project", what: { kind: "arc", page: "dashboard" } },
      {
        id: "sales",
        title: "Sales",
        scope: "project",
        what: { kind: "app", ref: { source: "arc", name: "sales" } },
      },
    ]);
  });

  it("keeps Board away across subsequent edits and restarts after the operator removes it", () => {
    const db = getPlayerOneDb();
    updateUiPrefs(() => ({ [APP_PAGES_PREFS_KEY]: { v: 1, pages: legacyDashboardPages } }), db, { emit: false });
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(true);

    // Remove Board, then edit another tab (both writes must preserve boardMigrated: true).
    updateAppPages(
      (pages) => ({
        ok: true,
        pages: pages.map((p) =>
          p.id === DASHBOARD_PAGE_ID ? { ...p, items: p.items.filter((item) => item.id !== "board") } : p,
        ),
      }),
      db,
    );
    updateAppPages(
      (pages) => ({
        ok: true,
        pages: pages.map((p) =>
          p.id === DASHBOARD_PAGE_ID
            ? { ...p, items: p.items.map((item) => (item.id === "sales" ? { ...item, title: "Pipeline" } : item)) }
            : p,
        ),
      }),
      db,
    );

    expect(isStoredAppPagesBoardMigrated(readUiPrefs(db)[APP_PAGES_PREFS_KEY])).toBe(true);
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(false);
    expect(readAppPages(db)[0]?.items.map((i) => [i.id, i.title])).toEqual([
      ["dashboard", "Running"],
      ["sales", "Pipeline"],
    ]);

    // Placing and removing an app via updateAppPlacements also preserves boardMigrated: true across restarts.
    updateAppPlacements((cur) => placeApp(cur, { ref: { source: "arc", name: "pulse" }, place: "page" }), db);
    updateAppPlacements(
      (cur) => ({ ok: true, placements: unplaceApp(cur, { ref: { source: "arc", name: "pulse" }, place: "page" }) }),
      db,
    );
    expect(isStoredAppPagesBoardMigrated(readUiPrefs(db)[APP_PAGES_PREFS_KEY])).toBe(true);
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(false);
    expect(readAppPages(db)[0]?.items.map((i) => i.id)).toEqual(["dashboard", "sales"]);
  });

  it("changes nothing on startup after a new install edits its Dashboard", () => {
    const db = getPlayerOneDb();
    // Fresh install edits Dashboard (e.g. renames Running to Live) -> stamps boardMigrated: true.
    updateAppPages(
      (pages) => ({
        ok: true,
        pages: pages.map((p) =>
          p.id === DASHBOARD_PAGE_ID
            ? { ...p, items: p.items.map((item) => (item.id === "running" ? { ...item, title: "Live" } : item)) }
            : p,
        ),
      }),
      db,
    );
    const before = readAppPages(db);
    expect(isStoredAppPagesBoardMigrated(readUiPrefs(db)[APP_PAGES_PREFS_KEY])).toBe(true);
    expect(migrateDashboardBoardPageAtStartup(db)).toBe(false);
    expect(readAppPages(db)).toEqual(before);
  });

  it("preserves custom titles, avoids id collision with an existing board tab, and never drops tabs when at max items", () => {
    const customTitle: AppPage[] = [
      {
        id: DASHBOARD_PAGE_ID,
        title: "Dashboard",
        onMenu: true,
        items: [
          {
            id: "board",
            title: "My Board",
            scope: "project",
            what: { kind: "app", ref: { source: "arc", name: "my-board" } },
          },
          { id: "dashboard", title: "Ops Live", scope: "project", what: { kind: "arc", page: "dashboard" } },
        ],
      },
    ];
    const upgraded = applyDashboardBoardUpgrade(customTitle);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.pages[0]?.items.map((i) => [i.id, i.title])).toEqual([
      ["kanban-board", "Board"],
      ["board", "My Board"],
      ["dashboard", "Ops Live"],
    ]);

    const fullPage: AppPage[] = [
      {
        id: DASHBOARD_PAGE_ID,
        title: "Dashboard",
        onMenu: true,
        items: Array.from({ length: 12 }, (_, idx) => ({
          id: `tab-${idx}`,
          title: `Tab ${idx}`,
          scope: "project" as const,
          what: { kind: "app" as const, ref: { source: "arc" as const, name: `app-${idx}` } },
        })),
      },
    ];
    const untouched = applyDashboardBoardUpgrade(fullPage);
    expect(untouched.changed).toBe(false);
    expect(untouched.pages[0]?.items).toHaveLength(12);
  });
});
