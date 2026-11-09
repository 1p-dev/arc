/**
 * The providers tool connecting a decisions endpoint (judge/decisions-endpoints.ts):
 * a server that speaks OpenAI's Decisions API for a vendor with no provider here.
 * The loopback gateway is replaced, so nothing leaves the test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let listed: Array<Record<string, unknown>> = [];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.list") {
          return { providers: listed };
        }
        if (method === "providers.connect") {
          return { profileId: "acme-decide:default" };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "fixture-decisions-item" };

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", {
    credentialRef: CREDENTIAL_REF,
    apiType: "decisions",
    ...params,
  })) as Record<string, unknown>;
}

const connected = () => requests.find((request) => request.method === "providers.connect")?.params;

describe("providers tool: a decisions endpoint", () => {
  beforeEach(() => {
    requests.length = 0;
    listed = [];
  });

  it("connects with its models in meta, no chat api and no discovery", async () => {
    const result = await run({
      action: "connect",
      name: "Acme Decide",
      baseUrl: "https://decide.acme.example",
      models: ["decider-1", "decider-2"],
    });
    expect(result.status).toBe("ok");
    expect(connected()).toEqual({
      provider: {
        id: "acme-decide",
        type: "openai_decisions",
        baseUrl: "https://decide.acme.example/v1",
        enabled: true,
        discovery: false,
        meta: { decisionModels: ["decider-1", "decider-2"] },
      },
      credentialRef: CREDENTIAL_REF,
    });
  });

  it.each([
    ["no models", {}],
    ["models that are not ids", { models: ["two words"] }],
    ["a built-in provider's id", { name: "OpenAI", models: ["decider-1"] }],
    ["an address that is not a URL", { baseUrl: "not a url", models: ["decider-1"] }],
  ])("refuses %s before anything is connected", async (_label, over) => {
    const result = await run({
      action: "connect",
      name: "Acme Decide",
      baseUrl: "https://decide.acme.example",
      ...over,
    });
    expect(result.status).toBe("error");
    expect(connected()).toBeUndefined();
  });

  it("refuses to take over a connection of another kind with the same id", async () => {
    listed = [{ id: "acme-decide", type: "openai_compat" }];
    const result = await run({
      action: "connect",
      name: "Acme Decide",
      baseUrl: "https://decide.acme.example",
      models: ["decider-1"],
    });
    expect(result.status).toBe("error");
    expect(connected()).toBeUndefined();
  });

  it("has nothing to discover: it says to name the models instead", async () => {
    const result = await run({ action: "discover", baseUrl: "https://decide.acme.example" });
    expect(result.status).toBe("error");
    expect(requests.some((request) => request.method === "providers.discover")).toBe(false);
  });
});
