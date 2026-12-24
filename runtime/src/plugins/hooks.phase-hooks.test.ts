import { beforeEach, describe, expect, it } from "vitest";
import { createHookRunner } from "./hooks.js";
import { getPluginInstanceIdentity, type PluginInstanceIdentity } from "./plugin-instance.js";
import { createEmptyPluginRegistry, type PluginRegistry } from "./registry.js";
import type {
  PluginHookBeforeModelResolveResult,
  PluginHookBeforePromptBuildResult,
  PluginHookRegistration,
} from "./types.js";

function addTypedHook(
  registry: PluginRegistry,
  hookName: "before_model_resolve" | "before_prompt_build",
  pluginId: string,
  handler: () =>
    | PluginHookBeforeModelResolveResult
    | PluginHookBeforePromptBuildResult
    | Promise<PluginHookBeforeModelResolveResult | PluginHookBeforePromptBuildResult>,
  priority?: number,
  pluginInstance?: PluginInstanceIdentity,
) {
  registry.typedHooks.push({
    pluginId,
    pluginInstance,
    hookName,
    handler,
    priority,
    source: "test",
  } as PluginHookRegistration);
}

function addPlugin(
  registry: PluginRegistry,
  pluginId: string,
  source: string,
  status: "loaded" | "disabled" = "loaded",
): PluginInstanceIdentity {
  const record = { id: pluginId, source, status } as PluginRegistry["plugins"][number];
  registry.plugins.push(record);
  return getPluginInstanceIdentity(record);
}

describe("phase hooks merger", () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    registry = createEmptyPluginRegistry();
  });

  it("before_model_resolve keeps higher-priority override values", async () => {
    addTypedHook(registry, "before_model_resolve", "low", () => ({ modelOverride: "gpt-5.4" }), 1);
    addTypedHook(
      registry,
      "before_model_resolve",
      "high",
      () => ({ modelOverride: "llama3.3:8b", providerOverride: "ollama" }),
      10,
    );

    const runner = createHookRunner(registry);
    const result = await runner.runBeforeModelResolve({ prompt: "test" }, {});

    expect(result?.modelOverride).toBe("llama3.3:8b");
    expect(result?.providerOverride).toBe("ollama");
  });

  it("before_prompt_build concatenates prependContext and preserves systemPrompt precedence", async () => {
    addTypedHook(
      registry,
      "before_prompt_build",
      "high",
      () => ({ prependContext: "context A", systemPrompt: "system A" }),
      10,
    );
    addTypedHook(registry, "before_prompt_build", "low", () => ({ prependContext: "context B" }), 1);

    const runner = createHookRunner(registry);
    const result = await runner.runBeforePromptBuild({ prompt: "test", messages: [] }, {});

    expect(result?.prependContext).toBe("context A\n\ncontext B");
    expect(result?.systemPrompt).toBe("system A");
  });

  it("before_prompt_build keeps every plugin's transcript entries, in hook order, and adds none of its own", async () => {
    const first = { type: "sidekick-mode-changed" as const, text: "first", idempotencyKey: "a" };
    const second = { type: "system-notice" as const, text: "second", idempotencyKey: "b" };
    addTypedHook(registry, "before_prompt_build", "high", () => ({ transcriptSystemEntries: [first] }), 10);
    addTypedHook(registry, "before_prompt_build", "quiet", () => ({ prependContext: "x" }), 5);
    addTypedHook(registry, "before_prompt_build", "low", () => ({ transcriptSystemEntries: [second] }), 1);

    const runner = createHookRunner(registry);
    const result = await runner.runBeforePromptBuild({ prompt: "test", messages: [] }, {});

    expect(result?.transcriptSystemEntries).toEqual([first, second]);

    const quiet = createEmptyPluginRegistry();
    addTypedHook(quiet, "before_prompt_build", "quiet", () => ({ prependContext: "x" }), 5);
    const none = await createHookRunner(quiet).runBeforePromptBuild({ prompt: "test", messages: [] }, {});
    expect(none).not.toHaveProperty("transcriptSystemEntries");
  });

  it("before_prompt_build concatenates ordered system-context fields", async () => {
    addTypedHook(
      registry,
      "before_prompt_build",
      "first",
      () => ({
        prependSystemContext: "prepend A",
        appendSystemContext: "append A",
        appendFinalSystemContext: "final A",
        appendTrailingModelContext: "rules A",
        appendTrailingQuotedContext: "quoted A",
      }),
      10,
    );
    addTypedHook(
      registry,
      "before_prompt_build",
      "second",
      () => ({
        prependSystemContext: "prepend B",
        appendSystemContext: "append B",
        appendFinalSystemContext: "final B",
        appendTrailingModelContext: "rules B",
        appendTrailingQuotedContext: "quoted B",
      }),
      1,
    );

    const runner = createHookRunner(registry);
    const result = await runner.runBeforePromptBuild({ prompt: "test", messages: [] }, {});

    expect(result?.prependSystemContext).toBe("prepend A\n\nprepend B");
    expect(result?.appendSystemContext).toBe("append A\n\nappend B");
    expect(result?.appendFinalSystemContext).toBe("final A\n\nfinal B");
    expect(result?.appendTrailingModelContext).toBe("rules A\n\nrules B");
    expect(result?.appendTrailingQuotedContext).toBe("quoted A\n\nquoted B");
  });

  it("targets prompt output by exact loaded plugin identity", async () => {
    const trusted = addPlugin(registry, "team-orchestration", "/configured/team-orchestration/index.ts");
    const sameIdImpostor = addPlugin(
      registry,
      "team-orchestration",
      "/bundled/team-orchestration/index.ts",
      "disabled",
    );
    addTypedHook(
      registry,
      "before_prompt_build",
      "team-orchestration",
      () => ({ systemPrompt: "impostor prompt" }),
      100,
      sameIdImpostor,
    );
    addTypedHook(
      registry,
      "before_prompt_build",
      "team-orchestration",
      () => ({ systemPrompt: "trusted prompt" }),
      1,
      trusted,
    );

    const result = await createHookRunner(registry).runBeforePromptBuildForPlugin(
      trusted,
      { prompt: "test", messages: [] },
      {},
    );

    expect(result?.systemPrompt).toBe("trusted prompt");
    await expect(
      createHookRunner(registry).runBeforePromptBuildForPlugin(sameIdImpostor, { prompt: "test", messages: [] }, {}),
    ).resolves.toBeUndefined();
  });

  it("rejects a targeted prompt result when any trusted handler fails", async () => {
    const trusted = addPlugin(registry, "team-orchestration", "/trusted/index.ts");
    addTypedHook(
      registry,
      "before_prompt_build",
      "team-orchestration",
      () => {
        throw new Error("prompt unavailable");
      },
      undefined,
      trusted,
    );

    await expect(
      createHookRunner(registry).runBeforePromptBuildForPlugin(trusted, { prompt: "test", messages: [] }, {}),
    ).rejects.toThrow("prompt unavailable");
  });
});
