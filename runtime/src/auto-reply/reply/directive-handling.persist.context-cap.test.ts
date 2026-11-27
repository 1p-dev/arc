import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../../agents/context-cache.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import { _routerInternals } from "../../agents/routing/router.js";
import { CURATED } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { parseInlineDirectives } from "./directive-handling.js";
import { persistInlineDirectives } from "./directive-handling.persist.js";

/**
 * #573. `persistInlineDirectives` returns the value that is PERSISTED as the
 * session's `contextTokens`, and the context gauge divides by it. It read
 * `agents.defaults.contextTokens` as an override, so on an instance that set
 * the cap every session recorded the cap whatever model served it -- which is
 * why the live check found 1,000,000 on all 400 most recent sessions, across
 * models, and why fixing `resolveContextTokens` alone did not move it.
 *
 * These cases pin the PERSISTED number, not a helper's return, because the
 * persisted number is the property that was wrong in production.
 */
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
vi.mock("../../infra/system-events.js", () => ({ enqueueSystemEvent: vi.fn() }));
vi.mock("../../gateway/system-entry.js", () => ({
  appendModelFitRefusalSystemEntry: vi.fn(async () => ({ ok: true })),
}));

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  _routerInternals.primedCatalogForTests = null;
});

async function persistedContextTokens(params: {
  cap?: number;
  modelWindow?: number;
  provider?: string;
  model?: string;
  primed?: Array<{ provider: string; model: string; window: number }>;
}): Promise<number> {
  const model = params.model ?? "test-model";
  const provider = params.provider ?? "openai";
  if (params.modelWindow) {
    MODEL_CONTEXT_TOKEN_CACHE.set(model, params.modelWindow);
  }
  if (params.primed) {
    _routerInternals.primedCatalogForTests = {
      contextWindows: new Map(params.primed.map((r) => [`${r.provider}/${r.model}`, r.window])),
    } as never;
  }
  const defaults = params.cap === undefined ? {} : { contextTokens: params.cap };
  const cfg = {
    commands: { text: true },
    agents: { defaults },
  } as unknown as PlayerOneConfig;
  const sessionEntry = {} as SessionEntry;
  const result = await persistInlineDirectives({
    directives: parseInlineDirectives("hello"),
    effectiveModelDirective: undefined,
    cfg,
    agentDir: "/tmp/agent",
    sessionEntry,
    sessionStore: {} as Record<string, SessionEntry>,
    sessionKey: "agent:main:dm:1",
    storePath: undefined,
    elevatedEnabled: false,
    elevatedAllowed: false,
    defaultProvider: provider,
    defaultModel: model,
    aliasIndex: { byAlias: new Map(), byKey: new Map() } as ModelAliasIndex,
    allowedModelKeys: new Set<string>(),
    provider,
    model,
    initialModelLabel: `${provider}/${model}`,
    formatModelSwitchEvent: (label: string) => label,
    agentCfg: defaults,
  });
  return result.contextTokens;
}

describe("the persisted contextTokens treats the config value as a cap", () => {
  it("a cap above the model's window persists the WINDOW, not the cap", async () => {
    // The live shape: a 372,000 model on an instance capped at 1,000,000.
    // Fails on the override read, which persisted 1,000,000.
    expect(await persistedContextTokens({ cap: 1_000_000, modelWindow: 372_000 })).toBe(372_000);
  });

  it("a cap below the model's window persists the cap", async () => {
    expect(await persistedContextTokens({ cap: 100_000, modelWindow: 372_000 })).toBe(100_000);
  });

  it("no cap persists the model's own window", async () => {
    expect(await persistedContextTokens({ modelWindow: 372_000 })).toBe(372_000);
  });

  it("a non-positive cap is ignored rather than zeroing the persisted window", async () => {
    expect(await persistedContextTokens({ cap: 0, modelWindow: 372_000 })).toBe(372_000);
  });
});

describe("the persisted window is the SERVING provider's, not a bare-id match", () => {
  /**
   * The exact live shape, using the REAL curated ids rather than fixtures:
   * a cold session with NOTHING primed, the bare context cache holding
   * openai's 1,050,000 for the id (as discovery leaves it live), a 1,000,000
   * cap, and openai-codex serving. The expected window is read from the
   * curated openai-codex row (372,000 for gpt-5.6-terra when this was found),
   * so a window change moves the catalogue, not this test.
   *
   * This is the case that survived two fixes: the cap was applied correctly,
   * but to openai's window, and 1,050,000 capped at 1,000,000 is exactly the
   * cap -- indistinguishable from the original bug. It fails on 427b50d65,
   * where the qualified lookup depended on a primed catalogue that a cold
   * session does not have.
   */
  it("a cold session with nothing primed persists the codex window", async () => {
    expect(
      await persistedContextTokens({
        cap: 1_000_000,
        provider: "openai-codex",
        model: "gpt-6-sol",
        modelWindow: 1_050_000, // the ambiguous bare cache entry, as live
      }),
    ).toBe(CURATED.codex.find((row) => row.id === "gpt-6-sol")?.contextWindow);
  });

  it("the same id under openai still persists openai's larger window", async () => {
    // Guards against "fixing" this by preferring the smaller row.
    expect(
      await persistedContextTokens({
        cap: 2_000_000,
        provider: "openai",
        model: "gpt-6-sol",
        modelWindow: 372_000,
      }),
    ).toBe(1_050_000);
  });

  it("an uncurated model still uses the discovery cache", async () => {
    // Open-ended providers the operator added have no curated row, and the
    // bare cache is the right source for them.
    expect(
      await persistedContextTokens({
        cap: 1_000_000,
        provider: "some-custom-endpoint",
        model: "not-a-curated-model",
        modelWindow: 128_000,
      }),
    ).toBe(128_000);
  });

  /**
   * The live shape that survived the cap fix. `gpt-5.6-terra` exists under
   * openai (1,050,000) and openai-codex (372,000). A codex-served session
   * resolved the bare id to openai's 1,050,000, and the 1,000,000 cap trimmed
   * it to exactly the cap -- so the gauge read 1,000,000 on a build that
   * already applied the cap correctly.
   */
  const DUPLICATED = [
    { provider: "openai", model: "test-model", window: 1_050_000 },
    { provider: "openai-codex", model: "test-model", window: 372_000 },
  ];

  it("a plain turn on the codex row persists 372,000, not the cap", async () => {
    expect(
      await persistedContextTokens({
        cap: 1_000_000,
        provider: "openai-codex",
        modelWindow: 1_050_000, // the ambiguous bare cache entry, as live
        primed: DUPLICATED,
      }),
    ).toBe(372_000);
  });

  it("the same id under the other provider still persists ITS window", async () => {
    // Guards against "fixing" this by hardcoding the smaller row.
    expect(
      await persistedContextTokens({
        cap: 2_000_000,
        provider: "openai",
        modelWindow: 372_000,
        primed: DUPLICATED,
      }),
    ).toBe(1_050_000);
  });

  it("an unprimed catalogue falls through rather than failing", async () => {
    expect(await persistedContextTokens({ cap: 1_000_000, modelWindow: 372_000 })).toBe(372_000);
  });
});
