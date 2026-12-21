import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  APP_PAGE_SCOPE_SITE_EVT,
  APP_REMOVE_REFUSED_EVT,
  APP_REMOVED_EVT,
  APPS_METHOD_FAILED_EVT,
  type AppsLog,
} from "./apps-log.js";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { createAppsHandlers } from "./rpc.js";
import { createAppsService, type AppsService } from "./service.js";

/** A confirmed remove deletes files with no trash, and an apps method that fails is a fault: each logs once. */

let fixture: ReturnType<typeof tempAppRoots>;

function fakeLog(): AppsLog & { lines: () => Array<{ level: string; fields: Record<string, unknown> }> } {
  const lines: Array<{ level: string; fields: Record<string, unknown> }> = [];
  const at = (level: string) => (fields: Record<string, unknown>) => {
    lines.push({ level, fields });
  };
  return { info: at("info"), warn: at("warn"), error: at("error"), lines: () => lines };
}

beforeEach(() => {
  fixture = tempAppRoots();
  setPlayerOneDbPathForTests(path.join(fixture.base, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fixture.done();
});

describe("the apps log", () => {
  it("logs a confirmed remove once, with the app, and nothing for a dry run", async () => {
    const log = fakeLog();
    const service = createAppsService({ roots: fixture.roots, log });
    await service.add({ projectId: PROJECT_A, name: "board", files: goodFiles("board") });
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    await service.remove({ ref, confirm: false });
    expect(log.lines()).toEqual([]);
    await service.remove({ ref, confirm: true });
    expect(log.lines()).toEqual([
      {
        level: "info",
        fields: expect.objectContaining({ evt: APP_REMOVED_EVT, app: `project/${PROJECT_A}/board`, files: 3 }),
      },
    ]);
  });

  it("logs a refused confirmed remove once, with its code", async () => {
    const log = fakeLog();
    const service = createAppsService({ roots: fixture.roots, log });
    await service.add({ projectId: PROJECT_A, name: "locked", files: goodFiles("locked") });
    fixture.protectedPaths.push("apps/locked");
    await service.remove({ ref: { source: "project", projectId: PROJECT_A, name: "locked" }, confirm: true });
    expect(log.lines()).toEqual([
      { level: "warn", fields: expect.objectContaining({ evt: APP_REMOVE_REFUSED_EVT, code: "protected_path" }) },
    ]);
  });

  it("answers a method that throws with a safe message and logs the fault once", async () => {
    const log = fakeLog();
    const service = {
      placements: vi.fn(async () => {
        throw new Error("EACCES: permission denied, open '/home/someone/.1p/workspaces/x/apps'");
      }),
    } as unknown as AppsService;
    let answer: { ok: boolean; error?: { code?: string; message?: string } } | undefined;
    await createAppsHandlers({ service: () => service, log })["apps.placements"]?.({
      params: {},
      respond: (ok: boolean, _payload?: unknown, error?: { code?: string; message?: string }) => {
        answer = { ok, error };
      },
    } as never);
    expect(answer?.ok).toBe(false);
    expect(answer?.error?.message).not.toContain("/home/");
    expect(log.lines()).toEqual([
      { level: "error", fields: expect.objectContaining({ evt: APPS_METHOD_FAILED_EVT, method: "apps.placements" }) },
    ]);
  });

  it("logs app-page-scope-site for each site-scope write with app key, page, item and actor, and nothing for project scope", async () => {
    const log = fakeLog();
    writeAppFolder(fixture.arc, "pulse", { places: ["page"] });
    const service = createAppsService({ roots: fixture.roots, log });
    const pulse = { source: "arc" as const, name: "pulse" };

    // Project-scope create logs nothing.
    expect(
      await service.createPage({
        id: "team",
        title: "Team",
        items: [{ id: "p", title: "Pulse", scope: "project", what: { kind: "app", ref: pulse } }],
      }),
    ).toMatchObject({ ok: true });
    expect(log.lines()).toEqual([]);

    // Operator RPC create with site scope logs who=operator.
    expect(
      await service.createPage({
        id: "ops",
        title: "Ops",
        items: [{ id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: pulse } }],
      }),
    ).toMatchObject({ ok: true });

    // Owner-turn update flipping team/p to site scope logs who=owner-turn.
    expect(
      await service.updatePage({
        id: "team",
        items: [{ id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: pulse } }],
        actor: "owner-turn",
      }),
    ).toMatchObject({ ok: true });

    // Card-allowed-agent create with site scope logs who=card-allowed-agent.
    expect(
      await service.createPage({
        id: "card-page",
        title: "Card Page",
        items: [{ id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: pulse } }],
        actor: "card-allowed-agent",
      }),
    ).toMatchObject({ ok: true });

    // Re-updating ops without changing its site item logs nothing extra.
    expect(
      await service.updatePage({
        id: "ops",
        title: "Ops 2",
        items: [{ id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: pulse } }],
      }),
    ).toMatchObject({ ok: true });

    expect(log.lines()).toEqual([
      {
        level: "info",
        fields: { evt: APP_PAGE_SCOPE_SITE_EVT, app: "arc/pulse", page: "ops", item: "p", who: "operator" },
      },
      {
        level: "info",
        fields: { evt: APP_PAGE_SCOPE_SITE_EVT, app: "arc/pulse", page: "team", item: "p", who: "owner-turn" },
      },
      {
        level: "info",
        fields: {
          evt: APP_PAGE_SCOPE_SITE_EVT,
          app: "arc/pulse",
          page: "card-page",
          item: "p",
          who: "card-allowed-agent",
        },
      },
    ]);
  });
});
