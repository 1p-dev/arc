import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../../agents/auth-profiles.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../../agents/context-cache.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flagModelUnavailable, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { FAST_MODE_HARNESS_TEXT } from "../../config/sessions/chat-fast-mode.js";
import { appendModelFitRefusalSystemEntry } from "../../gateway/system-entry.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { handleDirectiveOnly } from "./directive-handling.impl.js";
import { parseInlineDirectives } from "./directive-handling.js";
import { resolveModelSelectionFromDirective } from "./directive-handling.model-selection.js";
import { maybeHandleModelDirectiveInfo } from "./directive-handling.model.js";
import { persistInlineDirectives } from "./directive-handling.persist.js";
import { applyInlineDirectiveOverrides } from "./get-reply-directives-apply.js";

// Mock dependencies for directive handling persistence.
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentConfig: vi.fn(() => ({})),
  resolveAgentDir: vi.fn(() => "/tmp/agent"),
  resolveSessionAgentId: vi.fn(() => "main"),
}));

vi.mock("../../agents/sandbox.js", () => ({
  resolveSandboxRuntimeStatus: vi.fn(() => ({ sandboxed: false })),
}));

vi.mock("../../config/sessions.js", () => ({
  updateSessionStore: vi.fn(async () => {}),
  upsertSessionStoreEntry: vi.fn(async () => {}),
  mutateSessionStoreEntry: vi.fn(async () => {}),
  // Read at module load by the chat title authority, reached through the
  // session index; never called here.
  SessionStore: {},
}));

vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEvent: vi.fn(),
}));

vi.mock("../../gateway/system-entry.js", () => ({
  appendModelFitRefusalSystemEntry: vi.fn(async () => ({ ok: true })),
}));

const TEST_AGENT_DIR = "/tmp/agent";

function baseAliasIndex(): ModelAliasIndex {
  return { byAlias: new Map(), byKey: new Map() };
}

function baseConfig(): PlayerOneConfig {
  return {
    commands: { text: true },
    agents: { defaults: {} },
  } as unknown as PlayerOneConfig;
}

beforeEach(() => {
  vi.mocked(appendModelFitRefusalSystemEntry).mockReset();
  vi.mocked(appendModelFitRefusalSystemEntry).mockResolvedValue({ ok: true });
  vi.mocked(enqueueSystemEvent).mockClear();
  clearRuntimeAuthProfileStoreSnapshots();
  replaceRuntimeAuthProfileStoreSnapshots([
    {
      agentDir: TEST_AGENT_DIR,
      store: { version: 1, profiles: {} },
    },
  ]);
});

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  clearRuntimeAuthProfileStoreSnapshots();
});

function setAuthProfiles(profiles: Record<string, { type: "api_key"; provider: string; key: string }>) {
  replaceRuntimeAuthProfileStoreSnapshots([
    {
      agentDir: TEST_AGENT_DIR,
      store: { version: 1, profiles },
    },
  ]);
}

function resolveModelSelectionForCommand(params: {
  command: string;
  allowedModelKeys: Set<string>;
  allowedModelCatalog: Array<{ provider: string; id: string }>;
}) {
  return resolveModelSelectionFromDirective({
    directives: parseInlineDirectives(params.command),
    cfg: { commands: { text: true } } as unknown as PlayerOneConfig,
    agentDir: TEST_AGENT_DIR,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-5",
    aliasIndex: baseAliasIndex(),
    allowedModelKeys: params.allowedModelKeys,
    allowedModelCatalog: params.allowedModelCatalog,
    provider: "anthropic",
  });
}

async function resolveModelInfoReply(overrides: Partial<Parameters<typeof maybeHandleModelDirectiveInfo>[0]> = {}) {
  return maybeHandleModelDirectiveInfo({
    directives: parseInlineDirectives("/model"),
    cfg: baseConfig(),
    agentDir: TEST_AGENT_DIR,
    activeAgentId: "main",
    provider: "anthropic",
    model: "claude-opus-4-5",
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-5",
    aliasIndex: baseAliasIndex(),
    allowedModelCatalog: [],
    resetModelOverride: false,
    ...overrides,
  });
}

