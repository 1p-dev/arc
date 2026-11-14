/**
 * The providers tool's set_place (routable model lists plan, phase 1): an agent
 * may move an account down, and may not make a key routable without the grant
 * only the notice's chat holds. The loopback gateway is replaced, so nothing
 * leaves the test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let grantAccepted = true;

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.redeemPlaceGrant" && !grantAccepted) {
          throw new Error("that grant does not cover this account");
        }
        return { ok: true };
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function setPlace(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createProvidersTool().execute("call", { action: "set_place", ...params })) as Record<string, unknown>;
}

describe("providers tool: set_place", () => {
  beforeEach(() => {
    requests.length = 0;
    grantAccepted = true;
  });

  it("moves an account down without a grant, and has no way back to the default (a stored place dropped is routable)", async () => {
    expect((await setPlace({ profileId: "anthropic:work", place: "not_routable" })).status).toBe("ok");
    expect(requests).toEqual([
      { method: "providers.setAccountPlace", params: { profileId: "anthropic:work", place: "not_routable" } },
    ]);
    requests.length = 0;
    expect((await setPlace({ profileId: "anthropic:work", place: "default" })).status).not.toBe("ok");
    expect(requests).toEqual([]);
  });

  it("refuses to make an account routable without a grant, and asks the gateway nothing", async () => {
    const result = await setPlace({ profileId: "anthropic:work", place: "routable" });
    expect(result.status).not.toBe("ok");
    expect(JSON.stringify(result)).toContain("operator");
    expect(requests).toEqual([]);
  });

  it("makes it routable only through the grant, and says so when the grant is refused", async () => {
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

  it("refuses a missing account or a place it does not know", async () => {
    expect((await setPlace({ place: "routable" })).status).not.toBe("ok");
    expect((await setPlace({ profileId: "anthropic:work", place: "sideways" })).status).not.toBe("ok");
    expect(requests).toEqual([]);
  });
});
