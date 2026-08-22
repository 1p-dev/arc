/**
 * #573, the producer half. The agents monitor shows each agent a model taken
 * from the first entry of its routing list, verbatim. The router never runs
 * that entry verbatim: a bare id gets the default provider. So a bare list
 * entry displayed bare, and the UI then chose a catalogue row for it by coin
 * when the same id was served by two providers. Display now matches dispatch.
 */
import { describe, expect, it } from "vitest";
import {
  ROUTING_DEFAULT_PROVIDER,
  qualifyRoutingModel,
  resolveAgentDisplayModel,
} from "@/gateway/routingDisplay";
import type { RoutingTable } from "@/gateway/routing";

function tableWith(agentModels: string[], defaultModels: string[] = []): RoutingTable {
  return {
    rules: [
      {
        id: "agent-rule",
        when: [{ provider: "agent", op: "eq", value: "worker-1" } as never],
        use: { models: agentModels },
      },
    ],
    default: { models: defaultModels },
  };
}

describe("resolveAgentDisplayModel spells an entry the way the router dispatches it", () => {
  it("qualifies a bare routing entry with the router's default provider", () => {
    // Fails on today's code, which returns "gpt-5.6-terra" bare.
    expect(resolveAgentDisplayModel(tableWith(["gpt-5.6-terra"]), "worker-1")).toBe(
      `${ROUTING_DEFAULT_PROVIDER}/gpt-5.6-terra`,
    );
  });

  it("passes a provider-qualified entry through untouched", () => {
    expect(resolveAgentDisplayModel(tableWith(["openai-codex/gpt-5.6-terra"]), "worker-1")).toBe(
      "openai-codex/gpt-5.6-terra",
    );
  });

  it("qualifies the table default the same way when the agent has no rule", () => {
    expect(resolveAgentDisplayModel(tableWith([], ["claude-opus-5"]), "someone-else")).toBe(
      `${ROUTING_DEFAULT_PROVIDER}/claude-opus-5`,
    );
  });

  it("still returns nothing when neither the agent nor the default names a model", () => {
    expect(resolveAgentDisplayModel(tableWith([]), "worker-1")).toBeUndefined();
  });
});

describe("qualifyRoutingModel mirrors parseModelRef's default-provider rule", () => {
  it("the default provider is the router's, not a UI invention", () => {
    // Pins the mirror. If easyclaw/src/agents/defaults.ts changes, this is the
    // test that says the UI has fallen out of step.
    expect(ROUTING_DEFAULT_PROVIDER).toBe("anthropic");
  });

  it("leaves malformed entries alone rather than inventing a provider", () => {
    expect(qualifyRoutingModel("")).toBe("");
    expect(qualifyRoutingModel("   ")).toBe("");
    // A trailing or leading slash is not a qualified ref; the router rejects
    // it as unparseable rather than defaulting it, so the display must not
    // dress it up as `anthropic/openai/` either. Untouched.
    expect(qualifyRoutingModel("openai/")).toBe("openai/");
    expect(qualifyRoutingModel("/gpt-5.6-terra")).toBe("/gpt-5.6-terra");
  });
});
