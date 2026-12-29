import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks, registerProjectEntityPresenceCheck } from "../projects/entity-presence.js";
import {
  createProject,
  deleteProject,
  listPinnedProjectIds,
  restoreProjectsBackupState,
  setProjectPinned,
} from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { onUiPrefsUpdated } from "../ui-prefs/events.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { onAppsChanged } from "./events.js";
import { EMPTY_APP_PLACEMENTS, updateAppPlacements } from "./placements.js";
import { APP_RAIL_UNREADABLE_EVT, createAppsRail, type RailChangeOptions } from "./rail-store.js";
import { APP_RAIL_PREFS_KEY, RAIL_PICKS_MAX, railShows, type RailEntryId, type RailOp } from "./rail.js";
import { createAppsService, type AppsService } from "./service.js";

const CHAT = "agent:main:dashboard:aaaa";
const OTHER_CHAT = "agent:main:dashboard:bbbb";

let fixture: ReturnType<typeof tempAppRoots>;
let service: AppsService;
let events: number;
let stopListening: () => void;
const rail = createAppsRail();

beforeEach(async () => {
  fixture = tempAppRoots();
  setPlayerOneDbPathForTests(path.join(fixture.base, "1p.db"));
  service = createAppsService({ roots: fixture.roots });
  // Nothing on the menu, so the default (Live arc) does not stand in these orders.
  updateAppPlacements(() => ({ ok: true, placements: EMPTY_APP_PLACEMENTS }));
  registerProjectEntityPresenceCheck("agent", (id) => id !== "nobody");
  const at = "2026-12-01T00:00:00.000Z";
  importChats(
    [CHAT, OTHER_CHAT].map((sessionKey) => ({
      sessionKey,
      sessionId: `${sessionKey}-id`,
      agentId: "main",
      createdAt: at,
      updatedAt: at,
    })),
  );
  await service.createPage({ id: "sales", title: "Sales", onMenu: false });
  events = 0;
  stopListening = onAppsChanged(() => {
    events += 1;
  });
});

afterEach(() => {
  stopListening();
  clearProjectEntityPresenceChecks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fixture.done();
});

const by = (addedBy: RailChangeOptions["addedBy"] = "person"): RailChangeOptions => ({ addedBy, pages: service });
const change = (op: RailOp, entry: RailEntryId, before?: RailEntryId, options = by()) =>
  rail.change({ op, entry, ...(before ? { before } : {}) }, options);
const chat = (ref: string): RailEntryId => ({ kind: "chat", ref });
const builtin = (ref: string): RailEntryId => ({ kind: "builtin", ref });
const order = () => rail.full().map((entry) => entry.ref);
const onMenu = async () => (await service.listPages()).find((page) => page.id === "sales")?.onMenu;

