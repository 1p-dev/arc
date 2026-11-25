import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { APP_REMOVE_REFUSED_EVT, APP_REMOVED_EVT, APPS_METHOD_FAILED_EVT, type AppsLog } from "./apps-log.js";
import { goodFiles, PROJECT_A, tempAppRoots } from "./apps.test-helpers.js";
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
});
