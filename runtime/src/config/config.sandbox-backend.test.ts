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
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all" } }],
      },
    });

    // The load must succeed. This is the property that keeps a tenant booting.
    expect(result.ok).toBe(true);
    const warning = result.warnings.find((candidate) => candidate.message.includes("ssh.target"));
    expect(warning).toBeTruthy();
    expect(warning?.path).toBe("agents.list.0.sandbox");
    expect(warning?.message).toContain("has no sandbox backend");
  });

  it("emits no sandbox warning for a usable sandbox", () => {
    const result = validateConfigObjectWithPlugins({
      agents: {
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } }],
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
