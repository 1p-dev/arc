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
        meta: { decisionModels: ["decider-1", "decider-2"], judgementApi: "openai-decisions" },
      },
      credentialRef: CREDENTIAL_REF,
      // Its uses that can bill stay off until the operator confirms the last step of adding it.
      holdBillingUses: true,
    });
  });

  it("connects on the wire and at the rank it is given, keeping a base on another wire as given", async () => {
    const result = await run({
      action: "connect",
      name: "Acme Envelope",
      baseUrl: "https://decide.acme.example/api",
      models: ["decider-1"],
      judgementApi: "typesafe-decisions",
      rank: 2,
    });
    expect(result.status).toBe("ok");
    expect(connected()).toMatchObject({
      provider: {
        id: "acme-envelope",
        type: "openai_decisions",
        // Not given a /v1: that is OpenAI's Decisions API's, and this wire's path hangs off the base as it is.
        baseUrl: "https://decide.acme.example/api",
        meta: { decisionModels: ["decider-1"], judgementApi: "typesafe-decisions", judgementFallbackRank: 2 },
      },
    });
  });

  it.each([
    ["no models", {}],
    ["models that are not ids", { models: ["two words"] }],
    ["a built-in provider's id", { name: "OpenAI", models: ["decider-1"] }],
    ["an address that is not a URL", { baseUrl: "not a url", models: ["decider-1"] }],
    [
      "an address that is not http",
      { baseUrl: "localhost:8080", models: ["decider-1"], judgementApi: "typesafe-decisions" },
    ],
    ["a file address", { baseUrl: "file:///etc/passwd", models: ["decider-1"], judgementApi: "google-decisions" }],
    ["a wire the judge does not speak", { models: ["decider-1"], judgementApi: "acme-wire" }],
    ["a rank that is not a whole number from 1", { models: ["decider-1"], rank: 0 }],
    ["a rank that is a fraction", { models: ["decider-1"], rank: 1.5 }],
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
