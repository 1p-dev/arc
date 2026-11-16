import { describe, expect, it } from "vitest";

import { requiredRuntimeToolNames } from "../../runtime/src/agents/required-runtime-tools.js";

/**
 * The floor truth table, pinned as literals.
 *
 * This file replaces platform-tests/unit/required-runtime-tools-seam.test.ts. That
 * test compared the runtime's required-tool rule against the plugin's
 * visibility predicates, because #339 fell through the gap between two
 * implementations of one rule. Since chunk 07 stage-one step 2 there is
 * nothing left to compare: `requiredRuntimeToolNames` is a READ of the floor
 * predicates in runtime/src/agents/tools/policy/visibility.ts, the same
 * module the visibility resolver consults. What still needs pinning is the
 * TABLE itself -- the exact names each policy shape retains -- so a future
 * edit to the shared predicates changes an asserted literal here rather than
 * shifting both consumers in silent agreement.
 *
 * The cases are the seam test's original eight, outputs written out in full,
 * and six for `teammate_send`, the send-only form a coding agent holds in
 * teammate's place: for that one policy shape, and for no other, the floor
 * keeps the send-only form where it kept teammate.
 */

type Policy = { profile?: string; allow?: string[]; alsoAllow?: string[]; deny?: string[] } | null;

function floorFor(agentId: string, sandboxed: boolean, policy: Policy): string[] {
  const config = {
    agents: { list: [{ id: agentId, ...(policy ? { tools: policy } : {}) }] },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return requiredRuntimeToolNames(config, agentId, sandboxed);
}

const CASES: Array<{
  name: string;
  agentId: string;
  sandboxed: boolean;
  policy: Policy;
  expected: string[];
}> = [
  {
    name: "ordinary agent, no policy",
    agentId: "scout",
    sandboxed: false,
    policy: null,
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    name: "profile-backed agent",
    agentId: "scout",
    sandboxed: false,
    policy: { profile: "minimal", alsoAllow: ["web_search"] },
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    name: "exclusive allowlist omitting the required names (#339)",
    agentId: "scout",
    sandboxed: false,
    policy: { allow: ["context_search"] },
    expected: ["tools_load", "operator_notify"],
  },
  {
    name: "exclusive allowlist that opts teammate in",
    agentId: "scout",
    sandboxed: false,
    policy: { allow: ["context_search", "teammate"] },
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    // A deny alone never takes teammate off an ordinary agent.
    name: "profile-backed agent that denies teammate",
    agentId: "scout",
    sandboxed: false,
    policy: { profile: "coding", alsoAllow: ["read"], deny: ["teammate"] },
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    // The coding profile: the send-only form in teammate's place answers a
    // teammate, so the floor keeps nothing of teammate and protects the
    // send-only form instead: the agent cannot be left with neither
    // (runtime/src/agents/tools/policy/teammate-tools.ts).
    name: "agent that holds teammate_send in place of teammate",
    agentId: "scout",
    sandboxed: false,
    policy: { profile: "coding", alsoAllow: ["read", "teammate_send"], deny: ["teammate"] },
    expected: ["tools_load", "operator_notify", "teammate_send"],
  },
  {
    // The same pair granted through an exclusive `allow`: still the one shape.
    name: "exclusive allowlist that holds teammate_send in place of teammate",
    agentId: "scout",
    sandboxed: false,
    policy: { allow: ["context_search", "teammate_send"], deny: ["teammate"] },
    expected: ["tools_load", "operator_notify", "teammate_send"],
  },
  {
    // The floor is the ordinary agent's. A jailed run that carries the pair
    // gets no floor at all, the send-only form included.
    name: "a sandboxed run whose policy holds teammate_send in place of teammate",
    agentId: "scout",
    sandboxed: true,
    policy: { profile: "coding", alsoAllow: ["read", "teammate_send"], deny: ["teammate"] },
    expected: [],
  },
  {
    name: "agent granted teammate_send beside teammate",
    agentId: "scout",
    sandboxed: false,
    policy: { profile: "coding", alsoAllow: ["teammate", "teammate_send"] },
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    name: "agent that denies teammate and teammate_send both",
    agentId: "scout",
    sandboxed: false,
    policy: { profile: "coding", alsoAllow: ["read"], deny: ["teammate", "teammate_send"] },
    expected: ["tools_load", "operator_notify", "teammate"],
  },
  {
    name: "deny-all still yields a toolless agent",
    agentId: "scout",
    sandboxed: false,
    policy: { deny: ["*"] },
    expected: [],
  },
  {
    name: "a sandboxed run gets no floor (no operator_notify: operator ruling, 2026-10-20)",
    agentId: "scout",
    sandboxed: true,
    policy: null,
    expected: [],
  },
  { name: "passthrough", agentId: "passthrough", sandboxed: false, policy: null, expected: [] },
  { name: "engram", agentId: "engram", sandboxed: false, policy: null, expected: [] },
];

describe("the required runtime tool floor, as a literal table", () => {
  for (const testCase of CASES) {
    it(`retains exactly [${testCase.expected.join(", ")}] for ${testCase.name}`, () => {
      expect(floorFor(testCase.agentId, testCase.sandboxed, testCase.policy)).toEqual(
        testCase.expected,
      );
    });
  }

  it("survives a config that cannot name the agent (no config at all)", () => {
    // No config: an ordinary agent still keeps the full floor; the predicates
    // treat an absent policy as unmanaged, exactly as the old rule body did.
    expect(requiredRuntimeToolNames(undefined, "scout", false)).toEqual([
      "tools_load",
      "operator_notify",
      "teammate",
    ]);
    expect(requiredRuntimeToolNames(undefined, "scout", true)).toEqual([]);
    expect(requiredRuntimeToolNames(undefined, undefined, false)).toEqual([]);
  });

  it("gives an agent jailed in its config no floor, even on a run that arrived without sandbox context", () => {
    // The run's sandbox flag is the run's; the jail is the agent's. A jailed
    // agent's run without sandbox context used to get the ordinary floor, and
    // with it operator_notify protected from every policy filter.
    const jailed = {
      agents: { list: [{ id: "shopbot", sandbox: { mode: "all" } }] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    expect(requiredRuntimeToolNames(jailed, "shopbot", false)).toEqual([]);
    // THE CONTROL: the same agent out of the jail keeps the ordinary floor.
    const released = {
      agents: { list: [{ id: "shopbot", sandbox: { mode: "off" } }] },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    expect(requiredRuntimeToolNames(released, "shopbot", false)).toEqual(["tools_load", "operator_notify", "teammate"]);
  });
});
