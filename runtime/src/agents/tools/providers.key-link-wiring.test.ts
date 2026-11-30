/**
 * The providers tool wires its own session into the stored-key confirm (T-ed83194ae649): a sandboxed session is
 * refused, an agent's own chat gets the confirm step, and the confirmed connect names that chat as `requestedFrom`.
 * The loopback gateway and the Vault use check are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
const FACTS = {
  reason: "other-provider",
  itemId: "item-1",
  itemTitle: "1p-provider credential",
  itemVersion: 2,
  originalProvider: "1p-provider",
  provider: "player-one-provider",
  host: "https://providers.1p.dev",
  endpoint: "https://providers.1p.dev",
};

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.available") {
          return { providers: [{ id: "player-one-provider", label: "Player One Provider", connectableByAgent: true }] };
        }
        if (method === "providers.connect") {
          if (!params.confirmedLink) {
            throw Object.assign(new Error("held for a confirm"), { details: { keyLinkConfirm: FACTS } });
          }
          return { ok: true, profileId: "player-one-provider:default", provider: "player-one-provider" };
        }
        return {};
      },
    }),
}));
vi.mock("../../vault/agent-item-use.js", () => ({ agentInSessionHoldsUse: async () => true }));
vi.mock("../confirm/record.js", () => ({ recordConfirmedCall: async () => {} }));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { createProvidersTool } = await import("./providers.js");

const CALL = {
  action: "connect",
  provider: "player-one-provider",
  credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
};

describe("providers connect: the tool's session in the stored-key confirm", () => {
  beforeEach(() => {
    requests.length = 0;
    clearConfirmTokensForTest();
  });

  it("refuses a sandboxed session", async () => {
    const tool = createProvidersTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "run-1",
      sandboxed: true,
    });
    const answer = (await tool.execute("call", CALL)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
    expect(requests.filter((r) => r.method === "providers.connect").every((r) => !r.params.confirmedLink)).toBe(true);
  });

  it("asks an agent's own chat to confirm, then connects naming that chat", async () => {
    const tool = createProvidersTool({ agentId: "main", sessionKey: "agent:main:main", runId: "run-1" });
    const first = (await tool.execute("call", CALL)) as { error?: string; message?: string };
    expect(first.error).toBe("confirm_required");
    const issued = /confirm: "([^"]+)"/.exec(first.message ?? "")?.[1] ?? "";
    const done = (await tool.execute("call", { ...CALL, confirm: issued, reason: "same service" })) as Record<
      string,
      unknown
    >;
    expect(done).toMatchObject({ status: "ok", profile: "player-one-provider:default" });
    const confirmed = requests.filter((r) => r.method === "providers.connect").at(-1);
    expect(confirmed?.params).toMatchObject({
      requestedBy: "main",
      requestedFrom: "agent:main:main",
      confirmedLink: { itemId: "item-1", host: "https://providers.1p.dev" },
    });
  });
});
