/**
 * Reader-OUTPUT invariants for the per-agent tool allowlist.
 *
 * Companion to agent-tool-allowlists.test.ts (which pins the SOURCE arrays).
 * This pins the actual output of `allowlistFromConfig` -- the set that
 * tools_load (unavailable_for_agent gate), tools_search (discovery filter) and
 * classifyNotFound all consume. Driven with resolveTools(group) so it exercises
 * the real resolved config shape ({profile, allow, alsoAllow, deny}).
 *
 * The load-bearing case: main is `profile:"full"` + non-empty alsoAllow. The
 * reader must return main's explicit ceiling (NON-NULL) and must EXCLUDE the
 * coordinator-only plugin tools. A tempting "profile:full => null (unclamped)"
 * shortcut would over-grant those tools (full only removes the CORE-tool clamp;
 * plugin tools stay gated by alsoAllow), so these tests guard against it.
 */
import { describe, it, expect } from "vitest";

import {
  listGroups,
  resolveTools,
  sameResolvedConfig,
  type ToolGroup,
} from "player-one/plugin-sdk/tool-policy";
import { allowlistFromConfig } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { requiresTeammateTool } from "../../runtime/src/agents/tools/policy/visibility.js";
import { classifyNotFoundFromAllowlist } from "../../runtime/src/agents/tools/policy/not-found.js";
import {
  getDefaultForceLoadedTools,
  TOOLS_DISCOVERY_KERNEL,
} from "../../runtime/src/agents/prompt-config/config.js";
import {
  ensureOrdinaryAgentRuntimeTools,
  isRetainedAgentToolPolicy,
} from "../../runtime/src/agents/registry/provision.js";

const COORD_ONLY = ["task_spawn_worker", "task_approve_plan", "task_reject_plan", "job_request_input"];

function readerFor(group: ToolGroup): Set<string> | null {
  return readerForAgent(group, group);
}

function readerForAgent(agentId: string, group: ToolGroup): Set<string> | null {
  return allowlistFromConfig(
    { agents: { list: [{ id: agentId, tools: resolveTools(group) }] } },
    agentId,
  );
}

describe("prompt-tool policy alignment", () => {
  it("permits every discovery-kernel tool for main, coordinator and worker", () => {
    for (const group of ["main", "coordinator", "worker"] as const) {
      const allowlist = readerFor(group);
      const missing = TOOLS_DISCOVERY_KERNEL.filter((tool) => !allowlist?.has(tool));
      expect(missing, `${group} policy is missing discovery-kernel tools`).toEqual([]);
    }
  });

  it("permits every default force-loaded tool for each ordinary active role", () => {
    const cases: Array<{ agentId: string; group: ToolGroup }> = [
      { agentId: "main", group: "main" },
      { agentId: "coordinator", group: "coordinator" },
      { agentId: "worker", group: "worker" },
      { agentId: "general", group: "worker" },
      { agentId: "flowdown-compiler", group: "worker" },
    ];

    for (const { agentId, group } of cases) {
      const allowlist = readerForAgent(agentId, group);
      const missing = getDefaultForceLoadedTools(agentId).filter(
        (tool) => !allowlist?.has(tool),
      );
      expect(missing, `${agentId} policy is missing force-loaded tools`).toEqual([]);
    }
  });

  it("refreshes pre-repair customer policies while preserving operator overrides", () => {
    const customTool = "customer_runtime_tool";
    const mainTarget = resolveTools("main", {
      alsoAllow: [customTool],
      deny: ["web_fetch"],
    });
    const oldMain = {
      ...mainTarget,
      alsoAllow: mainTarget.alsoAllow?.filter((tool) => tool !== "skills_load"),
    };
    expect(mainTarget.alsoAllow).toContain(customTool);
    expect(mainTarget.alsoAllow).toContain("skills_load");
    expect(mainTarget.deny).toContain("web_fetch");
    expect(sameResolvedConfig(oldMain, mainTarget)).toBe(false);

    const coordinatorTarget = resolveTools("coordinator", {
      alsoAllow: [customTool],
      deny: ["web_fetch"],
    });
    const oldCoordinator = {
      ...coordinatorTarget,
      alsoAllow: coordinatorTarget.alsoAllow?.filter(
        (tool) => tool !== "operator_open_chat",
      ),
    };
    expect(coordinatorTarget.alsoAllow).toContain(customTool);
    expect(coordinatorTarget.alsoAllow).toContain("operator_open_chat");
    expect(coordinatorTarget.deny).toContain("web_fetch");
    expect(sameResolvedConfig(oldCoordinator, coordinatorTarget)).toBe(false);
  });
});

