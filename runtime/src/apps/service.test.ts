import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { onUiPrefsUpdated } from "../ui-prefs/events.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { createAppCredentialStore } from "./app-credential.js";
import { APPS_SESSION_MINT_METHOD, createAppSessionHandlers } from "./app-session-rpc.js";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { onAppsChanged } from "./events.js";
import { APP_PAGES_PREFS_KEY, DASHBOARD_PAGE_ID, defaultDashboardPage, type AppPagesState } from "./pages.js";
import {
  APP_PLACEMENTS_PREFS_KEY,
  EMPTY_APP_PLACEMENTS,
  readAppPlacements,
  updateAppPlacements,
} from "./placements.js";
import { getApp, listApps } from "./registry.js";
import { APPS_GET_METHOD, createAppsHandlers } from "./rpc.js";
import { createAppsService } from "./service.js";
import { APP_PAGE_ITEMS_MAX, APP_PAGES_MAX } from "./types.js";

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fixture = tempAppRoots();
  setPlayerOneDbPathForTests(path.join(fixture.base, "1p.db"));
  writeAppFolder(fixture.arc, "pulse", { places: ["page", "tile"] });
  // Start from placements the operator has stored, so the installation's default (Live arc on the menu,
  // `placements.default.test.ts`) does not stand in these lists.
  updateAppPlacements(() => ({ ok: true, placements: EMPTY_APP_PLACEMENTS }));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fixture.done();
});

