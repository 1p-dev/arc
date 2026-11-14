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

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.available") {
          return { providers: [{ id: "openai", label: "OpenAI", connectableByAgent: true }] };
        }
        if (method === "providers.list") {
          return { providers: [] };
        }
        if (method === "providers.connect") {
          const provider = params.provider as { id: string };
          return { ok: true, profileId: `${provider.id}:default`, provider: provider.id };
        }
        if (method === "providers.usedFor") {
          return { ok: true, profileId: params.profileId, stepOpen: true, rows: HELD_ROWS };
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
      expect(note).toContain("/admin/providers");
    });
  }
});
