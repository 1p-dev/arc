/**
 * The routing tool's Simulate names the deciding level (the routing experience,
 * lane 8a): each model of the chain carries how it bills and the level that
 * decided its place, and a row the router passed over for the rule names the
 * level that kept it out. Both are the runtime's answers (`routing.test` and
 * `models.list`), joined by the row's key; a row passed over for a reason of its
 * own (not connected) is left as the router said it. The loopback gateway is
 * faked.
 */
import { describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) => {
        if (method === "routing.test") {
          return {
            route: { primary: { provider: "fx-route", model: "alpha" }, fallbacks: ["fx-route/beta[high]"] },
            effort: [],
            passedOver: [
              { ref: "fx-route/gamma", reason: "account_not_routable", why: "kept out" },
              { ref: "fx-route/delta", reason: "model_not_routable", why: "blocked" },
              { ref: "fx-route/omega", reason: "operator_ignored", why: "ignored" },
              { ref: "fx-elsewhere/eta", reason: "provider_not_connected", why: "not connected" },
              { ref: "fx-route/theta", reason: "provider_not_connected", why: "not connected" },
            ],
          };
        }
        if (method === "models.list") {
          return {
            models: [
              { provider: "fx-route", id: "alpha", billing: "in_your_plan", decidedBy: "nothing" },
              { provider: "fx-route", id: "beta", billing: "pay_per_use", decidedBy: "allowed" },
              { provider: "fx-route", id: "gamma", billing: "pay_per_use", decidedBy: "account" },
              { provider: "fx-route", id: "delta", billing: "pay_per_use", decidedBy: "blocked" },
              { provider: "fx-route", id: "omega", billing: "pay_per_use", decidedBy: "off" },
              { provider: "fx-elsewhere", id: "eta", billing: "pay_per_use", decidedBy: "nothing" },
              { provider: "fx-route", id: "theta", billing: "pay_per_use", decidedBy: "account" },
            ],
          };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

useFixtureCatalogue();

const { createRoutingTool } = await import("./routing.js");

async function simulate(): Promise<Record<string, unknown>> {
  return (await (
    createRoutingTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  )("call", { action: "simulate", surface: "ui" })) as Record<string, unknown>;
}

describe("routing simulate: the deciding level", () => {
  it("gives each model of the chain its phrase and the level that decided its place", async () => {
    const result = await simulate();
    expect(result.rows).toEqual([
      {
        model: "fx-route/alpha",
        decidedBy: "nothing",
        decided: "used automatically: it follows its account",
        billing: "In your plan",
      },
      {
        model: "fx-route/beta[high]",
        decidedBy: "allowed",
        decided: "used automatically: the operator allowed this model",
        billing: "Pay per use",
      },
    ]);
  });

  it("names the level that kept each passed-over row out, from the router's own reason, and leaves a row passed over for its own reason as it was", async () => {
    const passed = (await simulate()).passedOver as Array<Record<string, unknown>>;
    expect(passed.map((row) => [row.ref, row.reason, row.decidedBy, row.billing])).toEqual([
      ["fx-route/gamma", "account_not_routable", "account", "Pay per use"],
      ["fx-route/delta", "model_not_routable", "blocked", "Pay per use"],
      ["fx-route/omega", "operator_ignored", "off", "Pay per use"],
      ["fx-elsewhere/eta", "provider_not_connected", undefined, undefined],
      // Kept out by its account as well, but passed over for not being connected: the router's reason is the one said.
      ["fx-route/theta", "provider_not_connected", undefined, undefined],
    ]);
    expect(passed[3]).toEqual({ ref: "fx-elsewhere/eta", reason: "provider_not_connected", why: "not connected" });
  });
});