describe("the apps service", () => {
  it("places an app only where its manifest lists, and keeps placements in ui.prefs", async () => {
    const service = createAppsService({ roots: fixture.roots });
    const pulse = { source: "arc" as const, name: "pulse" };
    expect(await service.place({ ref: pulse, place: "panel" })).toMatchObject({ ok: false, code: "place_not_listed" });
    expect(await service.place({ ref: { source: "arc", name: "nope" }, place: "page" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
    const result = await service.place({ ref: pulse, place: "page" });
    expect(result).toMatchObject({
      ok: true,
      placements: { page: [{ key: "arc/pulse", title: "App pulse", missing: false }] },
    });
    expect(readUiPrefs()[APP_PLACEMENTS_PREFS_KEY]).toMatchObject({ v: 1, page: [pulse] });
  });

  it("writes apps.pages with filled titles alongside v1 apps.placements when upgrading from v1-only storage", async () => {
    writeAppFolder(fixture.arc, "long-app", {
      places: ["page"],
      title: "A Manifest Title That Is Longer Than Twenty Four Characters",
    });
    updateUiPref(APP_PLACEMENTS_PREFS_KEY, () => ({
      v: 1,
      page: [
        { source: "arc", name: "long-app" },
        { source: "arc", name: "gone-app" },
      ],
      panel: [],
      tile: [],
      window: [],
    }));
    updateUiPref(APP_PAGES_PREFS_KEY, () => null);
    const service = createAppsService({ roots: fixture.roots });
    await service.place({ ref: { source: "arc", name: "pulse" }, place: "page" });
    expect(readUiPrefs()[APP_PLACEMENTS_PREFS_KEY]).toMatchObject({
      v: 1,
      page: [
        { source: "arc", name: "long-app" },
        { source: "arc", name: "gone-app" },
        { source: "arc", name: "pulse" },
      ],
    });
    const storedPages = readUiPrefs()[APP_PAGES_PREFS_KEY] as AppPagesState;
    expect(storedPages.v).toBe(1);
    expect(storedPages.pages.map((p) => [p.id, p.title])).toEqual([
      [DASHBOARD_PAGE_ID, "Dashboard"],
      ["long-app", "A Manifest Title That Is"],
      ["gone-app", "gone-app"],
      ["pulse", "App pulse"],
    ]);
    expect(storedPages.pages.every((p) => p.title.length > 0 && p.items.every((i) => i.title.length > 0))).toBe(true);
  });

  it("removing an app also unplaces it; the dry run names the places it would leave", async () => {
    const service = createAppsService({ roots: fixture.roots });
    expect(await service.add({ projectId: PROJECT_A, name: "board", files: goodFiles("board") })).toMatchObject({
      ok: true,
    });
    const board = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    await service.place({ ref: board, place: "tile" });
    await service.place({ ref: board, place: "page" });
    expect(await service.remove({ ref: board, confirm: false })).toMatchObject({
      ok: true,
      removed: false,
      places: ["page", "tile"],
    });
    expect((await service.placements()).tile).toHaveLength(1);
    expect(await service.remove({ ref: board, confirm: true })).toMatchObject({ ok: true, removed: true });
    const after = await service.placements();
    expect(Object.values(after).flat()).toEqual([]);
  });

  it("removing an app ends its open sessions, and only its own; a dry run ends nothing", async () => {
    const sessions = createAppCredentialStore({ startSweep: () => () => undefined });
    const service = createAppsService({ roots: fixture.roots, sessions: () => sessions });
    expect(await service.add({ projectId: PROJECT_A, name: "board", files: goodFiles("board") })).toMatchObject({
      ok: true,
    });
    const board = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    const open = sessions.mint({ ref: board, title: "Board" });
    const other = sessions.mint({ ref: { source: "arc", name: "pulse" }, title: "Pulse" });
    await service.remove({ ref: board, confirm: false });
    expect(sessions.isLive(open.credential)).toBe(true);
    await service.remove({ ref: board, confirm: true });
    expect(sessions.isLive(open.credential)).toBe(false);
    expect(sessions.isLive(other.credential)).toBe(true);
  });

  it("keeps a placed app that has gone, flagged missing, so a restore brings it back", async () => {
    const service = createAppsService({ roots: fixture.roots });
    await service.place({ ref: { source: "arc", name: "pulse" }, place: "tile" });
    rmSync(path.join(fixture.arc, "pulse"), { recursive: true });
    expect((await service.placements()).tile).toEqual([
      expect.objectContaining({ key: "arc/pulse", title: "pulse", missing: true }),
    ]);
  });

  it("emits apps.changed after each write that changed something, and a throwing listener stops nothing", async () => {
    const service = createAppsService({ roots: fixture.roots });
    const revs: number[] = [];
    const offBad = onAppsChanged(() => {
      throw new Error("listener broke");
    });
    const off = onAppsChanged((change) => revs.push(change.rev));
    try {
      await service.add({ projectId: PROJECT_A, name: "board", files: goodFiles("board") });
      await service.add({ projectId: PROJECT_A, name: "board", files: goodFiles("board") });
      await service.place({ ref: { source: "arc", name: "pulse" }, place: "page" });
      await service.place({ ref: { source: "arc", name: "pulse" }, place: "panel" });
    } finally {
      off();
      offBad();
    }
    expect(revs).toHaveLength(2);
    expect(revs[1]).toBeGreaterThan(revs[0] ?? Infinity);
  });

  it("announces every changed page and placement as apps.changed, and only there", async () => {
    const service = createAppsService({ roots: fixture.roots });
    const pulse = { source: "arc" as const, name: "pulse" };
    let changes = 0;
    const prefKeys: string[] = [];
    const offApps = onAppsChanged(() => {
      changes += 1;
    });
    const offPrefs = onUiPrefsUpdated((event) => prefKeys.push(...Object.keys(event.prefs)));
    const steps: Array<[string, () => Promise<{ ok: boolean }>]> = [
      ["place", () => service.place({ ref: pulse, place: "page" })],
      ["unplace", () => service.unplace({ ref: pulse })],
      ["create", () => service.createPage({ id: "ops", title: "Ops" })],
      ["update", () => service.updatePage({ id: "ops", onMenu: false })],
      ["delete", () => service.deletePage({ id: "ops" })],
      ["edit dashboard", () => service.updatePage({ id: "dashboard", items: [] })],
      ["reset dashboard", () => service.resetPage()],
    ];
    try {
      for (const [name, step] of steps) {
        const before = changes;
        expect(await step(), name).toMatchObject({ ok: true });
        expect(changes, name).toBe(before + 1);
      }
      expect(prefKeys).toEqual([]);
      // Control: a preference without a change event of its own is still announced with the preferences.
      updateUiPref("density", () => "compact");
      expect(prefKeys).toEqual(["density"]);
    } finally {
      offApps();
      offPrefs();
    }
  });

  it("emits nothing for a place or unplace that changed nothing", async () => {
    const service = createAppsService({ roots: fixture.roots });
    const pulse = { source: "arc" as const, name: "pulse" };
    await service.place({ ref: pulse, place: "page" });
    const revs: number[] = [];
    const off = onAppsChanged((change) => revs.push(change.rev));
    try {
      await service.place({ ref: pulse, place: "page" });
      await service.unplace({ ref: pulse, place: "tile" });
      await service.unplace({ ref: { source: "arc", name: "never-placed" } });
      expect(revs).toEqual([]);
      // Control: an unplace that takes something out still emits.
      await service.unplace({ ref: pulse });
      expect(revs).toHaveLength(1);
    } finally {
      off();
    }
  });
});

describe("the apps service: configurable pages", () => {
  it("lists the built-in Dashboard page with its default items and never mirrors Dashboard into apps.placements", async () => {
    const service = createAppsService({ roots: fixture.roots });
    const pages = await service.listPages();
    expect(pages).toEqual([defaultDashboardPage()]);
    expect(readAppPlacements().page).toEqual([]);
  });

  it("creates, updates, deletes and resets pages through updateAppPages, emitting apps.changed and maintaining the v1 mirror", async () => {
    writeAppFolder(fixture.arc, "arc-live", {
      title: "Live arc",
      places: ["page", "panel", "window"],
      views: [
        { id: "activity", title: "Activity" },
        { id: "tasks", title: "Tasks" },
      ],
    });
    const service = createAppsService({ roots: fixture.roots });
    const pulse = { source: "arc" as const, name: "pulse" };
    const live = { source: "arc" as const, name: "arc-live" };
    const icon = ICONS[0];
    const revs: number[] = [];
    const off = onAppsChanged((change) => revs.push(change.rev));

    try {
      // Create a one-item whole-app page (auto-slugged id from title) -> mirrored in v1 placements.
      const createdSingle = await service.createPage({
        title: "Pulse Board",
        icon,
        items: [{ id: "pulse", title: "Pulse", scope: "project", what: { kind: "app", ref: pulse } }],
      });
      expect(createdSingle).toMatchObject({ ok: true });
      if (!createdSingle.ok) {
        throw new Error(createdSingle.message);
      }
      expect(createdSingle.pages.map((p) => p.id)).toEqual(["dashboard", "pulse-board"]);
      expect(createdSingle.pages[1]?.icon).toBe(icon);
      expect(readAppPlacements().page).toEqual([pulse]);
      expect(revs).toHaveLength(1);

      // Create an empty page with an explicit id and onMenu: false (0 tabs allowed).
      const createdEmpty = await service.createPage({ id: "scratch", title: "Scratch", onMenu: false });
      expect(createdEmpty).toMatchObject({ ok: true });
      if (!createdEmpty.ok) {
        throw new Error(createdEmpty.message);
      }
      expect(createdEmpty.pages.find((p) => p.id === "scratch")).toEqual({
        id: "scratch",
        title: "Scratch",
        onMenu: false,
        items: [],
      });
      expect(readAppPlacements().page).toEqual([pulse]);
      expect(revs).toHaveLength(2);

      // Update scratch to hold a declared view + site scope and clear pulse-board's icon with null.
      const updatedScratch = await service.updatePage({
        id: "scratch",
        title: "Tasks Board",
        onMenu: true,
        items: [
          { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: live, view: "tasks" } },
          { id: "dash", title: "Home", scope: "project", what: { kind: "arc", page: "dashboard" } },
        ],
      });
      expect(updatedScratch).toMatchObject({ ok: true });
      if (!updatedScratch.ok) {
        throw new Error(updatedScratch.message);
      }
      expect(updatedScratch.pages.find((p) => p.id === "scratch")).toEqual({
        id: "scratch",
        title: "Tasks Board",
        onMenu: true,
        items: [
          { id: "tasks", title: "Tasks", scope: "site", what: { kind: "app", ref: live, view: "tasks" } },
          { id: "dash", title: "Home", scope: "project", what: { kind: "arc", page: "dashboard" } },
        ],
      });
      expect(revs).toHaveLength(3);

      const clearedIcon = await service.updatePage({ id: "pulse-board", icon: null, onMenu: false });
      expect(clearedIcon).toMatchObject({ ok: true });
      if (!clearedIcon.ok) {
        throw new Error(clearedIcon.message);
      }
      expect(clearedIcon.pages.find((p) => p.id === "pulse-board")?.icon).toBeUndefined();
      // Taking pulse-board off the menu removes it from the v1 mirror.
      expect(readAppPlacements().page).toEqual([]);
      expect(revs).toHaveLength(4);

      // Edit Dashboard down to a single whole-app item: fully editable, and STILL not mirrored into placements.
      const editedDash = await service.updatePage({
        id: DASHBOARD_PAGE_ID,
        items: [{ id: "only-pulse", title: "Pulse", scope: "project", what: { kind: "app", ref: pulse } }],
      });
      expect(editedDash).toMatchObject({ ok: true });
      expect(readAppPlacements().page).toEqual([]);
      expect(revs).toHaveLength(5);

      // Dashboard cannot be deleted or hidden.
      expect(await service.deletePage({ id: DASHBOARD_PAGE_ID })).toMatchObject({ ok: false, code: "built_in_page" });
      expect(await service.updatePage({ id: DASHBOARD_PAGE_ID, onMenu: false })).toMatchObject({
        ok: false,
        code: "built_in_page",
      });
      expect(revs).toHaveLength(5);

      // Reset puts Dashboard's default items back; a second reset changes nothing and emits nothing.
      const reset = await service.resetPage();
      expect(reset).toMatchObject({ ok: true });
      if (!reset.ok) {
        throw new Error(reset.message);
      }
      expect(reset.pages[0]).toEqual(defaultDashboardPage());
      expect(revs).toHaveLength(6);

      expect(await service.resetPage({ id: DASHBOARD_PAGE_ID })).toMatchObject({ ok: true });
      expect(revs).toHaveLength(6);

      // Non-dashboard pages cannot be reset.
      expect(await service.resetPage({ id: "scratch" })).toMatchObject({ ok: false, code: "cannot_reset" });

      // Delete custom page.
      const deleted = await service.deletePage({ id: "scratch" });
      expect(deleted).toMatchObject({ ok: true });
      if (!deleted.ok) {
        throw new Error(deleted.message);
      }
      expect(deleted.pages.map((p) => p.id)).toEqual(["dashboard", "pulse-board"]);
      expect(revs).toHaveLength(7);

      expect(await service.deletePage({ id: "missing" })).toMatchObject({ ok: false, code: "not_found" });
      expect(await service.updatePage({ id: "missing", title: "Nope" })).toMatchObject({
        ok: false,
        code: "not_found",
      });
    } finally {
      off();
    }
  });

  it("enforces page limits, item limits, id/title rules, app existence, page place and declared manifest views", async () => {
    writeAppFolder(fixture.arc, "panel-only", { places: ["panel"] });
    writeAppFolder(fixture.arc, "with-views", {
      places: ["page"],
      views: [{ id: "overview", title: "Overview" }],
    });
    const brokenDir = writeAppFolder(fixture.arc, "broken", { places: ["page"] });
    writeFileSync(path.join(brokenDir, "app.json"), "{not-json");

    const service = createAppsService({ roots: fixture.roots });
    const pulse = { source: "arc" as const, name: "pulse" };

    // Invalid ids, titles, icons, duplicate ids.
    expect(await service.createPage({ id: "BadId", title: "Ok" })).toMatchObject({ ok: false, code: "invalid_id" });
    expect(await service.createPage({ id: DASHBOARD_PAGE_ID, title: "Dup" })).toMatchObject({
      ok: false,
      code: "already_exists",
    });
    expect(await service.createPage({ title: "   " })).toMatchObject({ ok: false, code: "invalid_title" });
    expect(await service.createPage({ title: "x".repeat(25) })).toMatchObject({ ok: false, code: "invalid_title" });
    expect(await service.createPage({ title: "Line 1\nLine 2" })).toMatchObject({ ok: false, code: "invalid_title" });
    expect(await service.createPage({ title: "Ok", icon: "../../bad" })).toMatchObject({
      ok: false,
      code: "invalid_icon",
    });

    // Missing app, unreadable app, app without page place, undeclared view (both with views and without views).
    expect(
      await service.createPage({
        title: "Missing",
        items: [{ id: "m", title: "M", scope: "project", what: { kind: "app", ref: { source: "arc", name: "nope" } } }],
      }),
    ).toMatchObject({ ok: false, code: "not_found" });

    expect(
      await service.createPage({
        title: "Broken",
        items: [
          { id: "b", title: "B", scope: "project", what: { kind: "app", ref: { source: "arc", name: "broken" } } },
        ],
      }),
    ).toMatchObject({ ok: false, code: "invalid_app" });

    expect(
      await service.createPage({
        title: "No Page",
        items: [
          { id: "p", title: "P", scope: "project", what: { kind: "app", ref: { source: "arc", name: "panel-only" } } },
        ],
      }),
    ).toMatchObject({ ok: false, code: "place_not_listed" });

    expect(
      await service.createPage({
        title: "Bad View",
        items: [
          {
            id: "v",
            title: "V",
            scope: "project",
            what: { kind: "app", ref: { source: "arc", name: "with-views" }, view: "missing" },
          },
        ],
      }),
    ).toMatchObject({ ok: false, code: "view_not_declared" });

    expect(
      await service.createPage({
        title: "No Views",
        items: [{ id: "v", title: "V", scope: "project", what: { kind: "app", ref: pulse, view: "overview" } }],
      }),
    ).toMatchObject({ ok: false, code: "view_not_declared" });

    // Duplicate item id, invalid scope, >12 items.
    expect(
      await service.createPage({
        title: "Dup Items",
        items: [
          { id: "tab", title: "One", scope: "project", what: { kind: "app", ref: pulse } },
          { id: "tab", title: "Two", scope: "project", what: { kind: "app", ref: pulse } },
        ],
      }),
    ).toMatchObject({ ok: false, code: "duplicate_item_id" });

    expect(
      await service.createPage({
        title: "Bad Scope",
        items: [{ id: "tab", title: "One", scope: "global", what: { kind: "app", ref: pulse } }],
      }),
    ).toMatchObject({ ok: false, code: "invalid_scope" });

    const tooManyItems = Array.from({ length: APP_PAGE_ITEMS_MAX + 1 }, (_, i) => ({
      id: `tab-${i}`,
      title: `Tab ${i}`,
      scope: "project",
      what: { kind: "app", ref: pulse },
    }));
    expect(await service.createPage({ title: "Too Many Tabs", items: tooManyItems })).toMatchObject({
      ok: false,
      code: "too_many_items",
    });

    // At most 20 pages total (Dashboard counts as 1, so 19 custom pages fit and the 20th custom page is refused).
    for (let i = 1; i < APP_PAGES_MAX; i += 1) {
      const res = await service.createPage({ id: `p-${i}`, title: `Page ${i}` });
      expect(res.ok, `page ${i}`).toBe(true);
    }
    expect(await service.createPage({ id: "overflow", title: "Overflow" })).toMatchObject({
      ok: false,
      code: "pages_full",
    });
  });

  it("computes a project app folder revision only for apps.get, and omits it on mint, listApps, Arc apps, and folders past the cap", async () => {
    const dir = writeAppFolder(fixture.project(PROJECT_A), "editor");
    const service = createAppsService({ roots: fixture.roots });
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "editor" };
    const rpc = createAppsHandlers({ service: () => service });
    const callAppsGet = async (target: typeof ref | { source: "arc"; name: string }) => {
      let answer: { ok: boolean; payload?: { ok: boolean; app?: { ok: boolean; revision?: string } } } | undefined;
      await rpc[APPS_GET_METHOD]?.({
        params: { ref: target },
        respond: (ok: boolean, payload?: unknown) => {
          answer = { ok, payload: payload as { ok: boolean; app?: { ok: boolean; revision?: string } } };
        },
      } as never);
      return answer?.payload?.app;
    };

    const first = await callAppsGet(ref);
    expect(first?.ok).toBe(true);
    expect(first?.revision).toMatch(/^[0-9a-f]{16}$/);
    expect((await callAppsGet(ref))?.revision).toBe(first?.revision);

    // Dot-entries do not change the revision; adding, editing, and removing regular files do.
    writeFileSync(path.join(dir, ".DS_Store"), "x");
    expect((await callAppsGet(ref))?.revision).toBe(first?.revision);
    writeFileSync(path.join(dir, "extra.js"), "v1");
    const afterAdd = await callAppsGet(ref);
    expect(afterAdd?.revision).not.toBe(first?.revision);
    writeFileSync(path.join(dir, "extra.js"), "v2-longer");
    const afterEdit = await callAppsGet(ref);
    expect(afterEdit?.revision).not.toBe(afterAdd?.revision);
    rmSync(path.join(dir, "extra.js"));
    expect((await callAppsGet(ref))?.revision).not.toBe(afterEdit?.revision);

    // Arc apps carry no revision on apps.get.
    const arcEntry = await callAppsGet({ source: "arc", name: "pulse" });
    expect(arcEntry?.ok).toBe(true);
    expect(arcEntry?.revision).toBeUndefined();

    // getApp, plain service.get, listApps, and apps.session.mint carry no revision.
    const direct = await getApp(ref, fixture.roots);
    expect(direct && direct.ok && "revision" in direct).toBe(false);
    const plainServiceGet = await service.get(ref);
    expect(plainServiceGet && plainServiceGet.ok && "revision" in plainServiceGet).toBe(false);
    const listed = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(listed.every((row) => !("revision" in row))).toBe(true);

    const sessions = createAppCredentialStore({ startSweep: () => () => undefined });
    const mintReadEntries: unknown[] = [];
    const sessionHandlers = createAppSessionHandlers({
      sessions: () => sessions,
      projectExists: () => true,
      getApp: async (r) => {
        const entry = await service.get(r);
        mintReadEntries.push(entry);
        return entry;
      },
    });
    const operatorClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
        device: { id: "dev-1", publicKey: "k", signature: "s", signedAt: 1, nonce: "n" },
      },
    } as unknown as GatewayClient;
    let minted: Record<string, unknown> | undefined;
    await sessionHandlers[APPS_SESSION_MINT_METHOD]?.({
      params: ref,
      client: operatorClient,
      respond: (_ok: boolean, payload?: unknown) => {
        minted = payload as Record<string, unknown>;
      },
    } as never);
    expect(minted?.ok).toBe(true);
    expect("revision" in (minted ?? {})).toBe(false);
    expect(mintReadEntries).toHaveLength(1);
    expect("revision" in (mintReadEntries[0] as Record<string, unknown>)).toBe(false);

    // A folder past the 200-file walk cap stops early and returns no revision.
    const bigDir = path.join(dir, "node_modules");
    mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 205; i += 1) {
      writeFileSync(path.join(bigDir, `f-${i}.js`), String(i));
    }
    const pastCap = await callAppsGet(ref);
    expect(pastCap?.ok).toBe(true);
    expect(pastCap?.revision).toBeUndefined();
  });
});
