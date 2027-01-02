/**
 * providers.setAccountPlace (routable model lists plan, phase 2b, and the
 * routing experience): the Accounts page moves an account up and down for one
 * kind at a time, so the RPC takes both from the operator; an agent's request,
 * which arrives as the runtime's own backend client, may only move one down,
 * for any kind. Making a per-token key routable spends money whenever it is
 * picked, so no kind is the agent's to move up.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
}));

const place = vi.hoisted(() => ({
  placeAccountForKind: vi.fn(async (_params: unknown) => ({ found: true, clearedAllowed: [] as string[] })),
  clearAccountPlace: vi.fn(async () => true),
  confirmAccountPlaces: vi.fn(async () => ({ found: true, closed: true, places: {}, clearedAllowed: [] })),
}));

vi.mock("../../agents/auth-profiles/account-place.js", () => place);
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => state.store,
  loadAuthProfileStore: () => state.store,
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../../agents/providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/store.js")>()),
  readProviders: () => [],
}));
vi.mock("../../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/store.js")>()),
  readTurnedOffModelsOfProvider: () => [],
}));
vi.mock("./kind-positions.js", () => ({
  currentProviderOrders: async () => ({}),
  forgetProviderOrders: () => {},
  providerPosition: () => undefined,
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

async function setPlace(
  who: GatewayClient | null,
  placeValue: "routable" | "not_routable" | null,
  kind?: RoutingKind,
  opts?: { profileId?: string; shown?: BillingPhrase | "not_asked" },
) {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.setAccountPlace"]({
    params: {
      profileId: opts?.profileId ?? "anthropic:key",
      place: placeValue,
      ...(kind ? { kind } : {}),
      ...(opts?.shown !== undefined ? { shown: opts.shown } : {}),
    },
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method: "providers.setAccountPlace" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [
    boolean,
    unknown?,
    { code: number; message: string; details?: { reason?: string; kind?: string; phrase?: string } }?,
  ];
}

describe("providers.setAccountPlace: who may move an account up", () => {
  beforeEach(() => {
    place.placeAccountForKind.mockClear();
    place.clearAccountPlace.mockClear();
    state.store = {
      version: 1,
      profiles: {
        "anthropic:key": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "player-one", id: "k-anth" },
        },
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + 3_600_000,
        },
      },
      accountPlace: {
        "anthropic:key": "not_routable",
        "anthropic:plan": "not_routable",
      },
    } as AuthProfileStore;
  });

  it("lets the operator's own connection move an account up, down, and back to the default", async () => {
    expect((await setPlace(operatorUi, "routable", undefined, { shown: "pay_per_use" }))[0]).toBe(true);
    expect((await setPlace(operatorUi, "not_routable"))[0]).toBe(true);
    expect((await setPlace(operatorUi, null, undefined, { shown: "pay_per_use" }))[0]).toBe(true);
    // No kind named is chat, the one place there was before. The operator's move up is their yes, recorded as the
    // page's (Frank, 2026-11-16: the operator's yes to every use that bills is recorded); a move down needs none.
    expect(place.placeAccountForKind.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({
        profileId: "anthropic:key",
        kind: "chat",
        place: "routable",
        yes: { via: "page" },
        agentDir: expect.any(String),
      }),
      expect.objectContaining({
        profileId: "anthropic:key",
        kind: "chat",
        place: "not_routable",
        agentDir: expect.any(String),
      }),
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

  it("refuses a switch-on when the account starts to bill after the page read it, writing nothing and returning the current phrase", async () => {
    // Initially in_your_plan, then paid extra turns on before the switch-on reaches the runtime.
    (state.store.profiles["anthropic:plan"] as { metadata?: Record<string, unknown> }).metadata = { paidExtra: "on" };
    const [ok, , error] = await setPlace(operatorUi, "routable", "chat", {
      profileId: "anthropic:plan",
      shown: "not_asked",
    });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toBe(
      "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
    );
    expect(error?.details).toEqual({
      reason: "billing_changed",
      kind: "chat",
      phrase: "plan_can_cost_extra",
    });
    expect(place.placeAccountForKind).not.toHaveBeenCalled();
  });

  it("checks shown against the current phrase on billable moves up, refusing mismatched, not_asked, or missing shown", async () => {
    // Matching phrase writes with the operator's yes.
    expect((await setPlace(operatorUi, "routable", "chat", { shown: "pay_per_use" }))[0]).toBe(true);
    expect(place.placeAccountForKind).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "anthropic:key", kind: "chat", place: "routable", yes: { via: "page" } }),
    );
    place.placeAccountForKind.mockClear();

    // Another phrase is refused with the current phrase in details.
    const [mismatchOk, , mismatchErr] = await setPlace(operatorUi, "routable", "chat", {
      shown: "plan_can_cost_extra",
    });
    expect(mismatchOk).toBe(false);
    expect(mismatchErr?.message).toBe(
      "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
    );
    expect(mismatchErr?.details).toEqual({ reason: "billing_changed", kind: "chat", phrase: "pay_per_use" });

    // "not_asked" on a billable use is refused.
    const [notAskedOk, , notAskedErr] = await setPlace(operatorUi, "routable", "chat", { shown: "not_asked" });
    expect(notAskedOk).toBe(false);
    expect(notAskedErr?.message).toBe(
      "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
    );
    expect(notAskedErr?.details).toEqual({ reason: "billing_changed", kind: "chat", phrase: "pay_per_use" });

    // Missing shown on a billable use is refused with the reload message (including place: null).
    for (const up of ["routable", null] as const) {
      const [missingOk, , missingErr] = await setPlace(operatorUi, up, "chat");
      expect(missingOk).toBe(false);
      expect(missingErr?.message).toBe(
        "This use can add to a bill, and this page is out of date. Reload it and try again.",
      );
      expect(missingErr?.details).toEqual({ reason: "billing_changed", kind: "chat", phrase: "pay_per_use" });
    }
    expect(place.placeAccountForKind).not.toHaveBeenCalled();
    expect(place.clearAccountPlace).not.toHaveBeenCalled();
  });

  it("allows not_asked and missing shown on a use that cannot bill, and lets an agent switch on a non-billable use without shown", async () => {
    expect(
      (await setPlace(operatorUi, "routable", "chat", { profileId: "anthropic:plan", shown: "not_asked" }))[0],
    ).toBe(true);
    expect((await setPlace(operatorUi, "routable", "chat", { profileId: "anthropic:plan" }))[0]).toBe(true);
    expect((await setPlace(agentTool, "routable", "chat", { profileId: "anthropic:plan" }))[0]).toBe(true);
    expect(place.placeAccountForKind).toHaveBeenCalledTimes(3);
  });

  it("leaves it to the operator to switch on an account whose models set to Pay per use start with it", async () => {
    const by = { by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
    state.store = {
      version: 1,
      profiles: { "my-router:default": { type: "api_key", provider: "my-router", key: "fixture-router" } }, // secret-scan-ok: inert fixture
      accountPlace: { "my-router:default": "not_routable" },
      ownerBilling: {
        "my-router:default": {
          default: { mode: "flat_rate", ...by },
          models: { paid: { mode: "pay_per_use", ...by } },
        },
      },
    } as AuthProfileStore;
    const router = { profileId: "my-router:default" };
    expect((await setPlace(agentTool, "routable", "chat", router))[0]).toBe(false);
    expect(place.placeAccountForKind).not.toHaveBeenCalled();
    expect((await setPlace(operatorUi, "routable", "chat", router))[0]).toBe(true);
  });

  it("never refuses a switch-off regardless of shown", async () => {
    for (const shown of [undefined, "not_asked", "in_your_plan", "plan_can_cost_extra"] as const) {
      expect((await setPlace(operatorUi, "not_routable", "chat", { shown }))[0]).toBe(true);
    }
    expect(place.placeAccountForKind).toHaveBeenCalledTimes(4);
  });
});