describe("/model chat UX", () => {
  it("shows summary for /model with no args", async () => {
    const reply = await resolveModelInfoReply();

    expect(reply?.text).toContain("Current:");
    expect(reply?.text).toContain("Browse: `/models` (providers) or `/models <provider>` (models)");
    expect(reply?.text).toContain("Switch: `/model <provider/model>`");
  });

  it("shows active runtime model when different from selected model", async () => {
    const reply = await resolveModelInfoReply({
      provider: "fireworks",
      model: "fireworks/minimax-m2p5",
      defaultProvider: "fireworks",
      defaultModel: "fireworks/minimax-m2p5",
      sessionEntry: {
        modelProvider: "deepinfra",
        model: "moonshotai/Kimi-K2.5",
      },
    });

    expect(reply?.text).toContain("Current: fireworks/minimax-m2p5 (selected)");
    expect(reply?.text).toContain("Active: deepinfra/moonshotai/Kimi-K2.5 (runtime)");
  });

  it("auto-applies closest match for typos", () => {
    const directives = parseInlineDirectives("/model anthropic/claud-opus-4-5");
    const cfg = { commands: { text: true } } as unknown as PlayerOneConfig;

    const resolved = resolveModelSelectionFromDirective({
      directives,
      cfg,
      agentDir: "/tmp/agent",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5"]),
      allowedModelCatalog: [{ provider: "anthropic", id: "claude-opus-4-5" }],
      provider: "anthropic",
    });

    expect(resolved.modelSelection).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-5",
      isDefault: true,
    });
    expect(resolved.errorText).toBeUndefined();
  });

  it("rejects numeric /model selections with a guided error", () => {
    const resolved = resolveModelSelectionForCommand({
      command: "/model 99",
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-4o"]),
      allowedModelCatalog: [],
    });

    expect(resolved.modelSelection).toBeUndefined();
    expect(resolved.errorText).toContain("Numeric model selection is not supported in chat.");
    expect(resolved.errorText).toContain("Browse: `/models` or `/models <provider>`");
    expect(resolved.errorText).toContain("Switch: `/model <provider/model>`");
  });

  it("refuses a /model pin on an ignored model with the one calm sentence (ruling 25)", () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "directive-model-ignored-"));
    setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
    try {
      flagModelUnavailable({
        modelKey: "anthropic/claude-opus-4-5",
        reason: "operator_ignored",
        catalogSignature: "",
      });
      const resolved = resolveModelSelectionForCommand({
        command: "/model anthropic/claude-opus-4-5",
        allowedModelKeys: new Set(["anthropic/claude-opus-4-5"]),
        allowedModelCatalog: [],
      });

      expect(resolved.modelSelection).toBeUndefined();
      expect(resolved.refusal).toMatchObject({ kind: "MODEL_IGNORED", candidate: "anthropic/claude-opus-4-5" });
    } finally {
      setRoutingDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("refuses a /model pin on a switched-off provider with the one calm sentence (#488)", () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "directive-provider-off-"));
    setProvidersDbPathForTests(path.join(dbDir, "providers.db"));
    try {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
      const resolved = resolveModelSelectionForCommand({
        command: "/model anthropic/claude-opus-4-5",
        allowedModelKeys: new Set(["anthropic/claude-opus-4-5"]),
        allowedModelCatalog: [],
      });

      expect(resolved.modelSelection).toBeUndefined();
      expect(resolved.refusal).toMatchObject({
        kind: "PROVIDER_SWITCHED_OFF",
        message:
          'Provider "anthropic" is switched off. Re-enable it under Admin → Accounts & Pools to use "anthropic/claude-opus-4-5".',
      });
    } finally {
      setProvidersDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  it("refuses image-generation specialists (chat: unsupported) for chat selection", () => {
    const resolved = resolveModelSelectionForCommand({
      command: "/model google/gemini-3-pro-image",
      allowedModelKeys: new Set(),
      allowedModelCatalog: [],
    });

    expect(resolved.modelSelection).toBeUndefined();
    expect(resolved.refusal?.message).toContain("specialist");
    expect(resolved.refusal?.candidate).toBe("google/gemini-3-pro-image");
  });

  it("refuses the OpenAI image model for chat selection, superseded id included", () => {
    for (const id of ["gpt-image-2", "gpt-image-1"]) {
      const resolved = resolveModelSelectionForCommand({
        command: `/model openai/${id}`,
        allowedModelKeys: new Set(),
        allowedModelCatalog: [],
      });

      expect(resolved.modelSelection, id).toBeUndefined();
      expect(resolved.refusal?.message, id).toContain("can't run chats or agents");
    }
  });

  it("treats explicit default /model selection as resettable default", () => {
    const resolved = resolveModelSelectionForCommand({
      command: "/model anthropic/claude-opus-4-5",
      allowedModelKeys: new Set(["anthropic/claude-opus-4-5", "openai/gpt-4o"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "anthropic",
      model: "claude-opus-4-5",
      isDefault: true,
    });
  });

  it("keeps openrouter provider/model split for exact selections", () => {
    const resolved = resolveModelSelectionForCommand({
      command: "/model openrouter/anthropic/claude-opus-4-5",
      allowedModelKeys: new Set(["openrouter/anthropic/claude-opus-4-5"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-opus-4-5",
      isDefault: false,
    });
  });

  it("keeps cloudflare @cf model segments for exact selections", () => {
    const resolved = resolveModelSelectionForCommand({
      command: "/model openai/@cf/openai/gpt-oss-20b",
      allowedModelKeys: new Set(["openai/@cf/openai/gpt-oss-20b"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "openai",
      model: "@cf/openai/gpt-oss-20b",
      isDefault: false,
    });
  });

  it("treats @YYYYMMDD as a profile override when that profile exists for the resolved provider", () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const resolved = resolveModelSelectionForCommand({
      command: "/model openai/gpt-4o@20251001",
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "openai",
      model: "gpt-4o",
      isDefault: false,
    });
    expect(resolved.profileOverride).toBe("20251001");
  });

  it("supports alias selections with numeric auth-profile overrides", () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const aliasIndex: ModelAliasIndex = {
      byAlias: new Map([["gpt", { alias: "gpt", ref: { provider: "openai", model: "gpt-4o" } }]]),
      byKey: new Map([["openai/gpt-4o", ["gpt"]]]),
    };

    const resolved = resolveModelSelectionFromDirective({
      directives: parseInlineDirectives("/model gpt@20251001"),
      cfg: { commands: { text: true } } as unknown as PlayerOneConfig,
      agentDir: "/tmp/agent",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex,
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      allowedModelCatalog: [],
      provider: "anthropic",
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "openai",
      model: "gpt-4o",
      isDefault: false,
      alias: "gpt",
    });
    expect(resolved.profileOverride).toBe("20251001");
  });

  it("supports providerless allowlist selections with numeric auth-profile overrides", () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const resolved = resolveModelSelectionForCommand({
      command: "/model gpt-4o@20251001",
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "openai",
      model: "gpt-4o",
      isDefault: false,
    });
    expect(resolved.profileOverride).toBe("20251001");
  });

  it("keeps @YYYYMMDD as part of the model when the stored numeric profile is for another provider", () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-test",
      },
    });

    const resolved = resolveModelSelectionForCommand({
      command: "/model custom/vertex-ai_claude-haiku-4-5@20251001",
      allowedModelKeys: new Set(["custom/vertex-ai_claude-haiku-4-5@20251001"]),
      allowedModelCatalog: [],
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "custom",
      model: "vertex-ai_claude-haiku-4-5@20251001",
      isDefault: false,
    });
    expect(resolved.profileOverride).toBeUndefined();
  });

  it("persists inferred numeric auth-profile overrides for mixed-content messages", async () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const directives = parseInlineDirectives("/model openai/gpt-4o@20251001 hello");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    } as SessionEntry;
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys: new Set(["openai/gpt-4o", "openai/gpt-4o@20251001"]),
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe("20251001");
  });

  it("persists alias-based numeric auth-profile overrides for mixed-content messages", async () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const aliasIndex: ModelAliasIndex = {
      byAlias: new Map([["gpt", { alias: "gpt", ref: { provider: "openai", model: "gpt-4o" } }]]),
      byKey: new Map([["openai/gpt-4o", ["gpt"]]]),
    };
    const directives = parseInlineDirectives("/model gpt@20251001 hello");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    } as SessionEntry;
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex,
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe("20251001");
  });

  it("persists providerless numeric auth-profile overrides for mixed-content messages", async () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const directives = parseInlineDirectives("/model gpt-4o@20251001 hello");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    } as SessionEntry;
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe("20251001");
  });

  it("persists explicit auth profiles after @YYYYMMDD version suffixes in mixed-content messages", async () => {
    setAuthProfiles({
      work: {
        type: "api_key",
        provider: "custom",
        key: "sk-test",
      },
    });

    const directives = parseInlineDirectives("/model custom/vertex-ai_claude-haiku-4-5@20251001@work hello");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    } as SessionEntry;
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys: new Set(["custom/vertex-ai_claude-haiku-4-5@20251001"]),
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("custom");
    expect(sessionEntry.modelOverride).toBe("vertex-ai_claude-haiku-4-5@20251001");
    expect(sessionEntry.authProfileOverride).toBe("work");
  });

  it("ignores invalid mixed-content model directives during persistence", async () => {
    setAuthProfiles({
      "20251001": {
        type: "api_key",
        provider: "openai",
        key: "sk-test",
      },
    });

    const directives = parseInlineDirectives("/model 99 hello");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      providerOverride: "openai",
      modelOverride: "gpt-4o",
      authProfileOverride: "20251001",
      authProfileOverrideSource: "user",
    } as SessionEntry;
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    const persisted = await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys: new Set(["openai/gpt-4o"]),
      provider: "openai",
      model: "gpt-4o",
      initialModelLabel: "openai/gpt-4o",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
    });

    expect(persisted.provider).toBe("openai");
    expect(persisted.model).toBe("gpt-4o");
    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe("20251001");
    expect(sessionEntry.authProfileOverrideSource).toBe("user");
  });
});

