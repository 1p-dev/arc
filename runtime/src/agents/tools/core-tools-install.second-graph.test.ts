/**
 * The core agent tools install at IMPORT, onto a process-wide list
 * (`plugins/core-registrations.ts`). A second evaluation of this module, the
 * way the plugin loader's graph evaluates what it reaches, must add no tool:
 * each registration is keyed by the tool's name, and the first holds. Before,
 * every tool from the second evaluation was a second factory for the same
 * name. `engram/concepts/problems/plugin-double-evaluation.md`.
 */

import { describe, expect, it, vi } from "vitest";

describe("the core agent tools' install", () => {
  it("adds no tool when the module is evaluated a second time", async () => {
    const registrations = await import("../../plugins/core-registrations.js");
    registrations.clearCoreToolFactoriesForTest();
    await import("./core-tools-install.js");
    const once = registrations.coreToolFactories().length;
    // THE CONTROL: the install really registered the tools.
    expect(once).toBeGreaterThan(100);

    vi.resetModules();
    const again = await import("./core-tools-install.js");
    const secondRegistrations = await import("../../plugins/core-registrations.js");
    expect(secondRegistrations).not.toBe(registrations);
    expect(again.installCoreAgentTools).toBeTypeOf("function");
    expect(secondRegistrations.coreToolFactories().length).toBe(once);
    // And calling the installer outright is the same no-op.
    again.installCoreAgentTools();
    expect(registrations.coreToolFactories().length).toBe(once);
  }, 180_000);
});
