import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../../agents/context-cache.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import type { OpenClawConfig } from "../../config/config.js";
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
vi.mock("../../agents/agent-scope.js", () => ({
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
}));
vi.mock("../../infra/system-events.js", () => ({ enqueueSystemEvent: vi.fn() }));
vi.mock("../../gateway/system-entry.js", () => ({
  appendModelFitRefusalSystemEntry: vi.fn(async () => ({ ok: true })),
}));

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
});

async function persistedContextTokens(params: {
  cap?: number;
  modelWindow?: number;
}): Promise<number> {
  const model = "test-model";
  if (params.modelWindow) MODEL_CONTEXT_TOKEN_CACHE.set(model, params.modelWindow);
  const defaults = params.cap === undefined ? {} : { contextTokens: params.cap };
  const cfg = {
    commands: { text: true },
    agents: { defaults },
  } as unknown as OpenClawConfig;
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
    defaultProvider: "openai",
    defaultModel: model,
    aliasIndex: { byAlias: new Map(), byKey: new Map() } as ModelAliasIndex,
    allowedModelKeys: new Set<string>(),
    provider: "openai",
    model,
    initialModelLabel: `openai/${model}`,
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
