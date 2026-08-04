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
  resolveTools,
  sameResolvedConfig,
  type ToolGroup,
} from "../../plugin/src/agent-groups";
import {
  allowlistFromConfig,
  classifyNotFoundFromAllowlist,
} from "../../plugin/src/agent-tool-allowlist";
import {
  getDefaultForceLoadedTools,
  TOOLS_DISCOVERY_KERNEL,
} from "../../plugin/src/prompt-config";
import {
  ensureOrdinaryAgentToolLoader,
  migrateOrdinaryAgentToolLoaders,
} from "../../plugin/src/agent-provision";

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

describe("ordinary-agent tools_load policy floor", () => {
  it("repairs a hand-authored minimal policy without changing its allowed tools", () => {
    const minimal = {
      profile: "minimal",
      alsoAllow: ["context_search", "web_search", "web_fetch"],
      deny: ["tools_load", "teammate"],
    };

    expect(ensureOrdinaryAgentToolLoader(minimal, "scout", false)).toEqual({
      profile: "minimal",
      alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load"],
      deny: ["teammate"],
    });
  });

  it("leaves sandboxed and system-only policies unchanged", () => {
    const policy = { profile: "minimal", alsoAllow: ["web_search"] };
    expect(ensureOrdinaryAgentToolLoader(policy, "scout", true)).toBe(policy);
    expect(ensureOrdinaryAgentToolLoader(policy, "passthrough", false)).toBe(policy);
    expect(ensureOrdinaryAgentToolLoader(policy, "engram", false)).toBe(policy);
  });

  it("repairs every ordinary stored policy while excluding system-only agents", () => {
    const agents = [
      { id: "scout", tools: { profile: "minimal", alsoAllow: ["web_search"] } },
      { id: "support", tools: { allow: ["read"] } },
      { id: "jailed", sandbox: { mode: "all" }, tools: { allow: ["read"] } },
      { id: "passthrough", tools: { deny: ["*"] } },
      { id: "engram", tools: { allow: [] } },
    ];

    expect(migrateOrdinaryAgentToolLoaders(agents)).toEqual(["scout", "support"]);
    expect(agents[0]?.tools.alsoAllow).toEqual(["web_search", "tools_load"]);
    expect(agents[1]?.tools.allow).toEqual(["read", "tools_load"]);
    expect(agents[2]?.tools.allow).toEqual(["read"]);
    expect(agents[3]?.tools.deny).toEqual(["*"]);
    expect(agents[4]?.tools.allow).toEqual([]);
  });
});
