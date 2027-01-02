import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { __testing as decisionLogTesting } from "../../agents/routing/decision-log.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import {
  createModelSelectionState,
  resolveModelDirectiveSelection,
  resolveStoredModelOverride,
} from "./model-selection.js";

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { provider: "anthropic", id: "claude-test-opus", name: "Claude Test Opus" },
    { provider: "inferencer", id: "deepseek-v3-4bit-mlx", name: "DeepSeek V3" },
    { provider: "kimi", id: "kimi-code", name: "Kimi Code" },
    { provider: "openai", id: "gpt-4o-mini", name: "GPT-4o mini" },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
    { provider: "xai", id: "grok-4", name: "Grok 4" },
    { provider: "xai", id: "grok-4.20-reasoning", name: "Grok 4.20 (Reasoning)" },
    { provider: "player-one-test-harness", id: "chat-128k", name: "Test harness chat 128k" },
  ]),
}));

const makeConfiguredModel = (overrides: Record<string, unknown> = {}) => ({
  id: "gpt-5.4",
  name: "GPT-5.4",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
  ...overrides,
});

describe("a chat's picked model while its provider is switched off", () => {
  it("stays the turn's model and the chat's, outside the allowlist too", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "selection-provider-off-"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    try {
      upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
      const cfg = { agents: { defaults: { models: { "anthropic/claude-test-opus": {} } } } } as PlayerOneConfig;
      const sessionKey = "agent:main:main";
      const sessionEntry = {
        sessionId: "s-1",
        updatedAt: 1,
        providerOverride: "openai",
        modelOverride: "gpt-4o",
      } as SessionEntry;
      const state = await createModelSelectionState({
        cfg,
        agentCfg: cfg.agents?.defaults,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
        defaultProvider: "anthropic",
        defaultModel: "claude-test-opus",
        provider: "anthropic",
        model: "claude-test-opus",
        hasModelDirective: false,
      });
      expect(state).toMatchObject({ provider: "openai", model: "gpt-4o", pinned: true, resetModelOverride: false });
      expect(sessionEntry).toMatchObject({ providerOverride: "openai", modelOverride: "gpt-4o" });
    } finally {
      setProvidersDbPathForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createModelSelectionState catalog loading", () => {
  it("skips full catalog loading for ordinary allowlist-backed turns", async () => {
    vi.mocked(loadModelCatalog).mockClear();
    const cfg = {
      agents: {
        defaults: {
          thinkingDefault: "low",
          models: {
            "openai-codex/gpt-5.4": {},
          },
        },
      },
      models: {
        providers: {
          "openai-codex": {
            baseUrl: "https://api.openai.com/v1",
            models: [makeConfiguredModel()],
          },
        },
      },
    } as PlayerOneConfig;

    const state = await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      defaultProvider: "openai-codex",
      defaultModel: "gpt-5.4",
      provider: "openai-codex",
      model: "gpt-5.4",
      hasModelDirective: false,
    });

    expect(state.allowedModelKeys.has("openai-codex/gpt-5.4")).toBe(true);
    await expect(state.resolveDefaultThinkingLevel()).resolves.toBe("low");
    await expect(state.resolveDefaultReasoningLevel()).resolves.toBe("on");
    expect(loadModelCatalog).not.toHaveBeenCalled();
  });

  // The messaging path's own rung of the ladder ({971}, before v0.3.186): this
  // is the consumer the two live probes on mai went through, and the only one
  // that had no ladder case of its own.
  it("takes the routing entry's level for the model it is about to run", async () => {
    const cfg = {
      agents: {
        defaults: {
          thinkingDefault: "high",
          models: { "player-one-dev-fake/echo-32k": { params: { thinking: "medium" } } },
        },
        list: [{ id: "main", thinkingDefault: "minimal" }],
      },
    } as unknown as PlayerOneConfig;
    const route = {
      source: "rule",
      matchedRuleId: "probe",
      thinking: { "player-one-dev-fake/echo-32k": "low" },
    } as never;

    const withEntry = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: cfg.agents?.defaults,
      defaultProvider: "player-one-dev-fake",
      defaultModel: "echo-32k",
      provider: "player-one-dev-fake",
      model: "echo-32k",
      hasModelDirective: false,
      route,
    });
    await expect(withEntry.resolveDefaultThinkingLevel()).resolves.toBe("low");

    // Same everything, a model the chain does not name: the per-agent default
    // takes its ruled slot below the entry and above the per-model default.
    const withoutEntry = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: cfg.agents?.defaults,
      defaultProvider: "player-one-dev-fake",
      defaultModel: "echo-64k",
      provider: "player-one-dev-fake",
      model: "echo-64k",
      hasModelDirective: false,
      route,
    });
    await expect(withoutEntry.resolveDefaultThinkingLevel()).resolves.toBe("minimal");
  });

  it("prefers per-agent thinkingDefault over model and global defaults", async () => {
    vi.mocked(loadModelCatalog).mockClear();
    const cfg = {
      agents: {
        defaults: {
          thinkingDefault: "low",
          models: {
            "openai-codex/gpt-5.4": {
              params: { thinking: "high" },
            },
          },
        },
        list: [
          {
            id: "alpha",
            thinkingDefault: "minimal",
          },
        ],
      },
    } as PlayerOneConfig;

    const state = await createModelSelectionState({
      cfg,
      agentId: "alpha",
      agentCfg: cfg.agents?.defaults,
      defaultProvider: "openai-codex",
      defaultModel: "gpt-5.4",
      provider: "openai-codex",
      model: "gpt-5.4",
      hasModelDirective: false,
    });

    await expect(state.resolveDefaultThinkingLevel()).resolves.toBe("minimal");
  });

  it("loads the full catalog for explicit model directives", async () => {
    vi.mocked(loadModelCatalog).mockClear();
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai/gpt-4o": {},
          },
        },
      },
    } as PlayerOneConfig;

    await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      hasModelDirective: true,
    });

    expect(loadModelCatalog).toHaveBeenCalledOnce();
  });
});