describe("persistInlineDirectives /model context-window guard (old tracker #67)", () => {
  // The guard refuses mid-session model switches whose candidate window
  // can't hold the current thread (with 15% margin). Lookup is via the
  // runtime context-token cache, which we prime per test.
  const aliasIndex: ModelAliasIndex = {
    byAlias: new Map(),
    byKey: new Map(),
  };

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.clear();
    vi.mocked(enqueueSystemEvent).mockClear();
  });

  it("refuses the switch and emits a refusal event when the candidate window is too small", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("gpt-5.4", 128_000);
    const directives = parseInlineDirectives("/model openai-codex/gpt-5.4");
    const sessionEntry: SessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      inputTokens: 180_000,
      usageModelProvider: "openai-codex",
      usageModel: "gpt-5.4",
    };
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      aliasIndex,
      allowedModelKeys: new Set(["openai-codex/gpt-5.4"]),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      initialModelLabel: "anthropic/claude-sonnet-4-6",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    // Override must NOT be applied.
    expect(sessionEntry.providerOverride).toBeUndefined();
    expect(sessionEntry.modelOverride).toBeUndefined();

    expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:dm:1",
        refusal: {
          kind: "MODEL_TOO_SMALL",
          candidate: "openai-codex/gpt-5.4",
          candidateContextWindow: 128_000,
          required: 180_000,
        },
      }),
    );
    expect(enqueueSystemEvent).not.toHaveBeenCalledWith(expect.stringContaining("Can't switch"), expect.anything());
  });

  it("allows the switch when the candidate window comfortably holds the thread", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("claude-opus-4-7", 1_000_000);
    const directives = parseInlineDirectives("/model anthropic/claude-opus-4-7");
    const sessionEntry: SessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      inputTokens: 180_000,
      usageModelProvider: "anthropic",
      usageModel: "claude-opus-4-7",
    };
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      aliasIndex,
      allowedModelKeys: new Set(["anthropic/claude-opus-4-7"]),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      initialModelLabel: "anthropic/claude-sonnet-4-6",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("anthropic");
    expect(sessionEntry.modelOverride).toBe("claude-opus-4-7");
  });

  it("allows the switch on a fresh session (no inputTokens recorded yet)", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("gpt-5.4", 128_000);
    const directives = parseInlineDirectives("/model openai-codex/gpt-5.4");
    const sessionEntry: SessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    };
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      aliasIndex,
      allowedModelKeys: new Set(["openai-codex/gpt-5.4"]),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      initialModelLabel: "anthropic/claude-sonnet-4-6",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("openai-codex");
    expect(sessionEntry.modelOverride).toBe("gpt-5.4");
  });

  it("allows the switch when the candidate's context window is unknown (cache miss)", async () => {
    // Cache is empty -> lookup returns undefined -> guard is lenient.
    const directives = parseInlineDirectives("/model openai-codex/gpt-5.4");
    const sessionEntry: SessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      inputTokens: 180_000,
      usageModelProvider: "openai-codex",
      usageModel: "gpt-5.4",
    };
    const sessionStore = { "agent:main:dm:1": sessionEntry };

    await persistInlineDirectives({
      directives,
      effectiveModelDirective: directives.rawModelDirective,
      cfg: baseConfig(),
      agentDir: TEST_AGENT_DIR,
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:dm:1",
      storePath: undefined,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      aliasIndex,
      allowedModelKeys: new Set(["openai-codex/gpt-5.4"]),
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      initialModelLabel: "anthropic/claude-sonnet-4-6",
      formatModelSwitchEvent: (label) => label,
      agentCfg: baseConfig().agents?.defaults,
      surface: "webchat",
    });

    expect(sessionEntry.providerOverride).toBe("openai-codex");
    expect(sessionEntry.modelOverride).toBe("gpt-5.4");
  });
});

