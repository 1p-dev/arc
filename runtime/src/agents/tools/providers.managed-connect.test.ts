/**
 * The providers tool never connects Player One Trial by hand (T-1207): its accounts come only from its own service.
 * `connect` refuses it up front, by `provider` and by a custom endpoint whose name or id names it, before the
 * loopback gateway is asked anything. Tool tests mount no bundled extensions, so the manifest's answer is stood in
 * for here, as in gateway/server-methods/providers.managed-accounts.test.ts. The loopback gateway is replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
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
              { id: "player-one-trial", label: "Player One Trial", connectableByAgent: true },
            ],
          };
        }
        if (method === "providers.connect") {
          return { profileId: "openai:default" };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "fixture-item" };
const MANAGED = /managed for you: its accounts come only from its own service/;

async function connect(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", {
    action: "connect",
    credentialRef: CREDENTIAL_REF,
    ...params,
  })) as Record<string, unknown>;
}

const connectCalls = () => requests.filter((request) => request.method === "providers.connect");

describe("providers tool: connect refuses a managed provider", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("refuses Player One Trial by provider id, in any case, before asking the gateway anything", async () => {
    for (const provider of ["player-one-trial", " Player-One-Trial "]) {
      requests.length = 0;
      const result = await connect({ provider });
      expect(result, provider).toMatchObject({ status: "error", error: "managed_provider" });
      expect(JSON.stringify(result), provider).toMatch(MANAGED);
      expect(requests, provider).toEqual([]);
    }
  });

  it("gives that same reason when no credentialRef is passed", async () => {
    for (const params of [
      { provider: "player-one-trial" },
      { name: "Player One Trial", baseUrl: "https://example.test/v1" },
    ]) {
      requests.length = 0;
      const result = await connect({ ...params, credentialRef: undefined });
      expect(result, JSON.stringify(params)).toMatchObject({ status: "error", error: "managed_provider" });
      expect(JSON.stringify(result), JSON.stringify(params)).toMatch(MANAGED);
      expect(requests, JSON.stringify(params)).toEqual([]);
    }
  });

  it("still asks for a credentialRef on a provider that is connected by hand", async () => {
    const result = await connect({ provider: "openai", credentialRef: undefined });
    expect(result).toMatchObject({ status: "error", error: "invalid_credential_ref" });
    expect(requests).toEqual([]);
  });

  it("refuses a custom endpoint whose name or id names it", async () => {
    for (const params of [
      { name: "Player One Trial", baseUrl: "https://providers.1p.dev/v1" },
      { name: "player-one-trial", baseUrl: "https://example.test/v1" },
      { id: "player-one-trial", baseUrl: "https://example.test/v1" },
    ]) {
      requests.length = 0;
      const result = await connect(params);
      expect(result, JSON.stringify(params)).toMatchObject({ status: "error", error: "managed_provider" });
      expect(requests, JSON.stringify(params)).toEqual([]);
    }
  });

  it("leaves another known provider and another custom endpoint to connect", async () => {
    const known = await connect({ provider: "openai" });
    expect(known.error).not.toBe("managed_provider");
    expect(known.status).toBe("ok");
    expect(connectCalls()).toHaveLength(1);

    requests.length = 0;
    const custom = await connect({ name: "My Endpoint", baseUrl: "https://example.test/v1" });
    expect(custom.error).not.toBe("managed_provider");
    expect(JSON.stringify(custom)).not.toMatch(MANAGED);
    expect(connectCalls()).toHaveLength(1);
  });
});
