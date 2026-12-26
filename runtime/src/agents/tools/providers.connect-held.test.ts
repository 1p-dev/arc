/**
 * An account an agent connects with the providers tool leaves nothing that
 * bills used automatically (the routing experience, lane 8a): every connect the
 * tool makes, a known provider's, a custom endpoint's and a decisions
 * endpoint's, asks the runtime to hold the uses that can bill, makes no call
 * that could switch one on, and answers with the account's Used for rows and a
 * link to the last step of adding it. The runtime holds an agent's connect
 * whatever it asks (gateway/server-methods/providers.connect-hold.test.ts); this
 * pins the tool's half. The loopback gateway is replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

/** The rows the runtime answers for a key added beside a plan that covers chat: held where it can bill. */
const HELD_ROWS = [
  {
    kind: "chat",
    place: "not_routable",
    routable: false,
    phrase: "pay_per_use",
    canBill: true,
    proposed: "not_routable",
    reason: "placed_not_routable",
  },
  {
    kind: "image-generation",
    place: "not_routable",
    routable: false,
    phrase: "pay_per_use",
    canBill: true,
    proposed: "routable",
    held: true,
    reason: "placed_not_routable",
  },
];

const askForAccess = vi.hoisted(() => vi.fn());
/** Whether the runtime left chat off on the connect, because it ends the operator's free trial. */
const trial = vi.hoisted(() => ({ held: false }));
/** What the operator had switched off, and stayed off on the connect. */
const stayedOff = vi.hoisted(() => ({ provider: false, account: false }));
const askTurnOn = vi.hoisted(() => vi.fn());
vi.mock("./provider-turn-on-card.js", () => ({ askOperatorToTurnOnAfterConnect: askTurnOn }));
vi.mock("./permission-request-tool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./permission-request-tool.js")>()),
  askForAccess,
}));
vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.available") {
          return {
            providers: [
              { id: "openai", label: "OpenAI", connectableByAgent: true },
              { id: "cloud-ollama", label: "Ollama Cloud", connectableByAgent: true },
            ],
          };
        }
        if (method === "providers.list") {
          return { providers: [] };
        }
        if (method === "providers.connect") {
          const provider = params.provider as { id: string };
          return {
            ok: true,
            profileId: `${provider.id}:default`,
            provider: provider.id,
            ...(trial.held ? { chatHeldForTrial: true } : {}),
            ...(stayedOff.provider ? { providerStayedOff: true } : {}),
            ...(stayedOff.account ? { accountStayedOff: true } : {}),
          };
        }
        if (method === "providers.usedFor") {
          const planQuestion = { on: "in_your_plan", off: "pay_per_use", onKinds: ["image-generation"], offKinds: [] };
          const asks = String(params.profileId).startsWith("cloud-ollama:");
          return {
            ok: true,
            profileId: params.profileId,
            stepOpen: true,
            rows: HELD_ROWS,
            ...(asks ? { planQuestion } : {}),
            ...(trial.held ? { chatEndsTrial: true } : {}),
          };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "fixture-openai-item" };

async function connect(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool({ agentId: "main" }).execute("call", {
    action: "connect",
    credentialRef: CREDENTIAL_REF,
    ...params,
  })) as Record<string, unknown>;
}

/** Calls that could move a use up: none may follow an agent's connect. */
const MOVES_UP = new Set([
  "providers.setAccountPlace",
  "providers.confirmPlaces",
  "providers.redeemPlaceGrant",
  "routing.model.setSwitch",
]);