const makeEntry = (overrides: Partial<SessionEntry> = {}): SessionEntry => ({
  sessionId: "session-id",
  updatedAt: Date.now(),
  ...overrides,
});

describe("createModelSelectionState parent inheritance", () => {
  const defaultProvider = "openai";
  const defaultModel = "gpt-4o-mini";

  let root: string;
  let storePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "model-selection-parent-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  // The parent-override fallback now point-queries the store DB, so seed the
  // entries the run will read rather than handing it an in-memory map.
  async function resolveState(params: {
    cfg: PlayerOneConfig;
    sessionEntry: ReturnType<typeof makeEntry>;
    sessionStore: Record<string, ReturnType<typeof makeEntry>>;
    sessionKey: string;
    parentSessionKey?: string;
  }) {
    for (const [key, entry] of Object.entries(params.sessionStore)) {
      await SessionStore.upsert(storePath, key, entry);
    }
    return createModelSelectionState({
      cfg: params.cfg,
      agentCfg: params.cfg.agents?.defaults,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath,
      sessionKey: params.sessionKey,
      parentSessionKey: params.parentSessionKey,
      defaultProvider,
      defaultModel,
      provider: defaultProvider,
      model: defaultModel,
      hasModelDirective: false,
    });
  }

  async function resolveHeartbeatStoredOverrideState(hasResolvedSentryModelOverride: boolean) {
    const cfg = {} as PlayerOneConfig;
    const sessionKey = "agent:main:discord:channel:c1";
    const sessionEntry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
    });
    const sessionStore = { [sessionKey]: sessionEntry };

    return createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      sessionEntry,
      sessionStore,
      sessionKey,
      defaultProvider,
      defaultModel,
      provider: "anthropic",
      model: "claude-test-opus",
      hasModelDirective: false,
      hasResolvedSentryModelOverride,
    });
  }

  async function resolveStateWithParent(params: {
    cfg: PlayerOneConfig;
    parentKey: string;
    sessionKey: string;
    parentEntry: ReturnType<typeof makeEntry>;
    sessionEntry?: ReturnType<typeof makeEntry>;
    parentSessionKey?: string;
  }) {
    const sessionEntry = params.sessionEntry ?? makeEntry();
    const sessionStore = {
      [params.parentKey]: params.parentEntry,
      [params.sessionKey]: sessionEntry,
    };
    return resolveState({
      cfg: params.cfg,
      sessionEntry,
      sessionStore,
      sessionKey: params.sessionKey,
      parentSessionKey: params.parentSessionKey,
    });
  }

  it("inherits parent override from explicit parentSessionKey", async () => {
    const cfg = {} as PlayerOneConfig;
    const parentKey = "agent:main:discord:channel:c1";
    const sessionKey = "agent:main:discord:channel:c1:thread:123";
    const parentEntry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
    });
    const state = await resolveStateWithParent({
      cfg,
      parentKey,
      sessionKey,
      parentEntry,
      parentSessionKey: parentKey,
    });

    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-4o");
  });

  it("derives parent key from topic session suffix", async () => {
    const cfg = {} as PlayerOneConfig;
    const parentKey = "agent:main:telegram:group:123";
    const sessionKey = "agent:main:telegram:group:123:topic:99";
    const parentEntry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
    });
    const state = await resolveStateWithParent({
      cfg,
      parentKey,
      sessionKey,
      parentEntry,
    });

    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-4o");
  });

  it("prefers child override over parent", async () => {
    const cfg = {} as PlayerOneConfig;
    const parentKey = "agent:main:telegram:group:123";
    const sessionKey = "agent:main:telegram:group:123:topic:99";
    const parentEntry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
    });
    const sessionEntry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-test-opus",
    });
    const state = await resolveStateWithParent({
      cfg,
      parentKey,
      parentEntry,
      sessionEntry,
      sessionKey,
    });

    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-test-opus");
  });

  it("ignores a parent override that neither the catalogue nor the allowlist admits", async () => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai/gpt-4o-mini": {},
          },
        },
      },
    } as PlayerOneConfig;
    const parentKey = "agent:main:slack:channel:c1";
    const sessionKey = "agent:main:slack:channel:c1:thread:123";
    const parentEntry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-unlisted-test",
    });
    const state = await resolveStateWithParent({
      cfg,
      parentKey,
      sessionKey,
      parentEntry,
    });

    expect(state.provider).toBe(defaultProvider);
    expect(state.model).toBe(defaultModel);
  });

  it("applies stored override when heartbeat override was not resolved", async () => {
    const state = await resolveHeartbeatStoredOverrideState(false);

    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-4o");
  });

  it("skips stored override when heartbeat override was resolved", async () => {
    const state = await resolveHeartbeatStoredOverrideState(true);

    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-test-opus");
  });
});