describe("handleDirectiveOnly model persist behavior (fixes #1435)", () => {
  const allowedModelKeys = new Set(["anthropic/claude-opus-4-5", "openai/gpt-4o"]);
  const allowedModelCatalog = [
    { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
  ];
  const sessionKey = "agent:main:dm:1";
  const storePath = "/tmp/sessions.json";

  type HandleParams = Parameters<typeof handleDirectiveOnly>[0];

  function createSessionEntry(overrides?: Partial<SessionEntry>): SessionEntry {
    return {
      sessionId: "s1",
      updatedAt: Date.now(),
      ...overrides,
    };
  }

  function createHandleParams(overrides: Partial<HandleParams>): HandleParams {
    const entryOverride = overrides.sessionEntry;
    const storeOverride = overrides.sessionStore;
    const entry = entryOverride ?? createSessionEntry();
    const store = storeOverride ?? ({ [sessionKey]: entry } as const);
    const { sessionEntry: _ignoredEntry, sessionStore: _ignoredStore, ...rest } = overrides;

    return {
      cfg: baseConfig(),
      directives: rest.directives ?? parseInlineDirectives(""),
      sessionKey,
      storePath,
      elevatedEnabled: false,
      elevatedAllowed: false,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys,
      allowedModelCatalog,
      resetModelOverride: false,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => `Switched to ${label}`,
      ...rest,
      sessionEntry: entry,
      sessionStore: store,
    };
  }

  it("shows success message when session state is available", async () => {
    const directives = parseInlineDirectives("/model openai/gpt-4o");
    const sessionEntry = createSessionEntry();
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        surface: "webchat",
      }),
    );

    expect(result?.text).toContain("Model set to");
    expect(result?.text).toContain("openai/gpt-4o");
    expect(result?.text).not.toContain("failed");
  });

  describe("a model the operator ignored, or whose provider is off", () => {
    const PICK = "anthropic/claude-opus-4-5";
    const OWN_CHAT = { forOwner: true, sessionKey };
    const kept = {
      providerOverride: "openai",
      modelOverride: "gpt-4o",
      authProfileOverride: "openai:work",
      authProfileOverrideSource: "user",
    } as const;
    let dbDir: string;

    beforeEach(() => {
      dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "directive-refused-"));
      setRoutingDbPathForTests(path.join(dbDir, "routing.db"));
      setProvidersDbPathForTests(path.join(dbDir, "providers.db"));
    });

    afterEach(() => {
      setRoutingDbPathForTests(null);
      setProvidersDbPathForTests(null);
      fs.rmSync(dbDir, { recursive: true, force: true });
    });

    const ignore = (modelKey: string) =>
      flagModelUnavailable({ modelKey, reason: "operator_ignored", catalogSignature: "" });

    /** `/model <pick>` in a chat with a pick of its own: the answer, and that the chat kept its model and account. */
    const refused = async (pick: string, overrides: Partial<HandleParams> = {}) => {
      const sessionEntry = createSessionEntry(kept);
      const result = await handleDirectiveOnly(
        createHandleParams({
          directives: parseInlineDirectives(`/model ${pick}`),
          sessionEntry,
          surface: "telegram",
          accountChat: OWN_CHAT,
          ...overrides,
        }),
      );
      expect(sessionEntry).toMatchObject(kept);
      return result?.text;
    };

    it("tells the owner an ignored model is ignored, with a way back that works in a channel", async () => {
      ignore(PICK);
      expect(await refused(PICK)).toBe(
        `Can't switch to \`${PICK}\`: you're ignoring it. To use it, ask your main assistant to stop ignoring it. The chat stays on its current model.`,
      );
    });

    it("tells the owner a provider is switched off, and where to switch it on", async () => {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
      const text = await refused(PICK);
      expect(text).toContain('Provider "anthropic" is switched off.');
      expect(text).toContain("The chat stays on its current model.");
    });

    it("refuses an image model, and says it can't run a chat", async () => {
      const text = await refused("google/gemini-3-pro-image", { allowedModelKeys: new Set(), allowedModelCatalog: [] });
      expect(text).toContain("can't run chats or agents");
    });

    it.each([
      ["someone else", { forOwner: false, sessionKey }],
      ["a group", { forOwner: true, sessionKey, isGroup: true }],
      ["a chat nothing is known about", undefined],
    ])("tells %s only that it can't be used, and the chat's agent too", async (_who, accountChat) => {
      ignore(PICK);
      const plain = `Can't switch to \`${PICK}\`: it can't be used in this chat. Pick another model.`;
      expect(await refused(PICK, { accountChat })).toBe(`${plain} The chat stays on its current model.`);
      expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          refusal: expect.objectContaining({
            message: plain,
            operatorMessage: expect.stringContaining("is ignored"),
          }),
        }),
      );
    });

    it("answers in the web chat with the card alone", async () => {
      ignore(PICK);
      expect(await refused(PICK, { surface: "webchat", modelRefusalRequestId: "request-2" })).toBeUndefined();
      expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: `request-2:model-refused:${PICK}`,
          refusal: expect.objectContaining({ kind: "MODEL_IGNORED", candidate: PICK }),
        }),
      );
    });

    // The allowed list as production fills it: the catalogue's current ids, no older one among them.
    const CURRENT = ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5"].map((id) => ({
      provider: "anthropic",
      id,
      name: id,
    }));
    const filled = {
      allowedModelKeys: new Set(CURRENT.map((row) => `${row.provider}/${row.id}`)),
      allowedModelCatalog: CURRENT,
    };

    it.each(["claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7"])(
      "refuses the older id %s that is sent as the ignored model, naming the ignored one",
      async (id) => {
        const successor = realCatalogue.successorOf(`anthropic/${id}`);
        if (!successor) {
          throw new Error(`${id} is no longer a superseded id`);
        }
        ignore(successor.ref);
        const text = await refused(`anthropic/${id}`, filled);
        expect(text).toContain(`Can't switch to \`${successor.ref}\`: you're ignoring it.`);
      },
    );

    it("sets an older id's own successor, never a model that only looks like it", async () => {
      const successor = realCatalogue.successorOf("anthropic/claude-opus-4-6");
      const sessionEntry = createSessionEntry(kept);
      await handleDirectiveOnly(
        createHandleParams({
          directives: parseInlineDirectives("/model anthropic/claude-opus-4-6"),
          sessionEntry,
          surface: "telegram",
          accountChat: OWN_CHAT,
          defaultModel: "claude-sonnet-5-5",
          ...filled,
        }),
      );
      expect(sessionEntry).toMatchObject({ providerOverride: "anthropic", modelOverride: successor?.id });
    });

    it.each(["telegram", "webchat"])(
      "says so on %s when the /model is applied beside other text, and the rest goes on",
      async (surface) => {
        ignore(PICK);
        const directives = parseInlineDirectives(`/model ${PICK} Continue here`);
        const sessionEntry = createSessionEntry(kept);
        const result = await applyInlineDirectiveOverrides({
          ctx: { Surface: surface },
          cfg: baseConfig(),
          agentId: "main",
          agentDir: TEST_AGENT_DIR,
          agentCfg: baseConfig().agents?.defaults ?? {},
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          sessionKey,
          storePath: undefined,
          sessionScope: undefined,
          isGroup: false,
          allowTextCommands: true,
          command: { isAuthorizedSender: true, senderIsOwner: true } as never,
          directives,
          messageProviderKey: surface,
          elevatedEnabled: false,
          elevatedAllowed: false,
          elevatedFailures: [],
          defaultProvider: "openai",
          defaultModel: "gpt-4o",
          aliasIndex: baseAliasIndex(),
          provider: "openai",
          model: "gpt-4o",
          modelState: {
            allowedModelKeys,
            allowedModelCatalog,
            resetModelOverride: false,
            resolveDefaultThinkingLevel: async () => undefined,
          } as never,
          initialModelLabel: "openai/gpt-4o",
          formatModelSwitchEvent: (label) => `Switched to ${label}`,
          resolvedElevatedLevel: "off",
          defaultActivation: () => "always",
          contextTokens: 1_000_000,
          effectiveModelDirective: directives.rawModelDirective,
          typing: { cleanup: vi.fn() } as never,
        });
        expect(result).toMatchObject({ kind: "continue", provider: "openai", model: "gpt-4o" });
        const ack = result.kind === "continue" ? result.directiveAck?.text : undefined;
        if (surface === "webchat") {
          expect(ack).toBeUndefined();
        } else {
          expect(ack).toContain("you're ignoring it");
        }
        expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledTimes(1);
        expect(sessionEntry).toMatchObject(kept);
      },
    );
  });

  it("persists a typed fit refusal before a webchat directive-only reply", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("gpt-small", 128_000);
    const directives = parseInlineDirectives("/model openai/gpt-small");
    const sessionEntry = createSessionEntry({
      inputTokens: 180_000,
      usageModelProvider: "openai",
      usageModel: "gpt-small",
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-5",
    });

    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        allowedModelKeys: new Set(["openai/gpt-small"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-small", name: "Small" }],
        surface: "webchat",
        modelRefusalRequestId: "request-1",
      }),
    );

    expect(result).toBeUndefined();
    expect(sessionEntry.providerOverride).toBe("anthropic");
    expect(sessionEntry.modelOverride).toBe("claude-opus-4-5");
    expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "request-1:model-refused:openai/gpt-small",
        refusal: expect.objectContaining({ candidate: "openai/gpt-small" }),
      }),
    );
    expect(enqueueSystemEvent).not.toHaveBeenCalledWith(
      expect.stringContaining("Switched to openai/gpt-small"),
      expect.anything(),
    );
  });

  it("awaits one typed refusal and keeps the old model for mixed inline text", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("gpt-small", 128_000);
    const directives = parseInlineDirectives("/model openai/gpt-small Continue here");
    const sessionEntry = createSessionEntry({
      inputTokens: 180_000,
      usageModelProvider: "openai",
      usageModel: "gpt-small",
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-5",
    });
    const sessionStore = { [sessionKey]: sessionEntry };
    let releaseAppend: ((result: { ok: true }) => void) | undefined;
    vi.mocked(appendModelFitRefusalSystemEntry).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseAppend = resolve;
        }),
    );

    let settled = false;
    const pending = applyInlineDirectiveOverrides({
      ctx: {
        Surface: "webchat",
        ClientMessageId: "request-mixed",
      },
      cfg: baseConfig(),
      agentId: "main",
      agentDir: TEST_AGENT_DIR,
      agentCfg: baseConfig().agents?.defaults ?? {},
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath: undefined,
      sessionScope: undefined,
      isGroup: false,
      allowTextCommands: true,
      command: { isAuthorizedSender: true } as never,
      directives,
      messageProviderKey: "webchat",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      provider: "anthropic",
      model: "claude-opus-4-5",
      modelState: {
        allowedModelKeys: new Set(["openai/gpt-small"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-small", name: "Small" }],
        resetModelOverride: false,
        resolveDefaultThinkingLevel: async () => undefined,
      } as never,
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => `Switched to ${label}`,
      resolvedElevatedLevel: "off",
      defaultActivation: () => "always",
      contextTokens: 1_000_000,
      effectiveModelDirective: directives.rawModelDirective,
      typing: { cleanup: vi.fn() } as never,
    }).then((result) => {
      settled = true;
      return result;
    });

    await vi.waitFor(() => expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    releaseAppend?.({ ok: true });
    const result = await pending;

    expect(result).toMatchObject({
      kind: "continue",
      provider: "anthropic",
      model: "claude-opus-4-5",
      directiveAck: undefined,
    });
    expect(sessionEntry.providerOverride).toBe("anthropic");
    expect(sessionEntry.modelOverride).toBe("claude-opus-4-5");
    expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the operator's own message on", "connection", "has no session store"],
    ["a turn that only runs in the operator's session off", "session-stamp", "only the operator can name the account"],
  ])("passes %s to a harness chat's /model with an account", async (_label, ownerAuthoritySource, answer) => {
    const directives = parseInlineDirectives("/model anthropic/claude-opus-4-5@anthropic:work");
    const sessionEntry = createSessionEntry({ acp: { agent: "claude" } as never });
    const result = await applyInlineDirectiveOverrides({
      ctx: { Surface: "webchat" },
      cfg: baseConfig(),
      agentId: "main",
      agentDir: TEST_AGENT_DIR,
      agentCfg: baseConfig().agents?.defaults ?? {},
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath: undefined,
      sessionScope: undefined,
      isGroup: false,
      allowTextCommands: true,
      command: { isAuthorizedSender: true, senderIsOwner: true, ownerAuthoritySource } as never,
      directives,
      messageProviderKey: "webchat",
      elevatedEnabled: false,
      elevatedAllowed: false,
      elevatedFailures: [],
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      provider: "anthropic",
      model: "claude-opus-4-5",
      modelState: {
        allowedModelKeys,
        allowedModelCatalog,
        resetModelOverride: false,
        resolveDefaultThinkingLevel: async () => undefined,
      } as never,
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => `Switched to ${label}`,
      resolvedElevatedLevel: "off",
      defaultActivation: () => "always",
      contextTokens: 1_000_000,
      effectiveModelDirective: directives.rawModelDirective,
      typing: { cleanup: vi.fn() } as never,
    });

    expect(result).toMatchObject({ kind: "reply", reply: { text: expect.stringContaining(answer) } });
    expect(sessionEntry.authProfileOverride).toBeUndefined();
  });

  it("shows no model message when no /model directive", async () => {
    const directives = parseInlineDirectives("hello world");
    const sessionEntry = createSessionEntry();
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
      }),
    );

    expect(result?.text ?? "").not.toContain("Model set to");
    expect(result?.text ?? "").not.toContain("failed");
  });

  it("persists thinkingLevel=off (does not clear)", async () => {
    const directives = parseInlineDirectives("/think off");
    const sessionEntry = createSessionEntry({ thinkingLevel: "low" });
    const sessionStore = { [sessionKey]: sessionEntry };
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        sessionStore,
      }),
    );

    expect(result?.text ?? "").not.toContain("failed");
    expect(sessionEntry.thinkingLevel).toBe("off");
    expect(sessionStore["agent:main:dm:1"]?.thinkingLevel).toBe("off");
  });

  it("says /fast on has no effect in a chat on a coding harness, and saves no switch", async () => {
    const directives = parseInlineDirectives("/fast on");
    const sessionEntry = createSessionEntry({ acp: {} as NonNullable<SessionEntry["acp"]> });
    const sessionStore = { [sessionKey]: sessionEntry };
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        sessionStore,
      }),
    );

    expect(result?.text).toContain(FAST_MODE_HARNESS_TEXT);
    expect(sessionEntry.fastMode).toBeUndefined();
    expect(sessionStore[sessionKey]?.fastMode).toBeUndefined();
  });

  it("blocks internal operator.write exec persistence in directive-only handling", async () => {
    const directives = parseInlineDirectives("/exec host=node security=allowlist ask=always node=worker-1");
    const sessionEntry = createSessionEntry();
    const sessionStore = { [sessionKey]: sessionEntry };
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        sessionStore,
        surface: "webchat",
        gatewayClientScopes: ["operator.write"],
      }),
    );

    expect(result?.text).toContain("operator.admin");
    expect(sessionEntry.execHost).toBeUndefined();
    expect(sessionEntry.execSecurity).toBeUndefined();
    expect(sessionEntry.execAsk).toBeUndefined();
    expect(sessionEntry.execNode).toBeUndefined();
  });

  it("allows internal operator.admin exec persistence in directive-only handling", async () => {
    const directives = parseInlineDirectives("/exec host=node security=allowlist ask=always node=worker-1");
    const sessionEntry = createSessionEntry();
    const sessionStore = { [sessionKey]: sessionEntry };
    const result = await handleDirectiveOnly(
      createHandleParams({
        directives,
        sessionEntry,
        sessionStore,
        surface: "webchat",
        gatewayClientScopes: ["operator.admin"],
      }),
    );

    expect(result?.text).toContain("Exec defaults set");
    expect(sessionEntry.execHost).toBe("node");
    expect(sessionEntry.execSecurity).toBe("allowlist");
    expect(sessionEntry.execAsk).toBe("always");
    expect(sessionEntry.execNode).toBe("worker-1");
  });
});

