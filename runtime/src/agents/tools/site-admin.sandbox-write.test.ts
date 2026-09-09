import { describe, expect, it } from "vitest";
import { applyAgentOp } from "./site-admin.js";

/**
 * Resolve-and-refuse at the `site_admin update_agent` writer (#715).
 *
 * The incident's config was written with `sandbox: {mode: "all"}` and no
 * backend, and nothing anywhere said it could not run. These pin that such a
 * write now either records the backend it resolved to, or is refused with a
 * sentence naming what is wrong.
 */
function configWith(agent: Record<string, unknown>): Record<string, any> {
  return { agents: { default: "main", list: [{ id: "main" }, agent] } };
}

describe("site_admin update_agent: sandbox writes", () => {
  it("records the resolved backend when the write names none", () => {
    // The incident's own write. It is allowed -- the sandbox is usable -- but
    // it may not stay implicit: a config that does not say which backend it
    // uses cannot be read by a person, and silently follows a default that a
    // later release can change under it.
    const config = configWith({ id: "support", ssh: { target: "agent@example.com" } });
    const result = applyAgentOp(config, "support", {
      "sandbox.mode": "all",
      "sandbox.ssh.target": "agent@example.com",
    });

    expect(result.ok).toBe(true);
    const entry = config.agents.list.find((candidate: any) => candidate.id === "support");
    expect(entry.sandbox.backend).toBe("ssh");
    expect(result.ok && result.changed).toContain("sandbox.backend");
  });

  it("refuses a sandbox that resolves to ssh with no target, naming the cause and the fix", () => {
    // Exactly tenant 4d5e6f71's shape: mode set, nothing else.
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", { "sandbox.mode": "all" });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("unusable_sandbox");
    expect(result.ok === false && result.message).toContain("ssh.target");
    // And nothing was written: a refused write leaves the agent untouched.
    const entry = config.agents.list.find((candidate: any) => candidate.id === "support");
    expect(entry.sandbox).toBeUndefined();
  });

  it("refuses a backend this instance cannot run", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", { "sandbox.mode": "all", "sandbox.backend": "podman" });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("not a backend this instance can run");
  });

  it("judges the sandbox as it will BE, not the patch alone", () => {
    // An update that sets only `mode` inherits the backend and target already
    // on the entry. Judging the patch by itself would miss the incident shape
    // in one direction and false-refuse a perfectly good write in the other.
    const config = configWith({
      id: "support",
      sandbox: { backend: "ssh", ssh: { target: "agent@example.com" } },
    });
    const result = applyAgentOp(config, "support", { "sandbox.mode": "all" });
    expect(result.ok).toBe(true);
  });

  it("leaves a write that does not touch the sandbox alone", () => {
    const config = configWith({ id: "support", sandbox: { mode: "all" } });
    const result = applyAgentOp(config, "support", { name: "Support" });
    // Pre-existing bad state is the boot warning's job, not this write's:
    // refusing here would stop an operator renaming an agent they are trying
    // to repair.
    expect(result.ok).toBe(true);
  });

  it("allows an explicitly named docker backend", () => {
    const config = configWith({ id: "support" });
    const result = applyAgentOp(config, "support", { "sandbox.mode": "all", "sandbox.backend": "docker" });
    expect(result.ok).toBe(true);
  });
});

describe("site_admin update_agent: the default agent cannot be sandboxed (#717)", () => {
  function configWithDefault(agents: Record<string, unknown>[]): Record<string, any> {
    return { agents: { list: agents } };
  }

  it("refuses sandboxing the default agent, naming the reason and the alternative", () => {
    const config = configWithDefault([{ id: "main", default: true }, { id: "support" }]);
    const result = applyAgentOp(config, "main", {
      "sandbox.mode": "all",
      "sandbox.backend": "ssh",
      "sandbox.ssh.target": "agent@example.com",
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe("unusable_sandbox");
    const message = result.ok === false ? result.message : "";
    expect(message).toContain("'main' is the default agent and cannot be sandboxed");
    expect(message).toContain("site_admin");
    expect(message).toContain("Create a separate agent");
    // Nothing was written.
    expect(config.agents.list[0].sandbox).toBeUndefined();
  });

  it("refuses even a perfectly usable sandbox on the default agent", () => {
    // The refusal is about WHO, not about whether the backend works: a jailed
    // default agent leaves nobody able to administer the instance however well
    // its sandbox runs.
    const config = configWithDefault([{ id: "main", default: true, ssh: { target: "agent@example.com" } }]);
    const result = applyAgentOp(config, "main", {
      "sandbox.mode": "all",
      "sandbox.backend": "docker",
    });
    expect(result.ok).toBe(false);
  });

  it("still allows sandboxing a NON-default agent", () => {
    const config = configWithDefault([{ id: "main", default: true }, { id: "support" }]);
    const result = applyAgentOp(config, "support", {
      "sandbox.mode": "all",
      "sandbox.backend": "ssh",
      "sandbox.ssh.target": "agent@example.com",
    });
    expect(result.ok).toBe(true);
    expect(config.agents.list[1].sandbox.mode).toBe("all");
  });

  it("allows switching the default agent's sandbox OFF", () => {
    // The repair path must never be refused.
    const config = configWithDefault([{ id: "main", default: true, sandbox: { mode: "all" } }]);
    const result = applyAgentOp(config, "main", { "sandbox.mode": "off" });
    expect(result.ok).toBe(true);
    expect(config.agents.list[0].sandbox.mode).toBe("off");
  });

  it("honours the legacy agents.default field too", () => {
    const config: Record<string, any> = { agents: { default: "support", list: [{ id: "main" }, { id: "support" }] } };
    const result = applyAgentOp(config, "support", { "sandbox.mode": "all", "sandbox.backend": "docker" });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("is the default agent");
  });
});
