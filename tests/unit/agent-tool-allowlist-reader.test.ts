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

import { resolveTools, type ToolGroup } from "../../plugin/src/agent-groups";
import {
  allowlistFromConfig,
  classifyNotFoundFromAllowlist,
} from "../../plugin/src/agent-tool-allowlist";

const COORD_ONLY = ["task_spawn_worker", "task_approve_plan", "task_reject_plan", "job_request_input"];

function readerFor(group: ToolGroup): Set<string> | null {
  return allowlistFromConfig(
    { agents: { list: [{ id: group, tools: resolveTools(group) }] } },
    group,
  );
}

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
        "oc_agent_chat",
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
        toolName: "oc_agent_chat",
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
    it("INCLUDES typed team chat", () => {
      expect(set?.has("oc_agent_chat")).toBe(true);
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
    it("INCLUDES typed team chat", () => {
      expect(set?.has("oc_agent_chat")).toBe(true);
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
