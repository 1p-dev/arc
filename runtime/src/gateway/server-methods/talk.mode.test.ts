import { describe, expect, it, vi } from "vitest";
import { talkHandlers } from "./talk.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

const WRITE_ONLY_DEVICE = {
  connect: {
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    device: { id: "dev-write-only" },
    client: { id: "player-one-control-ui", mode: "ui" },
  },
} as unknown as GatewayClient;

const NON_OWNER_APP = {
  connect: {
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    client: { id: "player-one-app", mode: "app" },
  },
  internal: {
    app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
  },
} as unknown as GatewayClient;

const OWNER_DEVICE = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    client: { id: "player-one-control-ui", mode: "ui" },
  },
} as unknown as GatewayClient;

const OWNER_APP = {
  connect: {
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    client: { id: "player-one-app", mode: "app" },
  },
  internal: {
    app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
  },
} as unknown as GatewayClient;

describe("talk.mode caller checks", () => {
  async function invoke(
    client: GatewayClient,
    params: Record<string, unknown> = { enabled: true, phase: "listening" },
  ) {
    const broadcast = vi.fn();
    const respond = vi.fn();
    await talkHandlers["talk.mode"]({
      req: { type: "req", id: "req-1", method: "talk.mode", params },
      params,
      client,
      isWebchatConnect: () => false,
      respond: respond as unknown as RespondFn,
      context: {
        broadcast,
        hasConnectedMobileNode: () => true,
      } as unknown as GatewayRequestContext,
    });
    const [ok, payload, error] = respond.mock.calls[0] ?? [];
    return { ok: ok as boolean, payload, error, broadcast };
  }

  it("refuses write-only devices and non-owner-minted apps without broadcasting", async () => {
    for (const caller of [WRITE_ONLY_DEVICE, NON_OWNER_APP]) {
      const res = await invoke(caller);
      expect(res.ok).toBe(false);
      expect(res.error).toMatchObject({ code: "INVALID_REQUEST", details: { code: "owner_only" } });
      expect(res.broadcast).not.toHaveBeenCalled();
    }
  });

  it("allows owner connections and owner-minted installation apps", async () => {
    for (const caller of [OWNER_DEVICE, OWNER_APP]) {
      const res = await invoke(caller);
      expect(res.ok).toBe(true);
      expect(res.broadcast).toHaveBeenCalledWith(
        "talk.mode",
        expect.objectContaining({ enabled: true, phase: "listening" }),
        { dropIfSlow: true },
      );
    }
  });
});