describe("the rail store", () => {
  it("starts a new ribbon empty even with pre-ribbon pinned projects, newly created projects, backup-restored pins, or default Live arc", () => {
    // Restore default placements (Live arc on the menu) as a fresh install has.
    updateUiPref("apps.placements", () => null);
    updateUiPref("apps.pages", () => null);
    const oldPinned = createProject({ name: "Harbour" }).id;
    setProjectPinned(oldPinned, true);
    const newlyMade = createProject({ name: "Orchard" }).id;
    expect(listPinnedProjectIds()).toEqual([oldPinned]);
    expect(rail.read()).toEqual([]);
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);
    expect(order()).not.toContain(oldPinned);
    expect(order()).not.toContain(newlyMade);
    expect(order()).not.toContain("arc-live");
    expect(order()).not.toContain("search");

    // Restoring a backup of an Arc with pinned projects and no apps.rail row puts nothing on the ribbon.
    restoreProjectsBackupState({
      schemaVersion: 1,
      projects: [
        {
          id: "00000000-0000-0000-0000-000000000000",
          name: "Default Project",
          description: null,
          avatar: { kind: "default" },
          pinned: true,
          defaultWorkspaceId: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        {
          id: "55555555-5555-4555-8555-555555555555",
          name: "Restored Pin",
          description: null,
          avatar: { kind: "initials" },
          pinned: true,
          defaultWorkspaceId: null,
          createdAt: "2026-12-02T00:00:00.000Z",
          updatedAt: "2026-12-02T00:00:00.000Z",
        },
      ],
      links: [],
      sessions: [],
    });
    expect(listPinnedProjectIds()).toContain("55555555-5555-4555-8555-555555555555");
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(rail.read()).toEqual([]);
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);
  });

  it("lets a project pinned before the ribbon came and a default menu page be added to the ribbon", async () => {
    updateUiPref("apps.placements", () => null);
    updateUiPref("apps.pages", () => null);
    const oldPinned = createProject({ name: "Harbour" }).id;
    setProjectPinned(oldPinned, true);

    expect(order()).not.toContain(oldPinned);
    expect(order()).not.toContain("arc-live");
    expect(await change("add", { kind: "project", ref: oldPinned })).toMatchObject({ ok: true });
    expect(await change("add", { kind: "page", ref: "arc-live" })).toMatchObject({ ok: true });
    expect(listPinnedProjectIds()).toEqual([oldPinned]);
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all", oldPinned, "arc-live"]);
  });

  it("answers no entries and leaves an unreadable value untouched without overwriting it", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const checked = createAppsRail({ log });
    expect(checked.read()).toEqual([]);
    const projectId = createProject({ name: "Harbour" }).id;
    for (const value of ["broken", 7, { v: 9 }, { v: 1, entries: { a: 1 } }]) {
      updateUiPref(APP_RAIL_PREFS_KEY, () => value);
      expect(checked.read()).toEqual([]);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(value);
      expect(await checked.change({ op: "add", entry: { kind: "project", ref: projectId } }, by())).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
      expect(listPinnedProjectIds()).toEqual([]);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(value);
    }
    expect(log.warn).toHaveBeenCalledWith({ evt: APP_RAIL_UNREADABLE_EVT, cause: expect.any(String) });
  });

  it("answers no entries and logs a code, never an error, when the store itself fails", () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    getPlayerOneDb().exec("DROP TABLE ui_preferences");
    expect(createAppsRail({ log }).read()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith({ evt: APP_RAIL_UNREADABLE_EVT, cause: expect.any(String) });
  });

  it("keeps a ribbon that was emptied empty after reload and across devices, including a stored empty v2 row", async () => {
    const oldPinned = createProject({ name: "Old Pin" }).id;
    setProjectPinned(oldPinned, true);
    const added = createProject({ name: "Added" }).id;
    expect(await change("add", { kind: "project", ref: added })).toMatchObject({ ok: true });
    expect(await change("remove", { kind: "project", ref: added })).toMatchObject({ ok: true });
    expect(await change("remove", builtin("dashboard"))).toMatchObject({ ok: true });
    expect(await change("remove", builtin("all"))).toMatchObject({ ok: true });

    // A fresh reader (reload / second device) sees the emptied v2 row and never pulls in old pins or defaults.
    const reloaded = createAppsRail();
    expect(
      reloaded
        .full()
        .filter((e) => !e.hidden)
        .map((e) => e.ref),
    ).toEqual(["chats", "inbox", "manage"]);
    expect(reloaded.read().some((e) => e.ref === oldPinned)).toBe(false);

    // A stored empty v2 row is not treated as new or legacy v1.
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({ v: 2, entries: [] }));
    expect(reloaded.read()).toEqual([]);
    expect(reloaded.full().map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual({ v: 2, entries: [] });
  });

  it("keeps both of two changes made at once, a page's slower one included", async () => {
    const results = await Promise.all([
      change("add", { kind: "page", ref: "sales" }),
      change("add", chat(CHAT), undefined, by("agent:main")),
      change("add", chat(OTHER_CHAT)),
      change("add", builtin("search")),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(order()).toEqual(expect.arrayContaining(["search", "sales", CHAT, OTHER_CHAT]));
    expect(rail.read().find((entry) => entry.ref === CHAT)?.addedBy).toBe("agent:main");
  });

  it("changes nothing and answers ok when what is added is already there, or what is removed is not", async () => {
    await change("add", chat(CHAT));
    await change("add", chat(OTHER_CHAT));
    const stored = readUiPrefs()[APP_RAIL_PREFS_KEY];
    events = 0;
    expect(await change("add", chat(CHAT), undefined, by("agent:main"))).toMatchObject({ ok: true });
    expect(await change("remove", { kind: "agent", ref: "writer" })).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(stored);
    expect(events).toBe(0);
  });

  it("pins a project it adds and unpins one it removes without reviving removed entries", async () => {
    const project: RailEntryId = { kind: "project", ref: createProject({ name: "Harbour" }).id };
    expect(await change("add", project, builtin("all"))).toMatchObject({ ok: true });
    expect(listPinnedProjectIds()).toEqual([project.ref]);
    expect(order().slice(4)).toEqual([project.ref, "all"]);

    expect(await change("remove", project)).toMatchObject({ ok: true });
    expect(listPinnedProjectIds()).toEqual([]);
    expect(order()).not.toContain(project.ref);

    // Pinning via low-level store without an explicit ribbon/UI action does not auto-add to a v2 ribbon.
    setProjectPinned(project.ref, true);
    expect(order()).not.toContain(project.ref);
    expect(await change("add", project)).toMatchObject({ ok: true });
    expect(order().at(-1)).toBe(project.ref);
  });

  it("completes a legacy v1 saved order in memory without writing on read, then stores v2 on the next explicit write", async () => {
    const pinnedAfterEdit = createProject({ name: "After Edit" }).id;
    setProjectPinned(pinnedAfterEdit, true);
    const v1Row = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "person" },
        { kind: "builtin", ref: "inbox", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", addedBy: "person" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_PREFS_KEY, () => v1Row);
    const read = rail.read();
    expect(read.map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "search", "all", pinnedAfterEdit]);
    expect(read.find((e) => e.ref === "search")?.hidden).toBe(true);
    // Reading never writes: v1 stays stored until the next explicit change.
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(v1Row);

    expect(await change("remove", builtin("manage"))).toMatchObject({ ok: false, code: "not_allowed" });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(v1Row);

    expect(await change("move", builtin("manage"), builtin("dashboard"))).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 2 });
    expect(order()).toEqual(["chats", "inbox", "manage", "dashboard", "search", "all", pinnedAfterEdit]);

    // Once upgraded to v2, later unrequested store pins do not appear on their own.
    const laterStorePin = createProject({ name: "Later Store" }).id;
    setProjectPinned(laterStorePin, true);
    expect(order()).not.toContain(laterStorePin);
  });

  it("keeps person and system entries (including a project and arc-live) in order and Search hidden when completing a v1 ribbon", async () => {
    updateUiPref("apps.placements", () => null);
    updateUiPref("apps.pages", () => null);
    const personProject = createProject({ name: "Person Project" }).id;
    const systemProject = createProject({ name: "System Project" }).id;
    setProjectPinned(personProject, true);
    setProjectPinned(systemProject, true);

    const v1Row = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: personProject, addedBy: "person" },
        { kind: "project", ref: systemProject, addedBy: "system" },
        { kind: "page", ref: "arc-live", addedBy: "system" },
        { kind: "chat", ref: CHAT, addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_PREFS_KEY, () => v1Row);

    const entries = rail.read();
    // Read never mutates storage.
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(v1Row);
    expect(entries.filter((e) => !e.hidden).map((e) => e.ref)).toEqual([
      "chats",
      "inbox",
      "dashboard",
      "manage",
      "all",
      personProject,
      systemProject,
      "arc-live",
      CHAT,
    ]);
    expect(entries.find((e) => e.ref === "search")?.hidden).toBe(true);
    expect(railShows(rail.full(), builtin("search"))).toBe(false);
    expect(entries.find((e) => e.ref === personProject)?.addedBy).toBe("person");
    expect(entries.find((e) => e.ref === systemProject)?.addedBy).toBe("system");
    expect(entries.find((e) => e.ref === "arc-live")?.addedBy).toBe("system");
    expect(entries.find((e) => e.ref === CHAT)?.addedBy).toBe("person");

    // First explicit write upgrades to v2 and keeps every entry in order with Search hidden.
    expect(await change("move", builtin("dashboard"), builtin("inbox"))).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 2 });
    const reloaded = createAppsRail();
    expect(
      reloaded
        .full()
        .filter((e) => !e.hidden)
        .map((e) => e.ref),
    ).toEqual(["chats", "dashboard", "inbox", "manage", "all", personProject, systemProject, "arc-live", CHAT]);
    expect(railShows(reloaded.full(), builtin("search"))).toBe(false);
  });

  it("shows stored v2 projects and pages while they exist regardless of is_pinned or onMenu", async () => {
    const projectId = createProject({ name: "Restored Project" }).id;
    expect(listPinnedProjectIds()).toEqual([]);
    // sales page exists with onMenu: false from beforeEach.
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: projectId, addedBy: "person" },
        { kind: "page", ref: "sales", addedBy: "person" },
      ],
    }));

    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all", projectId, "sales"]);

    // Deleting the project or page hides it on read.
    deleteProject(projectId);
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all", "sales"]);
  });

  it("hides a chat in Trash on read without dropping it on unrelated writes, so untrash brings it back", async () => {
    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    expect(await change("add", chat(OTHER_CHAT))).toMatchObject({ ok: true });

    // Move CHAT into Trash via trash_index matching ACTIVE_SESSION_INDEX_WHERE.
    const db = getPlayerOneDb();
    db.prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).run(
      CHAT_TRASH_TYPE,
      CHAT,
      DEFAULT_PROJECT_ID,
      "2026-12-02T00:00:00.000Z",
      JSON.stringify({ currentSessionId: `${CHAT}-id` }),
    );

    // Hidden while in Trash.
    expect(rail.read().map((e) => e.ref)).not.toContain(CHAT);
    expect(rail.read().map((e) => e.ref)).toContain(OTHER_CHAT);

    // An unrelated write (moving a built-in) must NOT drop the trashed chat from stored apps.rail.
    expect(await change("move", builtin("dashboard"), builtin("inbox"))).toMatchObject({ ok: true });
    expect(JSON.stringify(readUiPrefs()[APP_RAIL_PREFS_KEY])).toContain(CHAT);

    // Restoring the chat from Trash brings it right back onto the ribbon.
    db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?").run(CHAT_TRASH_TYPE, CHAT);
    expect(rail.read().map((e) => e.ref)).toContain(CHAT);
  });

  it("preserves unknown entry kinds on write while filtering them out on read", async () => {
    const unknownEntry = { kind: "folder", ref: "work-folder", addedBy: "person", label: "Work" };
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        unknownEntry,
        { kind: "chat", ref: CHAT, addedBy: "person" },
      ],
    }));

    // Filtered out for showing.
    expect(rail.read().map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "all", CHAT]);

    // Preserved verbatim on an unrelated write.
    expect(await change("add", chat(OTHER_CHAT))).toMatchObject({ ok: true });
    const stored = readUiPrefs()[APP_RAIL_PREFS_KEY] as { v: number; entries: unknown[] };
    expect(stored.entries).toContainEqual(unknownEntry);
  });

  it("writes nothing when apps.pages or apps.placements do not parse, so no page is dropped", async () => {
    const v1Row = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "sales", addedBy: "person" },
      ],
    };
    for (const [key, corrupt] of [
      ["apps.pages", "broken"],
      ["apps.pages", { v: 99, pages: [] }],
      ["apps.placements", "broken"],
      ["apps.placements", { v: 1, page: "not-a-list" }],
    ] as const) {
      updateUiPref("apps.pages", () => null);
      updateUiPref("apps.placements", () => null);
      updateUiPref(key, () => corrupt);
      updateUiPref(APP_RAIL_PREFS_KEY, () => v1Row);

      expect(
        await change("move", builtin("dashboard"), builtin("inbox")),
        `${key}:${JSON.stringify(corrupt)}`,
      ).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(v1Row);
      expect(readUiPrefs()[key]).toEqual(corrupt);
    }
  });

  it("rolls back projects.is_pinned when the ribbon write fails inside the same transaction", async () => {
    const projectId = createProject({ name: "Atomic Pin" }).id;
    const db = getPlayerOneDb();
    db.exec(`
      CREATE TRIGGER fail_rail_insert BEFORE INSERT ON ui_preferences
      WHEN NEW.key = '${APP_RAIL_PREFS_KEY}'
      BEGIN SELECT RAISE(ABORT, 'simulated_rail_write_failure'); END;
    `);
    try {
      await expect(change("add", { kind: "project", ref: projectId })).rejects.toThrow("simulated_rail_write_failure");
      expect(listPinnedProjectIds()).toEqual([]);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
      // Also rolls back apps.pages onMenu when the ribbon write fails inside updateAppPages.
      await expect(service.updatePage({ id: "sales", onMenu: true })).rejects.toThrow("simulated_rail_write_failure");
      expect(await onMenu()).toBe(false);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_rail_insert");
    }

    // Also leaves apps.pages onMenu unchanged when apps.rail is unreadable (both via rail.change and service.updatePage).
    updateUiPref(APP_RAIL_PREFS_KEY, () => "broken");
    expect(await change("add", { kind: "page", ref: "sales" })).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await service.updatePage({ id: "sales", onMenu: true })).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await onMenu()).toBe(false);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBe("broken");
  });

  it("does not add an off-ribbon page when apps.pages.update leaves onMenu unchanged, and keeps the old slot on apps.place replaces", async () => {
    // Restore default placements (arc-live has onMenu: true, absent apps.rail).
    updateUiPref("apps.placements", () => null);
    updateUiPref("apps.pages", () => null);
    expect(order()).not.toContain("arc-live");
    // Submitting onMenu: true when arc-live is already onMenu: true is not a change to onMenu.
    expect(await service.updatePage({ id: "arc-live", title: "Live Renamed", onMenu: true })).toMatchObject({
      ok: true,
    });
    expect(order()).not.toContain("arc-live");

    // Replacing a placed page app keeps the replaced page's slot on the ribbon.
    writeAppFolder(fixture.arc, "alpha", { title: "Alpha", places: ["page"] });
    writeAppFolder(fixture.arc, "alpha-v2", { title: "Alpha V2", places: ["page"] });
    writeAppFolder(fixture.arc, "beta", { title: "Beta", places: ["page"] });
    updateAppPlacements(() => ({ ok: true, placements: EMPTY_APP_PLACEMENTS }));
    expect(await service.place({ ref: { source: "arc", name: "alpha" }, place: "page" })).toMatchObject({ ok: true });
    expect(await service.place({ ref: { source: "arc", name: "beta" }, place: "page" })).toMatchObject({ ok: true });
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all", "alpha", "beta"]);

    expect(
      await service.place({
        ref: { source: "arc", name: "alpha-v2" },
        place: "page",
        replaces: { source: "arc", name: "alpha" },
      }),
    ).toMatchObject({ ok: true });
    expect(order()).toEqual(["chats", "inbox", "dashboard", "manage", "all", "alpha-v2", "beta"]);
  });

  it("sets a page on the menu and off it, and syncs explicit page actions from the apps service", async () => {
    const page: RailEntryId = { kind: "page", ref: "sales" };
    expect(await change("add", page)).toMatchObject({ ok: true });
    expect(await onMenu()).toBe(true);
    expect(await change("remove", page)).toMatchObject({ ok: true });
    expect(await onMenu()).toBe(false);
    expect(order()).not.toContain("sales");

    // Creating a page with onMenu: true puts it on the ribbon; renaming a hidden page does not.
    const created = await service.createPage({ id: "ops", title: "Ops", onMenu: true });
    expect(created).toMatchObject({ ok: true });
    expect(order()).toContain("ops");
    await service.updatePage({ id: "ops", onMenu: false });
    expect(order()).not.toContain("ops");
    await service.updatePage({ id: "ops", title: "Ops Renamed" });
    expect(order()).not.toContain("ops");
    await service.updatePage({ id: "ops", onMenu: true });
    expect(order()).toContain("ops");
    await service.deletePage({ id: "ops" });
    expect(order()).not.toContain("ops");
  });

  it("never drops a newly added chat or agent when 50+ trashed or dead picks are stored", async () => {
    const db = getPlayerOneDb();
    const trashedKeys = Array.from({ length: RAIL_PICKS_MAX }, (_, i) => `agent:main:dashboard:trashed-${i}`);
    const deadKeys = Array.from({ length: 10 }, (_, i) => `agent:main:dashboard:dead-${i}`);
    for (const key of trashedKeys) {
      db.prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, ?, ?, 1, ?)`,
      ).run(
        CHAT_TRASH_TYPE,
        key,
        DEFAULT_PROJECT_ID,
        "2026-12-02T00:00:00.000Z",
        JSON.stringify({ currentSessionId: `${key}-id` }),
      );
    }
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        ...trashedKeys.map((ref) => ({ kind: "chat", ref, addedBy: "person" })),
        ...deadKeys.map((ref) => ({ kind: "chat", ref, addedBy: "person" })),
      ],
    }));

    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    expect(await change("add", { kind: "agent", ref: "writer" })).toMatchObject({ ok: true });
    expect(rail.read().map((entry) => entry.ref)).toContain(CHAT);
    expect(rail.read().map((entry) => entry.ref)).toContain("writer");
    const stored = readUiPrefs()[APP_RAIL_PREFS_KEY] as { v: number; entries: Array<{ ref: string }> };
    expect(stored.entries.map((entry) => entry.ref)).toContain(CHAT);
    expect(stored.entries.map((entry) => entry.ref)).toContain("writer");
    expect(stored.entries.map((entry) => entry.ref)).toContain(trashedKeys[0]);
    expect(stored.entries.map((entry) => entry.ref)).toContain(deadKeys[0]);
    expect(rail.read().map((entry) => entry.ref)).not.toContain(deadKeys[0]);
  });

  it("never drops stored entries on write even with a partly readable agent list, partly corrupt pages, or deleted targets", async () => {
    const projectId = createProject({ name: "Temporary" }).id;
    await change("add", chat(CHAT));
    await change("add", { kind: "project", ref: projectId });
    await change("add", { kind: "page", ref: "sales" });
    await change("add", { kind: "agent", ref: "vanished" });
    await change("add", { kind: "agent", ref: "maybe-agent" });

    // Partly readable agent list (vanished reported absent, maybe-agent present), deleted chat and project,
    // and partly corrupt apps.pages (one valid page, one malformed entry).
    getPlayerOneDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run(CHAT);
    deleteProject(projectId);
    const partlyCorruptPages = {
      v: 1,
      pages: [{ id: "dashboard", title: "Dashboard", onMenu: true, items: [] }, { broken: true }],
    };
    updateUiPref("apps.pages", () => partlyCorruptPages);
    registerProjectEntityPresenceCheck("agent", (id) => id !== "vanished" && id !== "nobody");

    // Read is pure and hides the entries whose targets are gone or unparsed.
    expect(rail.read().map((entry) => entry.ref)).not.toContain(CHAT);
    expect(rail.read().map((entry) => entry.ref)).not.toContain(projectId);
    expect(rail.read().map((entry) => entry.ref)).not.toContain("sales");
    expect(rail.read().map((entry) => entry.ref)).not.toContain("vanished");
    expect(rail.read().map((entry) => entry.ref)).toContain("maybe-agent");

    // Unrelated writes (including a page write passing baselinePages/pages) never drop any stored entry.
    expect(await change("move", builtin("dashboard"), builtin("inbox"))).toMatchObject({ ok: true });
    expect(await service.createPage({ id: "ops", title: "Ops", onMenu: true })).toMatchObject({ ok: true });
    const storedJson = JSON.stringify(readUiPrefs()[APP_RAIL_PREFS_KEY]);
    expect(storedJson).toContain(CHAT);
    expect(storedJson).toContain(projectId);
    expect(storedJson).toContain('"sales"');
    expect(storedJson).toContain("vanished");
    expect(storedJson).toContain("maybe-agent");
    expect(storedJson).toContain('"ops"');

    // If an agent or chat becomes present again later, it shows again without having been lost.
    registerProjectEntityPresenceCheck("agent", () => true);
    expect(rail.read().map((entry) => entry.ref)).toContain("vanished");

    // On a legacy v1 row, unreadable apps.pages refuses conversion even when a caller supplies baselinePages/pages.
    const v1Row = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "sales", addedBy: "person" },
      ],
    };
    updateUiPref("apps.pages", () => partlyCorruptPages);
    updateUiPref(APP_RAIL_PREFS_KEY, () => v1Row);
    expect(await service.createPage({ id: "ops2", title: "Ops 2", onMenu: true })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(v1Row);
    expect(readUiPrefs()["apps.pages"]).toEqual(partlyCorruptPages);
  });

  it("removes any stored entry including trashed chats and already-deleted targets", async () => {
    const db = getPlayerOneDb();
    const projectId = createProject({ name: "Soon Gone" }).id;
    await change("add", chat(CHAT));
    await change("add", { kind: "project", ref: projectId });

    // Move CHAT to Trash and delete projectId directly.
    db.prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).run(
      CHAT_TRASH_TYPE,
      CHAT,
      DEFAULT_PROJECT_ID,
      "2026-12-02T00:00:00.000Z",
      JSON.stringify({ currentSessionId: `${CHAT}-id` }),
    );
    deleteProject(projectId);

    // Neither is showing on the live rail, yet explicit remove removes both from storage.
    expect(rail.read().map((entry) => entry.ref)).not.toContain(CHAT);
    expect(await change("remove", chat(CHAT))).toMatchObject({ ok: true });
    expect(await change("remove", { kind: "project", ref: projectId })).toMatchObject({ ok: true });
    expect(JSON.stringify(readUiPrefs()[APP_RAIL_PREFS_KEY])).not.toContain(CHAT);
    expect(JSON.stringify(readUiPrefs()[APP_RAIL_PREFS_KEY])).not.toContain(projectId);

    // Restoring CHAT from Trash after explicit removal does not bring it back onto the ribbon.
    db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?").run(CHAT_TRASH_TYPE, CHAT);
    expect(rail.read().map((entry) => entry.ref)).not.toContain(CHAT);
  });

  it("takes the pre-change baseline on the first write to a v1 row for project before/addedBy, page before/addedBy, and apps.place replaces", async () => {
    // 1. Project add with before + agent addedBy on a v1 row.
    const projA = createProject({ name: "Proj A" }).id;
    const projB = createProject({ name: "Proj B" }).id;
    setProjectPinned(projA, true);
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: projA, addedBy: "person" },
      ],
    }));
    expect(
      await rail.change(
        { op: "add", entry: { kind: "project", ref: projB }, before: { kind: "project", ref: projA } },
        { addedBy: "agent:helper", pages: service },
      ),
    ).toMatchObject({ ok: true });
    const afterProj = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; addedBy: string }>;
    };
    expect(afterProj.v).toBe(2);
    expect(afterProj.entries.map((entry) => entry.ref)).toEqual([
      "chats",
      "inbox",
      "dashboard",
      "manage",
      "search",
      "all",
      projB,
      projA,
    ]);
    expect(afterProj.entries.find((entry) => entry.ref === projB)?.addedBy).toBe("agent:helper");

    // 2. Page add with before + agent addedBy on a v1 row.
    await service.createPage({ id: "other", title: "Other", onMenu: true });
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "other", addedBy: "person" },
      ],
    }));
    expect(
      await rail.change(
        { op: "add", entry: { kind: "page", ref: "sales" }, before: { kind: "page", ref: "other" } },
        { addedBy: "agent:helper", pages: service },
      ),
    ).toMatchObject({ ok: true });
    const afterPage = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; addedBy: string }>;
    };
    expect(afterPage.v).toBe(2);
    const salesIdx = afterPage.entries.findIndex((entry) => entry.ref === "sales");
    const otherIdx = afterPage.entries.findIndex((entry) => entry.ref === "other");
    expect(salesIdx).toBeGreaterThan(-1);
    expect(salesIdx).toBe(otherIdx - 1);
    expect(afterPage.entries[salesIdx]?.addedBy).toBe("agent:helper");

    // 3. apps.place with replaces keeps the replaced page's slot and addedBy on the first write to a v1 row.
    writeAppFolder(fixture.arc, "alpha", { title: "Alpha", places: ["page"] });
    writeAppFolder(fixture.arc, "alpha-v2", { title: "Alpha V2", places: ["page"] });
    writeAppFolder(fixture.arc, "beta", { title: "Beta", places: ["page"] });
    updateAppPlacements(() => ({
      ok: true,
      placements: {
        ...EMPTY_APP_PLACEMENTS,
        page: [
          { source: "arc", name: "alpha" },
          { source: "arc", name: "beta" },
        ],
      },
    }));
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "alpha", addedBy: "person" },
        { kind: "page", ref: "beta", addedBy: "person" },
      ],
    }));
    expect(
      await service.place({
        ref: { source: "arc", name: "alpha-v2" },
        place: "page",
        replaces: { source: "arc", name: "alpha" },
        railAddedBy: "agent:helper",
      }),
    ).toMatchObject({ ok: true });
    const afterReplace = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; addedBy: string }>;
    };
    expect(afterReplace.v).toBe(2);
    const v2Idx = afterReplace.entries.findIndex((entry) => entry.ref === "alpha-v2");
    const betaIdx = afterReplace.entries.findIndex((entry) => entry.ref === "beta");
    expect(v2Idx).toBeGreaterThan(-1);
    expect(v2Idx).toBe(betaIdx - 1);
    expect(afterReplace.entries[v2Idx]?.addedBy).toBe("agent:helper");
  });

  it("refuses unplace without overwriting unreadable apps.pages or apps.placements", async () => {
    const railRow = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "sales", addedBy: "person" },
      ],
    };
    for (const [key, corrupt] of [
      ["apps.pages", "broken"],
      ["apps.pages", { v: 99, pages: [] }],
      ["apps.placements", "broken"],
      ["apps.placements", { v: 1, page: "not-a-list" }],
    ] as const) {
      updateUiPref("apps.pages", () => null);
      updateUiPref("apps.placements", () => null);
      updateUiPref(key, () => corrupt);
      updateUiPref(APP_RAIL_PREFS_KEY, () => railRow);

      for (const place of ["page", "tile", undefined] as const) {
        expect(
          await service.unplace({
            ref: { source: "arc", name: "arc-live" },
            ...(place ? { place } : {}),
          }),
          `${key}:${String(place)}`,
        ).toMatchObject({ ok: false, code: "not_allowed" });
        expect(readUiPrefs()[key]).toEqual(corrupt);
        expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(railRow);
      }
    }
  });

  it("refuses what does not exist and writes nothing", async () => {
    for (const entry of [
      chat("agent:main:dashboard:gone"),
      { kind: "agent", ref: "nobody" },
      { kind: "page", ref: "nothing" },
      { kind: "project", ref: "44444444-4444-4444-8444-444444444444" },
    ] satisfies RailEntryId[]) {
      expect(await change("add", entry), entry.kind).toMatchObject({ ok: false, code: "not_found" });
    }
    expect(await change("remove", builtin("inbox"))).toMatchObject({ ok: false, code: "not_allowed" });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(events).toBe(0);
  });

  it("announces a change as a revision only, never with the entries", async () => {
    const announced: string[] = [];
    const stop = onUiPrefsUpdated((event) => announced.push(...Object.keys(event.prefs)));
    try {
      await change("add", chat(CHAT));
      await change("move", builtin("chats"));
      await change("add", { kind: "page", ref: "sales" });
    } finally {
      stop();
    }
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeDefined();
    expect(events).toBeGreaterThanOrEqual(3);
    expect(announced).not.toContain(APP_RAIL_PREFS_KEY);
  });

  it("tells every open window about a change", async () => {
    await change("move", builtin("chats"));
    expect(events).toBe(1);
    await change("move", builtin("chats"));
    expect(events).toBe(1);
  });
});
