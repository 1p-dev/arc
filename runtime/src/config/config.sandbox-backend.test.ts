import { describe, expect, it } from "vitest";
import { validateConfigObjectWithPlugins } from "./validation.js";

/**
 * An unusable sandbox is a config WARNING, never a config issue (#715).
 *
 * "Config is the runtime's lifeline" (AGENTS.md): issues from this validator
 * are fatal on the load path -- `loadConfig` throws INVALID_CONFIG on them --
 * so refusing here would crash-loop the exact tenant whose already-written
 * sandbox we are trying to tell somebody about. The refusal lives on the write
 * path, scoped to what a write introduces; this channel is how state already
 * on disk reaches a person, at boot, through the existing `Config warnings:`
 * line.
 */
describe("sandbox backend config validation", () => {
  it("warns, and does NOT fail the config, for an enabled sandbox with no usable backend", () => {
    const result = validateConfigObjectWithPlugins({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "support", sandbox: { mode: "all" } },
        ],
      },
    });

    // The load must succeed. This is the property that keeps a tenant booting.
    expect(result.ok).toBe(true);
    const warning = result.warnings.find((candidate) => candidate.message.includes("ssh.target"));
    expect(warning).toBeTruthy();
    expect(warning?.path).toBe("agents.list.1.sandbox");
    expect(warning?.message).toContain("has no sandbox backend");
  });

  it("emits no sandbox warning for a usable sandbox", () => {
    const result = validateConfigObjectWithPlugins({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "support", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } },
        ],
      },
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((candidate) => candidate.message.includes("sandbox backend"))).toEqual([]);
  });

  it("emits no sandbox warning when no sandbox is switched on", () => {
    const result = validateConfigObjectWithPlugins({
      agents: { default: "main", list: [{ id: "main" }] },
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((candidate) => candidate.message.includes("sandbox backend"))).toEqual([]);
  });
});

/**
 * The boot warning for #717.
 *
 * Refusing the write does not repair the instances already in this state --
 * the live tenant had 117 agents behind a jailed default agent -- so an
 * instance already holding it must say so on every boot. This rides the
 * existing `Config warnings:` channel (config/io.ts logs these at load), which
 * is why it is a warning here and not a new mechanism.
 */
describe("boot warning: the default agent is sandboxed (#717)", () => {
  it("warns for an instance already in that state", () => {
    const result = validateConfigObjectWithPlugins({
      agents: { list: [{ id: "main", default: true, sandbox: { mode: "all", backend: "docker" } }] },
    });

    // The instance must still boot: this is a warning, never a fatal issue.
    expect(result.ok).toBe(true);
    const warning = result.warnings.find((candidate) =>
      candidate.message.includes("is the default agent and cannot be sandboxed"),
    );
    expect(warning).toBeTruthy();
    expect(warning?.path).toBe("agents.list.0.sandbox");
    expect(warning?.message).toContain("Create a separate agent");
  });

  it("does not fire when the default agent is not sandboxed", () => {
    const result = validateConfigObjectWithPlugins({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "support", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } },
        ],
      },
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((candidate) => candidate.message.includes("default agent"))).toEqual([]);
  });

  it("does not fire when the default agent's sandbox is explicitly off", () => {
    const result = validateConfigObjectWithPlugins({
      agents: { list: [{ id: "main", default: true, sandbox: { mode: "off" } }] },
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((candidate) => candidate.message.includes("default agent"))).toEqual([]);
  });
});
