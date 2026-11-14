/**
 * The providers tool's set_place (routable model lists plan, phase 1; the
 * routing experience, lane 8a; canon/agent-model-choice.ts): an agent may move
 * an account down for any kind. Moving one up is an agent's choice outside
 * routing: refused while the operator has not let agents ask, without a word
 * to the gateway; while they do, asked on the account-place card, or written
 * at once when the operator's own message names the provider. Chat is the one
 * kind a grant the notice's chat holds can move up. The loopback gateway is
 * replaced, so nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";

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

const placed = vi.hoisted(() => [] as Array<{ profileId: string; kind?: string; place?: string }>);

vi.mock("../auth-profiles/account-place.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/account-place.js")>()),
  placeAccountForKind: async (params: { profileId: string; kind?: string; place?: string }) => {
    placed.push(params);
    return { found: true, clearedAllowed: [] };
  },
}));

const { createProvidersTool } = await import("./providers.js");
const { holdRunOperatorText } = await import("../run-operator-text.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } =
  await import("../routing/store.js");
const { configurePermissionRequests, listPermissionRequests, resetPermissionRequestsForTests } =
  await import("../../permission-requests/registry.js");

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

  it("is refused for each kind it tries to move up while agents may not ask, and asks the gateway nothing", async () => {
    for (const kind of ROUTING_KINDS) {
      requests.length = 0;
      const result = await setPlace({ profileId: "openai:default", place: "routable", kind });
      expect(result, kind).toMatchObject({ status: "error", error: "outside_routing_off" });
      expect(String(result.message), kind).toContain("/admin/accounts");
      expect(requests, kind).toEqual([]);
    }
  });

  it("is refused moving any kind but chat up even with a grant: no grant covers another kind", async () => {
    for (const kind of ROUTING_KINDS.filter((candidate) => candidate !== "chat")) {
      requests.length = 0;
      const result = await setPlace({
        profileId: "openai:default",
        place: "routable",
        kind,
        grant: "g-123456789012345",
      });
      expect(result, kind).toMatchObject({ status: "error", error: "outside_routing_off" });
      expect(requests, kind).toEqual([]);
    }
  });

  it("moves an account down for each kind, naming the kind, and has no way back to the default", async () => {
    for (const kind of ROUTING_KINDS) {
      requests.length = 0;
      expect((await setPlace({ profileId: "openai:default", place: "not_routable", kind })).status, kind).toBe("ok");
      expect(writes(), kind).toEqual([
        { method: "providers.setAccountPlace", params: { profileId: "openai:default", kind, place: "not_routable" } },
      ]);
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

describe("providers tool: set_place up while the operator lets agents ask", () => {
  const RUN = "run-set-place";
  const CHAT = "agent:main:main";
  let releaseText: () => void = () => {};

  function tool() {
    return createProvidersTool({
      agentId: "main",
      sessionKey: CHAT,
      operatorDeviceTurn: {
        sessionKey: CHAT,
        agentId: "main",
        runId: RUN,
        origin: { origin: "operator", passedOn: false },
      },
    });
  }

  beforeEach(() => {
    requests.length = 0;
    placed.length = 0;
    setRoutingDbPathForTests(":memory:");
    setAgentsMayAskOutsideRouting(true);
    resetPermissionRequestsForTests();
    configurePermissionRequests({
      describeAgent: async (id) => ({ id, name: "Nova", sandboxed: false }),
      apply: async () => undefined,
      appendPassive: async () => undefined,
      deliverTurn: async () => undefined,
    });
  });
  afterEach(() => {
    releaseText();
    releaseText = () => {};
    resetPermissionRequestsForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("asks on the account-place card, and warns that it may bill per token", async () => {
    const result = (await tool().execute("call", {
      action: "set_place",
      profileId: "openai:default",
      place: "routable",
      kind: "transcription",
      reason: "The recordings need transcribing",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "ok", asked: true, pending: true, kind: "transcription" });
    expect(String(result.warning)).toContain("may bill per token");
    const [request] = listPermissionRequests();
    expect(request?.change).toMatchObject({
      kind: "account-place",
      routingKind: "transcription",
      profileId: "openai:default",
    });
    expect(placed).toEqual([]);
  });

  it("writes the place at once when the operator's own message names the provider", async () => {
    releaseText = holdRunOperatorText(RUN, "Use OpenAI for transcription from now on.");
    const result = (await tool().execute("call", {
      action: "set_place",
      profileId: "openai:default",
      place: "routable",
      kind: "transcription",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "ok", place: "routable" });
    expect(String(result.warning)).toContain("You chose it because the operator's message in this turn names it.");
    expect(placed).toEqual([{ profileId: "openai:default", kind: "transcription", place: "routable" }]);
    expect(listPermissionRequests()).toEqual([]);
  });
});
