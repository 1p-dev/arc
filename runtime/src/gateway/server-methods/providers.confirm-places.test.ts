/**
 * The last step of adding an account over the RPCs (the routing experience):
 * `providers.usedFor` answers a row for each kind the account serves, and
 * `providers.confirmPlaces` stores the person's switches. Switching a use that
 * can bill on is the operator's yes, so an agent may confirm only places that
 * are off, and uses that cannot bill.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { uncheckedKeyMetadata } from "../../canon/account-key-check.js";
import type { GatewayClient } from "./types.js";

const place = vi.hoisted(() => ({
  placeAccountForKind: vi.fn(async (_params: unknown) => ({ found: true, clearedAllowed: [] as string[] })),
  clearAccountPlace: vi.fn(async () => true),
  confirmAccountPlaces: vi.fn(async (_params: unknown) => ({
    found: true,
    closed: true,
    places: {},
    clearedAllowed: [],
  })),
}));
const storeRef = vi.hoisted(() => ({ store: undefined as unknown as AuthProfileStore }));

vi.mock("../../agents/auth-profiles/account-place.js", () => place);
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => storeRef.store,
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("./kind-positions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./kind-positions.js")>()),
  currentProviderOrders: vi.fn(async () => new Map()),
}));

const { currentProviderOrders } = await import("./kind-positions.js");
const { connectedUsesNote } = await import("../../agents/tools/providers-used-for.js");
const { providerPlacesHandlers } = await import("./providers-places.js");

function client(id: string, displayName?: string): GatewayClient {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}
const operatorUi = client("player-one-control-ui", "Player One");
const agentTool = client("gateway-client", "agent");

async function call(
  method: "providers.usedFor" | "providers.confirmPlaces",
  params: unknown,
  who: GatewayClient | null,
) {
  const respond = vi.fn();
  await providerPlacesHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as [boolean, Record<string, unknown>?, { message?: string }?];
}

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  place.confirmAccountPlaces.mockClear();
  storeRef.store = {
    version: 1,
    profiles: {
      "openai-codex:me": {
        type: "oauth",
        provider: "openai-codex",
        access: "a",
        refresh: "r",
        expires: Date.now() + HOUR,
      },
      "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
    },
    accountPlace: { "openai:key": "not_routable" },
    accountKindPlaces: {
      "openai:key": { places: { "spoken-replies": "not_routable" }, stepOpenAt: Date.now() },
    },
  };
});

describe("providers.usedFor", () => {
  it("answers a row for each kind the account serves, with the phrase and what the default proposes", async () => {
    const [ok, result] = await call("providers.usedFor", { profileId: "openai:key" }, operatorUi);
    expect(ok).toBe(true);
    expect(result).toMatchObject({ stepOpen: true });
    const rows = (result as { rows: Array<{ kind: string; phrase: string; held?: true; proposed?: string }> }).rows;
    expect(rows.find((row) => row.kind === "spoken-replies")).toMatchObject({
      phrase: "pay_per_use",
      held: true,
      proposed: "routable",
    });
    expect(rows.find((row) => row.kind === "chat")).toMatchObject({ proposed: "not_routable" });
  });

  it("says when the account's key was linked without a check, and nothing where that isn't known", async () => {
    expect((await call("providers.usedFor", { profileId: "openai:key" }, operatorUi))[1]).not.toHaveProperty(
      "keyUnchecked",
    );
    storeRef.store.profiles["openai:key"] = {
      type: "api_key",
      provider: "openai",
      key: "sk-o", // secret-scan-ok
      metadata: uncheckedKeyMetadata(),
    };
    expect((await call("providers.usedFor", { profileId: "openai:key" }, operatorUi))[1]).toMatchObject({
      keyUnchecked: true,
    });
  });

  it("answers a sign-in's rows as in your plan, on at once", async () => {
    const [, result] = await call("providers.usedFor", { profileId: "openai-codex:me" }, agentTool);
    const rows = (result as { rows: Array<{ phrase: string; routable: boolean }> }).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.phrase === "in_your_plan" && row.routable)).toBe(true);
  });

  it("marks a use that is on while the operator's switches leave the provider out of the automatic list", async () => {
    const rowsOf = async (switchedOff: string[]) => {
      vi.mocked(currentProviderOrders).mockResolvedValueOnce(
        new Map([["pdf-reading", { automatic: ["anthropic"], switchedOff }]]),
      );
      const [, result] = await call("providers.usedFor", { profileId: "openai-codex:me" }, operatorUi);
      return (result as { rows: Array<{ kind: string; phrase: string; routable: boolean; modelsOff?: true }> }).rows;
    };
    expect((await rowsOf([])).some((row) => row.modelsOff)).toBe(false);
    const rows = await rowsOf(["openai-codex"]);
    // Only the kind whose list was read, and only this account's own provider.
    expect(rows.filter((row) => row.modelsOff).map((row) => row.kind)).toEqual(["pdf-reading"]);
    const note = connectedUsesNote({ profileId: "openai-codex:me", stepOpen: false, rows: rows as never });
    expect(note).toContain("Switched on, but its models for it are not used automatically");
  });

  it("refuses an account that does not exist", async () => {
    expect((await call("providers.usedFor", { profileId: "nope:none" }, operatorUi))[0]).toBe(false);
  });
});

describe("providers.confirmPlaces", () => {
  it("lets the operator switch a use that can bill on, and stores it", async () => {
    const [ok] = await call(
      "providers.confirmPlaces",
      { profileId: "openai:key", places: [{ kind: "spoken-replies", place: "routable" }] },
      operatorUi,
    );
    expect(ok).toBe(true);
    expect(place.confirmAccountPlaces).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "openai:key", places: { "spoken-replies": "routable" } }),
    );
  });

  // The step is the operator's yes: an account an agent connected stays held, with the step offered again.
  it.each([
    [
      "a use that can bill switched on",
      "openai:key",
      [{ kind: "spoken-replies" as const, place: "routable" as const }],
    ],
    ["every use left off", "openai:key", [{ kind: "spoken-replies" as const, place: "not_routable" as const }]],
    ["no use named, which only closes the step", "openai:key", []],
    ["a sign-in's uses", "openai-codex:me", [{ kind: "chat" as const, place: "routable" as const }]],
  ])("refuses an agent on %s, and writes nothing", async (_what, profileId, places) => {
    const [ok, , error] = await call("providers.confirmPlaces", { profileId, places }, agentTool);
    expect(ok).toBe(false);
    expect(error?.message).toMatch(/operator/);
    expect(place.confirmAccountPlaces).not.toHaveBeenCalled();
  });

  it("refuses a request with no connection", async () => {
    const [ok] = await call("providers.confirmPlaces", { profileId: "openai:key", places: [] }, null);
    expect(ok).toBe(false);
    expect(place.confirmAccountPlaces).not.toHaveBeenCalled();
  });
});
