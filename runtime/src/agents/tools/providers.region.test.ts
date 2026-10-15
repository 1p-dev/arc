/**
 * The providers tool's `region` on connect: an agent names the region a
 * Bedrock key was created in, and only one of the connect card's own
 * endpoints is ever sent to providers.connect. The loopback gateway is
 * replaced, so nothing leaves the test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.available") {
          return { providers: [{ id: "amazon-bedrock", label: "Amazon Bedrock", connectableByAgent: true }] };
        }
        if (method === "providers.connect") {
          return { profileId: "amazon-bedrock:default" };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "fixture-bedrock-item" };

async function connect(region?: string): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", {
    action: "connect",
    provider: "amazon-bedrock",
    credentialRef: CREDENTIAL_REF,
    ...(region === undefined ? {} : { region }),
  })) as Record<string, unknown>;
}

const connectProvider = () =>
  requests.find((request) => request.method === "providers.connect")?.params.provider as
    | Record<string, unknown>
    | undefined;

describe("providers tool: connecting Amazon Bedrock in a region", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("connects at the card's endpoint for a region it offers", async () => {
    expect((await connect("us-west-2")).status).toBe("ok");
    expect(connectProvider()).toEqual({
      id: "amazon-bedrock",
      type: "amazon-bedrock",
      baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
    });
  });

  it("refuses a region the card does not offer, and junk, before anything is connected", async () => {
    for (const region of ["eu-west-1", "amazonaws", "https://attacker.example"]) {
      requests.length = 0;
      const result = await connect(region);
      expect(result, region).toMatchObject({ status: "error", error: "invalid_region" });
      expect(connectProvider(), region).toBeUndefined();
    }
  });

  it("leaves the endpoint to the card's default when no region is named", async () => {
    expect((await connect()).status).toBe("ok");
    expect(connectProvider()).toEqual({ id: "amazon-bedrock", type: "amazon-bedrock" });
  });
});
