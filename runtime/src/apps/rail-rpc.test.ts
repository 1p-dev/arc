import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import type { AppsRail } from "./rail-store.js";
import { APPS_RAIL_GET_METHOD, APPS_RAIL_UPDATE_METHOD, createAppsHandlers } from "./rpc.js";
import type { AppsService } from "./service.js";
import type { AppPage } from "./types.js";

const change = vi.fn<AppsRail["change"]>(async () => ({ ok: true, entries: [] }));
const rail: AppsRail = { read: () => [], full: () => [], change };
const sitePage: AppPage = {
  id: "ops",
  title: "Ops",
  onMenu: true,
  items: [{ id: "home", title: "Home", scope: "site", what: { kind: "arc", page: "dashboard" } }],
};
const service = { listPages: async () => [sitePage] } as unknown as AppsService;

const client = (id: string, scopes: string[]): GatewayClient =>
  ({ connect: { client: { id, mode: "webchat" }, role: "operator", device: { id: "d" }, scopes } }) as never;
const owner = client("webchat-ui", ["operator.read", "operator.write", "operator.admin"]);
const writeOnly = client("webchat-ui", ["operator.read", "operator.write"]);
const backend = client("gateway-client", ["operator.read", "operator.write"]);
const ownerApp: GatewayClient = {
  connect: {
    client: { id: "player-one-app", mode: "app" },
    role: "operator",
    device: { id: "d" },
    scopes: ["operator.read", "operator.write", "operator.admin"],
  },
  internal: { app: { source: "arc", name: "pulse", title: "Pulse", mintedByOwner: true } },
} as never;

async function call(method: string, params: Record<string, unknown>, from: GatewayClient | null = owner) {
  const respond = vi.fn();
  await createAppsHandlers({ service: () => service, rail: () => rail })[method]?.({
    params,
    client: from,
    respond,
  } as never);
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error };
}

beforeEach(() => {
  change.mockClear();
});

describe("the apps.rail.* gateway methods", () => {
  it("answer the entries, and pass one change on with who made it", async () => {
    expect(await call(APPS_RAIL_GET_METHOD, {})).toMatchObject({ ok: true, payload: { entries: [] } });
    const params = {
      op: "move",
      kind: "builtin",
      ref: "inbox",
      zone: "bottom",
      before: { kind: "builtin", ref: "settings" },
    };
    expect(await call(APPS_RAIL_UPDATE_METHOD, params)).toMatchObject({ ok: true, payload: { ok: true } });
    const passed = {
      op: "move",
      entry: { kind: "builtin", ref: "inbox" },
      zone: "bottom",
      before: { kind: "builtin", ref: "settings" },
    };
    expect(change).toHaveBeenLastCalledWith(passed, { addedBy: "person", pages: service });
    // An internal call with no connection is not the person, and cannot say it is; a backend client is refused.
    await call(APPS_RAIL_UPDATE_METHOD, { ...params, addedBy: "person" }, null);
    expect(change).toHaveBeenLastCalledWith(passed, { addedBy: "system", pages: service });
    change.mockClear();
    expect(await call(APPS_RAIL_UPDATE_METHOD, { ...params, addedBy: "person" }, backend)).toMatchObject({
      ok: true,
      payload: { ok: false, code: "owner_only" },
    });
    expect(change).not.toHaveBeenCalled();
  });

  it("make malformed parameters a request error that never reaches the store", async () => {
    for (const params of [
      {},
      { op: "set", kind: "builtin", ref: "inbox" },
      { op: "add", kind: "builtin", ref: "nope" },
      { op: "add", kind: "page", ref: "dashboard" },
      { op: "move", kind: "builtin", ref: "inbox", zone: "middle" },
      { op: "move", kind: "builtin", ref: "inbox", before: "chats" },
      { op: "add", entries: [] },
    ]) {
      expect((await call(APPS_RAIL_UPDATE_METHOD, params)).ok).toBe(false);
    }
    expect(change).not.toHaveBeenCalled();
  });

  it("passes retired built-ins from older pages through as a refusal in words, never a request error", async () => {
    for (const ref of ["all", "manage", "search"]) {
      change.mockResolvedValueOnce({
        ok: false,
        code: "invalid_params",
        message: "All, Manage and Search are no longer on the ribbon.",
      });
      expect(await call(APPS_RAIL_UPDATE_METHOD, { op: "remove", kind: "builtin", ref }), ref).toEqual({
        ok: true,
        payload: {
          ok: false,
          code: "invalid_params",
          message: "All, Manage and Search are no longer on the ribbon.",
        },
        error: undefined,
      });
    }
    change.mockResolvedValueOnce({
      ok: false,
      code: "invalid_params",
      message: "All, Manage and Search are no longer on the ribbon.",
    });
    expect(
      await call(APPS_RAIL_UPDATE_METHOD, {
        op: "move",
        kind: "builtin",
        ref: "inbox",
        before: { kind: "builtin", ref: "manage" },
      }),
    ).toEqual({
      ok: true,
      payload: {
        ok: false,
        code: "invalid_params",
        message: "All, Manage and Search are no longer on the ribbon.",
      },
      error: undefined,
    });
  });

  it("hold a page with a whole-site tab to the owner operator's own connection, as apps.pages.update does", async () => {
    for (const op of ["add", "remove", "move"]) {
      expect(await call(APPS_RAIL_UPDATE_METHOD, { op, kind: "page", ref: "ops" }, writeOnly)).toMatchObject({
        payload: { ok: false, code: "owner_only" },
      });
    }
    for (const op of ["add", "remove"]) {
      expect(await call(APPS_RAIL_UPDATE_METHOD, { op, kind: "page", ref: "ops" }, ownerApp)).toMatchObject({
        payload: { ok: false, code: "site_scope_needs_operator" },
      });
    }
    expect(change).not.toHaveBeenCalled();
    await call(APPS_RAIL_UPDATE_METHOD, { op: "move", kind: "page", ref: "ops" }, ownerApp);
    await call(APPS_RAIL_UPDATE_METHOD, { op: "remove", kind: "page", ref: "ops" }, owner);
    expect(change).toHaveBeenCalledTimes(2);
  });
});
