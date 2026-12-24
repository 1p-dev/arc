import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const promptState = vi.hoisted(() => ({
  customBase: "",
  primaryMemorySection: "",
  sandboxed: false,
  skillPreload: false,
  // The base prompt blocks the agent's profile allows; null is the agent's
  // own, read the real way.
  profileBlocks: null as null | Record<
    "cards" | "toolsetsTable" | "operatorCard" | "channelSkills" | "instructionFiles",
    boolean
  >,
  forceLoadedTools: [] as Array<{ name: string }>,
  // The standard files of the base prompt; the operator's card follows
  // ROLE.md's slot, so a case that reads the card names that one file.
  bootstrapFiles: [] as string[],
  skillsVisibility: {
    forceLoaded: [] as Array<{
      name: string;
      content: string;
      path: string;
      promptScope?: "shared" | "role" | "agent";
    }>,
    hinted: [] as Array<{
      name: string;
      description: string;
      path: string;
      emoji?: string;
      promptScope?: "shared" | "role" | "agent";
    }>,
    discoverable: [] as Array<{ name: string; description: string }>,
  },
}));

const jobState = vi.hoisted(() => ({
  orchestration: false,
  coordinator: false,
  jobs: [] as any[],
  tasks: [] as any[],
  runs: [] as any[],
}));

const promptMocks = vi.hoisted(() => ({
  renderOpenOperatorQuestions: vi.fn((_sessionKey: string) => ""),
  readOpenTodosLine: vi.fn((_sessionKey: string, _agentId?: string) => ""),
  getPromptConfig: vi.fn(),
  hasDynamicSurface: vi.fn(),
  readDiskSafeguard: vi.fn(),
  resolveAgentWorkspace: vi.fn(),
  resolveSkill: vi.fn(),
}));

// An agent's name is its contact card's (`agents/agent-name.ts`), so the
// fixtures name their agents here rather than in a registration field.
const agentCardNames = vi.hoisted(
  () => new Map<string, string>([["assistant", "Helper"], ["helper", "Helper"], ["jailbot", "Jailbot"], ["owner", "Owner"]]),
);
vi.mock("../../runtime/src/flowdown/runtime/agent-card-names.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/flowdown/runtime/agent-card-names.js")>()),
  readAgentCardName: (agentId: string) => {
    const name = agentCardNames.get(agentId);
    return name ? { contactId: `contact_${agentId}`, name } : undefined;
  },
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/canon/paths.js")>()),
  resolvePlayerOneConfigPath: () => "/state/1p.json",
  resolvePlayerOneStateDir: () => "/state",
  resolvePlayerOneWorkspacesDir: () => "/workspaces",
  playerOneConfigHomePath: (...parts: string[]) => ["/oc-home", ...parts].join("/"),
}));

vi.mock("../../runtime/src/agents/prompt-config/config.js", async (importOriginal) => ({
  // Spread the real module: the `player-one/plugin-sdk/player-one-prompt-config` seam
  // re-exports thirty-odd names from here, so a bare-object factory blanks
  // the seam for every other importer and the module fails to evaluate.
  ...(await importOriginal<typeof import("../../runtime/src/agents/prompt-config/config.js")>()),
  STANDARD_BOOTSTRAP_FILES: promptState.bootstrapFiles,
  FORCE_DISABLED_FILES: [],
  getPromptConfigCached: promptMocks.getPromptConfig,
  getEnabledCustomFiles: () => [],
  isBootstrapFileEnabled: () => false,
  shouldSuppressBasePrompt: () => false,
  getCustomBasePrompt: () => promptState.customBase,
  arePromptCataloguesHidden: () => false,
  getCacheSharedSkillNames: () => ({
    forceLoaded: new Set(["nano-loop", "nano-saving-memory", "nano-agent-security"]),
    hinted: new Set(),
  }),
}));

vi.mock("../../runtime/src/agents/prompt-config/roles.js", () => ({
  resolveRoleHint: () => "general",
}));

vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  resolveAgentWorkspaceDirSync: promptMocks.resolveAgentWorkspace,
  resolveDefaultAgentId: (config: any) => config?.agents?.default ?? "main",
}));

vi.mock("../../runtime/src/agents/skills/visibility-resolve.js", () => ({
  resolveSkillVisibility: async () => promptState.skillsVisibility,
}));

vi.mock("../../runtime/src/agents/skills/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/skills/resolution.js")>()),
  resolveSkillWithContext: promptMocks.resolveSkill,
}));

vi.mock("../../runtime/src/agents/tools/policy/turn-visibility.js", () => ({
  resolveToolVisibility: () => ({ forceLoaded: promptState.forceLoadedTools, hinted: [], discoverable: [] }),
}));

vi.mock("../../runtime/src/agents/agent-profiles/resolve.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/agents/agent-profiles/resolve.js")>();
  return {
    ...actual,
    resolveAgentPromptBlocks: (agentId: string) => promptState.profileBlocks ?? actual.resolveAgentPromptBlocks(agentId),
  };
});

vi.mock("../../runtime/src/config/agent-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/config/agent-files.js")>()),
  readAgentEntryFile: () => undefined,
}));

vi.mock("../../runtime/src/agents/prompt/tools-sections.js", () => ({
  buildHintedToolsSection: () => "## Available Tools\n\nHINTED TOOL CATALOGUE",
  buildToolsetsSection: () => "## Available Toolsets\n\nTOOLSET CATALOGUE",
}));

vi.mock("../../runtime/src/agents/prompt/primary-memory.js", () => ({
  buildPrimaryMemoryReadSection: async () => promptState.primaryMemorySection,
}));

