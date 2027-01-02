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
import {
  APP_RAIL_UNREADABLE_EVT,
  createAppsRail,
  setProjectPinnedWithRail,
  type RailChangeOptions,
} from "./rail-store.js";
import {
  APP_RAIL_LEGACY_PREFS_KEY,
  APP_RAIL_PREFS_KEY,
  RAIL_PICKS_MAX,
  railShows,
  type RailEntryId,
  type RailOp,
  type RailZone,
} from "./rail.js";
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
const change = (op: RailOp, entry: RailEntryId, before?: RailEntryId, options = by(), zone?: RailZone) =>
  rail.change({ op, entry, ...(zone ? { zone } : {}), ...(before ? { before } : {}) }, options);
const chat = (ref: string): RailEntryId => ({ kind: "chat", ref });
const builtin = (ref: string): RailEntryId => ({ kind: "builtin", ref });
const order = () => rail.full().map((entry) => entry.ref);
const zonedOrder = () => rail.full().map((entry) => `${entry.zone}:${entry.ref}`);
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
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
    expect(order()).not.toContain(oldPinned);
    expect(order()).not.toContain(newlyMade);
    expect(order()).not.toContain("arc-live");

    // Restoring a backup of an Arc with pinned projects and no rail row puts nothing on the ribbon.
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
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
    expect(rail.read()).toEqual([]);
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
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
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", `top:${oldPinned}`, "top:arc-live", "bottom:dashboard"]);
  });

  it("adds a project and a page directly into the bottom zone via zone or before, keeping pins and menu in sync", async () => {
    const projZone = createProject({ name: "Bottom Zone Project" }).id;
    const projBefore = createProject({ name: "Bottom Before Project" }).id;
    await service.createPage({ id: "ops", title: "Ops", onMenu: false });

    // Project with zone: "bottom" -> first place of bottom (above Dashboard).
    expect(await change("add", { kind: "project", ref: projZone }, undefined, by(), "bottom")).toMatchObject({
      ok: true,
    });
    // Project with before: settings -> last place of bottom (below Dashboard).
    expect(await change("add", { kind: "project", ref: projBefore }, builtin("settings"))).toMatchObject({ ok: true });
    // Page with zone: "bottom" -> first place of bottom (above projZone).
    expect(await change("add", { kind: "page", ref: "sales" }, undefined, by(), "bottom")).toMatchObject({ ok: true });
    // Page with before: dashboard -> right above Dashboard.
    expect(await change("add", { kind: "page", ref: "ops" }, builtin("dashboard"))).toMatchObject({ ok: true });

    expect(zonedOrder()).toEqual([
      "top:chats",
      "top:inbox",
      "bottom:sales",
      `bottom:${projZone}`,
      "bottom:ops",
      "bottom:dashboard",
      `bottom:${projBefore}`,
    ]);
    expect(listPinnedProjectIds().toSorted()).toEqual([projZone, projBefore].toSorted());
    expect(await onMenu()).toBe(true);
    expect((await service.listPages()).find((page) => page.id === "ops")?.onMenu).toBe(true);
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
  });

  it("answers no entries and refuses every write on each kind of unreadable row without falling back or overwriting", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const checked = createAppsRail({ log });
    expect(checked.read()).toEqual([]);
    const projectId = createProject({ name: "Harbour" }).id;
    const validLegacy = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "chat", ref: CHAT, addedBy: "person" },
      ],
    };

    // 1. New key unreadable while legacy key is valid: does NOT fall back to legacy, shows default, refuses writes.
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => validLegacy);
    for (const value of [
      "broken",
      7,
      { v: 1, entries: [] },
      { v: 2, entries: [] },
      { v: 9 },
      { v: 3, entries: "no" },
    ]) {
      updateUiPref(APP_RAIL_PREFS_KEY, () => value);
      expect(checked.read(), `zones:${JSON.stringify(value)}`).toEqual([]);
      expect(checked.full().map((e) => `${e.zone}:${e.ref}`)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
      expect(await checked.change({ op: "add", entry: { kind: "project", ref: projectId } }, by())).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
      expect(listPinnedProjectIds()).toEqual([]);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(value);
      expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(validLegacy);
    }

    // 2. New key absent and legacy key unreadable: same behavior, writes neither key.
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    for (const value of ["broken", 7, { v: 3, entries: [] }, { v: 9 }, { v: 1, entries: { a: 1 } }]) {
      updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => value);
      expect(checked.read(), `legacy:${JSON.stringify(value)}`).toEqual([]);
      expect(checked.full().map((e) => `${e.zone}:${e.ref}`)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
      expect(await checked.change({ op: "add", entry: { kind: "project", ref: projectId } }, by())).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
      expect(listPinnedProjectIds()).toEqual([]);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
      expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(value);
    }
    expect(log.warn).toHaveBeenCalledWith({ evt: APP_RAIL_UNREADABLE_EVT, cause: expect.any(String) });
  });

  it("answers no entries and logs a code, never an error, when the store itself fails", () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    getPlayerOneDb().exec("DROP TABLE ui_preferences");
    expect(createAppsRail({ log }).read()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith({ evt: APP_RAIL_UNREADABLE_EVT, cause: expect.any(String) });
  });

  it("keeps a ribbon that was emptied empty after reload and across devices, including a stored empty v3 row", async () => {
    const oldPinned = createProject({ name: "Old Pin" }).id;
    setProjectPinned(oldPinned, true);
    const added = createProject({ name: "Added" }).id;
    expect(await change("add", { kind: "project", ref: added })).toMatchObject({ ok: true });
    expect(await change("remove", { kind: "project", ref: added })).toMatchObject({ ok: true });
    expect(await change("remove", builtin("dashboard"))).toMatchObject({ ok: true });

    // A fresh reader (reload / second device) sees the emptied v3 row and never pulls in old pins or defaults.
    const reloaded = createAppsRail();
    expect(
      reloaded
        .full()
        .filter((e) => !e.hidden)
        .map((e) => `${e.zone}:${e.ref}`),
    ).toEqual(["top:chats", "top:inbox"]);
    expect(reloaded.read().some((e) => e.ref === oldPinned)).toBe(false);

    // A stored empty v3 row is not treated as legacy v1.
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({ v: 3, entries: [] }));
    expect(reloaded.read()).toEqual([]);
    expect(reloaded.full().map((e) => `${e.zone}:${e.ref}`)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual({ v: 3, entries: [] });
  });

  it("keeps concurrent changes made at once across both zones, a page's slower one included", async () => {
    const results = await Promise.all([
      change("add", { kind: "page", ref: "sales" }, undefined, by(), "bottom"),
      change("add", chat(CHAT), undefined, by("agent:main"), "top"),
      change("add", chat(OTHER_CHAT), builtin("settings")),
      change("move", builtin("inbox"), builtin("dashboard")),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(zonedOrder()).toEqual(
      expect.arrayContaining(["top:chats", `top:${CHAT}`, "bottom:sales", "bottom:inbox", `bottom:${OTHER_CHAT}`]),
    );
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
    expect(await change("add", project, builtin("chats"))).toMatchObject({ ok: true });
    expect(listPinnedProjectIds()).toEqual([project.ref]);
    expect(zonedOrder()).toEqual([`top:${project.ref}`, "top:chats", "top:inbox", "bottom:dashboard"]);

    expect(await change("remove", project)).toMatchObject({ ok: true });
    expect(listPinnedProjectIds()).toEqual([]);
    expect(order()).not.toContain(project.ref);

    // Pinning via low-level store without an explicit ribbon/UI action does not auto-add to a v3 ribbon.
    setProjectPinned(project.ref, true);
    expect(order()).not.toContain(project.ref);
    expect(await change("add", project)).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", `top:${project.ref}`, "bottom:dashboard"]);
  });

  it("converts a well-filled v2 row on read without writing, drops retired built-ins, and leaves apps.rail byte-for-byte identical after ten changes", async () => {
    const projA = createProject({ name: "Alpha" }).id;
    const projB = createProject({ name: "Beta" }).id;
    await service.createPage({ id: "ops", title: "Ops", onMenu: false });
    const unknownTop = { kind: "folder", ref: "work-folder", addedBy: "person", label: "Work" };
    const v2Row = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: projA, addedBy: "person" },
        unknownTop,
        { kind: "page", ref: "sales", addedBy: "agent:helper" },
        { kind: "chat", ref: CHAT, addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v2Row);
    const legacyBytesBefore = JSON.stringify(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]);

    // Reading converts in memory without writing apps.rail.zones or touching apps.rail.
    const read = rail.read();
    expect(read.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${projA}`,
      "top:sales",
      `top:${CHAT}`,
      "bottom:dashboard",
    ]);
    expect(read.find((e) => e.ref === "dashboard")?.hidden).toBe(true);
    expect(read.find((e) => e.ref === "sales")?.addedBy).toBe("agent:helper");
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(JSON.stringify(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY])).toBe(legacyBytesBefore);

    // Ten real changes write only apps.rail.zones; apps.rail stays byte-for-byte identical.
    expect(await change("add", { kind: "project", ref: projB }, undefined, by(), "bottom")).toMatchObject({ ok: true });
    expect(await change("add", { kind: "page", ref: "ops" }, builtin("settings"))).toMatchObject({ ok: true });
    expect(await change("add", chat(OTHER_CHAT))).toMatchObject({ ok: true });
    expect(await change("move", builtin("inbox"), builtin("chats"))).toMatchObject({ ok: true });
    expect(await change("move", chat(CHAT), undefined, by(), "bottom")).toMatchObject({ ok: true });
    expect(await change("add", builtin("dashboard"), undefined, by(), "bottom")).toMatchObject({ ok: true });
    expect(await change("move", builtin("dashboard"), builtin("inbox"))).toMatchObject({ ok: true });
    expect(await change("remove", builtin("dashboard"))).toMatchObject({ ok: true });
    expect(await change("move", { kind: "page", ref: "sales" }, builtin("settings"))).toMatchObject({ ok: true });
    expect(await change("remove", chat(OTHER_CHAT))).toMatchObject({ ok: true });

    expect(JSON.stringify(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY])).toBe(legacyBytesBefore);
    const saved = readUiPrefs()[APP_RAIL_PREFS_KEY] as { v: number; entries: unknown[] };
    expect(saved.v).toBe(3);
    expect(saved.entries).toContainEqual({ ...unknownTop, zone: "top" });
    expect(JSON.stringify(saved)).not.toContain('"manage"');
    expect(JSON.stringify(saved)).not.toContain('"search"');
    expect(JSON.stringify(saved)).not.toContain('"all"');
  });

  it("uses apps.rail.zones alone once both rows exist, whatever apps.rail holds", async () => {
    const legacyProject = createProject({ name: "Legacy Only" }).id;
    const zonesProject = createProject({ name: "Zones Only" }).id;
    const legacyRow = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "project", ref: legacyProject, addedBy: "person" },
      ],
    };
    const zonesRow = {
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "project", ref: zonesProject, zone: "bottom", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => legacyRow);
    updateUiPref(APP_RAIL_PREFS_KEY, () => zonesRow);

    expect(zonedOrder()).toEqual(["top:inbox", "top:chats", `bottom:${zonesProject}`, "bottom:dashboard"]);
    expect(order()).not.toContain(legacyProject);

    expect(await change("add", chat(CHAT), undefined, by(), "bottom")).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual([
      "top:inbox",
      "top:chats",
      `bottom:${CHAT}`,
      `bottom:${zonesProject}`,
      "bottom:dashboard",
    ]);
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(legacyRow);
  });

  it("converts a legacy v1 row on first write by pinning a project, by a page change, and by a move, never writing apps.rail", async () => {
    const pinnedBefore = createProject({ name: "Pinned Before" }).id;
    const pinnedNew = createProject({ name: "Pinned New" }).id;
    setProjectPinned(pinnedBefore, true);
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

    // 1. By move first.
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);
    expect(rail.read().map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${pinnedBefore}`,
      "bottom:dashboard",
    ]);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);

    expect(await change("move", builtin("inbox"), builtin("chats"))).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    expect(zonedOrder()).toEqual(["top:inbox", "top:chats", `top:${pinnedBefore}`, "bottom:dashboard"]);

    // 2. By pinning a project first (via setProjectPinnedWithRail).
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);
    expect(
      setProjectPinnedWithRail(pinnedNew, true, { addedBy: "person", zone: "bottom", db: getPlayerOneDb() }),
    ).toMatchObject({ ok: true, pinChanged: true, railChanged: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    expect(zonedOrder()).toEqual([
      "top:chats",
      "top:inbox",
      `top:${pinnedBefore}`,
      `bottom:${pinnedNew}`,
      "bottom:dashboard",
    ]);

    // 3. By a page change first (via service.updatePage onMenu: true).
    setProjectPinned(pinnedNew, false);
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);
    expect(await service.updatePage({ id: "sales", onMenu: true })).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", `top:${pinnedBefore}`, "top:sales", "bottom:dashboard"]);
  });

  it("keeps person and system entries (including a project and arc-live) in order and Dashboard hidden when completing a v1 ribbon", async () => {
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
        { kind: "builtin", ref: "dashboard", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: personProject, addedBy: "person" },
        { kind: "project", ref: systemProject, addedBy: "system" },
        { kind: "page", ref: "arc-live", addedBy: "system" },
        { kind: "chat", ref: CHAT, addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);

    const entries = rail.read();
    // Read never mutates storage.
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(entries.filter((e) => !e.hidden).map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${personProject}`,
      `top:${systemProject}`,
      "top:arc-live",
      `top:${CHAT}`,
    ]);
    expect(entries.find((e) => e.ref === "dashboard")).toMatchObject({ zone: "bottom", hidden: true });
    expect(railShows(rail.full(), builtin("dashboard"))).toBe(false);
    expect(entries.find((e) => e.ref === personProject)?.addedBy).toBe("person");
    expect(entries.find((e) => e.ref === systemProject)?.addedBy).toBe("system");
    expect(entries.find((e) => e.ref === "arc-live")?.addedBy).toBe("system");
    expect(entries.find((e) => e.ref === CHAT)?.addedBy).toBe("person");

    // First explicit write writes apps.rail.zones (v: 3) and leaves apps.rail untouched.
    expect(await change("move", builtin("inbox"), builtin("chats"))).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    const reloaded = createAppsRail();
    expect(
      reloaded
        .full()
        .filter((e) => !e.hidden)
        .map((e) => `${e.zone}:${e.ref}`),
    ).toEqual([
      "top:inbox",
      "top:chats",
      `top:${personProject}`,
      `top:${systemProject}`,
      "top:arc-live",
      `top:${CHAT}`,
    ]);
    expect(railShows(reloaded.full(), builtin("dashboard"))).toBe(false);
  });

  it("shows stored v3 projects and pages while they exist regardless of is_pinned or onMenu", async () => {
    const projectId = createProject({ name: "Restored Project" }).id;
    expect(listPinnedProjectIds()).toEqual([]);
    // sales page exists with onMenu: false from beforeEach.
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "project", ref: projectId, zone: "top", addedBy: "person" },
        { kind: "page", ref: "sales", zone: "bottom", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    }));

    expect(zonedOrder()).toEqual(["top:inbox", "top:chats", `top:${projectId}`, "bottom:sales", "bottom:dashboard"]);

    // Deleting the project hides it on read.
    deleteProject(projectId);
    expect(zonedOrder()).toEqual(["top:inbox", "top:chats", "bottom:sales", "bottom:dashboard"]);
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

    // An unrelated write (moving a built-in) must NOT drop the trashed chat from stored apps.rail.zones.
    expect(await change("move", builtin("dashboard"), builtin("inbox"))).toMatchObject({ ok: true });
    expect(JSON.stringify(readUiPrefs()[APP_RAIL_PREFS_KEY])).toContain(CHAT);

    // Restoring the chat from Trash brings it right back onto the ribbon.
    db.prepare("DELETE FROM trash_index WHERE entityType = ? AND entityKey = ?").run(CHAT_TRASH_TYPE, CHAT);
    expect(rail.read().map((e) => e.ref)).toContain(CHAT);
  });

  it("gives an unknown entry after Manage/Search/All in a v2 row the top zone and keeps it across later writes", async () => {
    const afterAllUnknown = { kind: "builtin", ref: "future-tool", addedBy: "person" };
    const afterChatUnknown = { kind: "folder", ref: "work-folder", addedBy: "person", label: "Work" };
    const v2Row = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        afterAllUnknown,
        { kind: "chat", ref: CHAT, addedBy: "person" },
        afterChatUnknown,
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v2Row);

    // Filtered out for showing.
    expect(rail.read().map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${CHAT}`,
      "bottom:dashboard",
    ]);

    // Write 1 converts to v3: both unknown entries land in top (never anchored to Dashboard in bottom).
    expect(await change("add", chat(OTHER_CHAT))).toMatchObject({ ok: true });
    const afterFirst = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterFirst.entries).toContainEqual({ ...afterAllUnknown, zone: "top" });
    expect(afterFirst.entries).toContainEqual({ ...afterChatUnknown, zone: "top" });
    expect(afterFirst.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      "top:future-tool",
      `top:${CHAT}`,
      "top:work-folder",
      `top:${OTHER_CHAT}`,
      "bottom:dashboard",
    ]);

    // Write 2 moves CHAT to bottom and Dashboard to top: both unknown entries stay in top with no drift.
    expect(await change("move", chat(CHAT), undefined, by(), "bottom")).toMatchObject({ ok: true });
    expect(await change("move", builtin("dashboard"), undefined, by(), "top")).toMatchObject({ ok: true });
    const afterSecond = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterSecond.entries).toContainEqual({ ...afterAllUnknown, zone: "top" });
    expect(afterSecond.entries).toContainEqual({ ...afterChatUnknown, zone: "top" });
    expect(afterSecond.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      "top:future-tool",
      "top:work-folder",
      `top:${OTHER_CHAT}`,
      "top:dashboard",
      `bottom:${CHAT}`,
    ]);
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v2Row);
  });

  it("keeps a known entry with an unknown future zone as its default zone and keeps it as an anchor across two writes", async () => {
    const projectId = createProject({ name: "Future Zone Project" }).id;
    const afterFutureProject = { kind: "folder", ref: "pinned-neighbor", zone: "top", addedBy: "person" };
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "project", ref: projectId, zone: "pinned", addedBy: "person" },
        afterFutureProject,
        { kind: "builtin", ref: "dashboard", zone: "pinned", addedBy: "system" },
      ],
    }));

    expect(zonedOrder()).toEqual(["top:inbox", "top:chats", `top:${projectId}`, "bottom:dashboard"]);

    // Write 1: project and dashboard survive in their default zones and the unknown neighbor stays after the project.
    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    const afterFirst = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterFirst.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${projectId}`,
      "top:pinned-neighbor",
      `top:${CHAT}`,
      "bottom:dashboard",
    ]);

    // Write 2: stays put with zero drift.
    expect(await change("add", chat(OTHER_CHAT), undefined, by(), "bottom")).toMatchObject({ ok: true });
    const afterSecond = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterSecond.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${projectId}`,
      "top:pinned-neighbor",
      `top:${CHAT}`,
      `bottom:${OTHER_CHAT}`,
      "bottom:dashboard",
    ]);
  });

  it("keeps a v3 unknown entry standing first in the bottom zone at the start of bottom across two writes", async () => {
    const unknownFirstBottom = { kind: "folder", ref: "bottom-first", zone: "bottom", addedBy: "person" };
    updateUiPref(APP_RAIL_PREFS_KEY, () => ({
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        unknownFirstBottom,
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    }));

    // Write 1 (unrelated top write): unknownFirstBottom stays before Dashboard, not pushed to end of bottom.
    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    const afterFirst = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterFirst.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      "bottom:bottom-first",
      "bottom:dashboard",
    ]);

    // Write 2 (adding at end of bottom before settings): unknownFirstBottom still stays first in bottom.
    expect(await change("add", chat(OTHER_CHAT), builtin("settings"))).toMatchObject({ ok: true });
    const afterSecond = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string }>;
    };
    expect(afterSecond.entries.map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      "bottom:bottom-first",
      "bottom:dashboard",
      `bottom:${OTHER_CHAT}`,
    ]);
  });

  it("restores Dashboard to the bottom zone when re-added without zone or before, and keeps it there on a second write", async () => {
    const projectId = createProject({ name: "Bottom Proj" }).id;
    expect(await change("add", { kind: "project", ref: projectId }, undefined, by(), "bottom")).toMatchObject({
      ok: true,
    });
    expect(await change("remove", builtin("dashboard"))).toMatchObject({ ok: true });

    // Write 1: re-add Dashboard with neither zone nor before -> lands at first place of bottom.
    expect(await change("add", builtin("dashboard"))).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", "bottom:dashboard", `bottom:${projectId}`]);

    // Write 2: unrelated write leaves Dashboard in bottom with no drift.
    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", `top:${CHAT}`, "bottom:dashboard", `bottom:${projectId}`]);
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
      updateUiPref(APP_RAIL_PREFS_KEY, () => null);
      updateUiPref(key, () => corrupt);
      updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);

      expect(
        await change("move", builtin("dashboard"), builtin("inbox")),
        `${key}:${JSON.stringify(corrupt)}`,
      ).toMatchObject({
        ok: false,
        code: "not_allowed",
      });
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
      expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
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

    // Also leaves apps.pages onMenu unchanged when apps.rail.zones is unreadable (both via rail.change and service.updatePage).
    updateUiPref(APP_RAIL_PREFS_KEY, () => "broken");
    expect(await change("add", { kind: "page", ref: "sales" })).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await service.updatePage({ id: "sales", onMenu: true })).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await onMenu()).toBe(false);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBe("broken");
  });

  it("does not add an off-ribbon page when apps.pages.update leaves onMenu unchanged, and keeps the old slot and zone on apps.place replaces", async () => {
    // Restore default placements (arc-live has onMenu: true, absent rail rows).
    updateUiPref("apps.placements", () => null);
    updateUiPref("apps.pages", () => null);
    expect(order()).not.toContain("arc-live");
    // Submitting onMenu: true when arc-live is already onMenu: true is not a change to onMenu.
    expect(await service.updatePage({ id: "arc-live", title: "Live Renamed", onMenu: true })).toMatchObject({
      ok: true,
    });
    expect(order()).not.toContain("arc-live");

    // Replacing a placed page app keeps the replaced page's slot and zone on the ribbon (including bottom zone).
    writeAppFolder(fixture.arc, "alpha", { title: "Alpha", places: ["page"] });
    writeAppFolder(fixture.arc, "alpha-v2", { title: "Alpha V2", places: ["page"] });
    writeAppFolder(fixture.arc, "beta", { title: "Beta", places: ["page"] });
    updateAppPlacements(() => ({ ok: true, placements: EMPTY_APP_PLACEMENTS }));
    expect(await service.place({ ref: { source: "arc", name: "alpha" }, place: "page" })).toMatchObject({ ok: true });
    expect(await service.place({ ref: { source: "arc", name: "beta" }, place: "page" })).toMatchObject({ ok: true });
    expect(await change("move", { kind: "page", ref: "alpha" }, builtin("dashboard"))).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", "top:beta", "bottom:alpha", "bottom:dashboard"]);

    expect(
      await service.place({
        ref: { source: "arc", name: "alpha-v2" },
        place: "page",
        replaces: { source: "arc", name: "alpha" },
      }),
    ).toMatchObject({ ok: true });
    expect(zonedOrder()).toEqual(["top:chats", "top:inbox", "top:beta", "bottom:alpha-v2", "bottom:dashboard"]);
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
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        ...trashedKeys.map((ref) => ({ kind: "chat", ref, zone: "top", addedBy: "person" })),
        ...deadKeys.map((ref) => ({ kind: "chat", ref, zone: "bottom", addedBy: "person" })),
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    }));

    expect(await change("add", chat(CHAT))).toMatchObject({ ok: true });
    expect(await change("add", { kind: "agent", ref: "writer" }, undefined, by(), "bottom")).toMatchObject({
      ok: true,
    });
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

    // If an agent becomes present again later, it shows again without having been lost.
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
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref("apps.pages", () => partlyCorruptPages);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);
    expect(await service.createPage({ id: "ops2", title: "Ops 2", onMenu: true })).toMatchObject({
      ok: false,
      code: "not_allowed",
    });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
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
    const v1Proj = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: projA, addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Proj);
    expect(
      await rail.change(
        { op: "add", entry: { kind: "project", ref: projB }, before: { kind: "project", ref: projA } },
        { addedBy: "agent:helper", pages: service },
      ),
    ).toMatchObject({ ok: true });
    const afterProj = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string; addedBy: string }>;
    };
    expect(afterProj.v).toBe(3);
    expect(afterProj.entries.map((entry) => `${entry.zone}:${entry.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${projB}`,
      `top:${projA}`,
      "bottom:dashboard",
    ]);
    expect(afterProj.entries.find((entry) => entry.ref === projB)?.addedBy).toBe("agent:helper");
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Proj);

    // 2. Page add with before + agent addedBy on a v1 row.
    await service.createPage({ id: "other", title: "Other", onMenu: true });
    const v1Page = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "other", addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Page);
    expect(
      await rail.change(
        { op: "add", entry: { kind: "page", ref: "sales" }, before: { kind: "page", ref: "other" } },
        { addedBy: "agent:helper", pages: service },
      ),
    ).toMatchObject({ ok: true });
    const afterPage = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string; addedBy: string }>;
    };
    expect(afterPage.v).toBe(3);
    const salesIdx = afterPage.entries.findIndex((entry) => entry.ref === "sales");
    const otherIdx = afterPage.entries.findIndex((entry) => entry.ref === "other");
    expect(salesIdx).toBeGreaterThan(-1);
    expect(salesIdx).toBe(otherIdx - 1);
    expect(afterPage.entries[salesIdx]?.addedBy).toBe("agent:helper");
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Page);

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
    const v1Replace = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "page", ref: "alpha", addedBy: "person" },
        { kind: "page", ref: "beta", addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Replace);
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
      entries: Array<{ ref: string; zone: string; addedBy: string }>;
    };
    expect(afterReplace.v).toBe(3);
    const v2Idx = afterReplace.entries.findIndex((entry) => entry.ref === "alpha-v2");
    const betaIdx = afterReplace.entries.findIndex((entry) => entry.ref === "beta");
    expect(v2Idx).toBeGreaterThan(-1);
    expect(v2Idx).toBe(betaIdx - 1);
    expect(afterReplace.entries[v2Idx]?.addedBy).toBe("agent:helper");
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Replace);
  });

  it("refuses unplace without overwriting unreadable apps.pages or apps.placements", async () => {
    const railRow = {
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "page", ref: "sales", zone: "top", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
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
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
    expect(events).toBe(0);
  });

  it("announces a change as a revision only, never with the entries", async () => {
    const announced: string[] = [];
    const stop = onUiPrefsUpdated((event) => announced.push(...Object.keys(event.prefs)));
    try {
      await change("add", chat(CHAT));
      await change("move", builtin("inbox"));
      await change("add", { kind: "page", ref: "sales" });
    } finally {
      stop();
    }
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeDefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
    expect(events).toBeGreaterThanOrEqual(3);
    expect(announced).not.toContain(APP_RAIL_PREFS_KEY);
    expect(announced).not.toContain(APP_RAIL_LEGACY_PREFS_KEY);
  });

  it("tells every open window about a change, including a move across zones at the same index", async () => {
    await change("move", builtin("chats"));
    expect(events).toBe(1);
    await change("move", builtin("chats"));
    expect(events).toBe(1);
    // Moving chats (last in top) to bottom keeps its array index (1) while changing zone -> still emits.
    await change("move", builtin("chats"), undefined, by(), "bottom");
    expect(events).toBe(2);
  });
});