describe("allowlistFromConfig reader output", () => {
  // The layer the live defect was on. main is `profile: "full"`, and the reader
  // deliberately does NOT expand a profile, so "full" grants nothing here: a
  // plugin tool reaches main only through alsoAllow. operator_ask was in
  // COORDINATOR_TOOLS alone, so main's ceiling excluded it and `tools_load`
  // refused with `unavailable_for_agent` (live on mai, 2026-09-05) while
  // operator_notify's description, the teammate operator-target refusal and the
  // `operator` toolset all told main to use it.
  //
  // Pinned on the reader's OUTPUT, not the source array, because that is the set
  // tools_load, tools_search and the not-found classifier actually consume.
  it("puts two-way operator contact in the resolved main and coordinator ceilings", () => {
    expect(readerFor("main")?.has("operator_ask")).toBe(true);
    expect(readerFor("coordinator")?.has("operator_ask")).toBe(true);
    // The escalation ladder stays intact: a worker asks its coordinator, which
    // owns the operator channel for a job. Support keeps the one-way route only.
    expect(readerFor("worker")?.has("operator_ask")).toBe(false);
    expect(readerFor("support")?.has("operator_ask")).toBe(false);
    // The one-way route is a floor name and reaches every ordinary role
    // regardless -- the grant above must not be read as replacing it.
    for (const group of ["main", "coordinator", "worker", "support"] as const) {
      expect(readerFor(group)?.has("operator_notify")).toBe(true);
    }
  });

  // What an operator on an existing instance has to do to receive the grant:
  // restart, and nothing else. The boot sweep re-resolves every agent from its
  // group template plus stored overrides and rewrites the resolved policy when
  // it differs (provision.ts, "Main agent (default: true) is resolved like any
  // other"), so a main carrying a pre-grant alsoAllow refreshes itself without a
  // per-agent override and without a TOOL_CONFIG_VERSION bump. (Until
  // 2026-09-14 a bump would also have wiped every operator's own
  // alsoAllow/deny on every agent; it now keeps them. The sweep is still the
  // right mechanism -- a bump is for a stored name read against a template
  // that predates it, not for a template change.)
  it("makes the boot sweep refresh a main policy that predates the grant", () => {
    const customTool = "customer_runtime_tool";
    const target = resolveTools("main", { alsoAllow: [customTool] });
    const preGrant = {
      ...target,
      alsoAllow: target.alsoAllow?.filter((tool) => tool !== "operator_ask"),
    };
    expect(target.alsoAllow).toContain("operator_ask");
    expect(sameResolvedConfig(preGrant, target)).toBe(false);
    // ...and the operator's own addition survives that refresh.
    expect(target.alsoAllow).toContain(customTool);
  });

  it("keeps deny-all policies closed even when the agent has an ordinary id", () => {
    const set = allowlistFromConfig(
      {
        agents: {
          list: [
            {
              id: "relay",
              tools: { profile: "minimal", alsoAllow: ["tools_load", "teammate"], deny: ["*"] },
            },
          ],
        },
      },
      "relay",
    );

    expect(set).toEqual(new Set());
    expect(
      classifyNotFoundFromAllowlist({
        allowlist: set,
        toolName: "teammate",
        registryHasTool: true,
      }).notFoundCase,
    ).toBe("policy_denied");
  });

  it("permanently applies the ordinary profile-backed runtime floor", () => {
    const tools = {
      profile: "minimal",
      alsoAllow: ["web_search"],
      deny: ["tools_load", "teammate"],
    };
    const set = allowlistFromConfig(
      {
        agents: {
          list: [
            {
              id: "scout",
              tools,
            },
          ],
        },
      },
      "scout",
    );

    expect(set).toEqual(new Set(["web_search", "tools_load", "teammate", "operator_notify"]));
    expect(tools).toEqual({
      profile: "minimal",
      alsoAllow: ["web_search"],
      deny: ["tools_load", "teammate"],
    });
  });

  it("adds tools_load and operator_notify to an exclusive policy, and teammate only if explicitly allowed", () => {
    // operator_notify is the #339 floor, and THIS reader is where it must
    // live: the loader asks this set, not the visibility predicates. The live
    // re-run on 2026-08-23 had the runtime rule and the visibility floor both
    // in place and tools_load still refused operator_notify as policy-denied,
    // because this set lacked it. The deny below is deliberately the strongest
    // an operator can write short of "*": the floor survives an explicit deny
    // of its own names, as it always has for tools_load.
    const withoutTeammate = allowlistFromConfig(
      {
        agents: {
          list: [
            {
              id: "support",
              tools: { allow: ["read"], deny: ["tools_load", "teammate", "operator_notify"] },
            },
          ],
        },
      },
      "support",
    );
    const withTeammate = allowlistFromConfig(
      {
        agents: {
          list: [
            {
              id: "support",
              tools: {
                allow: ["read", "teammate"],
                deny: ["tools_load", "teammate", "operator_notify"],
              },
            },
          ],
        },
      },
      "support",
    );

    expect(withoutTeammate).toEqual(new Set(["read", "tools_load", "operator_notify"]));
    expect(withTeammate).toEqual(new Set(["read", "teammate", "tools_load", "operator_notify"]));
  });

  it("does not add the runtime floor to sandboxed or system-only agents", () => {
    const config = {
      agents: {
        list: [
          {
            id: "scout",
            sandbox: { mode: "all" },
            tools: { profile: "minimal", alsoAllow: ["web_search"] },
          },
          {
            id: "passthrough",
            tools: { profile: "minimal", alsoAllow: ["web_search"] },
          },
          {
            id: "engram",
            tools: { profile: "minimal", alsoAllow: ["web_search"] },
          },
        ],
      },
    };

    for (const agentId of ["scout", "passthrough", "engram"]) {
      expect(allowlistFromConfig(config, agentId)).toEqual(new Set(["web_search"]));
    }
  });

  it("keeps a sandboxed exclusive empty allowlist closed", () => {
    const set = allowlistFromConfig(
      {
        agents: {
          list: [
            {
              id: "support",
              sandbox: { mode: "all" },
              tools: { allow: [] },
            },
          ],
        },
      },
      "support",
    );

    expect(set).toEqual(new Set());
  });

  describe("main (profile:full + MAIN_EXTRA_TOOLS)", () => {
    const set = readerFor("main");

    it("is NON-NULL -- main is NOT treated as unclamped (no profile:full -> null shortcut)", () => {
      expect(set).not.toBeNull();
    });

    it("EXCLUDES the coordinator-only tools at the reader the consumers read", () => {
      for (const t of COORD_ONLY) expect(set?.has(t)).toBe(false);
    });

    it("INCLUDES main's own surface (coding builtins + operator plugin tools)", () => {
      for (const t of [
        "read",
        "edit",
        "exec",
        "oc_message",
        "teammate",
        "job_create",
        "job_list",
      ]) {
        expect(set?.has(t)).toBe(true);
      }
    });

    it("classifies a coordinator-only tool as policy_denied for main (STOP/surfacing fires, no loop)", () => {
      const c = classifyNotFoundFromAllowlist({ allowlist: set, toolName: "task_spawn_worker", registryHasTool: true });
      expect(c.notFoundCase).toBe("policy_denied");
    });

    it("does NOT classify a tool main HAS as policy_denied", () => {
      const c = classifyNotFoundFromAllowlist({
        allowlist: set,
        toolName: "teammate",
        registryHasTool: true,
      });
      expect(c.notFoundCase).not.toBe("policy_denied");
    });
  });

  describe("coordinator (COORDINATOR_TOOLS)", () => {
    const set = readerFor("coordinator");
    it("INCLUDES the coordinator-only tools", () => {
      for (const t of COORD_ONLY) expect(set?.has(t)).toBe(true);
    });
    it("INCLUDES the advertised teammate surface", () => {
      expect(set?.has("teammate")).toBe(true);
    });
  });

  describe("worker (WORKER_TOOLS)", () => {
    const set = readerFor("worker");
    it("EXCLUDES coordinator-only tools", () => {
      for (const t of COORD_ONLY) expect(set?.has(t)).toBe(false);
    });
    it("INCLUDES the coding builtins (via TOOLS_CODING in alsoAllow, not the profile)", () => {
      for (const t of ["read", "edit", "exec"]) expect(set?.has(t)).toBe(true);
    });
    it("INCLUDES the advertised teammate surface", () => {
      expect(set?.has("teammate")).toBe(true);
    });
    it("INCLUDES the shared job creator lifecycle", () => {
      for (const t of ["job_create", "job_list", "job_status", "job_provide_input", "job_cancel"]) {
        expect(set?.has(t)).toBe(true);
      }
      expect(set?.has("job_delete")).toBe(false);
      expect(set?.has("run_create")).toBe(false);
    });
  });

  describe("support (exclusive allow, no profile)", () => {
    const set = readerFor("support");
    it("INCLUDES read but EXCLUDES orchestration", () => {
      expect(set?.has("read")).toBe(true);
      expect(set?.has("job_create")).toBe(false);
      expect(set?.has("task_spawn_worker")).toBe(false);
      expect(set?.has("oc_agent_chat")).toBe(false);
    });
  });
});

