import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import type { AppsRail } from "../apps/rail-store.js";
import { APPS_RAIL_UPDATE_METHOD, createAppsHandlers } from "../apps/rpc.js";
import type { AppsService } from "../apps/service.js";
import type { AppPage } from "../apps/types.js";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../gateway/method-scopes.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { appConnectionMark } from "../gateway/server/ws-connection/app-credential-connect.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureSessionPictureColumns } from "../player-one-db/session-picture-schema.js";
import { sidebarChatPictureHandlers } from "./chat-picture-rpc.js";

/** The ribbon's write RPCs ask who is calling before reading or writing, matching their neighbours. */

const CHAT = "agent:main:aa:chat";
const AT = "2026-11-01T12:00:00.000Z";

const writeOnlyDevice = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-control-ui", mode: "ui", version: "1.0.0", platform: "web" },
  },
} as GatewayClient;

const ownerDevice = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-control-ui", mode: "ui", version: "1.0.0", platform: "web" },
  },
} as GatewayClient;

function nonOwnerApp(): GatewayClient {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    mintedByOwner: false,
  });
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
      client: { id: "player-one-app", mode: "app", version: "1.0.0", platform: "web" },
    },
    internal: { app: appConnectionMark(record) },
  } as unknown as GatewayClient;
}

describe("apps.rail.update caller check", () => {
  const sitePage: AppPage = {
    id: "ops",
    title: "Ops",
    onMenu: true,
    items: [{ id: "home", title: "Home", scope: "site", what: { kind: "arc", page: "dashboard" } }],
  };
  const listPages = vi.fn(async () => [sitePage]);
  const change = vi.fn<AppsRail["change"]>(async () => ({ ok: true, entries: [] }));
  const service = { listPages } as unknown as AppsService;
  const rail: AppsRail = { read: () => [], full: () => [], change };

  async function callRailUpdate(params: Record<string, unknown>, client: GatewayClient) {
    const respond = vi.fn();
    await createAppsHandlers({ service: () => service, rail: () => rail })[APPS_RAIL_UPDATE_METHOD]?.({
      params,
      client,
      respond,
    } as never);
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    return { ok, payload, error };
  }

  beforeEach(() => {
    listPages.mockClear();
    change.mockClear();
  });

  it("refuses a write-only device and an app the owner did not open before reading or writing", async () => {
    for (const caller of [writeOnlyDevice, nonOwnerApp()]) {
      for (const params of [
        { op: "move", kind: "builtin", ref: "inbox", before: { kind: "builtin", ref: "chats" } },
        { op: "add", kind: "page", ref: "ops" },
        {},
      ]) {
        expect(await callRailUpdate(params, caller)).toMatchObject({
          ok: true,
          payload: { ok: false, code: "owner_only" },
        });
      }
    }
    expect(listPages).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it("allows the owner connection", async () => {
    const params = { op: "move", kind: "builtin", ref: "inbox", before: { kind: "builtin", ref: "chats" } };
    expect(await callRailUpdate(params, ownerDevice)).toEqual({
      ok: true,
      payload: { ok: true, entries: [] },
    });
    expect(change).toHaveBeenCalledTimes(1);
    expect(change).toHaveBeenLastCalledWith(
      { op: "move", entry: { kind: "builtin", ref: "inbox" }, before: { kind: "builtin", ref: "chats" } },
      { addedBy: "person", pages: service },
    );
  });
});

describe("sidebar.chats.set_picture caller check", () => {
  let root = "";

  const row = () =>
    getPlayerOneDb().prepare("SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ?").get(CHAT);

  async function callSetPicture(params: Record<string, unknown>, client: GatewayClient) {
    const respond = vi.fn();
    await sidebarChatPictureHandlers["sidebar.chats.set_picture"]({
      params,
      client,
      respond,
    } as never);
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    return { ok, payload, error };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ribbon-write-caller-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
    clearConfigCache();
    setPlayerOneDbPathForTests(":memory:");
    ensureSessionPictureColumns(getPlayerOneDb());
    importChats([
      { sessionKey: CHAT, sessionId: "s1", agentId: "main", messageCount: 2, createdAt: AT, updatedAt: AT },
    ]);
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a write-only device and an app the owner did not open before reading or writing", async () => {
    for (const caller of [writeOnlyDevice, nonOwnerApp()]) {
      for (const params of [{ sessionKey: CHAT, picture: { kind: "icon", value: "lucide:bot" } }, {}]) {
        expect(await callSetPicture(params, caller)).toMatchObject({
          ok: false,
          error: expect.objectContaining({ code: "owner_only" }),
        });
      }
    }
    expect(row()).toEqual({ avatarKind: null, avatarValue: null });
  });

  it("allows the owner connection", async () => {
    expect(
      await callSetPicture({ sessionKey: CHAT, picture: { kind: "icon", value: "lucide:bot" } }, ownerDevice),
    ).toEqual({
      ok: true,
      payload: { ok: true, avatarKind: "icon", avatarValue: "lucide:bot" },
    });
    expect(row()).toEqual({ avatarKind: "icon", avatarValue: "lucide:bot" });
  });
});