vi.mock("../../runtime/src/jobs/orchestrator/disk-safeguard.js", () => ({
  readCachedDiskSafeguardStatus: promptMocks.readDiskSafeguard,
}));

vi.mock("../../runtime/src/routing/prompt-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/routing/prompt-source.js")>()),
  detectPromptSource: () => "webchat",
}));
vi.mock("../../runtime/src/routing/session-key-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/routing/session-key-channel.js")>()),
  resolveGatewayChannelForPrompt: () => "webchat",
}));

vi.mock("../../runtime/src/sessions/surface-presence.js", () => ({
  // A bare factory, not importOriginal: this seam's real module reaches the
  // runtime's system-entry writer and, through it, the channel extensions,
  // which the plugin test lane cannot resolve. So every export is named here
  // with an inert default and the cases below override what they need.
  attachSurface: vi.fn(),
  refreshSurface: vi.fn(),
  detachSurface: vi.fn(),
  getActiveSurfaces: vi.fn(() => []),
  hasDynamicSurface: promptMocks.hasDynamicSurface,
  hasReadingSurface: vi.fn(() => false),
  recordSurfaceChange: vi.fn(),
  buildSurfaceContext: () => "[Active surfaces: webchat]",
  RPC_ATTACHABLE_SURFACES: new Set(["webchat", "site-assist", "sidekick", "forge"]),
}));

vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  buildConversationModeContext: () => "",
}));

// One double, because both directives now come from one seam: a second
// vi.mock on the same specifier replaces the first, and the forge stubs would
// vanish silently.
vi.mock("../../runtime/src/agents/session-directives/forge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/session-directives/forge.js")>()),
  buildForgeSessionDirective: () => "",
  isForgeSession: () => false,
}));
vi.mock("../../runtime/src/agents/session-directives/flow-editor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/session-directives/flow-editor.js")>()),
  buildFlowEditorDirective: () => "",
  isFlowEditorSession: () => false,
}));

vi.mock("../../runtime/src/agents/tools/policy/failure-loop-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/failure-loop-tracker.js")>()),
  consumeNotFoundWarning: () => null,
}));

vi.mock("../../runtime/src/workspaces/large-upload-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/workspaces/large-upload-tracker.js")>()),
  hasPendingLargeUploads: () => false,
  getPendingLargeUploadsForDir: () => [],
  renderLargeUploadSection: () => "",
}));

vi.mock("../../runtime/src/flowdown/runtime/pending-asks-prompt.js", () => ({
  renderPendingAsksSection: () => "",
}));

vi.mock("../../runtime/src/channels/operator/open-questions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/channels/operator/open-questions.js")>()),
  renderOpenOperatorQuestionsSection: promptMocks.renderOpenOperatorQuestions,
}));

vi.mock("../../runtime/src/agents/prompt/todo-count-section.js", () => ({
  readOpenTodosLine: promptMocks.readOpenTodosLine,
}));

vi.mock("../../runtime/src/update-gate/gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/update-gate/gate.js")>()),
  buildMainUpdateDirective: async () => "",
}));

vi.mock("../../runtime/src/platform/build-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/platform/build-info.js")>()),
  getPlayerOneBuildInfo: () => ({ version: "test", commit: "dev", builtAt: "unknown" }),
}));

vi.mock("../../runtime/src/platform/component-versions.js", () => ({
  buildComponentVersionsSection: () => "",
}));

vi.mock("../../runtime/src/agents/tools/registry/tool-schemas.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/registry/tool-schemas.js")>()),
  isCoordinatorAgent: () => jobState.coordinator,
  isOrchestrationAgent: () => jobState.orchestration,
}));

vi.mock("../../runtime/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/jobs.js")>()),
  listJobs: async () => jobState.jobs,
  saveJob: async () => undefined,
}));
vi.mock("../../runtime/src/jobs/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/runs.js")>()),
  listRuns: async () => jobState.runs,
  updateRun: async () => undefined,
}));
vi.mock("../../runtime/src/jobs/store/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/store/tasks.js")>()),
  listTasks: async () => jobState.tasks,
}));

vi.mock("../../runtime/src/jobs/model/prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/model/prompt.js")>()),
  buildJobSystemPrompt: async () => "",
}));

vi.mock("../../runtime/src/jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/jobs/model/coordination-context.js")>()),
  buildCoordinatorContext: () => "",
  buildTaskWorkerContext: async () => "",
  ensureJobWorkspace: async () => undefined,
  ensureJobWorkspaceSelection: async () => ({ workspaces: [] }),
  escapeRegex: (value: string) => value,
  isActiveJob: () => true,
  readPlanFile: async () => "",
}));

vi.mock("../../runtime/src/orchestration/sandbox-constraints.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/orchestration/sandbox-constraints.js")>()),
  buildSandboxStatusLine: () => "",
}));

vi.mock("../../runtime/src/agents/pi-embedded-runner/turn-timing-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/pi-embedded-runner/turn-timing-hooks.js")>()),
  recordPromptBuildPhase: () => undefined,
  turnTimingEnabled: () => false,
}));
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => promptState.sandboxed,
}));
vi.mock("../../runtime/src/agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/registry/profiles.js")>()),
  getPreloadSkills: () => [],
}));

vi.mock("../../runtime/src/infra/file-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/file-cache.js")>()),
  readFileCached: async () => null,
}));

