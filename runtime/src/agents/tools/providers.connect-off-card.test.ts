/**
 * The providers tool's `action=connect` across known, custom, and decisions endpoints:
 * saves the credential, keeps whatever was switched off staying off, raises the
 * non-blocking operator approval card, and reports uses without claiming the
 * connection is live while it is off.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
const connectReply = vi.hoisted(() => ({
  providerStayedOff: false,
  accountStayedOff: false,
}));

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
          return {
            ok: true,
            profileId: `${provider.id}:default`,
            provider: provider.id,
            ...(connectReply.providerStayedOff ? { providerStayedOff: true } : {}),
            ...(connectReply.accountStayedOff ? { accountStayedOff: true } : {}),
          };
        }
        if (method === "providers.usedFor") {
          return {
            ok: true,
            profileId: params.profileId,
            stepOpen: false,
            rows: [
              {
                kind: "chat",
                place: "routable",
                routable: true,
                phrase: "pay_per_use",
                canBill: true,
              },
            ],
          };
        }
        return {};
      },
    }),
}));

const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { createProvidersTool } = await import("./providers.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "fixture-item" };

function cardHarness(providerId: string) {
  const lines: string[] = [];
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [`${providerId}:default`]: {
        type: "api_key",
        provider: providerId,
        key: "fixture-key", // secret-scan-ok: synthetic fixture
      },
    },
  };
  const turnOnCard = {
    readStore: () => store,
    providerRows: () => [{ id: providerId, type: providerId, enabled: false, discovery: false }],
    readDiscoveredModels: () => [],
    enableProvider: vi.fn(() => true),
    enableAccount: vi.fn(async () => true),
    afterEnabled: vi.fn(),
    card: {
      askOperator: (ask: { line: string }) => {
        lines.push(ask.line);
        return new Promise<boolean | null>(() => {});
      },
      deliverNote: async () => undefined,
      recordNote: async () => undefined,
      askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
      waiting: {
        keep: async () => undefined,
        markAnswered: async () => undefined,
        forget: async () => undefined,
      },
    },
  };
  return { lines, turnOnCard };
}

describe("providers tool connect raises a non-blocking turn-on card when off", () => {
  beforeEach(() => {
    requests.length = 0;
    connectReply.providerStayedOff = false;
    connectReply.accountStayedOff = false;
    clearTakeOnCardsForTest();
  });

  it.each([
    ["known provider", "openai", { provider: "openai" }],
    ["custom endpoint", "acme-llm", { name: "Acme LLM", baseUrl: "https://llm.acme.test" }],
    [
      "decisions endpoint",
      "acme-decide",
      {
        name: "Acme Decide",
        baseUrl: "https://decide.acme.test",
        apiType: "decisions",
        models: ["d-1"],
      },
    ],
  ] as const)(
    "saves the key on %s, raises a non-blocking turn-on card when the provider stays off, and phrases uses for when it is back on",
    async (_label, id, params) => {
      connectReply.providerStayedOff = true;
      const { lines, turnOnCard } = cardHarness(id);
      const tool = createProvidersTool({
        agentId: "main",
        sessionKey: "agent:main:main",
        runId: "run-1",
        turnOnCard,
      });

      const result = (await tool.execute("call", {
        action: "connect",
        credentialRef: CREDENTIAL_REF,
        ...params,
      })) as Record<string, unknown>;

      const connectCall = requests.find((req) => req.method === "providers.connect");
      expect((connectCall?.params.provider as Record<string, unknown>)?.enabled).toBeUndefined();
      expect(result).toMatchObject({
        status: "ok",
        providerStayedOff: true,
        turnOnPending: true,
        turnOnApprovalId: expect.any(String),
      });
      const note = String(result.note);
      expect(note).toContain("stayed off");
      expect(note).toContain("I asked the operator on a card");
      expect(note).toContain("Once it is back on, it will be used automatically for: Chat (Pay per use).");
      expect(note).not.toContain("Used automatically now:");
      expect(note).not.toContain("appears right away");
      expect(note).not.toContain("appear in the pickers right away");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("back on?");
      expect(lines[0]).toContain("add to your bill:");
    },
  );

  it("raises a turn-on card when an existing account stayed off on reconnect", async () => {
    connectReply.accountStayedOff = true;
    const { lines, turnOnCard } = cardHarness("openai");
    const tool = createProvidersTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "run-1",
      turnOnCard,
    });

    const result = (await tool.execute("call", {
      action: "connect",
      provider: "openai",
      credentialRef: CREDENTIAL_REF,
    })) as Record<string, unknown>;

    expect(result).toMatchObject({
      status: "ok",
      accountStayedOff: true,
      turnOnPending: true,
      turnOnApprovalId: expect.any(String),
    });
    expect(String(result.note)).not.toContain("Used automatically now:");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Turn account");
  });

  it("raises no turn-on card when neither provider nor account stayed off", async () => {
    const { lines, turnOnCard } = cardHarness("acme-llm");
    const tool = createProvidersTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "run-1",
      turnOnCard,
    });

    const result = (await tool.execute("call", {
      action: "connect",
      name: "Acme LLM",
      baseUrl: "https://llm.acme.test",
      credentialRef: CREDENTIAL_REF,
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(result).not.toHaveProperty("turnOnPending");
    expect(String(result.note)).toContain("Used automatically now:");
    expect(lines).toEqual([]);
  });
});
