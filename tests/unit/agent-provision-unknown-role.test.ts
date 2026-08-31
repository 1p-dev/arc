import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetUnknownRoleWarningsForTests,
  resolveAgentTools,
} from "../../easyclaw/src/agents/registry/provision.js";
import { setGlobalPluginLogger } from "../../easyclaw/src/logging/tagged-log.js";

/**
 * #574, as ruled by the operator: an unrecognised role on the non-sandbox
 * path stays a silent fallback to worker ("leave and note"), but it now says
 * so -- once per agent per process, so a misconfigured agent does not flood
 * the journal with the same sentence on every boot sweep.
 *
 * "support" is the role a real test passed before the fix: it is a tool GROUP,
 * not a member of AgentRole, and the fallback accepted it without a word.
 */
describe("resolveAgentTools on a role the type does not admit", () => {
  const warn = vi.fn();

  beforeEach(() => {
    warn.mockClear();
    _resetUnknownRoleWarningsForTests();
    setGlobalPluginLogger({
      info: vi.fn(),
      warn,
      error: vi.fn(),
      debug: vi.fn(),
    } as never);
  });

  afterEach(() => {
    _resetUnknownRoleWarningsForTests();
  });

  it("still resolves as worker, and warns naming the agent and the role", () => {
    const tools = resolveAgentTools("probe-agent", "support" as never, false, false);
    const known = resolveAgentTools("probe-agent-ok", "worker", false, false);

    // The fallback is unchanged: an unknown role gets exactly what worker gets.
    expect(tools).toEqual(known);
    expect(warn).toHaveBeenCalledTimes(1);
    // The global logger receives the rendered line, so assert on what a
    // journal reader greps for: the event name, the agent, the role, and
    // what it was resolved as.
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("evt=unknown-agent-role");
    expect(line).toContain("probe-agent");
    expect(line).toContain("support");
    expect(line).toContain("worker");
  });

  it("says nothing for a known role", () => {
    for (const role of ["worker", "coordinator", "passthrough"] as const) {
      resolveAgentTools(`agent-${role}`, role, false, false);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once per agent per process, not once per call", () => {
    for (let i = 0; i < 5; i += 1) {
      resolveAgentTools("probe-agent", "support" as never, false, false);
    }
    expect(warn).toHaveBeenCalledTimes(1);

    // A different agent with the same bad role is a different fact.
    resolveAgentTools("another-agent", "support" as never, false, false);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("does not warn on the sandbox path, which never reads the role", () => {
    resolveAgentTools("probe-agent", "support" as never, false, true);
    expect(warn).not.toHaveBeenCalled();
  });
});
