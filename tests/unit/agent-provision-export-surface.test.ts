import { describe, expect, it } from "vitest";

import * as provision from "../../easyclaw/src/agents/registry/provision.js";

/**
 * CHUNK 13 PIN -- provision.ts's public surface, written immediately BEFORE the
 * module was split into three, and deliberately kept afterwards.
 *
 * The split moves bodies verbatim into `provision-tool-policy.ts` and
 * `agent-entry-canon.ts` and leaves `provision.ts` as the entry point that
 * re-exports them, so that no consumer and no seam has to change. That
 * property is invisible to every other test: a name dropped from the re-export
 * list would fail at the importer, but a name QUIETLY GAINED (a helper that was
 * private and is now exported to satisfy the split) would fail nowhere, and the
 * seam's budget and parity checks would both still pass.
 *
 * So: the exact set, sorted. Adding to it is a decision, not an accident.
 */

const EXPECTED = [
  "ALLOWED_AGENT_KEYS",
  "WORKER_PLUGIN_TOOLS",
  "_resetUnknownRoleWarningsForTests",
  "canonicaliseEngramAgentEntry",
  "ensureCoreAgents",
  "ensureDebuggerAgent",
  "ensureOrdinaryAgentRuntimeTools",
  "ensurePlannerAgents",
  "isCoreAgentId",
  "isRetainedAgentToolPolicy",
  "resolveAgentTools",
] as const;

describe("the provisioning module's public surface", () => {
  it("exports exactly these names", () => {
    expect(Object.keys(provision).toSorted()).toEqual([...EXPECTED].toSorted());
  });

  it("still hands out the same KINDS behind those names", () => {
    // A re-export that accidentally points at the wrong symbol keeps the name
    // and changes the thing. Cheap shape check per export.
    expect(typeof provision.resolveAgentTools).toBe("function");
    expect(typeof provision.ensureCoreAgents).toBe("function");
    expect(typeof provision.ensureDebuggerAgent).toBe("function");
    expect(typeof provision.isCoreAgentId).toBe("function");
    expect(typeof provision.canonicaliseEngramAgentEntry).toBe("function");
    expect(typeof provision.isRetainedAgentToolPolicy).toBe("function");
    expect(typeof provision.ensureOrdinaryAgentRuntimeTools).toBe("function");
    expect(provision.ALLOWED_AGENT_KEYS).toBeInstanceOf(Set);
    expect(Array.isArray(provision.WORKER_PLUGIN_TOOLS)).toBe(true);
  });

  it("keeps ensurePlannerAgents the SAME function object as ensureCoreAgents", () => {
    // It is an alias, not a wrapper. Split carelessly it becomes two functions
    // and the boot path runs the sweep twice.
    expect(provision.ensurePlannerAgents).toBe(provision.ensureCoreAgents);
  });

  it("keeps ALLOWED_AGENT_KEYS non-empty and containing the keys the sweep writes", () => {
    // The strip pass deletes anything not in here, so an empty or truncated set
    // is silent data loss on the next boot.
    expect(provision.ALLOWED_AGENT_KEYS.size).toBeGreaterThan(10);
    for (const key of ["id", "workspace", "tools", "identity", "sandbox"]) {
      expect(provision.ALLOWED_AGENT_KEYS.has(key), key).toBe(true);
    }
  });
});