/**
 * `teammate_send` is the send-only form of `teammate`, which a coding agent
 * holds in its place. `teammate` is on the floor a deny cannot reach, so the
 * three places that hold the floor (this reader, the visibility predicate and
 * the sweep's repair of a hand-authored policy) yield to that one policy shape
 * together, and no group's own tools change.
 */
describe("teammate_send held in place of teammate", () => {
  const held = resolveTools("worker", { alsoAllow: ["teammate_send"], deny: ["teammate"] });
  const read = (tools: Record<string, unknown>) =>
    allowlistFromConfig({ agents: { list: [{ id: "kit", tools }] } }, "kit");

  it("gives the agent teammate_send and not teammate, through the reader and the predicate alike", () => {
    expect(held.alsoAllow).toContain("teammate_send");
    expect(held.alsoAllow).not.toContain("teammate");
    expect(read(held)?.has("teammate_send")).toBe(true);
    expect(read(held)?.has("teammate")).toBe(false);
    expect(requiresTeammateTool("kit", false, held)).toBe(false);
    // The rest of the floor is untouched.
    expect(read(held)?.has("tools_load")).toBe(true);
    expect(read(held)?.has("operator_notify")).toBe(true);
  });

  it("keeps teammate on the floor for every other policy: a deny alone, a grant alone, or both denied", () => {
    // Every group that holds teammate grants teammate_send too, so a deny alone is a policy written by hand.
    const denyOnly = { profile: "coding", alsoAllow: ["read", "teammate"], deny: ["teammate"] };
    const grantOnly = resolveTools("worker", { alsoAllow: ["teammate_send"] });
    const bothDenied = resolveTools("worker", { alsoAllow: ["teammate_send"], deny: ["teammate", "teammate_send"] });
    for (const [name, policy] of Object.entries({ denyOnly, grantOnly, bothDenied })) {
      expect(read(policy)?.has("teammate"), name).toBe(true);
      expect(requiresTeammateTool("kit", false, policy), name).toBe(true);
    }
    expect(read(denyOnly)?.has("teammate_send")).toBe(false);
    expect(read(grantOnly)?.has("teammate_send")).toBe(true);
    expect(read(bothDenied)?.has("teammate_send")).toBe(false);
  });

  // The Tools tab: a worker that denies teammate keeps the send-only form its
  // group grants, in teammate's place, so it can still answer; one that denies
  // teammate_send keeps teammate, from its group and from the floor.
  it("answers a worker's Tools-tab deny with the other of the pair, never neither", () => {
    const deniesTeammate = resolveTools("worker", { deny: ["teammate"] });
    expect(read(deniesTeammate)?.has("teammate")).toBe(false);
    expect(read(deniesTeammate)?.has("teammate_send")).toBe(true);
    expect(requiresTeammateTool("kit", false, deniesTeammate)).toBe(false);
    const deniesSend = resolveTools("worker", { deny: ["teammate_send"] });
    expect(read(deniesSend)?.has("teammate")).toBe(true);
    expect(read(deniesSend)?.has("teammate_send")).toBe(false);
    expect(requiresTeammateTool("kit", false, deniesSend)).toBe(true);
  });

  it("is not undone by the sweep's repair of a hand-authored policy", () => {
    const authored = { profile: "minimal", alsoAllow: ["tools_load", "teammate_send"], deny: ["teammate"] };
    expect(ensureOrdinaryAgentRuntimeTools(authored, "kit", false)).toBe(authored);
    // Without the grant the repair still restores teammate, as it always has.
    expect(
      ensureOrdinaryAgentRuntimeTools({ profile: "minimal", alsoAllow: ["tools_load"], deny: ["teammate"] }, "kit", false),
    ).toEqual({ profile: "minimal", alsoAllow: ["tools_load", "teammate"], deny: [] });
  });

  // Frank, 2026-11-11: "we can prefer teammate send for most cases". Every
  // group that holds teammate holds both, and which one a session loads is the
  // session's (team-chat/reply-tool.ts); a support agent's tools are as they were.
  it("is in every group that holds teammate, and in no other", () => {
    const holders = ["main", "coordinator", "worker"];
    for (const { id: group } of listGroups()) {
      const policy = resolveTools(group);
      expect([...(policy.allow ?? []), ...(policy.alsoAllow ?? [])].includes("teammate_send"), group).toBe(
        holders.includes(group),
      );
      expect(policy.sandbox?.tools?.allow ?? [], group).not.toContain("teammate_send");
    }
    for (const group of ["main", "coordinator", "worker", "support"] as const) {
      expect(readerFor(group)?.has("teammate_send"), group).toBe(holders.includes(group));
    }
    for (const group of ["main", "coordinator", "worker"] as const) {
      expect(readerFor(group)?.has("teammate"), group).toBe(true);
    }
  });
});