// The instruction hierarchy has its own end-to-end coverage in
// agent-instructions-prompt.test.ts; stub it here so this file keeps asserting
// only the cache-ordered section layout.
vi.mock("../../runtime/src/agents/prompt-config/instruction-files.js", async (importOriginal) => ({
  // Keep the real module's other exports (notably the shared
  // rendersInstructionHierarchy predicate the builder calls) so this partial
  // mock cannot silently strand a new export as undefined.
  ...(await importOriginal<typeof import("../../runtime/src/agents/prompt-config/instruction-files.js")>()),
  buildPersistentInstructionsSection: async () => ({ text: "", scopes: [] }),
}));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";
import { renderHostRuleBlocks } from "../../runtime/src/plugins/operator-extensions/host-rules.js";
import {
  FIXTURE_HOST_RULES,
  FIXTURE_STRICT_GUARD,
  operatorPackageStub,
  writeHostRulesPackage,
} from "../../runtime/src/plugins/operator-extensions/package.test-fixtures.js";
import { setOperatorExtensionsForTest } from "../../runtime/src/plugins/operator-extensions/state.js";
import {
  registerOperatorCardFacts,
  resetOperatorCardFactsForTests,
} from "../../runtime/src/infra/operator-card-facts.js";

// The halves of the hook's result these tests read, the model-bound tail included.
type PromptResult = {
  systemPrompt: string;
  appendFinalSystemContext?: string;
  appendTrailingModelContext?: string;
  appendTrailingQuotedContext?: string;
};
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
  resetOperatorCardFactsForTests();
});

beforeEach(() => {
  // No operator extensions unless a test installs some: the dev box's own
  // /etc/1p/extensions must not leak into these byte-level assertions.
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  promptState.customBase = "";
  promptState.primaryMemorySection = "";
  promptState.sandboxed = false;
  promptState.skillPreload = false;
  promptState.profileBlocks = null;
  promptState.forceLoadedTools = [];
  promptState.bootstrapFiles.length = 0;
  promptState.skillsVisibility = {
    forceLoaded: [],
    hinted: [],
    discoverable: [],
  };
  jobState.orchestration = false;
  jobState.coordinator = false;
  jobState.jobs = [];
  jobState.tasks = [];
  jobState.runs = [];
  promptMocks.readDiskSafeguard.mockReset().mockResolvedValue({
    active: false,
    episodeId: null,
    enteredAtMs: null,
    updatedAtMs: null,
    recoverySamples: 0,
    triggerMounts: [],
  });
  promptMocks.getPromptConfig.mockReset().mockImplementation(async () => ({
    basePrompt: { mode: "custom" },
    plugin: {
      appendText: "",
      jobContext: false,
      prependText: "",
      skillPreload: promptState.skillPreload,
    },
  }));
  promptMocks.resolveAgentWorkspace.mockReset().mockImplementation(
    (agentId: string, options?: { runtimeWorkspaceDir?: unknown; config?: any }) =>
      typeof options?.runtimeWorkspaceDir === "string"
        ? options.runtimeWorkspaceDir
        : options?.config?.agents?.list?.find((entry: any) => entry.id === agentId)?.workspace ??
          `/workspaces/${agentId}`,
  );
  promptMocks.hasDynamicSurface.mockReset().mockReturnValue(false);
  promptMocks.resolveSkill.mockReset().mockImplementation(async (name: string) => {
    if (name !== "heal-diskspace") return undefined;
    return {
      content: "# Heal Disk Space\n\nOPERATOR-GATED RECOVERY BODY",
      skillFile: "/skills/heal-diskspace/SKILL.md",
    };
  });
});

describe("agent workspace selection", () => {
  it("uses the runtime-resolved workspace when the hook context has no config", async () => {
    const workspaceDir = "/custom/coordinator/workspace";

    await installPromptHandler()(
      { messages: [{ role: "user", content: "Hello" }] },
      {
        agentId: "coordinator",
        sessionKey: "agent:coordinator:main",
        workspaceDir,
      },
    );

    expect(promptMocks.resolveAgentWorkspace).toHaveBeenCalledWith(
      "coordinator",
      expect.objectContaining({ runtimeWorkspaceDir: workspaceDir }),
    );
    expect(promptMocks.getPromptConfig).toHaveBeenCalledWith(workspaceDir, "general");
  });
});

describe("sandbox prompt tool catalogue", () => {
  const context = {
    agentId: "jailbot",
    sessionKey: "agent:jailbot:main",
    config: {
      agents: {
        list: [
          {
            id: "jailbot",
            workspace: "/workspaces/jailbot",
          },
        ],
      },
    },
  };

  it("omits tool and toolset listings from a sandboxed agent's base prompt", async () => {
    promptState.sandboxed = true;

    const result = await installPromptHandler()(
      { messages: [{ role: "user", content: "Hello" }] },
      context,
    );

    expect(result.appendFinalSystemContext).not.toContain("## Available Tools");
    expect(result.appendFinalSystemContext).not.toContain("## Available Toolsets");
    expect(result.appendFinalSystemContext).not.toContain("TOOLSET CATALOGUE");
  });

  it("keeps tool and toolset listings for a non-sandboxed agent", async () => {
    const result = await installPromptHandler()(
      { messages: [{ role: "user", content: "Hello" }] },
      context,
    );

    expect(result.appendFinalSystemContext).toContain("## Available Tools");
    expect(result.appendFinalSystemContext).toContain("## Available Toolsets");
  });
});

