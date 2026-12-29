import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  READ_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "../gateway/method-scopes.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import {
  APPS_PAGES_METHODS,
  APPS_RAIL_METHODS,
  APPS_WRITE_SCOPE_METHODS,
  createAppsHandlers,
  SITE_SCOPE_NEEDS_OPERATOR_CODE,
} from "./rpc.js";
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
    listPages: vi.fn(async () => []),
    createPage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    updatePage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    deletePage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    resetPage: vi.fn(async () => ({ ok: true as const, pages: [] })),
  };
}

function ownerOperatorClient(deviceId = "device-owner"): GatewayClient {
  return {
    connect: {
      client: { id: "webchat-ui", mode: "webchat" },
      role: "operator",
      device: { id: deviceId },
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    },
  } as unknown as GatewayClient;
}

function writeOnlyDeviceClient(deviceId = "device-write-only"): GatewayClient {
  return {
    connect: {
      client: { id: "webchat-ui", mode: "webchat" },
      role: "operator",
      device: { id: deviceId },
      scopes: [READ_SCOPE, WRITE_SCOPE],
    },
  } as unknown as GatewayClient;
}

function writeApiKeyClient(): GatewayClient {
  return {
    connect: {
      client: { id: "gateway-client", mode: "backend" },
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
    },
    internal: {
      apiKeyCaller: {
        keyId: "ak_test123",
        scopes: [WRITE_SCOPE],
      },
    },
  } as unknown as GatewayClient;
}

