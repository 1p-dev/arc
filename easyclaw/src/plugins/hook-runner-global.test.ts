import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";
import { pinGatewayPluginToolRegistry, resetPluginRuntimeStateForTest } from "./runtime.js";

async function importHookRunnerGlobalModule() {
  return import("./hook-runner-global.js");
}

afterEach(async () => {
  const mod = await importHookRunnerGlobalModule();
  mod.resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  vi.resetModules();
});

describe("hook-runner-global", () => {
  it("preserves the initialized runner across module reloads", async () => {
    const modA = await importHookRunnerGlobalModule();
    const registry = createMockPluginRegistry([{ hookName: "message_received", handler: vi.fn() }]);

    modA.initializeGlobalHookRunner(registry);
    expect(modA.getGlobalHookRunner()?.hasHooks("message_received")).toBe(true);

    vi.resetModules();

    const modB = await importHookRunnerGlobalModule();
    expect(modB.getGlobalHookRunner()).not.toBeNull();
    expect(modB.getGlobalHookRunner()?.hasHooks("message_received")).toBe(true);
    expect(modB.getGlobalPluginRegistry()).toBe(registry);
  });

  it("clears the shared state across module reloads", async () => {
    const modA = await importHookRunnerGlobalModule();
    const registry = createMockPluginRegistry([{ hookName: "message_received", handler: vi.fn() }]);

    modA.initializeGlobalHookRunner(registry);

    vi.resetModules();

    const modB = await importHookRunnerGlobalModule();
    modB.resetGlobalHookRunner();
    expect(modB.getGlobalHookRunner()).toBeNull();
    expect(modB.getGlobalPluginRegistry()).toBeNull();

    vi.resetModules();

    const modC = await importHookRunnerGlobalModule();
    expect(modC.getGlobalHookRunner()).toBeNull();
    expect(modC.getGlobalPluginRegistry()).toBeNull();
  });

  it("keeps a gateway-pinned hook runner when a separate registry becomes global", async () => {
    const gatewayHandler = vi.fn(async () => ({ systemPrompt: "gateway prompt" }));
    const schemaHandler = vi.fn(async () => ({ systemPrompt: "schema prompt" }));
    const gatewayRegistry = createMockPluginRegistry([
      { hookName: "before_prompt_build", handler: gatewayHandler },
    ]);
    const schemaRegistry = createMockPluginRegistry([
      { hookName: "before_prompt_build", handler: schemaHandler },
    ]);
    const mod = await importHookRunnerGlobalModule();

    mod.initializeGlobalHookRunner(gatewayRegistry);
    pinGatewayPluginToolRegistry(gatewayRegistry);
    mod.initializeGlobalHookRunner(schemaRegistry);

    await mod
      .getGatewayPluginHookRunner()
      ?.runBeforePromptBuild({ prompt: "sleep", messages: [] }, {});

    expect(gatewayHandler).toHaveBeenCalledOnce();
    expect(schemaHandler).not.toHaveBeenCalled();
  });
});