describe("the base prompt blocks an agent's profile leaves out", () => {
  // No shipped profile leaves a block out yet (agents/agent-profiles/table.ts),
  // so the profile's answer is given here. Each case builds the prompt with
  // every block and then without one, and only that block goes.
  const context = {
    agentId: "assistant",
    sessionKey: "agent:assistant:aa:profile-blocks",
    config: { agents: { list: [{ id: "assistant", workspace: "/workspaces/assistant" }] } },
  };
  const ALL_BLOCKS = { cards: true, toolsetsTable: true, operatorCard: true, channelSkills: true, instructionFiles: true };
  const CARDS_LEAD = "## Cards";
  // The operator's card, which the base prompt places after ROLE.md's slot.
  const OPERATOR_CARD = "Keep what they tell you about themselves";

  async function builtWithout(block?: keyof typeof ALL_BLOCKS): Promise<string> {
    promptState.skillPreload = true;
    promptState.forceLoadedTools = [{ name: "ui_show" }];
    promptState.profileBlocks = block ? { ...ALL_BLOCKS, [block]: false } : ALL_BLOCKS;
    promptMocks.resolveSkill.mockImplementation(async (name: string) =>
      name === "channel-webchat"
        ? { content: "# Webchat Guidance", skillFile: "/skills/channel-webchat/SKILL.md" }
        : undefined,
    );
    promptState.bootstrapFiles.push("ROLE.md");
    registerOperatorCardFacts(() => ({ name: "Ada" }));
    const result = await installPromptHandler()({ prompt: "Hello", messages: [] }, context);
    return [result.systemPrompt, result.appendFinalSystemContext ?? ""].join("\n");
  }

  it("carries every block when the profile allows them all", async () => {
    const prompt = await builtWithout();

    expect(prompt).toContain("## Available Tools");
    expect(prompt).toContain("## Available Toolsets");
    expect(prompt).toContain(CARDS_LEAD);
    expect(prompt).toContain("# Webchat Guidance");
    expect(prompt).toContain(OPERATOR_CARD);
  });

  it("leaves out the toolsets table and keeps the hinted tools", async () => {
    const prompt = await builtWithout("toolsetsTable");

    expect(prompt).not.toContain("## Available Toolsets");
    expect(prompt).toContain("## Available Tools");
    expect(prompt).toContain(CARDS_LEAD);
    expect(prompt).toContain("# Webchat Guidance");
    expect(prompt).toContain(OPERATOR_CARD);
  });

  it("leaves out the cards guidance for an agent that holds ui_show", async () => {
    const prompt = await builtWithout("cards");

    expect(prompt).not.toContain(CARDS_LEAD);
    expect(prompt).toContain("## Available Toolsets");
    expect(prompt).toContain("# Webchat Guidance");
    expect(prompt).toContain(OPERATOR_CARD);
  });

  it("leaves out the chat-surface skills", async () => {
    const prompt = await builtWithout("channelSkills");

    expect(prompt).not.toContain("# Webchat Guidance");
    expect(promptMocks.resolveSkill).not.toHaveBeenCalledWith("channel-webchat", expect.anything());
    expect(prompt).toContain("## Available Toolsets");
    expect(prompt).toContain(CARDS_LEAD);
    expect(prompt).toContain(OPERATOR_CARD);
  });

  it("leaves out the operator's card", async () => {
    const prompt = await builtWithout("operatorCard");

    expect(prompt).not.toContain(OPERATOR_CARD);
    expect(prompt).toContain("## Available Toolsets");
    expect(prompt).toContain(CARDS_LEAD);
    expect(prompt).toContain("# Webchat Guidance");
  });

  it("leaves out the site and project instruction scopes, on top of the jail's and Engram's own rule", async () => {
    const { rendersInstructionHierarchy } = await import(
      "../../runtime/src/agents/prompt-config/instruction-files.js"
    );
    promptState.profileBlocks = ALL_BLOCKS;
    expect(rendersInstructionHierarchy({ agentId: "assistant", sandboxed: false })).toBe(true);
    expect(rendersInstructionHierarchy({ agentId: "assistant", sandboxed: true })).toBe(false);

    promptState.profileBlocks = { ...ALL_BLOCKS, instructionFiles: false };
    expect(rendersInstructionHierarchy({ agentId: "assistant", sandboxed: false })).toBe(false);
  });
});

describe("a profile row that cannot be read", () => {
  it("costs the turn nothing: the prompt is the one an agent with no row is given", async () => {
    const { closePlayerOneDb, getPlayerOneDb } = await import("../../runtime/src/player-one-db/database.js");
    const context = {
      agentId: "assistant",
      sessionKey: "agent:assistant:aa:profile-read-fails",
      config: { agents: { list: [{ id: "assistant", workspace: "/workspaces/assistant" }] } },
    };
    const event = { prompt: "Hello", messages: [] };
    closePlayerOneDb();
    try {
      const withTable = await installPromptHandler()(event, context);

      // A first boot whose migration threw before the table's step: 1p.db is
      // open and every read of agent_profiles throws. The read is inside the
      // hook, whose throw would leave the turn with no Player One prompt.
      getPlayerOneDb().exec("DROP TABLE agent_profiles");
      const withoutTable = await installPromptHandler()(event, context);

      expect(withoutTable).toEqual(withTable);
      expect(withoutTable.appendFinalSystemContext).toContain("## Available Toolsets");
    } finally {
      closePlayerOneDb();
    }
  });
});

