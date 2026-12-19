import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { createAppCredentialStore } from "./app-credential.js";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { onAppsChanged } from "./events.js";
import { APP_PAGES_PREFS_KEY, type AppPagesState } from "./pages.js";
import { APP_PLACEMENTS_PREFS_KEY, EMPTY_APP_PLACEMENTS, updateAppPlacements } from "./placements.js";
import { createAppsService } from "./service.js";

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
