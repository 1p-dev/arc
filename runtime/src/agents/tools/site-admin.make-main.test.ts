import { describe, expect, it } from "vitest";
import { applyAgentOp } from "./site-admin.js";

/**
 * Making an agent the main agent, through the one writer that can set
 * `default` (`site_admin` `update_agent`).
 *
 * A system agent is never the main agent, and neither is a sandboxed one: the
 * main agent has to be an un-jailed owner that can administer the others
 * (#717). The gateway has no `agent.setDefault`, so this writer and the config
 * write gate (`findIntroducedSandboxProblems`, which refuses a sandboxed
 * default whoever writes it) are the doors.
 */
function configWith(...agents: Record<string, unknown>[]): Record<string, any> {
  return { agents: { default: "main", list: [{ id: "main", default: true }, ...agents] } };
}

describe("site_admin update_agent: default: true", () => {
  it.each(["passthrough", "coordinator", "flowdown-compiler"])("refuses to make %s the main agent", (id) => {
    const config = configWith({ id });
    const result = applyAgentOp(config, id, { default: true });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("protected_system_agent");
    expect(result.ok === false && result.message).toContain("cannot be made the main agent");
    // Nothing was written: a refused update leaves the entry as it was.
    expect(config.agents.list.find((entry: any) => entry.id === id).default).toBeUndefined();
  });

  it("refuses to make a sandboxed agent the main agent, and says how to proceed", () => {
    const config = configWith({ id: "support", sandbox: { mode: "all", backend: "docker" } });
    const result = applyAgentOp(config, "support", { default: true });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("unusable_sandbox");
    expect(result.ok === false && result.message).toContain("is sandboxed, so it cannot be made the main agent");
    expect(config.agents.list.find((entry: any) => entry.id === "support").default).toBeUndefined();
  });

  it("judges the sandbox as it will be: turning it off in the same update lets the agent be made main", () => {
    const config = configWith({ id: "support", sandbox: { mode: "all", backend: "docker" } });
    const result = applyAgentOp(config, "support", { default: true, "sandbox.mode": "off" });

    expect(result.ok).toBe(true);
  });

  it("CONTROL: an ordinary agent is made the main agent", () => {
    // Without this the refusals above would pass against a writer that had
    // stopped honouring `default` at all.
    const config = configWith({ id: "writer" });
    const result = applyAgentOp(config, "writer", { default: true });

    expect(result.ok).toBe(true);
    expect(config.agents.list.find((entry: any) => entry.id === "writer").default).toBe(true);
  });

  it("CONTROL: a system agent's other settings are still its own to change", () => {
    const config = configWith({ id: "coordinator" });
    const result = applyAgentOp(config, "coordinator", { thinkingDefault: "low" });

    expect(result.ok).toBe(true);
  });

  it("leaves a sandboxed agent's other updates alone", () => {
    const config = configWith({ id: "support", sandbox: { mode: "all", backend: "docker" } });
    const result = applyAgentOp(config, "support", { name: "Support" });

    expect(result.ok).toBe(true);
  });
});
