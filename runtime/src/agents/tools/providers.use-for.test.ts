/**
 * The providers tool's use_for (Frank, 2026-11-16): the agent finishes an account's setup in the chat. A use that
 * cannot bill is switched on at once; one that can bill raises the account-place card, with its terms, and nothing is
 * written before Allow; Not now changes nothing. The card is raised whether or not agents may ask for models outside
 * routing. The loopback gateway is replaced, so nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { kind: string; place: string; routable: boolean; phrase: string; canBill: boolean; proposed?: string };
const ROWS: Record<string, { stepOpen: boolean; rows: Row[] }> = {
  "typesafe:default": {
    stepOpen: true,
    rows: [
      {
        kind: "judgement",
        place: "not_routable",
        routable: false,
        phrase: "pay_per_use",
        canBill: true,
        proposed: "routable",
      },
    ],
  },
  "openai:default": {
    stepOpen: true,
    rows: [
      {
        kind: "transcription",
        place: "not_routable",
        routable: false,
        phrase: "pay_per_use",
        canBill: true,
        proposed: "routable",
      },
      {
        kind: "image-generation",
        place: "not_routable",
        routable: false,
        phrase: "pay_per_use",
        canBill: true,
        proposed: "routable",
      },
    ],
  },
  "anthropic:max": {
    stepOpen: false,
    rows: [
      { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
      { kind: "pdf-reading", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
    ],
  },
};

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.usedFor") {
          const answer = ROWS[String(params.profileId)];
          if (!answer) {
            throw new Error(`unknown provider account: ${String(params.profileId)}`);
          }
          return { ok: true, profileId: params.profileId, ...answer };
        }
        if (method === "onboard.status") {
          return { providers: [{ id: "typesafe:default", provider: "typesafe", source: "profile" }] };
        }
        return { ok: true };
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } =
  await import("../routing/store.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const CHAT = "agent:main:main";
const applied: unknown[] = [];

function tool() {
  return createProvidersTool({
    agentId: "main",
    sessionKey: CHAT,
    operatorDeviceTurn: {
      sessionKey: CHAT,
      agentId: "main",
      runId: "run-1",
      origin: { origin: "operator", passedOn: false },
    },
  });
}
async function useFor(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await tool().execute("call", { action: "use_for", ...params })) as Record<string, unknown>;
}
const writes = () => requests.filter((request) => request.method === "providers.setAccountPlace");

beforeEach(() => {
  requests.length = 0;
  applied.length = 0;
  setRoutingDbPathForTests(":memory:");
  // Off, the default: the card is the operator's own yes, not an agent's ask for a model outside routing.
  setAgentsMayAskOutsideRouting(false);
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: "Nova", sandboxed: false }),
    apply: async (record) => {
      applied.push(record.change);
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});
afterEach(() => {
  resetPermissionRequestsForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

describe("providers tool: use_for", () => {
  it("switches a use that cannot bill on at once, as its Used for switch does, and asks nothing", async () => {
    const result = await useFor({ profileId: "anthropic:max", kinds: ["pdf-reading"] });
    expect(result).toMatchObject({ status: "ok", switchedOn: ["pdf-reading"] });
    expect(writes()).toEqual([
      {
        method: "providers.setAccountPlace",
        params: { profileId: "anthropic:max", kind: "pdf-reading", place: "routable" },
      },
    ]);
    expect(listPermissionRequests()).toEqual([]);
  });

  it("raises the card for a paying account and places nothing before Allow, with the agents' switch off", async () => {
    const result = await useFor({ provider: "typesafe", kinds: ["judgement"] });
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      kinds: ["judgement"],
      billing: "Pay per use",
    });
    expect(writes()).toEqual([]);
    const [request] = listPermissionRequests();
    expect(request?.change).toMatchObject({
      kind: "account-place",
      routingKind: "judgement",
      routingKinds: ["judgement"],
      profileId: "typesafe:default",
      provider: "typesafe",
      phrase: "pay_per_use",
      sends: "It receives the text being judged and the questions asked about it.",
      // TypeSafe's catalogue file has both pages.
      terms: "https://typesafe.ai/legal/mca",
      dataUse: "https://typesafe.ai/legal/privacy-policy",
    });
    expect(request?.change).toMatchObject({
      label: expect.stringMatching(/typesafe/i),
      costs: [expect.stringContaining("Jev 1.13")],
    });
    expect(request?.question).toContain("decisions, which bills per use");
    expect(applied).toEqual([]);
  });

  it("left without kinds, asks for what the last step proposes, and names what stays off", async () => {
    const result = await useFor({ profileId: "openai:default", kinds: ["transcription"] });
    expect(result.status).toBe("ok");
    expect(listPermissionRequests()[0]?.change).toMatchObject({
      routingKinds: ["transcription"],
      stayOff: ["image-generation"],
    });
    resetPermissionRequestsForTests();
    configurePermissionRequests({
      describeAgent: async (id) => ({ id, name: "Nova", sandboxed: false }),
      apply: async () => undefined,
      appendPassive: async () => undefined,
      deliverTurn: async () => undefined,
    });
    await useFor({ profileId: "openai:default" });
    expect(listPermissionRequests()[0]?.change).toMatchObject({ routingKinds: ["transcription", "image-generation"] });
  });

  it("applies the card only on Allow: Not now changes nothing", async () => {
    await useFor({ profileId: "typesafe:default", kinds: ["judgement"] });
    const [request] = listPermissionRequests();
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "deny", resolvedBy: "operator" });
    expect(applied).toEqual([]);
    expect(writes()).toEqual([]);

    await useFor({ profileId: "openai:default", kinds: ["transcription"] });
    const pending = listPermissionRequests({ status: "pending" })[0];
    await resolvePermissionRequest({ id: pending?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(applied).toEqual([
      expect.objectContaining({ kind: "account-place", profileId: "openai:default", routingKinds: ["transcription"] }),
    ]);
  });

  it("refuses a kind the account does not serve, and an account it does not know, writing nothing", async () => {
    expect(await useFor({ profileId: "typesafe:default", kinds: ["chat"] })).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(await useFor({ profileId: "nobody:here", kinds: ["chat"] })).toMatchObject({
      status: "error",
      error: "not_found",
    });
    expect(writes()).toEqual([]);
    expect(listPermissionRequests()).toEqual([]);
  });

  it("is what set_place up does for one kind", async () => {
    const result = (await tool().execute("call", {
      action: "set_place",
      profileId: "openai:default",
      place: "routable",
      kind: "transcription",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "ok", asked: true, kinds: ["transcription"] });
    expect(listPermissionRequests()[0]?.change).toMatchObject({
      kind: "account-place",
      routingKinds: ["transcription"],
    });
  });
});
