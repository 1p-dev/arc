/**
 * Which synced account a turn on a `<router>/<model>` the operator picked may ask, with no account picked, where the
 * accounts' provider allows no move between them. The walk, the account order and the catalogue are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AuthProfileStore, ProfileUsageStats } from "./auth-profiles/types.js";
import type { RunWithModelFallbackParams } from "./model-fallback.js";

const state = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as unknown }));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => state.store,
}));

const { chatAccountAt } = await import("./auth-profiles/kept-account.js");
const { MODEL_CONTEXT_TOKEN_CACHE } = await import("./context-cache.js");
const { runWithModelFallback } = await import("./model-fallback.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("./providers/virtual-account-adapter.js");
const { writeAccountPool } = await import("./routing/pools-store.js");
const { makeModelFallbackCfg, resetModelFallbackFixture } =
  await import("./test-helpers/model-fallback-config-fixture.js");

const CONNECTION = "cliproxy:default";
const ONE = "google-antigravity";
const FREE = "anthropic";
const MODEL = "synced-model";
const idOf = (provider: string, ref: string) => `${provider}:via:cliproxy:${ref}`;

const until = () => Date.now() + 3_600_000;
const accountLimit = (): ProfileUsageStats => ({ usageCooldownUntil: until() });
const modelLimit = (): ProfileUsageStats => ({
  modelCooldowns: { [MODEL]: { until: until(), reason: "usage_limit_reached" } },
});

const overloadRest = (): ProfileUsageStats => ({ cooldownUntil: until(), failureCounts: { overloaded: 1 } });

function storeOf(provider: string, usageStats: Record<string, ProfileUsageStats> = {}): AuthProfileStore {
  const synced = (ref: string) => ({
    type: "api_key",
    provider,
    key: "fixture-router-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: [MODEL],
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId: CONNECTION, prefix: ref, ref, label: "CLIProxyAPI" },
  });
  const allowed = { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" };
  return {
    version: 1,
    profiles: {
      [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "fixture-router-key" }, // secret-scan-ok: inert fixture
      [idOf(provider, "a1")]: synced("a1"),
      [idOf(provider, "a2")]: synced("a2"),
    },
    order: { [provider]: [idOf(provider, "a1"), idOf(provider, "a2")] },
    arcUse: { [idOf(provider, "a1")]: allowed, [idOf(provider, "a2")]: allowed },
    usageStats,
  } as unknown as AuthProfileStore;
}

const keptOn = (provider: string, ref: string): SessionEntry => ({
  sessionId: "s-1",
  updatedAt: 1,
  keptAccounts: { sessionId: "s-1", byProvider: { [provider]: idOf(provider, ref) } },
});

/** The accounts the turn's attempt may ask, in order; none when the walk made no attempt. */
async function turnAccounts(entry: SessionEntry | undefined, more: Partial<RunWithModelFallbackParams<string>> = {}) {
  const run = vi.fn(async (_provider: string, _model: string, _options?: { allowedProfileIds?: readonly string[] }) => {
    return "answered";
  });
  const cfg = makeModelFallbackCfg({});
  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: Object.keys((state.store as AuthProfileStore).profiles).filter((id) => id !== CONNECTION),
    strategy: { kind: "inherit" },
  });
  await runWithModelFallback({
    cfg,
    provider: "cliproxy",
    model: MODEL,
    pickedModel: true,
    operatorPickedModel: true,
    chatAccountOf: (provider) => chatAccountAt(entry, provider),
    fallbacksOverride: [],
    run,
    ...more,
  }).catch(() => undefined);
  const attempt = run.mock.calls[0];
  return attempt ? attempt[2]?.allowedProfileIds : [];
}

beforeEach(() => {
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: FREE as never, displayName: "Fixture", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: CONNECTION },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
});

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.delete(`cliproxy/${MODEL}`);
  clearVirtualAccountAdaptersForTests();
  resetModelFallbackFixture();
});

