import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getConfigPath: () => "/state/openclaw.json",
  getStateDir: () => "/state",
  getWorkspacesDir: () => "/workspaces",
}));

vi.mock("../../plugin/src/prompt-config.js", () => ({
  STANDARD_BOOTSTRAP_FILES: [],
  FORCE_DISABLED_FILES: [],
  getPromptConfigCached: async () => ({
    basePrompt: { mode: "custom" },
    plugin: {
      appendText: "",
      jobContext: false,
      prependText: "",
      skillPreload: false,
    },
  }),
  getEnabledCustomFiles: () => [],
  isBootstrapFileEnabled: () => false,
  shouldSuppressBasePrompt: () => false,
  getCustomBasePrompt: () => "",
}));

vi.mock("../../plugin/src/role-resolvers.js", () => ({
  resolveRoleHint: () => "general",
}));

vi.mock("../../plugin/src/skills-visibility.js", () => ({
  resolveSkillVisibility: async () => ({ forceLoaded: [], hinted: [], discoverable: [] }),
}));

vi.mock("../../plugin/src/skill-resolution.js", () => ({
  resolveSkillWithContext: async () => undefined,
}));

vi.mock("../../plugin/src/tools-visibility.js", () => ({
  resolveToolVisibility: () => ({ forceLoaded: [], hinted: [], discoverable: [] }),
}));

vi.mock("../../plugin/src/agent-sandbox.js", () => ({
  isAgentSandboxed: () => false,
}));

vi.mock("../../plugin/src/config-write.js", () => ({
  readAgentEntryFile: () => undefined,
}));

vi.mock("../../plugin/src/tools-prompt-builder.js", () => ({
  buildHintedToolsSection: () => "",
  buildToolsetsSection: () => "",
}));

vi.mock("../../plugin/src/skills-prompt-builder.js", () => ({
  buildForceLoadedSection: () => "",
  buildHintedSection: () => "",
}));

vi.mock("../../plugin/src/prompt-source.js", () => ({
  detectPromptSource: () => "webchat",
}));

vi.mock("../../plugin/src/session-key-channel.js", () => ({
  resolveGatewayChannelForPrompt: () => "webchat",
}));

vi.mock("../../plugin/src/surface-presence.js", () => ({
  buildSurfaceContext: () => "[Active surfaces: webchat]",
}));

vi.mock("../../plugin/src/conversation-modes.js", () => ({
  buildConversationModeContext: () => "",
}));

vi.mock("../../plugin/src/forge-directive.js", () => ({
  buildForgeSessionDirective: () => "",
  isForgeSession: () => false,
}));

vi.mock("../../plugin/src/flow-editor-directive.js", () => ({
  buildFlowEditorDirective: () => "",
  isFlowEditorSession: () => false,
}));

vi.mock("../../plugin/src/tool-not-found-tracker.js", () => ({
  consumeNotFoundWarning: () => null,
}));

vi.mock("../../plugin/src/large-upload-tracker.js", () => ({
  hasPendingLargeUploads: () => false,
  getPendingLargeUploadsForDir: () => [],
  renderLargeUploadSection: () => "",
}));

vi.mock("../../plugin/src/runtime/promptHook.js", () => ({
  renderPendingAsksSection: () => "",
}));

vi.mock("../../plugin/src/agent-registry.js", () => ({
  getPreloadSkills: () => [],
}));

vi.mock("../../plugin/src/prompt-helpers.js", () => ({
  getLatestUserText: () => "Hello",
  isDirectImageRequest: () => false,
  buildImageIntentDirective: () => "",
}));

vi.mock("../../plugin/src/update-gate.js", () => ({
  buildMainUpdateDirective: async () => "",
}));

vi.mock("../../plugin/src/build-info.js", () => ({
  getBuildInfo: () => ({ version: "test" }),
}));

vi.mock("../../plugin/src/component-versions.js", () => ({
  buildComponentVersionsSection: () => "",
}));

vi.mock("../../plugin/src/tool-schemas.js", () => ({
  isCoordinatorAgent: () => false,
  isOrchestrationAgent: () => false,
}));

vi.mock("../../plugin/src/registry.js", () => ({
  listJobs: async () => [],
  listRuns: async () => [],
  listTasks: async () => [],
  saveJob: async () => undefined,
  updateRun: async () => undefined,
}));

vi.mock("../../plugin/src/job-prompt.js", () => ({
  buildJobSystemPrompt: async () => "",
}));

vi.mock("../../plugin/src/coordination-context.js", () => ({
  buildCoordinatorContext: () => "",
  buildTaskWorkerContext: async () => "",
  ensureJobWorkspace: async () => undefined,
  ensureJobWorkspaceSelection: async () => ({ workspaces: [] }),
  escapeRegex: (value: string) => value,
  isActiveJob: () => false,
  readPlanFile: async () => "",
}));

vi.mock("../../plugin/src/sandbox.js", () => ({
  buildSandboxStatusLine: () => "",
}));

vi.mock("../../plugin/src/turn-timing.js", () => ({
  recordPromptBuildPhase: () => undefined,
  turnTimingEnabled: () => false,
}));

vi.mock("../../plugin/src/file-cache.js", () => ({
  readFileCached: async () => null,
}));

import { installPromptBuilderHook } from "../../plugin/src/hooks/prompt-builder.js";

type PromptResult = { systemPrompt: string };
type PromptHandler = (
  event: Record<string, unknown>,
  context: Record<string, unknown>,
) => Promise<PromptResult>;

function installPromptHandler(): PromptHandler {
  let handler: PromptHandler | undefined;
  installPromptBuilderHook({
    on: vi.fn((name: string, candidate: PromptHandler) => {
      if (name === "before_prompt_build") handler = candidate;
    }),
  } as never);

  if (!handler) throw new Error("before_prompt_build hook was not installed");
  return handler;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("custom prompt stability", () => {
  it("builds identical runtime context at different wall-clock times", async () => {
    vi.useFakeTimers();
    const buildPrompt = installPromptHandler();
    const event = { messages: [{ role: "user", content: "Hello" }] };
    const context = {
      agentId: "assistant",
      sessionKey: "agent:assistant:main",
      config: {
        agents: {
          list: [
            {
              id: "assistant",
              identity: { name: "Helper" },
              workspace: "/workspaces/assistant",
            },
          ],
        },
      },
    };

    vi.setSystemTime(new Date("2026-07-15T08:00:00.000Z"));
    const first = await buildPrompt(event, context);

    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    const second = await buildPrompt(event, context);

    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.systemPrompt).toContain(
      "name=`Helper` | agent=`assistant` | ws=`/workspaces/assistant` | source=`webchat` | channel=`webchat`",
    );
    expect(second.systemPrompt).toContain(" | tz=`");
    expect(second.systemPrompt).not.toContain("now=");
  });
});