async function call(
  service: AppsService,
  method: string,
  params: Record<string, unknown>,
  client?: GatewayClient | null,
) {
  let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } | undefined;
  await createAppsHandlers({ service: () => service })[method]?.({
    params,
    client: client ?? undefined,
    respond: (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

describe("the apps.* gateway methods", () => {
  it("register every method, including apps.pages.* and apps.rail.*", () => {
    expect(Object.keys(createAppsHandlers({ service: fakeService })).toSorted()).toEqual(
      [...APPS_WRITE_SCOPE_METHODS].toSorted(),
    );
    expect([...APPS_PAGES_METHODS]).toEqual([
      "apps.pages.list",
      "apps.pages.create",
      "apps.pages.update",
      "apps.pages.delete",
      "apps.pages.reset",
    ]);
    expect([...APPS_RAIL_METHODS]).toEqual(["apps.rail.get", "apps.rail.update"]);
    for (const method of [...APPS_PAGES_METHODS, ...APPS_RAIL_METHODS]) {
      expect(APPS_WRITE_SCOPE_METHODS).toContain(method);
    }
  });

  it("are all WRITE, none admin", () => {
    for (const method of APPS_WRITE_SCOPE_METHODS) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
    }
  });

  it("keep a read-only connection out of every project's apps, placements and pages included, as workspace.files.list does", () => {
    // Placements and pages carry app/page titles from workspace content, so they require WRITE scope too.
    for (const method of ["apps.list", "apps.get", "apps.placements", "apps.pages.list"]) {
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
      ["apps.pages.create", {}],
      ["apps.pages.create", { title: 42 }],
      ["apps.pages.create", { title: "Ops", id: 1 }],
      ["apps.pages.create", { title: "Ops", icon: null }],
      ["apps.pages.create", { title: "Ops", onMenu: "yes" }],
      ["apps.pages.create", { title: "Ops", items: "bad" }],
      ["apps.pages.update", {}],
      ["apps.pages.update", { id: 123 }],
      ["apps.pages.update", { id: "ops", title: false }],
      ["apps.pages.update", { id: "ops", icon: 7 }],
      ["apps.pages.update", { id: "ops", onMenu: 1 }],
      ["apps.pages.update", { id: "ops", items: {} }],
      ["apps.pages.delete", {}],
      ["apps.pages.delete", { id: 5 }],
      ["apps.pages.reset", { id: 5 }],
    ] as const) {
      const result = await call(service, method, params);
      expect(result.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
      expect(result.error?.code).toBe("INVALID_REQUEST");
    }
    expect(service.add).not.toHaveBeenCalled();
    expect(service.place).not.toHaveBeenCalled();
    expect(service.copy).not.toHaveBeenCalled();
    expect(service.createPage).not.toHaveBeenCalled();
    expect(service.updatePage).not.toHaveBeenCalled();
    expect(service.deletePage).not.toHaveBeenCalled();
    expect(service.resetPage).not.toHaveBeenCalled();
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

  it("pass apps.pages.* calls through to the service and return refusals as results", async () => {
    const service = fakeService();
    vi.mocked(service.deletePage).mockResolvedValueOnce({
      ok: false,
      code: "built_in_page",
      message: "The Dashboard page cannot be deleted.",
    });

    expect(await call(service, "apps.pages.list", {})).toEqual({ ok: true, payload: { pages: [] } });
    expect(service.listPages).toHaveBeenCalledTimes(1);

    const operator = ownerOperatorClient();
    await call(
      service,
      "apps.pages.create",
      {
        id: "ops",
        title: "Ops",
        icon: "activity",
        onMenu: false,
        items: [
          { id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: { source: "arc", name: "pulse" } } },
        ],
      },
      operator,
    );
    expect(service.createPage).toHaveBeenCalledWith({
      id: "ops",
      title: "Ops",
      icon: "activity",
      onMenu: false,
      items: [{ id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: { source: "arc", name: "pulse" } } }],
    });

    await call(
      service,
      "apps.pages.update",
      { id: "ops", title: "Ops 2", icon: null, onMenu: true, items: [] },
      operator,
    );
    expect(service.updatePage).toHaveBeenCalledWith({
      id: "ops",
      title: "Ops 2",
      icon: null,
      onMenu: true,
      items: [],
    });

    expect(await call(service, "apps.pages.delete", { id: "dashboard" }, operator)).toMatchObject({
      ok: true,
      payload: { ok: false, code: "built_in_page" },
    });

    await call(service, "apps.pages.reset", {}, operator);
    expect(service.resetPage).toHaveBeenCalledWith({});
    await call(service, "apps.pages.reset", { id: "dashboard" }, operator);
    expect(service.resetPage).toHaveBeenCalledWith({ id: "dashboard" });
  });

  it("refuses a write-scoped API key from setting or keeping scope: site on create or update", async () => {
    const service = fakeService();
    const apiKey = writeApiKeyClient();
    const siteItem = {
      id: "p",
      title: "Pulse",
      scope: "site" as const,
      what: { kind: "app" as const, ref: { source: "arc" as const, name: "pulse" } },
    };

    expect(
      await call(service, "apps.pages.create", { id: "ops", title: "Ops", items: [siteItem] }, apiKey),
    ).toMatchObject({
      ok: true,
      payload: { ok: false, code: SITE_SCOPE_NEEDS_OPERATOR_CODE },
    });
    expect(await call(service, "apps.pages.update", { id: "ops", items: [siteItem] }, apiKey)).toMatchObject({
      ok: true,
      payload: { ok: false, code: SITE_SCOPE_NEEDS_OPERATOR_CODE },
    });

    // Metadata-only update omitting items while the existing page keeps a site-scoped item is also refused.
    vi.mocked(service.listPages).mockResolvedValueOnce([{ id: "ops", title: "Ops", onMenu: false, items: [siteItem] }]);
    expect(await call(service, "apps.pages.update", { id: "ops", onMenu: true }, apiKey)).toMatchObject({
      ok: true,
      payload: { ok: false, code: SITE_SCOPE_NEEDS_OPERATOR_CODE },
    });

    expect(service.createPage).not.toHaveBeenCalled();
    expect(service.updatePage).not.toHaveBeenCalled();
  });

  it("refuses a write-only paired device from setting or keeping scope: site on create or update", async () => {
    const service = fakeService();
    const writeOnlyDevice = writeOnlyDeviceClient();
    const siteItem = {
      id: "p",
      title: "Pulse",
      scope: "site" as const,
      what: { kind: "app" as const, ref: { source: "arc" as const, name: "pulse" } },
    };

    expect(
      await call(service, "apps.pages.create", { id: "ops", title: "Ops", items: [siteItem] }, writeOnlyDevice),
    ).toMatchObject({
      ok: true,
      payload: { ok: false, code: SITE_SCOPE_NEEDS_OPERATOR_CODE },
    });
    expect(await call(service, "apps.pages.update", { id: "ops", items: [siteItem] }, writeOnlyDevice)).toMatchObject({
      ok: true,
      payload: { ok: false, code: SITE_SCOPE_NEEDS_OPERATOR_CODE },
    });

    expect(service.createPage).not.toHaveBeenCalled();
    expect(service.updatePage).not.toHaveBeenCalled();
  });

  it("allows the owner operator to create and update pages with scope: site directly", async () => {
    const service = fakeService();
    const operator = ownerOperatorClient();
    const siteItem = {
      id: "p",
      title: "Pulse",
      scope: "site" as const,
      what: { kind: "app" as const, ref: { source: "arc" as const, name: "pulse" } },
    };

    expect(await call(service, "apps.pages.create", { id: "ops", title: "Ops", items: [siteItem] }, operator)).toEqual({
      ok: true,
      payload: { ok: true, pages: [] },
    });
    expect(
      await call(service, "apps.pages.update", { id: "ops", title: "Ops 2", items: [siteItem] }, operator),
    ).toEqual({ ok: true, payload: { ok: true, pages: [] } });

    expect(service.createPage).toHaveBeenCalledTimes(1);
    expect(service.updatePage).toHaveBeenCalledTimes(1);
  });

  it("refuses non-owner callers on project-scope page writes and page reset", async () => {
    const service = fakeService();
    const projectItem = {
      id: "p",
      title: "Pulse",
      scope: "project" as const,
      what: { kind: "app" as const, ref: { source: "arc" as const, name: "pulse" } },
    };

    for (const caller of [writeApiKeyClient(), writeOnlyDeviceClient()]) {
      expect(
        await call(service, "apps.pages.create", { id: "team", title: "Team", items: [projectItem] }, caller),
      ).toMatchObject({ ok: true, payload: { ok: false, code: "owner_only" } });
      expect(
        await call(service, "apps.pages.update", { id: "team", title: "Team 2", items: [projectItem] }, caller),
      ).toMatchObject({ ok: true, payload: { ok: false, code: "owner_only" } });
      vi.mocked(service.listPages).mockResolvedValueOnce([
        { id: "team", title: "Team 2", onMenu: true, items: [projectItem] },
      ]);
      expect(await call(service, "apps.pages.update", { id: "team", onMenu: false }, caller)).toMatchObject({
        ok: true,
        payload: { ok: false, code: "owner_only" },
      });
      expect(await call(service, "apps.pages.delete", { id: "team" }, caller)).toMatchObject({
        ok: true,
        payload: { ok: false, code: "owner_only" },
      });
      expect(await call(service, "apps.pages.reset", {}, caller)).toMatchObject({
        ok: true,
        payload: { ok: false, code: "owner_only" },
      });
    }

    expect(service.createPage).not.toHaveBeenCalled();
    expect(service.updatePage).not.toHaveBeenCalled();
    expect(service.deletePage).not.toHaveBeenCalled();
    expect(service.resetPage).not.toHaveBeenCalled();
  });
});
