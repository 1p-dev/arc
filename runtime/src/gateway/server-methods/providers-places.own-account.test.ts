/**
 * Switching a held chat use on and Player One AI (A-1201-11, plan section 6): the last step's
 * `providers.confirmPlaces`, `providers.setAccountPlace` for chat, the use_for card's Allow (`switchOnAccountUses`)
 * and an agent's grant each hand an own account that was not routable for chat to the own-account hook; one already
 * routable, or a kind other than chat, does not.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({
  store: undefined as unknown as AuthProfileStore,
  remove: vi.fn(async (_profileId: string): Promise<unknown> => ({ status: "no-plans" })),
}));
const routableForChat = (profileId: string) => {
  state.store.accountPlace = { ...state.store.accountPlace, [profileId]: "routable" };
  return { found: true, clearedAllowed: [] as string[], closed: true, places: {} };
};
const place = vi.hoisted(() => ({
  placeAccountForKind: vi.fn(),
  clearAccountPlace: vi.fn(),
  confirmAccountPlaces: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/account-place.js", () => place);
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => state.store,
  loadAuthProfileStore: () => state.store,
}));
vi.mock("../../agents/providers/player-one-plans-own-account.js", () => ({
  removePlayerOnePlansForOwnAccount: state.remove,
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

const { providerPlacesHandlers, switchOnAccountUses } = await import("./providers-places.js");

const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as unknown as GatewayClient;

async function call(method: string, params: unknown) {
  const respond = vi.fn();
  await providerPlacesHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as [boolean, Record<string, unknown>?, { message?: string }?];
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const KEY = "openai:key";

beforeEach(() => {
  state.remove.mockClear();
  place.placeAccountForKind
    .mockReset()
    .mockImplementation(async (p: { profileId: string; kind: string }) =>
      p.kind === "chat" ? routableForChat(p.profileId) : { found: true, clearedAllowed: [] },
    );
  place.confirmAccountPlaces
    .mockReset()
    .mockImplementation(async (p: { profileId: string }) => routableForChat(p.profileId));
  place.clearAccountPlace.mockReset();
  state.store = {
    version: 1,
    profiles: {
      [KEY]: { type: "api_key", provider: "openai", keyRef: { source: "vault", provider: "player-one", id: "k" } },
    },
    // A pay-per-use key whose chat use the last step of adding holds.
    accountPlace: { [KEY]: "not_routable" },
  } as AuthProfileStore;
});

describe("switching a held chat use on removes Player One AI", () => {
  it("the last step's confirmPlaces", async () => {
    const [ok] = await call("providers.confirmPlaces", {
      profileId: KEY,
      places: [{ kind: "chat", place: "routable" }],
    });
    expect(ok).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith(KEY);
  });

  it("setAccountPlace for chat, and not for another kind or an account already routable for chat", async () => {
    expect(
      (
        await call("providers.setAccountPlace", {
          profileId: KEY,
          kind: "embedding",
          place: "routable",
          shown: "pay_per_use",
        })
      )[0],
    ).toBe(true);
    await settle();
    expect(state.remove).not.toHaveBeenCalled();

    expect(
      (
        await call("providers.setAccountPlace", {
          profileId: KEY,
          kind: "chat",
          place: "routable",
          shown: "pay_per_use",
        })
      )[0],
    ).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith(KEY);

    state.remove.mockClear();
    expect(
      (
        await call("providers.setAccountPlace", {
          profileId: KEY,
          kind: "chat",
          place: "routable",
          shown: "pay_per_use",
        })
      )[0],
    ).toBe(true);
    await settle();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("the use_for card's Allow", async () => {
    expect(await switchOnAccountUses(KEY, ["chat"])).toBe("ok");
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith(KEY);
  });

  it("answers ok when the removal fails", async () => {
    state.remove.mockRejectedValue(new Error("vault locked"));
    const [ok] = await call("providers.confirmPlaces", {
      profileId: KEY,
      places: [{ kind: "chat", place: "routable" }],
    });
    expect(ok).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledTimes(1);
  });
});