describe("a turn on a router model the operator picked, with no account picked", () => {
  it.each([
    ["the account's own limit", accountLimit],
    ["a limit on the model alone", modelLimit],
    ["a rest after an overload", overloadRest],
  ])("asks no other account where the provider allows no move: %s", async (_label, limit) => {
    state.store = storeOf(ONE, { [idOf(ONE, "a1")]: limit() });
    expect([[], [idOf(ONE, "a1")]]).toContainEqual(await turnAccounts(keptOn(ONE, "a1")));
  });

  it("goes to another account at a limit where the provider allows it", async () => {
    state.store = storeOf(FREE, { [idOf(FREE, "a1")]: accountLimit() });
    expect((await turnAccounts(keptOn(FREE, "a1")))?.[0]).toBe(idOf(FREE, "a2"));
  });

  it("starts on the chat's own account, whatever the pool's order", async () => {
    state.store = storeOf(ONE);
    expect((await turnAccounts(keptOn(ONE, "a2")))?.[0]).toBe(idOf(ONE, "a2"));
  });

  it("takes the pool's order in a chat with no account yet", async () => {
    state.store = storeOf(ONE, { [idOf(ONE, "a1")]: accountLimit() });
    expect((await turnAccounts({ sessionId: "s-1", updatedAt: 1 }))?.[0]).toBe(idOf(ONE, "a2"));
  });

  it("goes to another account when the chat's own is switched off", async () => {
    const store = storeOf(ONE, { [idOf(ONE, "a1")]: accountLimit() });
    store.operatorDisabled = { [idOf(ONE, "a1")]: { setAt: 1 } } as AuthProfileStore["operatorDisabled"];
    state.store = store;
    expect((await turnAccounts(keptOn(ONE, "a1")))?.[0]).toBe(idOf(ONE, "a2"));
  });
});

describe("a turn on another model the operator picked", () => {
  it("takes the pool's order when it falls back to a provider that allows no move", async () => {
    state.store = storeOf(ONE);
    const attempts: [string, readonly string[] | undefined][] = [];
    await turnAccounts(keptOn(ONE, "a2"), {
      provider: "openai",
      model: "picked-model",
      fallbacksOverride: [`${ONE}/${MODEL}`],
      run: async (provider, _model, options) => {
        attempts.push([provider, options?.allowedProfileIds]);
        if (provider === "openai") {
          throw new Error("503 overloaded");
        }
        return "answered";
      },
    });
    expect(attempts.at(-1)).toEqual([ONE, undefined]);
  });
});

describe("the compaction before a turn on a model too small for the chat", () => {
  /** The accounts that compaction may ask, with the chat's own account healthy or not. */
  async function compactionAccounts(provider: string, more: Partial<RunWithModelFallbackParams<string>> = {}) {
    MODEL_CONTEXT_TOKEN_CACHE.set(`cliproxy/${MODEL}`, 32_000);
    let projected = 32_000;
    const beforeUndersizedCandidate = vi.fn(async (_candidate: { allowedProfileIds?: readonly string[] }) => {
      projected = 4_000;
      return { compacted: true, projectedInputTokens: projected };
    });
    await turnAccounts(keptOn(provider, "a2"), {
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      activeCandidate: { provider: "cliproxy", model: MODEL },
      beforeUndersizedCandidate,
      ...more,
    });
    expect(beforeUndersizedCandidate).toHaveBeenCalledOnce();
    return beforeUndersizedCandidate.mock.calls[0]?.[0].allowedProfileIds;
  }

  it("asks the account the turn starts on alone, where the provider allows no move", async () => {
    state.store = storeOf(ONE);
    expect(await compactionAccounts(ONE)).toEqual([idOf(ONE, "a2")]);
  });

  it("keeps the turn's whole list where the provider allows moves, or a person named the account", async () => {
    state.store = storeOf(FREE);
    expect(await compactionAccounts(FREE)).toEqual([idOf(FREE, "a1"), idOf(FREE, "a2")]);
    state.store = storeOf(ONE);
    expect(await compactionAccounts(ONE, { namedProfileId: idOf(ONE, "a2") })).toHaveLength(2);
  });
});

describe("the account a chat is on", () => {
  const kept = keptOn(ONE, "a1");

  it("is the one a turn last started on, though another provider answered since", () => {
    const request = { startedAt: 1, provider: FREE, model: "other", authProfileId: "anthropic:work", promptTokens: 5 };
    expect(chatAccountAt({ ...kept, lastTurn: { sessionId: "s-1", turn: {}, request } }, ONE)).toBe(idOf(ONE, "a1"));
  });

  it("is none after a reset", () => {
    expect(chatAccountAt({ ...kept, sessionId: "s-2" }, ONE)).toBeUndefined();
  });
});
