/**
 * providers.setAccountPlace (routable model lists plan, phase 2b): the
 * Providers page moves an account up and down, so the RPC takes both from the
 * operator; an agent's request, which arrives as the runtime's own backend
 * client, may only move one down. Making a per-token key routable spends money
 * whenever a subscription is at its limit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const place = vi.hoisted(() => ({
  setAccountPlace: vi.fn(async () => true),
  clearAccountPlace: vi.fn(async () => true),
}));

vi.mock("../../agents/auth-profiles/account-place.js", () => place);
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providersHandlers } = await import("./providers.js");

function client(id: string, displayName?: string, internal?: GatewayClient["internal"]): GatewayClient {
  return {
    connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } },
    internal,
  } as GatewayClient;
}

const operatorUi = client("player-one-control-ui", "Player One");
// The `providers` tool connects over the loopback, as the runtime's backend client.
const agentTool = client("gateway-client", "agent");
const loopbackTool = client("gateway-client", "Player One Internal Network");
const capabilityHolder = client("cli", "cli", {
  localRuntimeCapability: {} as never,
});

async function setPlace(who: GatewayClient | null, place: "routable" | "not_routable" | null) {
  const respond = vi.fn();
  await providersHandlers["providers.setAccountPlace"]({
    params: { profileId: "anthropic:key", place },
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method: "providers.setAccountPlace" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code: number; message: string }?];
}

describe("providers.setAccountPlace: who may move an account up", () => {
  beforeEach(() => {
    place.setAccountPlace.mockClear();
    place.clearAccountPlace.mockClear();
  });

  it("lets the operator's own connection move an account up, down, and back to the default", async () => {
    expect((await setPlace(operatorUi, "routable"))[0]).toBe(true);
    expect((await setPlace(operatorUi, "not_routable"))[0]).toBe(true);
    expect((await setPlace(operatorUi, null))[0]).toBe(true);
    expect(place.setAccountPlace.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { profileId: "anthropic:key", place: "routable", agentDir: expect.any(String) },
      { profileId: "anthropic:key", place: "not_routable", agentDir: expect.any(String) },
    ]);
    expect(place.clearAccountPlace).toHaveBeenCalledOnce();
  });

  it.each([
    ["an agent's tool", agentTool],
    ["the runtime's own loopback client", loopbackTool],
    ["a holder of a local runtime capability", capabilityHolder],
    ["a request with no connection", null],
  ])("refuses %s on a move up, and writes nothing", async (_who, who) => {
    for (const up of ["routable", null] as const) {
      const [ok, , error] = await setPlace(who, up);
      expect(ok).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(error?.message).toMatch(/operator/);
    }
    expect(place.setAccountPlace).not.toHaveBeenCalled();
    expect(place.clearAccountPlace).not.toHaveBeenCalled();
  });

  it("lets an agent move an account down, which costs nothing", async () => {
    expect((await setPlace(agentTool, "not_routable"))[0]).toBe(true);
    expect(place.setAccountPlace).toHaveBeenCalledOnce();
  });
});
