import { describe, expect, it } from "vitest";
import { partitionBindingsForDeletedAgent } from "./bindings.js";
import type { AgentBinding } from "./types.agents.js";

/**
 * One rule, two callers: the CLI's `pruneAgentConfig` and the plugin's
 * `agent_delete` teardown. They disagreed until 2026-08-19 -- the CLI filtered
 * bindings, the tool removed none while calling itself "the ONLY sanctioned
 * delete path" -- so a deleted agent's routes and pins survived, and an agent
 * recreated under the same id inherited them.
 */
const route = (agentId: string, accountId: string): AgentBinding =>
  ({ type: "route", agentId, match: { channel: "telegram", accountId } }) as AgentBinding;
const pin = (sessionKey: string): AgentBinding =>
  ({
    type: "delivery",
    sessionKey,
    destination: { channel: "telegram", accountId: "main", to: "555000123" },
  }) as AgentBinding;

describe("partitionBindingsForDeletedAgent", () => {
  it("separates the two kinds rather than merging them", () => {
    const result = partitionBindingsForDeletedAgent(
      [route("doomed", "a"), pin("agent:doomed:main"), route("keeper", "b"), pin("agent:keeper:main")],
      "doomed",
    );
    expect(result.removedRoutes).toHaveLength(1);
    expect(result.removedPins).toHaveLength(1);
    expect(result.kept).toHaveLength(2);
    // An operator reading "removed 2 bindings" could not tell which was which.
    expect(result.removedRoutes[0]).toMatchObject({ agentId: "doomed" });
    expect(result.removedPins[0]).toMatchObject({ sessionKey: "agent:doomed:main" });
  });

  it("matches pins on their session, never on a missing agentId", () => {
    // THE TRAP. A delivery pin has no `agentId`, and normalizeAgentId(undefined)
    // resolves to the DEFAULT agent id -- so `normalizeAgentId(b.agentId) === id`
    // would match EVERY pin on the box the moment the default agent is deleted.
    const pins = [pin("agent:alice:main"), pin("agent:bob:main"), pin("agent:main:main")];
    const deletingDefault = partitionBindingsForDeletedAgent(pins, "main");
    expect(deletingDefault.removedPins).toHaveLength(1);
    expect(deletingDefault.removedPins[0]).toMatchObject({ sessionKey: "agent:main:main" });
    expect(deletingDefault.kept).toHaveLength(2);
  });

  it("does not let a same-id recreation inherit the old routes or destination", () => {
    // The operator's live case on 2026-08-19: they deleted an agent and
    // recreated it under the same id. Anything left behind silently re-attaches.
    const before = [route("frank-mai-telegram-test", "frank-mai-test"), pin("agent:frank-mai-telegram-test:main")];
    const after = partitionBindingsForDeletedAgent(before, "frank-mai-telegram-test");
    expect(after.kept).toEqual([]);
  });

  it("is case- and shape-tolerant on the agent id", () => {
    const result = partitionBindingsForDeletedAgent([route("Doomed", "a")], "doomed");
    expect(result.removedRoutes).toHaveLength(1);
  });

  it("treats a binding with no explicit type as a route", () => {
    // `type` postdates bindings, so absent means route.
    const legacy = { agentId: "doomed", match: { channel: "telegram" } } as AgentBinding;
    expect(partitionBindingsForDeletedAgent([legacy], "doomed").removedRoutes).toHaveLength(1);
  });

  it("handles an absent bindings list", () => {
    expect(partitionBindingsForDeletedAgent(undefined, "doomed")).toEqual({
      kept: [],
      removedRoutes: [],
      removedPins: [],
    });
  });
});