describe("Site Assist skill scope", () => {
  const context = {
    agentId: "assistant",
    sessionKey: "agent:assistant:aa:site-assist-scope",
    config: {
      agents: {
        list: [
          {
            id: "assistant",
            workspace: "/workspaces/assistant",
          },
        ],
      },
    },
  };

  function enableChannelSkillFixtures(): void {
    promptState.skillPreload = true;
    promptMocks.resolveSkill.mockImplementation(async (name: string) => {
      if (name === "channel-webchat") {
        return {
          content: "# Webchat Guidance",
          skillFile: "/skills/channel-webchat/SKILL.md",
        };
      }
      if (name === "ui-assistant") {
        return {
          content: "# Site Assistant Guidance",
          skillFile: "/skills/ui-assistant/SKILL.md",
        };
      }
      return undefined;
    });
  }

  it("does not force-load ui-assistant for an ordinary webchat turn", async () => {
    enableChannelSkillFixtures();

    const result = await installPromptHandler()(
      { prompt: "Hello", messages: [{ role: "user", content: "Earlier message" }] },
      context,
    );

    expect(result.appendFinalSystemContext).toContain("# Webchat Guidance");
    expect(result.appendFinalSystemContext).not.toContain("# Site Assistant Guidance");
    expect(promptMocks.resolveSkill).not.toHaveBeenCalledWith("ui-assistant", expect.anything());
  });

  it("force-loads ui-assistant while the Site Assist surface is active", async () => {
    enableChannelSkillFixtures();
    promptMocks.hasDynamicSurface.mockReturnValue(true);

    const result = await installPromptHandler()(
      { prompt: "Help with this page", messages: [] },
      context,
    );

    expect(result.appendFinalSystemContext).toContain("# Webchat Guidance");
    expect(result.appendFinalSystemContext).toContain("# Site Assistant Guidance");
    expect(promptMocks.hasDynamicSurface).toHaveBeenCalledWith(context.sessionKey, "site-assist");
  });

  it("uses the current site-context marker when the presence attach is still in flight", async () => {
    enableChannelSkillFixtures();

    const result = await installPromptHandler()(
      {
        prompt: [
          "Help with routing",
          '<!-- site-context: {"path":"/admin/models","surface":"Admin \u203a Agent Models"} -->',
          "<!-- clientId:first-panel-send -->",
        ].join("\n"),
        messages: [],
      },
      context,
    );

    expect(result.appendFinalSystemContext).toContain("# Site Assistant Guidance");
  });

  it("does not reuse a historical marker after the panel closes", async () => {
    enableChannelSkillFixtures();

    const result = await installPromptHandler()(
      {
        prompt: "Continue in the full chat",
        messages: [
          {
            role: "user",
            content: 'Earlier panel turn\n<!-- site-context: {"path":"/admin/models"} -->',
          },
        ],
      },
      context,
    );

    expect(result.appendFinalSystemContext).not.toContain("# Site Assistant Guidance");
  });
});

describe("image requests", () => {
  it("leaves image intent to the model and its available tools", async () => {
    const result = await installPromptHandler()(
      {
        prompt: "Draw a dog",
        messages: [
          {
            role: "user",
            content: "I am curious where you draw the line.",
          },
        ],
      },
      {
        agentId: "assistant",
        sessionKey: "agent:assistant:aa:image-request",
        config: {
          agents: {
            list: [
              {
                id: "assistant",
                workspace: "/workspaces/assistant",
              },
            ],
          },
        },
      },
    );

    const prompt = [result.systemPrompt, result.appendFinalSystemContext]
      .filter(Boolean)
      .join("\n\n");
    expect(prompt).not.toContain("## Image Request Routing");
    expect(prompt).not.toContain("The latest user request is an image request");
  });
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
              workspace: "/workspaces/assistant",
            },
          ],
        },
      },
    };

    // The operator's zone line is the one zone the context names, and it is
    // the card's, not this host's.
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));

    vi.setSystemTime(new Date("2026-07-15T08:00:00.000Z"));
    const first = await buildPrompt(event, context);

    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    const second = await buildPrompt(event, context);

    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.appendFinalSystemContext).toBe(first.appendFinalSystemContext);
    expect(second.appendFinalSystemContext).toContain(
      "name=`Helper` | agent=`assistant` | ws=`/workspaces/assistant` | source=`webchat` | channel=`webchat`",
    );
    expect(second.appendFinalSystemContext).toContain("\nPlease use local times for the operator: Europe/Malta");
    expect(second.appendFinalSystemContext).not.toContain("tz=");
    expect(second.appendFinalSystemContext).not.toContain("now=");
  });

  it("starts with shared skills, keeps workspace skills at the tail, and puts primary memory last", async () => {
    const workspaceDir = nodePath.join(
      nodePath.parse(process.cwd()).root,
      "workspaces",
      "assistant",
    );
    promptState.skillPreload = true;
    promptState.primaryMemorySection = [
      "## Primary memory READ.md",
      "",
      "This is a copy of the READ.md from your primary memory system.",
      "",
      "Search decisions first.",
    ].join("\n");
    promptState.skillsVisibility = {
      forceLoaded: [
        {
          name: "assistant-core",
          content: "# Assistant-specific Core",
          path: nodePath.join(workspaceDir, "skills", "assistant-core", "SKILL.md"),
        },
        {
          name: "nano-loop",
          content: "# Shared Worker Loop",
          path: nodePath.join(
            nodePath.parse(process.cwd()).root,
            "state",
            "skills",
            "nano-loop",
            "SKILL.md",
          ),
        },
        {
          name: "nano-saving-memory",
          content: "# Direct Save Memory",
          path: nodePath.join(
            nodePath.parse(process.cwd()).root,
            "state",
            "skills",
            "nano-saving-memory",
            "SKILL.md",
          ),
        },
        {
          name: "nano-worker-responsibilities",
          content: "# Worker Responsibilities",
          path: nodePath.join(
            nodePath.parse(process.cwd()).root,
            "state",
            "skills-worker",
            "nano-worker-responsibilities",
            "SKILL.md",
          ),
          promptScope: "role",
        },
      ],
      hinted: [],
      discoverable: [],
    };
    promptMocks.resolveSkill.mockImplementation(async (name: string) => {
      if (name === "channel-webchat") {
        return {
          content: "# Webchat Guidance",
          skillFile: nodePath.join(
            nodePath.parse(process.cwd()).root,
            "state",
            "skills",
            name,
            "SKILL.md",
          ),
        };
      }
      return undefined;
    });

    const result = await installPromptHandler()(
      { messages: [{ role: "user", content: "Hello" }] },
      {
        agentId: "assistant",
        sessionKey: "agent:assistant:main",
        config: {
          agents: {
            list: [
              {
                id: "assistant",
                workspace: workspaceDir,
              },
            ],
          },
        },
      },
    );

    // Every force-loaded file now opens with its own `## <name>` header (0.3.238),
    // so the worker loop is the first file rather than the first byte.
    expect(result.systemPrompt.startsWith("## ")).toBe(true);
    expect(result.systemPrompt.indexOf("# Shared Worker Loop")).toBeGreaterThan(0);
    expect(result.systemPrompt.indexOf("# Direct Save Memory")).toBeLessThan(
      result.systemPrompt.indexOf("## System paths"),
    );
    expect(result.systemPrompt).not.toContain("# Worker Responsibilities");
    expect(result.systemPrompt).not.toContain("# Webchat Guidance");
    expect(result.systemPrompt).not.toContain("## Agent workspace");
    expect(result.appendFinalSystemContext).toContain("# Worker Responsibilities");
    expect(result.appendFinalSystemContext).toContain("# Webchat Guidance");
    expect(result.appendFinalSystemContext).toContain("## Agent workspace");
    expect(result.appendFinalSystemContext!.indexOf("# Worker Responsibilities")).toBeLessThan(
      result.appendFinalSystemContext!.indexOf("# Webchat Guidance"),
    );
    expect(result.appendFinalSystemContext!.indexOf("# Webchat Guidance")).toBeLessThan(
      result.appendFinalSystemContext!.indexOf("## Agent workspace"),
    );
    expect(result.appendFinalSystemContext).toContain("## Runtime");
    expect(result.systemPrompt).not.toContain("# Assistant-specific Core");
    expect(result.systemPrompt).not.toContain("## Primary memory READ.md");
    expect(result.appendFinalSystemContext).toContain("# Assistant-specific Core");
    expect(result.appendFinalSystemContext).toContain("## Primary memory READ.md");
    expect(result.appendFinalSystemContext!.indexOf("# Assistant-specific Core")).toBeLessThan(
      result.appendFinalSystemContext!.indexOf("## Primary memory READ.md"),
    );
    expect(result.appendFinalSystemContext?.trim().endsWith("Search decisions first.")).toBe(true);
  });
});