describe("providers tool: a connect by an agent leaves nothing that bills automatic", () => {
  beforeEach(() => {
    requests.length = 0;
    trial.held = false;
    stayedOff.provider = false;
    stayedOff.account = false;
    askTurnOn
      .mockReset()
      .mockResolvedValue({ ok: true, approvalId: "card-1", note: "I asked the operator on a card." });
    askForAccess.mockReset().mockResolvedValue({ ok: true, message: "Asked.", requestId: "r1", question: "?" });
  });

  it.each([
    ["by its id", { provider: "cloud-ollama" }],
    ["by a name and an address", { name: "Cloud Ollama", baseUrl: "https://ollama.example.test" }],
  ])("asks at once whether an Ollama Cloud account is on a plan, connected %s", async (_how, params) => {
    const result = await connect(params);
    expect(askForAccess).toHaveBeenCalledTimes(1);
    expect(askForAccess.mock.calls[0]?.[0]).toMatchObject({
      change: {
        kind: "account-place",
        profileId: "cloud-ollama:default",
        label: "Ollama Cloud",
        planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["image-generation"], offKinds: [] },
      },
    });
    expect(result.planCard).toMatchObject({ asked: true });
    expect(String(result.note)).toContain("until the operator says whether this account is on a plan");
    expect(requests.filter((request) => MOVES_UP.has(request.method))).toEqual([]);
  });

  it.each([
    ["a known provider", { provider: "openai" }],
    ["a custom endpoint", { name: "Fixture Endpoint", baseUrl: "https://llm.example.test" }],
  ])("asks at once when chat on %s was left off because it ends the free trial", async (_name, params) => {
    trial.held = true;
    const result = await connect(params);
    expect(askForAccess).toHaveBeenCalledTimes(1);
    expect(askForAccess.mock.calls[0]?.[0]).toMatchObject({
      change: { kind: "account-place", routingKinds: ["chat"], endsTrial: true },
    });
    expect(result.trialCard).toMatchObject({ asked: true });
    expect(String(result.note)).toContain("ends the operator's Player One free trial");
    expect(requests.filter((request) => MOVES_UP.has(request.method))).toEqual([]);
  });

  it.each([
    ["the provider", "a known provider", { provider: "cloud-ollama" }, { provider: true, account: false }],
    ["the account", "a known provider", { provider: "cloud-ollama" }, { provider: false, account: true }],
    [
      "the provider",
      "a custom endpoint",
      { name: "Cloud Ollama", baseUrl: "https://ollama.example.test" },
      { provider: true, account: false },
    ],
  ])("asks only to turn it on while %s stayed off on %s, and leaves the plan question for after", async (...given) => {
    const [, , params, off] = given;
    Object.assign(stayedOff, off);
    // Chat held for the trial too: neither question may stand beside the first.
    trial.held = true;
    const result = await connect(params);
    expect(askTurnOn).toHaveBeenCalledTimes(1);
    expect(askForAccess).not.toHaveBeenCalled();
    expect(result).toMatchObject({ turnOnPending: true, turnOnApprovalId: "card-1" });
    expect(result).not.toHaveProperty("planCard");
    expect(result).not.toHaveProperty("trialCard");
    const note = String(result.note);
    expect(note).toContain("until the operator says whether this account is on a plan");
    expect(note).toContain("Once it is back on, call providers(action=use_for, profileId)");
    expect(requests.filter((request) => MOVES_UP.has(request.method))).toEqual([]);
  });

  it("raises no turn-on card where nothing stayed off", async () => {
    await connect({ provider: "openai" });
    expect(askTurnOn).not.toHaveBeenCalled();
    expect(askForAccess).not.toHaveBeenCalled();
  });

  for (const [name, params] of [
    ["a known provider", { provider: "openai" }],
    ["a custom endpoint", { name: "Fixture Endpoint", baseUrl: "https://llm.example.test" }],
    [
      "a decisions endpoint",
      { name: "Fixture Decisions", baseUrl: "https://decide.example.test", apiType: "decisions", models: ["d-1"] },
    ],
  ] as const) {
    it(`holds the uses that can bill on ${name}, switches none on, and links the last step`, async () => {
      const result = await connect(params);
      expect(result.status).toBe("ok");
      const connects = requests.filter((request) => request.method === "providers.connect");
      expect(connects).toHaveLength(1);
      expect(connects[0]?.params.holdBillingUses).toBe(true);
      expect(requests.filter((request) => MOVES_UP.has(request.method))).toEqual([]);

      const rows = result.usedFor as Array<Record<string, unknown>>;
      expect(rows.some((row) => row.canBill === true && row.routable === true)).toBe(false);
      expect(rows.map((row) => [row.label, row.billing])).toEqual([
        ["Chat", "Pay per use"],
        ["Making images", "Pay per use"],
      ]);
      expect(result.stepOpen).toBe(true);
      const note = String(result.note);
      expect(note).toContain("Held off until the operator confirms them");
      expect(note).toContain("Making images (Pay per use)");
      expect(note).toContain("/admin/accounts");
    });
  }
});