describe("createModelSelectionState respects session model override", () => {
  const defaultProvider = "inferencer";
  const defaultModel = "deepseek-v3-4bit-mlx";

  async function resolveState(sessionEntry: ReturnType<typeof makeEntry>) {
    const cfg = {} as PlayerOneConfig;
    const sessionKey = "agent:main:main";
    const sessionStore = { [sessionKey]: sessionEntry };

    return createModelSelectionState({
      cfg,
      agentCfg: undefined,
      sessionEntry,
      sessionStore,
      sessionKey,
      defaultProvider,
      defaultModel,
      provider: defaultProvider,
      model: defaultModel,
      hasModelDirective: false,
    });
  }

  it("applies session modelOverride when set", async () => {
    // Written with the provider's older alias and one of the row's other ids, as
    // an old session stored it: both resolve to what the catalogue names now.
    const spelled = realCatalogue.where(
      "a kimi row with an other id",
      (row) => row.provider === "kimi" && (row.otherIds?.length ?? 0) > 0,
    );
    const state = await resolveState(
      makeEntry({
        providerOverride: "kimi-coding",
        modelOverride: spelled.row.otherIds?.[0] ?? "",
      }),
    );

    expect(state.provider).toBe(spelled.provider);
    expect(state.model).toBe(spelled.id);
  });

  it("falls back to default when no modelOverride is set", async () => {
    const state = await resolveState(makeEntry());

    expect(state.provider).toBe(defaultProvider);
    expect(state.model).toBe(defaultModel);
  });

  it("respects modelOverride even when session model field differs", async () => {
    // From issue #14783: stored override should beat last-used fallback model.
    const state = await resolveState(
      makeEntry({
        model: "kimi-code",
        modelProvider: "kimi",
        contextTokens: 262_000,
        providerOverride: "anthropic",
        modelOverride: "claude-test-opus",
      }),
    );

    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-test-opus");
  });

  it("uses default provider when providerOverride is not set but modelOverride is", async () => {
    const state = await resolveState(
      makeEntry({
        modelOverride: "deepseek-v3-4bit-mlx",
      }),
    );

    expect(state.provider).toBe(defaultProvider);
    expect(state.model).toBe("deepseek-v3-4bit-mlx");
  });

  // Operator ruling, 2026-09-23: a removed model still referenced anywhere runs
  // on its SUCCESSOR, never the default. This is the channel-turn path with no
  // model directive, which admits models from config and allowlist keys rather
  // than the full catalogue, so the successor must be admitted from the key.
  it("runs a channel turn pinned to a superseded model on its successor, not the default", async () => {
    const { curatedSuccessor } = await import("../../catalog/curated-models.js");
    const successor = curatedSuccessor("anthropic", "claude-opus-5")!;
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-test-opus" },
          models: { "anthropic/claude-opus-5": { alias: "opus" } },
        },
      },
    } as PlayerOneConfig;
    const sessionKey = "agent:main:telegram:group:123:topic:7";
    const sessionEntry = makeEntry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" });
    const state = await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      defaultProvider: "anthropic",
      defaultModel: "claude-test-opus",
      provider: "anthropic",
      model: "claude-test-opus",
      hasModelDirective: false,
    });

    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe(successor);
    expect(state.allowedModelKeys.has(`anthropic/${successor}`)).toBe(true);
    expect(state.allowedModelKeys.has("anthropic/claude-opus-5")).toBe(false);
  });

  // xai is a curated provider, so its catalogue is its only model source: a
  // pin on an id it does not list at all is not admitted through an allowlist
  // key, and the turn runs on the default. Before 2026-09-23 the allowlist key
  // alone admitted it.
  const xaiPinState = async (pinnedModelId: string) => {
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "xai/grok-4" },
          models: { "xai/grok-4": {}, [`xai/${pinnedModelId}`]: {} },
        },
      },
    } as PlayerOneConfig;
    const sessionKey = "agent:main:telegram:group:123:topic:99";
    const sessionEntry = makeEntry({ providerOverride: "xai", modelOverride: pinnedModelId });
    return await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      defaultProvider: "xai",
      defaultModel: "grok-4",
      provider: "xai",
      model: "grok-4",
      hasModelDirective: false,
    });
  };

  it("does not admit an id the xai catalogue does not list through the allowlist", async () => {
    const state = await xaiPinState("player-one-unlisted-model");
    expect(state.provider).toBe("xai");
    expect(state.model).toBe("grok-4");
  });

  // An id the catalogue names as superseded (an old spelling included) is not
  // refused: the pin moves to the row that replaced it (operator ruling,
  // 2026-09-23), never to the default.
  it("moves a pin on a superseded xai id to its successor, through the allowlist", async () => {
    const superseded = realCatalogue.superseded("xai");
    const state = await xaiPinState(superseded.id);
    expect(state.provider).toBe("xai");
    expect(state.model).toBe(superseded.successor.id);
  });

  // chat.send checked a pin against the models config names, the agent RPC
  // against the full catalogue. A pin on a catalogue model config does not name
  // (the test harness, in the report) was cleared on chat.send and the turn ran
  // on the paid default, while the agent RPC kept it (#815).
  it("keeps a pin on a catalogue model that config does not name, as the agent RPC does (#815)", async () => {
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-4o" },
          models: {
            "openai/gpt-4o": {},
          },
        },
      },
    } as PlayerOneConfig;
    const sessionKey = "agent:main:main";
    const sessionEntry = makeEntry({
      providerOverride: "player-one-test-harness",
      modelOverride: "chat-128k",
    });
    const sessionStore = { [sessionKey]: sessionEntry };

    const state = await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      sessionEntry,
      sessionStore,
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      hasModelDirective: false,
    });

    expect(state.provider).toBe("player-one-test-harness");
    expect(state.model).toBe("chat-128k");
    expect(state.resetModelOverride).toBe(false);
    expect(sessionStore[sessionKey]?.providerOverride).toBe("player-one-test-harness");
    expect(sessionStore[sessionKey]?.modelOverride).toBe("chat-128k");
  });

  it("keeps a pin the catalogue does not list when there is no allowlist, as the agent RPC does", async () => {
    const sessionKey = "agent:main:main";
    const sessionEntry = makeEntry({ providerOverride: "openai", modelOverride: "gpt-custom-foo" });
    const sessionStore = { [sessionKey]: sessionEntry };

    const state = await createModelSelectionState({
      cfg: {} as PlayerOneConfig,
      agentCfg: undefined,
      sessionEntry,
      sessionStore,
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      hasModelDirective: false,
    });

    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-custom-foo");
    expect(state.resetModelOverride).toBe(false);
  });

  it("clears a pin that neither the catalogue nor the allowlist admits and falls back to the default", async () => {
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-4o" },
          models: {
            "openai/gpt-4o": {},
          },
        },
      },
    } as PlayerOneConfig;
    const sessionKey = "agent:main:telegram:direct:1";
    const sessionEntry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-unlisted-test",
    });
    const sessionStore = { [sessionKey]: sessionEntry };

    const state = await createModelSelectionState({
      cfg,
      agentCfg: cfg.agents?.defaults,
      sessionEntry,
      sessionStore,
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      provider: "openai",
      model: "gpt-4o",
      hasModelDirective: false,
    });

    expect(state.resetModelOverride).toBe(true);
    expect(sessionStore[sessionKey]?.modelOverride).toBeUndefined();
    expect(sessionStore[sessionKey]?.providerOverride).toBeUndefined();
  });
});