describe("ordinary-agent runtime-tool policy floor", () => {
  it("repairs a hand-authored minimal policy by adding the required runtime tools", () => {
    const minimal = {
      profile: "minimal",
      alsoAllow: ["context_search", "web_search", "web_fetch"],
      deny: ["tools_load", "teammate"],
    };

    expect(ensureOrdinaryAgentRuntimeTools(minimal, "scout", false)).toEqual({
      profile: "minimal",
      alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
      deny: [],
    });
  });

  it("leaves sandboxed and system-only policies unchanged", () => {
    const policy = { profile: "minimal", alsoAllow: ["web_search"] };
    const denyAll = { profile: "minimal", deny: ["*"] };
    expect(ensureOrdinaryAgentRuntimeTools(policy, "scout", true)).toBe(policy);
    expect(ensureOrdinaryAgentRuntimeTools(policy, "passthrough", false)).toBe(policy);
    expect(ensureOrdinaryAgentRuntimeTools(policy, "engram", false)).toBe(policy);
    expect(ensureOrdinaryAgentRuntimeTools(denyAll, "relay", false)).toBe(denyAll);
  });

  it("classifies only ordinary unsandboxed minimal policies as retained", () => {
    const minimal = { profile: "minimal", alsoAllow: ["web_search"] };
    expect(isRetainedAgentToolPolicy(minimal, "scout", false)).toBe(true);
    expect(isRetainedAgentToolPolicy(minimal, "scout", true)).toBe(false);
    expect(isRetainedAgentToolPolicy(minimal, "passthrough", false)).toBe(false);
    expect(isRetainedAgentToolPolicy(minimal, "engram", false)).toBe(false);
    expect(isRetainedAgentToolPolicy(resolveTools("worker"), "scout", false)).toBe(false);
  });

  it("retains a hand-authored exclusive allowlist so the boot sweep cannot replace it", () => {
    // #588: the sweep rewrote `{"tools":{"allow":["read"]}}` into a coding
    // profile plus a 104-name alsoAllow 40 seconds after boot, and #339's live
    // test then ran against a policy nobody wrote. An exclusive allowlist is
    // the most restrictive thing an operator can express, and no group template
    // emits that shape for a non-sandboxed agent.
    const handAuthored = { allow: ["read"] };
    expect(isRetainedAgentToolPolicy(handAuthored, "scout", false)).toBe(true);
    // The carve-outs are unchanged: a sandboxed agent is still pinned to
    // support, and the system roles are still resolved.
    expect(isRetainedAgentToolPolicy(handAuthored, "scout", true)).toBe(false);
    expect(isRetainedAgentToolPolicy(handAuthored, "passthrough", false)).toBe(false);
    expect(isRetainedAgentToolPolicy(handAuthored, "engram", false)).toBe(false);
    // And a resolved policy is still swept, including the exclusive-allow group
    // whose shape is closest to the hand-authored one.
    expect(isRetainedAgentToolPolicy(resolveTools("support"), "scout", false)).toBe(false);
    expect(isRetainedAgentToolPolicy({ allow: [] }, "scout", false)).toBe(false);
  });

  it("never mistakes any group template's output for a hand-authored policy", () => {
    // The #588 guard relies on an invariant about the templates: for a
    // non-sandboxed agent, no template emits `profile: "minimal"` or a bare
    // `allow` (support is the exception and is excluded by identity). A new or
    // changed template that breaks this would make the sweep retain a RESOLVED
    // policy for ever, which is the opposite mistake from #588. Walk every
    // group so the author of such a template finds out here.
    const groups = ["main", "coordinator", "worker", "support", "engram", "passthrough"] as const;
    for (const group of groups) {
      const resolved = resolveTools(group);
      expect(
        isRetainedAgentToolPolicy(resolved, "scout", false),
        `template "${group}" resolves to a shape the sweep would retain as hand-authored`,
      ).toBe(false);
    }
  });
});
