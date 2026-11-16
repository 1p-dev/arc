/**
 * Whether a write puts a row that bills per use ahead of the rows in the
 * operator's plan, and the route write the routing tool and an approved card
 * share (the routing experience, lane 8a). Pure: no store, no gateway.
 */
import { describe, expect, it } from "vitest";
import { billingRowsPutAhead, chainAt, withRouteAt, type RoutingTable } from "./routing-chain-order.js";

/** Rows by key: true bills per use, false is in a plan. */
const BILLS: Record<string, boolean> = {
  "key/pro": true,
  "key/mini": true,
  "plan/a": false,
  "plan/b": false,
};
const canBill = (key: string) => BILLS[key];

describe("billingRowsPutAhead", () => {
  it("names a row that bills put ahead of a plan row, or in its place", () => {
    expect(billingRowsPutAhead({ before: ["plan/a"], after: ["key/pro", "plan/a"], canBill })).toEqual(["key/pro"]);
    expect(billingRowsPutAhead({ before: ["plan/a", "plan/b"], after: ["key/pro"], canBill })).toEqual(["key/pro"]);
    expect(
      billingRowsPutAhead({ before: ["key/pro", "plan/a"], after: ["key/mini", "key/pro", "plan/a"], canBill }),
    ).toEqual(["key/mini"]);
  });

  it("is free when a plan row comes first, when nothing new comes ahead, and with no plan anywhere", () => {
    expect(billingRowsPutAhead({ before: ["key/pro", "plan/a"], after: ["plan/a", "key/pro"], canBill })).toEqual([]);
    expect(billingRowsPutAhead({ before: ["plan/a"], after: ["plan/b", "key/pro"], canBill })).toEqual([]);
    expect(billingRowsPutAhead({ before: ["key/pro", "plan/a"], after: ["key/pro[high]", "plan/b"], canBill })).toEqual(
      [],
    );
    expect(billingRowsPutAhead({ before: ["key/pro"], after: ["key/mini"], canBill })).toEqual([]);
  });

  it("counts a plan the instance uses elsewhere, and passes over a row it does not know", () => {
    expect(billingRowsPutAhead({ before: [], after: ["key/pro"], canBill, planElsewhere: true })).toEqual(["key/pro"]);
    expect(billingRowsPutAhead({ before: ["plan/a"], after: ["gone/x", "plan/a"], canBill })).toEqual([]);
  });
});

describe("chainAt and withRouteAt", () => {
  const table: RoutingTable = {
    lists: { main: { models: ["plan/a"] } },
    default: { list: "main" },
    rules: [
      { id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { models: ["plan/b"] } },
      { id: "voice", when: [{ provider: "surface", value: "voice" }], role: "voice", use: { need: "fast" } },
    ],
  };

  it("reads a route's chain, and the default's for a route not there yet", () => {
    expect(chainAt(table, "default")).toEqual({ chain: ["plan/a"], exists: true });
    expect(chainAt(table, "agent:helper")).toEqual({ chain: ["plan/b"], exists: true });
    expect(chainAt(table, "agent:scout")).toEqual({ chain: ["plan/a"], exists: false });
    expect(chainAt(table, "rule:voice")).toEqual({ chain: [], exists: true });
    expect(chainAt(table, "rule:new")).toEqual({ chain: ["plan/a"], exists: false });
  });

  it("writes the default's named list, an agent's rule, and an existing rule's chain alone", () => {
    expect(withRouteAt(table, "default", { models: ["key/pro"] }).lists?.main?.models).toEqual(["key/pro"]);
    const agent = withRouteAt(table, "agent:scout", { models: ["key/pro"] }).rules?.at(-1);
    expect(agent).toMatchObject({ id: "agent-scout", when: [{ provider: "agent", value: "scout" }] });
    const voice = withRouteAt(table, "rule:voice", { models: ["key/pro"] }).rules?.[1];
    expect(voice).toMatchObject({ id: "voice", role: "voice", use: { models: ["key/pro"] } });
    expect(() => withRouteAt(table, "rule:new", { models: ["key/pro"] })).toThrow("no routing rule new");
    expect(withRouteAt(table, "agent:helper", { models: [] }).rules?.map((rule) => rule.id)).toEqual(["voice"]);
  });
});