describe("low-disk safeguard prompt", () => {
  const event = { messages: [{ role: "user", content: "Continue" }] };
  const contextFor = (agentId: string) => ({
    agentId,
    sessionKey: `agent:${agentId}:main`,
    config: {
      agents: {
        default: "owner",
        list: [
          { id: "owner", workspace: "/workspaces/owner" },
          {
            id: "assistant",
            workspace: "/workspaces/assistant",
          },
        ],
      },
    },
  });

  it("force-loads heal-diskspace for the configured default agent with preload disabled and a custom base", async () => {
    promptState.customBase = "# Operator Custom Base";
    promptMocks.readDiskSafeguard.mockResolvedValue({
      active: true,
      episodeId: "disk-episode-1",
      enteredAtMs: 1,
      updatedAtMs: 2,
      recoverySamples: 0,
      triggerMounts: [
        {
          path: "/data/state",
          label: "state",
          totalBytes: 10 * 1024 ** 3,
          freeBytes: 100 * 1024 ** 2,
          fraction: 0.99,
        },
      ],
    });

    const result = await installPromptHandler()(event, contextFor("owner"));

    // The safeguard flips with disk state, so it rides the model-bound tail and
    // the cached base stays byte-identical whatever the disk does (#867). The
    // host rules lead a custom base, here the bundled guard alone.
    expect(result.systemPrompt).toBe(`${renderHostRuleBlocks([])}\n\n# Operator Custom Base`);
    expect(result.appendTrailingModelContext).toContain("Low-disk safeguard (mandatory)");
    expect(result.appendTrailingModelContext).toContain(
      "Cached entry reading: state: 100 MiB free of 10 GiB (0.98% free).",
    );
    expect(result.appendTrailingModelContext).toContain("OPERATOR-GATED RECOVERY BODY");
    expect(promptMocks.resolveSkill).toHaveBeenCalledWith(
      "heal-diskspace",
      expect.objectContaining({ agentId: "owner" }),
    );
  });

  it("does not force-load heal-diskspace when the safeguard is inactive", async () => {
    promptState.customBase = "# Operator Custom Base";

    const result = await installPromptHandler()(event, contextFor("owner"));

    expect(result.systemPrompt).toBe(`${renderHostRuleBlocks([])}\n\n# Operator Custom Base`);
    expect(promptMocks.resolveSkill).not.toHaveBeenCalled();
  });

  it("does not read or load the safeguard for a non-default agent", async () => {
    promptState.customBase = "# Assistant Custom Base";
    promptMocks.readDiskSafeguard.mockResolvedValue({ active: true });

    const result = await installPromptHandler()(event, contextFor("assistant"));

    expect(result.systemPrompt).toBe(`${renderHostRuleBlocks([])}\n\n# Assistant Custom Base`);
    expect(promptMocks.readDiskSafeguard).not.toHaveBeenCalled();
    expect(promptMocks.resolveSkill).not.toHaveBeenCalled();
  });
});

