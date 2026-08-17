import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { describe, expect, it } from "vitest";
import {
  applySystemPromptOverrideToSession,
  buildEmbeddedSystemPrompt,
  createSystemPromptOverride,
} from "./system-prompt.js";

type MutableSession = {
  _baseSystemPrompt?: string;
  _rebuildSystemPrompt?: (toolNames: string[]) => string;
};

type MockSession = MutableSession & {
  agent: {
    state: { systemPrompt?: string };
  };
};

function createMockSession(): { session: MockSession } {
  const session = {
    agent: { state: {} },
  } as MockSession;
  return { session };
}

function applyAndGetMutableSession(
  prompt: Parameters<typeof applySystemPromptOverrideToSession>[1],
) {
  const { session } = createMockSession();
  applySystemPromptOverrideToSession(session as unknown as AgentSession, prompt);
  return {
    mutable: session,
    state: session.agent.state,
  };
}

describe("applySystemPromptOverrideToSession", () => {
  it("applies a string override to the session system prompt", () => {
    const prompt = "You are a helpful assistant with custom context.";
    const { mutable, state } = applyAndGetMutableSession(prompt);

    expect(state.systemPrompt).toBe(prompt);
    expect(mutable._baseSystemPrompt).toBe(prompt);
  });

  it("trims whitespace from string overrides", () => {
    const { state } = applyAndGetMutableSession("  padded prompt  ");

    expect(state.systemPrompt).toBe("padded prompt");
  });

  it("applies a function override to the session system prompt", () => {
    const override = createSystemPromptOverride("function-based prompt");
    const { state } = applyAndGetMutableSession(override);

    expect(state.systemPrompt).toBe("function-based prompt");
  });

  it("sets _rebuildSystemPrompt that returns the override", () => {
    const { mutable } = applyAndGetMutableSession("rebuild test");
    expect(mutable._rebuildSystemPrompt?.(["tool1"])).toBe("rebuild test");
  });
});

describe("buildEmbeddedSystemPrompt session-loaded tool exclusion", () => {
  const baseParams = {
    workspaceDir: "/tmp/prompt-stability-test",
    reasoningTagHint: false,
    runtimeInfo: {
      host: "test-host",
      os: "linux",
      arch: "x64",
      node: "v22.0.0",
      model: "claude-opus-5",
    },
    modelAliasLines: [],
    userTimezone: "UTC",
  };

  const coreTools = [
    { name: "read", description: "Read files from disk." },
    { name: "exec", description: "Run shell commands." },
  ];
  const loadedTool = {
    name: "oc_resource_status",
    description: "Report host resource usage. Second sentence with detail.",
  };

  function build(tools: unknown[], sessionLoadedToolNames?: string[]) {
    return buildEmbeddedSystemPrompt({
      ...baseParams,
      tools: tools as Parameters<typeof buildEmbeddedSystemPrompt>[0]["tools"],
      sessionLoadedToolNames,
    });
  }

  it("keeps the prompt byte-identical when a session-loaded tool joins the run", () => {
    const before = build(coreTools);
    const after = build([...coreTools, loadedTool], [loadedTool.name]);
    expect(after).toBe(before);
  });

  it("still lists tools that are present without being session-loaded", () => {
    const withTool = build([...coreTools, loadedTool]);
    const withoutTool = build(coreTools);
    expect(withTool).not.toBe(withoutTool);
    expect(withTool).toContain(loadedTool.name);
  });

  it("does not duplicate tool descriptions into the prompt", () => {
    const prompt = build([
      ...coreTools,
      { name: "custom_tool", description: "A very long description that already ships in the schema." },
      { name: "labelled_tool", description: "Full description text.", label: "Short label" },
    ]);
    expect(prompt).toContain("- custom_tool");
    expect(prompt).not.toContain("already ships in the schema");
    expect(prompt).toContain("- labelled_tool: Short label");
  });
});
