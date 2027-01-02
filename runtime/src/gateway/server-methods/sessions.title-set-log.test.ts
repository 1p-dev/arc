import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

/**
 * #754: a chat's generated title turned up marked as the operator's own, and
 * nothing in the logs said who wrote it. Only `sessions.title.set` writes a
 * `user` title and no later title can replace one, so each such write is logged
 * with the client that sent it. Machine writes stay quiet.
 */

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return { ...actual, loadConfig: () => ({ agents: { list: [{ id: "main", default: true }] } }) };
});

const { sessionsHandlers } = await import("./sessions.js");

const SESSION_KEY = "agent:main:aa:title-log";

async function setTitle(params: Record<string, unknown>, state: "changed" | "unchanged" = "changed") {
  vi.spyOn(SessionStore, "setTitle").mockResolvedValue({
    state,
    previous: { title: "Balcony garden guide", titleSource: "auto", titleUpdatedAt: "2026-09-24T10:37:09.146Z" },
    current: {
      title: "Balcony garden guide",
      titleSource: state === "changed" ? ((params.source as "user" | "auto" | undefined) ?? "user") : "auto",
      titleUpdatedAt: "2026-09-24T10:38:25.188Z",
    },
  });
  const info = vi.fn();
  const respond = vi.fn();
  await sessionsHandlers["sessions.title.set"]({
    req: { id: "title-log" } as never,
    params: { sessionKey: SESSION_KEY, title: "Balcony garden guide", ...params },
    respond: respond as unknown as RespondFn,
    context: { logGateway: { info, warn: vi.fn(), debug: vi.fn() } } as unknown as GatewayRequestContext,
    client: {
      connId: "conn-7",
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        client: { id: "player-one-web", mode: "webchat" },
      },
    } as unknown as GatewayClient,
    isWebchatConnect: () => true,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
  return info;
}

describe("sessions.title.set user-write log (#754)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a user title write with the chat and the client that sent it", async () => {
    const info = await setTitle({});

    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0]?.[0]);
    expect(line).toContain(SESSION_KEY);
    expect(line).toContain("player-one-web");
    expect(line).toContain("conn-7");
    expect(line).not.toContain("Balcony garden guide");
  });

  it("stays quiet for a machine title and for a user write that changed nothing", async () => {
    expect(await setTitle({ source: "auto" })).not.toHaveBeenCalled();
    expect(await setTitle({}, "unchanged")).not.toHaveBeenCalled();
  });

  it("refuses non-owner callers and permits owner-minted apps and internal runtime callers", async () => {
    const setTitleSpy = vi.spyOn(SessionStore, "setTitle").mockResolvedValue({
      state: "changed",
      previous: { title: null, titleSource: null, titleUpdatedAt: null },
      current: { title: "Spawned chat", titleSource: "auto", titleUpdatedAt: "2026-09-24T10:38:25.188Z" },
    });
    const invokeWith = async (client: unknown, extra: Record<string, unknown> = {}) => {
      const respond = vi.fn();
      await sessionsHandlers["sessions.title.set"]({
        req: { id: "title-caller" } as never,
        params: { sessionKey: SESSION_KEY, title: "Spawned chat", ...extra },
        respond: respond as unknown as RespondFn,
        context: { logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } } as unknown as GatewayRequestContext,
        client: client as GatewayClient,
        isWebchatConnect: () => false,
      });
      return respond.mock.calls[0];
    };

    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };
    const internalRuntimeCaller = {
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: "gateway-client", mode: "backend" },
      },
      internal: { allowMessageOrigin: true },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const [ok, _payload, error] = (await invokeWith(caller)) ?? [];
      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: "INVALID_REQUEST", details: { code: "owner_only" } });
    }
    expect(setTitleSpy).not.toHaveBeenCalled();

    const [ownerAppOk] = (await invokeWith(ownerApp)) ?? [];
    expect(ownerAppOk).toBe(true);
    const [runtimeOk] = (await invokeWith(internalRuntimeCaller, { source: "auto" })) ?? [];
    expect(runtimeOk).toBe(true);
    expect(setTitleSpy).toHaveBeenCalledTimes(2);
  });
});