describe("persistInlineDirectives internal exec scope gate", () => {
  it("skips exec persistence for internal operator.write callers", async () => {
    const allowedModelKeys = new Set(["anthropic/claude-opus-4-5", "openai/gpt-4o"]);
    const directives = parseInlineDirectives("/exec host=node security=allowlist ask=always node=worker-1");
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
    } as SessionEntry;
    const sessionStore = { "agent:main:main": sessionEntry };

    await persistInlineDirectives({
      directives,
      cfg: baseConfig(),
      sessionEntry,
      sessionStore,
      sessionKey: "agent:main:main",
      storePath: "/tmp/sessions.json",
      elevatedEnabled: true,
      elevatedAllowed: true,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-5",
      aliasIndex: baseAliasIndex(),
      allowedModelKeys,
      provider: "anthropic",
      model: "claude-opus-4-5",
      initialModelLabel: "anthropic/claude-opus-4-5",
      formatModelSwitchEvent: (label) => `Switched to ${label}`,
      agentCfg: undefined,
      surface: "webchat",
      gatewayClientScopes: ["operator.write"],
    });

    expect(sessionEntry.execHost).toBeUndefined();
    expect(sessionEntry.execSecurity).toBeUndefined();
    expect(sessionEntry.execAsk).toBeUndefined();
    expect(sessionEntry.execNode).toBeUndefined();
  });
});