// #631. A coordinator's job counters are recomputed from the database every
// turn. In the cached system block they invalidated every message token behind
// them -- 41 characters at 98.9% of the prompt rewrote a 730,000-token cache
// entry on a live tenant. They belong in the model-bound message tail instead.
describe("open operator questions in a channel conversation", () => {
  it("ride the model-bound tail, never the cached prompt, for the chat they were delivered into", async () => {
    promptState.customBase = "# Operator Custom Base";
    promptMocks.renderOpenOperatorQuestions.mockImplementation((sessionKey: string) =>
      sessionKey === "agent:owner:main" ? "## Open questions to the operator in this conversation\n1. Request op_1" : "",
    );
    const context = {
      agentId: "owner",
      sessionKey: "agent:owner:main",
      config: { agents: { default: "owner", list: [{ id: "owner", workspace: "/workspaces/owner" }] } },
    };

    const result = await installPromptHandler()({ messages: [{ role: "user", content: "yes" }] }, context);

    expect(promptMocks.renderOpenOperatorQuestions).toHaveBeenCalledWith("agent:owner:main");
    expect(result.appendTrailingQuotedContext).toContain("## Open questions to the operator in this conversation");
    expect(result.systemPrompt).not.toContain("Open questions to the operator");
    expect(result.appendFinalSystemContext ?? "").not.toContain("Open questions to the operator");
    promptMocks.renderOpenOperatorQuestions.mockReset().mockReturnValue("");
  });

  it("ride the tail on the default prompt path too", async () => {
    promptMocks.renderOpenOperatorQuestions.mockImplementation((sessionKey: string) =>
      sessionKey === "agent:owner:main" ? "## Open questions to the operator in this conversation\n1. Request op_1" : "",
    );
    const context = {
      agentId: "owner",
      sessionKey: "agent:owner:main",
      config: { agents: { default: "owner", list: [{ id: "owner", workspace: "/workspaces/owner" }] } },
    };

    const result = await installPromptHandler()({ messages: [{ role: "user", content: "yes" }] }, context);

    expect(result.appendTrailingQuotedContext).toContain("## Open questions to the operator in this conversation");
    expect(result.appendFinalSystemContext ?? "").not.toContain("Open questions to the operator");
    promptMocks.renderOpenOperatorQuestions.mockReset().mockReturnValue("");
  });
});

// The todo list survives a compaction on the session row; this line is what
// tells the model afterwards that items are still open. The count moves as
// items close, so it rides the tail and never the cached prompt.
describe("the open todo count", () => {
  const TODO_LINE = "Todo: 2 open (1 in progress). The `todo` tool's view action lists them.";
  const context = {
    agentId: "owner",
    sessionKey: "agent:owner:main",
    config: { agents: { default: "owner", list: [{ id: "owner", workspace: "/workspaces/owner" }] } },
  };
  afterEach(() => {
    promptMocks.readOpenTodosLine.mockReset().mockReturnValue("");
  });

  it("rides the model-bound tail on the default prompt path, never the cached prompt", async () => {
    promptMocks.readOpenTodosLine.mockImplementation((sessionKey: string) =>
      sessionKey === "agent:owner:main" ? TODO_LINE : "",
    );

    const result = await installPromptHandler()({ messages: [{ role: "user", content: "next" }] }, context);

    expect(promptMocks.readOpenTodosLine).toHaveBeenCalledWith("agent:owner:main", "owner");
    expect(result.appendTrailingModelContext).toContain(TODO_LINE);
    expect(result.systemPrompt).not.toContain("Todo: 2 open");
    expect(result.appendFinalSystemContext ?? "").not.toContain("Todo: 2 open");
  });

  it("rides the tail on a custom base prompt too", async () => {
    promptState.customBase = "# Operator Custom Base";
    promptMocks.readOpenTodosLine.mockReturnValue(TODO_LINE);

    const result = await installPromptHandler()({ messages: [{ role: "user", content: "next" }] }, context);

    expect(result.appendTrailingModelContext).toContain(TODO_LINE);
    expect(result.systemPrompt).not.toContain("Todo: 2 open");
  });

  it("adds nothing to the tail when no item is open", async () => {
    const result = await installPromptHandler()({ messages: [{ role: "user", content: "next" }] }, context);

    expect(result.appendTrailingModelContext ?? "").not.toContain("Todo:");
  });
});

describe("job context stays out of the cached system prompt", () => {
  const JOB_ID = "job-1";
  const SESSION_KEY = `agent:coordinator:subagent:job-${JOB_ID}-run-1`;

  const standUpJob = () => {
    jobState.orchestration = true;
    jobState.coordinator = true;
    jobState.jobs = [
      {
        id: JOB_ID,
        title: "Rollout",
        runs: [],
        team: { coordinator: { agentId: "coordinator", sessionKey: SESSION_KEY }, config: {} },
      },
    ];
  };

  const buildTurn = async () =>
    await installPromptHandler()(
      // A non-empty history makes this a later turn, which is the shape that
      // renders counters rather than the one-off first-turn brief.
      { messages: [{ role: "user", content: "carry on" }] },
      { agentId: "coordinator", sessionKey: SESSION_KEY, workspaceDir: "/workspaces/coordinator" },
    );

  beforeEach(() => {
    promptMocks.getPromptConfig.mockImplementation(async () => ({
      basePrompt: { mode: "custom" },
      plugin: { appendText: "", jobContext: true, prependText: "", skillPreload: false },
    }));
  });

  it("delivers the counters at the message tail, never in the system block", async () => {
    standUpJob();
    jobState.tasks = [{ status: "pending" }, { status: "done" }];

    const result: any = await buildTurn();

    expect(result.appendTrailingQuotedContext).toContain('[Job "Rollout"');
    expect(result.appendTrailingQuotedContext).toContain("1 pending");
    expect(result.appendTrailingQuotedContext).toContain("1 done");
    // The counters must appear in NEITHER cached system section.
    expect(result.appendFinalSystemContext ?? "").not.toContain('[Job "Rollout"');
    expect(result.systemPrompt ?? "").not.toContain('[Job "Rollout"');
  });

  it("moves the counters when task state changes, leaving the system block byte-identical", async () => {
    standUpJob();
    jobState.tasks = [{ status: "pending" }];
    const before: any = await buildTurn();

    // One task transitions -- the change that used to cost a full cache rewrite.
    jobState.tasks = [{ status: "claimed" }];
    const after: any = await buildTurn();

    expect(after.appendTrailingQuotedContext).not.toEqual(before.appendTrailingQuotedContext);
    expect(before.appendTrailingQuotedContext).toContain("1 pending, 0 in progress");
    expect(after.appendTrailingQuotedContext).toContain("0 pending, 1 in progress");
    // Nor the rules at the end of the messages.
    expect(after.appendTrailingModelContext).toEqual(before.appendTrailingModelContext);
    // The cached halves must not have moved at all.
    expect(after.systemPrompt).toEqual(before.systemPrompt);
    expect(after.appendFinalSystemContext).toEqual(before.appendFinalSystemContext);
  });

  it("adds no job counters for an agent with no job", async () => {
    const result: any = await installPromptHandler()(
      { messages: [{ role: "user", content: "hello" }] },
      { agentId: "general", sessionKey: "agent:general:main", workspaceDir: "/workspaces/general" },
    );

    expect(result.appendTrailingModelContext ?? "").not.toContain("[Job ");
    expect(result.appendTrailingQuotedContext ?? "").not.toContain("[Job ");
    // The tail is not empty, though: the surface block shares it since the
    // ruling of 2026-09-11.
    expect(result.appendTrailingQuotedContext).toBe("[Active surfaces: webchat]");
  });
});

