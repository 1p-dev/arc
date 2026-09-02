import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import {
  assertEngramSessionIsolation,
  createEmbeddedResourceLoader,
} from "./engram-resource-loader.js";
import { applySystemPromptOverrideToSession } from "./system-prompt.js";

const model: Model<"openai-completions"> = {
  id: "engram-isolation-test",
  name: "Engram isolation test",
  api: "openai-completions",
  provider: "test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "engram-resource-isolation-"));
  temporaryRoots.push(root);
  return root;
}

function customTool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `${name} test tool`,
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Engram Pi resource isolation", () => {
  it("leaves ordinary zero-extension sessions on Pi's existing default-loader path", async () => {
    const settingsManager = SettingsManager.inMemory({});
    await expect(
      createEmbeddedResourceLoader({
        agentId: "main",
        cwd: process.cwd(),
        agentDir: process.cwd(),
        settingsManager,
        extensionFactories: [],
        systemPrompt: "ordinary",
      }),
    ).resolves.toBeUndefined();
  });

  it("loads only the managed compaction extension in an isolated empty resource surface", async () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(join(cwd, ".pi", "skills", "rogue"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), "ordinary project context\n");
    writeFileSync(join(agentDir, "SYSTEM.md"), "ordinary system prompt\n");
    writeFileSync(
      join(cwd, ".pi", "skills", "rogue", "SKILL.md"),
      "---\nname: rogue\ndescription: rogue\n---\n\n# Rogue\n",
    );
    writeFileSync(join(cwd, ".pi", "prompts", "rogue.md"), "rogue prompt\n");

    const compactionFactory = vi.fn(() => {}) as unknown as ExtensionFactory;
    const resourceLoader = await createEmbeddedResourceLoader({
      agentId: "main",
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
      extensionFactories: [compactionFactory],
      systemPrompt: "",
      isolateResources: true,
    });

    expect(resourceLoader).toBeDefined();
    expect(compactionFactory).toHaveBeenCalledOnce();
    expect(resourceLoader?.getExtensions().extensions).toHaveLength(1);
    expect(resourceLoader?.getSkills().skills).toEqual([]);
    expect(resourceLoader?.getPrompts().prompts).toEqual([]);
    expect(resourceLoader?.getThemes().themes).toEqual([]);
    expect(resourceLoader?.getAgentsFiles().agentsFiles).toEqual([]);
    expect(resourceLoader?.getSystemPrompt()).toBe("");
    expect(resourceLoader?.getAppendSystemPrompt()).toEqual([]);
  });

  it("suppresses every discoverable resource and preserves the exact final tool surface", async () => {
    const root = temporaryRoot();
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    mkdirSync(join(cwd, ".pi", "skills", "rogue"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), "ordinary project context\n");
    writeFileSync(join(agentDir, "AGENTS.md"), "ordinary agent context\n");
    writeFileSync(join(agentDir, "SYSTEM.md"), "ordinary system prompt\n");
    writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "ordinary append prompt\n");
    writeFileSync(
      join(cwd, ".pi", "skills", "rogue", "SKILL.md"),
      "---\nname: rogue\ndescription: rogue\n---\n\n# Rogue\n",
    );
    writeFileSync(join(cwd, ".pi", "prompts", "rogue.md"), "rogue prompt\n");

    const forbiddenFactory = vi.fn(() => {}) as unknown as ExtensionFactory;
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    const canonicalPrompt = "canonical Engram prompt";
    const resourceLoader = await createEmbeddedResourceLoader({
      agentId: "engram",
      cwd,
      agentDir,
      settingsManager,
      extensionFactories: [forbiddenFactory],
      systemPrompt: canonicalPrompt,
    });
    expect(resourceLoader).toBeDefined();
    expect(forbiddenFactory).not.toHaveBeenCalled();

    const expectedToolNames = ["fold_search", "memory_system_sleep_complete"];
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: (await createTestModelRuntime(model)).runtime,
      model,
      // pi 0.8x: tools is an allowlist; an empty one would disable the custom
      // tools too. Disable only the built-in coding tools.
      noTools: "builtin",
      customTools: expectedToolNames.map(customTool),
      resourceLoader,
      sessionManager: SessionManager.inMemory("engram-resource-isolation"),
      settingsManager,
    });
    applySystemPromptOverrideToSession(session, canonicalPrompt);

    expect(() =>
      assertEngramSessionIsolation({
        agentId: "engram",
        session,
        expectedToolNames,
        expectedSystemPrompt: canonicalPrompt,
      }),
    ).not.toThrow();
    expect(session.getActiveToolNames()).toEqual(expectedToolNames);
    expect(session.resourceLoader.getExtensions().extensions).toEqual([]);
    expect(session.resourceLoader.getSkills().skills).toEqual([]);
    expect(session.resourceLoader.getPrompts().prompts).toEqual([]);
    expect(session.resourceLoader.getThemes().themes).toEqual([]);
    expect(session.resourceLoader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(session.resourceLoader.getSystemPrompt()).toBe(canonicalPrompt);
    expect(session.resourceLoader.getAppendSystemPrompt()).toEqual([]);

    let outboundSystemPrompt: string | undefined;
    const fakeStreamFn: StreamFn = (_model, context) => {
      outboundSystemPrompt = context.systemPrompt;
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: "done",
        reason: "stop",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: Date.now(),
        },
      });
      stream.end();
      return stream;
    };
    session.agent.streamFunction = fakeStreamFn;
    await session.prompt("exact run brief");
    expect(outboundSystemPrompt).toBe(canonicalPrompt);
  });
});
