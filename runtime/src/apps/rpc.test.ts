import { describe, expect, it, vi } from "vitest";
import { resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../gateway/method-scopes.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import { APPS_PAGES_METHODS, APPS_WRITE_SCOPE_METHODS, createAppsHandlers } from "./rpc.js";
import type { AppsService } from "./service.js";

function fakeService(): AppsService {
  return {
    list: vi.fn(async () => []),
    get: vi.fn(async () => null),
    add: vi.fn(async () => ({ ok: false as const, code: "already_exists" as const, message: "taken" })),
    copy: vi.fn(async () => ({ ok: true as const, ref: { source: "arc" as const, name: "x" } })),
    remove: vi.fn(async () => ({ ok: true as const, removed: false, plan: { files: 1, bytes: 2 }, places: [] })),
    place: vi.fn(async () => ({ ok: true as const, placements: { page: [], panel: [], tile: [], window: [] } })),
    unplace: vi.fn(async () => ({ ok: true as const, placements: { page: [], panel: [], tile: [], window: [] } })),
    placements: vi.fn(async () => ({ page: [], panel: [], tile: [], window: [] })),
  };
}

async function call(service: AppsService, method: string, params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } | undefined;
  await createAppsHandlers({ service: () => service })[method]?.({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

describe("the apps.* gateway methods", () => {
  it("register the eight methods", () => {
    expect(Object.keys(createAppsHandlers({ service: fakeService })).toSorted()).toEqual(
      [...APPS_WRITE_SCOPE_METHODS].toSorted(),
    );
  });

  it("export the five apps.pages.* method names without registering handlers yet", () => {
    expect([...APPS_PAGES_METHODS]).toEqual([
      "apps.pages.list",
      "apps.pages.create",
      "apps.pages.update",
      "apps.pages.delete",
      "apps.pages.reset",
    ]);
    const handlers = createAppsHandlers({ service: fakeService });
    for (const method of APPS_PAGES_METHODS) {
      expect(handlers[method], method).toBeUndefined();
    }
  });

  it("are all WRITE, none admin", () => {
    for (const method of APPS_WRITE_SCOPE_METHODS) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
    }
  });

  it("keep a read-only connection out of every project's apps, placements included, as workspace.files.list does", () => {
    // A placement answers its app's title and problems from the workspace's app.json, so it reads the workspace too.
    for (const method of ["apps.list", "apps.get", "apps.placements"]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
    }
    expect(resolveRequiredOperatorScopeForMethod("workspace.files.list")).toBe(WRITE_SCOPE);
  });

  it("answer a refusal as a result, not an error frame", async () => {
    const service = fakeService();
    expect(await call(service, "apps.add", { projectId: PROJECT_A, name: "x", files: [] })).toMatchObject({
      ok: true,
      payload: { ok: false, code: "already_exists" },
    });
    expect(await call(service, "apps.get", { ref: { source: "arc", name: "nope" } })).toMatchObject({
      ok: true,
      payload: { ok: false, code: "not_found" },
    });
  });

  it("make malformed parameters a request error and never reach the service", async () => {
    const service = fakeService();
    for (const [method, params] of [
      ["apps.add", { projectId: "../x", name: "x", files: [] }],
      ["apps.get", { ref: { source: "arc", name: "../x" } }],
      ["apps.get", { ref: { source: "builtin", name: "x" } }],
      ["apps.list", { projectIds: ["not-a-project"] }],
      ["apps.place", { ref: { source: "arc", name: "x" }, place: "sidebar" }],
      ["apps.place", { ref: { source: "arc", name: "x" }, place: "page", position: -1 }],
      ["apps.unplace", { ref: { source: "arc", name: "x" }, place: "nowhere" }],
      ["apps.copy", { from: { source: "project", name: "x" }, projectId: PROJECT_A }],
    ] as const) {
      const result = await call(service, method, params);
      expect(result.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
      expect(result.error?.code).toBe("INVALID_REQUEST");
    }
    expect(service.add).not.toHaveBeenCalled();
    expect(service.place).not.toHaveBeenCalled();
    expect(service.copy).not.toHaveBeenCalled();
  });

  it("dry-run remove unless confirm is exactly true", async () => {
    const service = fakeService();
    const ref = { source: "project", projectId: PROJECT_A, name: "board" };
    await call(service, "apps.remove", { ref, confirm: "yes" });
    await call(service, "apps.remove", { ref, confirm: true });
    expect(vi.mocked(service.remove).mock.calls.map(([params]) => params.confirm)).toEqual([false, true]);
  });

  it("pass place, position and replaces through", async () => {
    const service = fakeService();
    await call(service, "apps.place", {
      ref: { source: "arc", name: "pulse" },
      place: "tile",
      position: 2,
      replaces: { source: "project", projectId: PROJECT_A, name: "pulse" },
    });
    expect(service.place).toHaveBeenCalledWith({
      ref: { source: "arc", name: "pulse" },
      place: "tile",
      position: 2,
      replaces: { source: "project", projectId: PROJECT_A, name: "pulse" },
    });
  });
});