describe("the host rules", () => {
  const event = { messages: [{ role: "user", content: "Hello" }] };
  const contextFor = (agentId: string) => ({
    agentId,
    sessionKey: `agent:${agentId}:main`,
    config: {
      agents: {
        list: [
          { id: "assistant", workspace: "/workspaces/assistant" },
          { id: "helper", workspace: "/workspaces/helper" },
        ],
      },
    },
  });
  let packageBase: string;

  beforeEach(() => {
    packageBase = mkdtempSync(nodePath.join(tmpdir(), "prompt-builder-package-"));
  });

  afterEach(() => {
    rmSync(packageBase, { recursive: true, force: true });
  });

  const installFixturePackage = () =>
    setOperatorExtensionsForTest({
      dirs: [packageBase],
      packages: [writeHostRulesPackage(packageBase), operatorPackageStub("zeta-tools")],
      refused: [],
    });

  it("lead the shared cached prefix when skill preload is off, byte-identical for every agent", async () => {
    installFixturePackage();
    const build = installPromptHandler();

    const assistant = await build(event, contextFor("assistant"));
    const helper = await build(event, contextFor("helper"));
    const again = await build(event, contextFor("assistant"));

    expect(assistant.systemPrompt.startsWith(`${FIXTURE_HOST_RULES}\n\n`)).toBe(true);
    // No host path and no version: the block is part of the cache key.
    expect(assistant.systemPrompt).not.toContain(packageBase);
    expect(assistant.systemPrompt).not.toContain("1.0.0");
    // A package that adds nothing adds nothing.
    expect(assistant.systemPrompt).not.toContain("zeta-tools");
    expect(helper.systemPrompt).toBe(assistant.systemPrompt);
    expect(again.systemPrompt).toBe(assistant.systemPrompt);
    expect(assistant.appendFinalSystemContext ?? "").not.toContain(FIXTURE_STRICT_GUARD);
    expect(assistant.appendTrailingModelContext ?? "").not.toContain(FIXTURE_STRICT_GUARD);
  });

  it("lead a sandboxed agent's shared prefix when skill preload is off", async () => {
    installFixturePackage();
    promptState.sandboxed = true;

    const result = await installPromptHandler()(event, contextFor("assistant"));

    expect(result.systemPrompt.startsWith(`${FIXTURE_HOST_RULES}\n\n`)).toBe(true);
  });

  it("lead an agent's custom base prompt, which carries no force-loaded skills", async () => {
    installFixturePackage();
    promptState.customBase = "# Operator Custom Base";

    const result = await installPromptHandler()(event, contextFor("assistant"));

    expect(result.systemPrompt).toBe(`${FIXTURE_HOST_RULES}\n\n# Operator Custom Base`);
  });

  it("render once on the standard path, where the force-loaded skills carry them", async () => {
    installFixturePackage();
    promptState.skillPreload = true;
    promptState.skillsVisibility = {
      forceLoaded: [
        {
          name: "nano-guard",
          content: `---\nname: nano-guard\n---\n\n${FIXTURE_STRICT_GUARD}`,
          path: `${packageBase}/acme-cloud/skill-data/nano-guard/SKILL.md`,
          promptScope: "shared",
        },
      ],
      hinted: [],
      discoverable: [],
    };

    const result = await installPromptHandler()(event, contextFor("assistant"));
    const whole = `${result.systemPrompt}\n\n${result.appendFinalSystemContext ?? ""}`;

    expect(whole.split(FIXTURE_STRICT_GUARD)).toHaveLength(2);
    expect(whole).not.toContain("ACME HOSTING");
  });

  it("are the bundled guard alone when the install has no packages, or packages that add nothing", async () => {
    const without = await installPromptHandler()(event, contextFor("assistant"));
    setOperatorExtensionsForTest({ dirs: [], packages: [operatorPackageStub("zeta-tools")], refused: [] });
    const withEmptyPackage = await installPromptHandler()(event, contextFor("assistant"));

    expect(without.systemPrompt.startsWith(`${renderHostRuleBlocks([])}\n\n`)).toBe(true);
    expect(withEmptyPackage.systemPrompt).toBe(without.systemPrompt);
  });
});
