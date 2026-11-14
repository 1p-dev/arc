/**
 * providers.setAccountPlace (routable model lists plan, phase 2b, and the
 * routing experience): the Providers page moves an account up and down for one
 * kind at a time, so the RPC takes both from the operator; an agent's request,
 * which arrives as the runtime's own backend client, may only move one down,
 * for any kind. Making a per-token key routable spends money whenever it is
 * picked, so no kind is the agent's to move up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const place = vi.hoisted(() => ({
  placeAccountForKind: vi.fn(async (_params: unknown) => ({ found: true, clearedAllowed: [] as string[] })),
  clearAccountPlace: vi.fn(async () => true),
  confirmAccountPlaces: vi.fn(async () => ({ found: true, closed: true, places: {} })),
}));

vi.mock("../../agents/auth-profiles/account-place.js", () => place);
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
// Memory search's gate reads the memory indexes; its own test covers it (providers-embedding-gate.test.ts).
vi.mock("./providers-embedding-gate.js", () => ({
  embeddingPlaceGate: () => ({ proceed: true, rebuild: [] }),
  startRebuildAfterPlace: async () => undefined,
}));

const { providerPlacesHandlers } = await import("./providers-places.js");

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

async function setPlace(who: GatewayClient | null, place: "routable" | "not_routable" | null, kind?: RoutingKind) {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.setAccountPlace"]({
    params: { profileId: "anthropic:key", place, ...(kind ? { kind } : {}) },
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
    place.placeAccountForKind.mockClear();
    place.clearAccountPlace.mockClear();
  });

  it("lets the operator's own connection move an account up, down, and back to the default", async () => {
    expect((await setPlace(operatorUi, "routable"))[0]).toBe(true);
    expect((await setPlace(operatorUi, "not_routable"))[0]).toBe(true);
    expect((await setPlace(operatorUi, null))[0]).toBe(true);
    // No kind named is chat, the one place there was before.
    expect(place.placeAccountForKind.mock.calls.map((call) => call[0])).toEqual([
      { profileId: "anthropic:key", kind: "chat", place: "routable", agentDir: expect.any(String) },
      { profileId: "anthropic:key", kind: "chat", place: "not_routable", agentDir: expect.any(String) },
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
    expect(place.placeAccountForKind).not.toHaveBeenCalled();
    expect(place.clearAccountPlace).not.toHaveBeenCalled();
  });

  it.each(ROUTING_KINDS)(
    "refuses an agent's move up for %s, and lets it move the account down for it",
    async (kind) => {
      for (const up of ["routable", null] as const) {
        const [ok, , error] = await setPlace(agentTool, up, kind);
        expect(ok).toBe(false);
        expect(error?.message).toMatch(/operator/);
      }
      expect(place.placeAccountForKind).not.toHaveBeenCalled();
      expect((await setPlace(agentTool, "not_routable", kind))[0]).toBe(true);
      expect(place.placeAccountForKind).toHaveBeenCalledWith(expect.objectContaining({ kind, place: "not_routable" }));
    },
  );

  it("lets an agent move an account down, which costs nothing", async () => {
    expect((await setPlace(agentTool, "not_routable"))[0]).toBe(true);
    expect(place.placeAccountForKind).toHaveBeenCalledOnce();
  });

  it("tells the caller which allowed models switching the last account off also switched off", async () => {
    place.placeAccountForKind.mockResolvedValueOnce({ found: true, clearedAllowed: ["openai/gpt-6-mini"] });
    const [ok, result] = await setPlace(operatorUi, "not_routable", "spoken-replies");
    expect(ok).toBe(true);
    expect(result).toMatchObject({
      kind: "spoken-replies",
      place: "not_routable",
      clearedAllowed: ["openai/gpt-6-mini"],
    });
  });
});