describe("createModelSelectionState resolveDefaultReasoningLevel", () => {
  it("returns on when catalog model has reasoning true", async () => {
    const { loadModelCatalog } = await import("../../agents/model-catalog.js");
    vi.mocked(loadModelCatalog).mockResolvedValueOnce([
      { provider: "openrouter", id: "x-ai/grok-4.1-fast", name: "Grok", reasoning: true },
    ]);
    const state = await createModelSelectionState({
      cfg: {} as PlayerOneConfig,
      agentCfg: undefined,
      defaultProvider: "openrouter",
      defaultModel: "x-ai/grok-4.1-fast",
      provider: "openrouter",
      model: "x-ai/grok-4.1-fast",
      hasModelDirective: false,
    });
    await expect(state.resolveDefaultReasoningLevel()).resolves.toBe("on");
  });

  it("returns off when catalog model has no reasoning", async () => {
    const state = await createModelSelectionState({
      cfg: {} as PlayerOneConfig,
      agentCfg: undefined,
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      provider: "openai",
      model: "gpt-4o-mini",
      hasModelDirective: false,
    });
    await expect(state.resolveDefaultReasoningLevel()).resolves.toBe("off");
  });
});

// The reply pipeline's turn logs the model it starts on and what decided it,
// once, with its session and agent (agents/routing/decision-log.ts).
describe("createModelSelectionState logs its decision", () => {
  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
    const push = (line: string) => lines.push(line);
    decisionLogTesting.setBaseForTest({ info: push, warn: push, error: push });
  });
  afterEach(() => {
    decisionLogTesting.setBaseForTest(undefined);
  });

  async function decide(sessionEntry: SessionEntry, overrides: { provider?: string; model?: string } = {}) {
    const sessionKey = "agent:main:telegram:direct:42";
    await createModelSelectionState({
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      provider: overrides.provider ?? "openai",
      model: overrides.model ?? "gpt-4o-mini",
      hasModelDirective: false,
    });
    expect(lines).toHaveLength(1);
    return lines[0] ?? "";
  }

  it("names the route when nothing is pinned", async () => {
    const line = await decide(makeEntry());
    expect(line).toContain("evt=model-route-decision");
    expect(line).toContain("session=agent:main:telegram:direct:42");
    expect(line).toContain("agent=main");
    expect(line).toContain("path=channel");
    expect(line).toContain("model=openai/gpt-4o-mini");
    expect(line).toContain("by=route");
  });

  it("names the pin and who pinned it", async () => {
    const line = await decide(
      makeEntry({ providerOverride: "openai", modelOverride: "gpt-4o", modelInitiatedBy: "agent" }),
    );
    expect(line).toContain("model=openai/gpt-4o");
    expect(line).toContain("by=pin");
    expect(line).toContain("pinBy=agent");
  });

  it("names the stored pin when this turn moved it off a superseded model", async () => {
    const { curatedSuccessor } = await import("../../catalog/curated-models.js");
    const successor = curatedSuccessor("anthropic", "claude-opus-5")!;
    const line = await decide(makeEntry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" }));
    expect(line).toContain(`model=anthropic/${successor}`);
    expect(line).toContain("by=pin");
    expect(line).toContain("pinFrom=anthropic/claude-opus-5");
  });

  it("has no pinFrom when something above the pin decided, even though the pin moved", async () => {
    const sessionKey = "agent:main:telegram:direct:43";
    const sessionEntry = makeEntry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" });
    await createModelSelectionState({
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      provider: "openai",
      model: "gpt-4o-mini",
      hasModelDirective: false,
      hasResolvedSentryModelOverride: true,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("by=heartbeat");
    expect(lines[0]).not.toContain("pinFrom=");
  });

  it("has no pinFrom for a pin that did not move", async () => {
    const line = await decide(makeEntry({ providerOverride: "openai", modelOverride: "gpt-4o" }));
    expect(line).not.toContain("pinFrom=");
  });

  it("keeps supersededFrom off the public resolveStoredModelOverride return value", async () => {
    const { curatedSuccessor } = await import("../../catalog/curated-models.js");
    const successor = curatedSuccessor("anthropic", "claude-opus-5")!;
    const stored = resolveStoredModelOverride({
      sessionEntry: makeEntry({ providerOverride: "anthropic", modelOverride: "claude-opus-5" }),
    });
    expect(stored).toMatchObject({ provider: "anthropic", model: successor, source: "session" });
    expect(stored).not.toHaveProperty("supersededFrom");
  });

  it("names a channel's own model when it stands in for the route", async () => {
    const line = await decide(makeEntry(), { provider: "xai", model: "grok-4" });
    expect(line).toContain("model=xai/grok-4");
    expect(line).toContain("by=channel-override");
  });
});

describe("resolveModelDirectiveSelection refusal wording", () => {
  const emptyAliases = { byAlias: new Map(), byKey: new Map() };

  it("wraps /models <provider> in inline code so web markdown does not strip <provider>", () => {
    const disallowed = resolveModelDirectiveSelection({
      raw: "claude-cli/sonnet",
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      aliasIndex: emptyAliases,
      allowedModelKeys: new Set(["openai/gpt-4o-mini"]),
    });
    expect(disallowed.error).toBe(
      'Model "claude-cli/sonnet" is not allowed. Use `/models` to list providers, or `/models <provider>` to list models.',
    );

    const unrecognized = resolveModelDirectiveSelection({
      raw: "///",
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      aliasIndex: emptyAliases,
      allowedModelKeys: new Set(["openai/gpt-4o-mini"]),
    });
    expect(unrecognized.error).toBe(
      'Unrecognized model "///". Use `/models` to list providers, or `/models <provider>` to list models.',
    );
  });
});
