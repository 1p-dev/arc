/**
 * The providers tool's set_place (routable model lists plan, phase 1; the
 * routing experience, lane 8a): an agent may move an account down for any
 * kind. Moving one up is use_for for that kind (providers.use-for.test.ts):
 * the operator's yes on a card when it can bill. Chat is the one kind a grant
 * the notice's chat holds can move up. The loopback gateway is replaced, so
 * nothing leaves the test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_USE_KINDS } from "../../canon/routing-kinds.js";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let grantAccepted = true;
let clearedAllowed: string[] = [];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.redeemPlaceGrant" && !grantAccepted) {
          throw new Error("that grant does not cover this account");
        }
        if (method === "providers.setAccountPlace") {
          return { ok: true, profileId: params.profileId, kind: params.kind, place: params.place, clearedAllowed };
        }
        if (method === "providers.usedFor") {
          return {
            ok: true,
            profileId: params.profileId,
            stepOpen: false,
            rows: [{ kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true }],
          };
        }
        return { ok: true };
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function setPlace(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", { action: "set_place", ...params })) as Record<string, unknown>;
}

const writes = () => requests.filter((request) => request.method !== "providers.usedFor");

describe("providers tool: set_place", () => {
  beforeEach(() => {
    requests.length = 0;
    grantAccepted = true;
    clearedAllowed = [];
  });

  it("moves an account down for each kind, naming the kind, and has no way back to the default", async () => {
    for (const kind of ACCOUNT_USE_KINDS) {
      requests.length = 0;
      expect((await setPlace({ profileId: "openai:default", place: "not_routable", kind })).status, kind).toBe("ok");
      expect(writes(), kind).toEqual([
        { method: "providers.setAccountPlace", params: { profileId: "openai:default", kind, place: "not_routable" } },
      ]);
    }
    // A call's own lists are the account's Live calls use, never a use to place (canon `accountUseOf`).
    for (const kind of ["call-listening", "realtime"]) {
      requests.length = 0;
      expect((await setPlace({ profileId: "openai:default", place: "not_routable", kind })).status, kind).not.toBe(
        "ok",
      );
      expect(writes(), kind).toEqual([]);
    }
    requests.length = 0;
    expect((await setPlace({ profileId: "anthropic:work", place: "not_routable" })).kind).toBe("chat");
    expect(writes()).toEqual([
      {
        method: "providers.setAccountPlace",
        params: { profileId: "anthropic:work", kind: "chat", place: "not_routable" },
      },
    ]);
    requests.length = 0;
    expect((await setPlace({ profileId: "anthropic:work", place: "default" })).status).not.toBe("ok");
    expect(requests).toEqual([]);
  });

  it("names the models allowed one by one that moving the last account down switched off", async () => {
    clearedAllowed = ["openai/gpt-image-2"];
    const result = await setPlace({ profileId: "openai:default", place: "not_routable", kind: "image-generation" });
    expect(result).toMatchObject({ status: "ok", clearedAllowed: ["openai/gpt-image-2"] });
    expect(String(result.note)).toContain("openai/gpt-image-2");
    expect(String(result.note)).toContain("Making images");
  });

  it("makes chat routable only through the grant, and says so when the grant is refused", async () => {
    expect(
      (await setPlace({ profileId: "anthropic:work", place: "routable", grant: "g-123456789012345" })).status,
    ).toBe("ok");
    expect(requests).toEqual([
      { method: "providers.redeemPlaceGrant", params: { profileId: "anthropic:work", grant: "g-123456789012345" } },
    ]);
    grantAccepted = false;
    const refused = await setPlace({ profileId: "openai:key", place: "routable", grant: "invented-by-an-agent" });
    expect(refused.status).not.toBe("ok");
    expect(requests.some((request) => request.method === "providers.setAccountPlace")).toBe(false);
  });

  it("refuses a missing account, a place or a kind it does not know", async () => {
    expect((await setPlace({ place: "routable" })).status).not.toBe("ok");
    expect((await setPlace({ profileId: "anthropic:work", place: "sideways" })).status).not.toBe("ok");
    expect((await setPlace({ profileId: "anthropic:work", place: "not_routable", kind: "dreams" })).status).not.toBe(
      "ok",
    );
    expect(requests).toEqual([]);
  });
});
