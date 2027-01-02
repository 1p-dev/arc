import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { applyPlayerOnePlanModel } from "../../agents/providers/player-one-plan-models.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { reconcilePendingRouterDrops } from "../../agents/routing/removed-accounts.js";
import { _routerInternals, flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { buildUnlistedAccountFallback } from "../../sessions/pin-drop-notice.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import type { GatewayRequestContext } from "./types.js";

// Opening a chat moves its pin: the page reads the chat's pin through the
// activity snapshot (chat.activity, and sessions.messages.open's activity), so a
// chat pinned to a superseded model shows its successor straight away, and one
// pinned to an API key shows the subscription its next turn will run on. The
// row already in hand is rewritten; the store gets one guarded point update,
// off the response, that yields to an operator's pick made in between. The
// operator opened a chat pinned to claude-opus-4-8, which the catalogue
// supersedes to claude-opus-5-6, and the chip still said "Opus 4.8" (2026-09-26).

const state = vi.hoisted(() => ({
  stored: {} as Record<string, SessionEntry>,
  updates: 0,
  /** Holds the store's locked update back, to put an operator's pick in front of it. */
  gate: Promise.resolve(),
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  // Each read hands out a copy of what the store holds, as a real read does.
  loadSessionEntry: (key: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/pin-move-on-open/sessions.json",
    entry: state.stored[key] ? structuredClone(state.stored[key]) : undefined,
    canonicalKey: key,
  }),
}));

vi.mock("../../config/sessions/store.runtime.js", () => ({
  updateSessionStoreEntry: async (params: {
    sessionKey: string;
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
  }) => {
    await state.gate;
    const current = state.stored[params.sessionKey];
    const patch = await params.update(current);
    if (patch) {
      state.updates += 1;
      state.stored[params.sessionKey] = { ...current, ...patch };
    }
    return state.stored[params.sessionKey];
  },
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (entry: SessionEntry | undefined) => SessionEntry | undefined;
  }) => {
    await state.gate;
    const next = params.mutate(state.stored[params.sessionKey]);
    if (next) {
      state.updates += 1;
      state.stored[params.sessionKey] = next;
    }
    return state.stored[params.sessionKey];
  },
}));

const { resolveChatActivitySnapshot } = await import("./chat.js");

function context(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function pinned(provider: string, model: string): SessionEntry {
  return {
    sessionId: "session-pin",
    updatedAt: 1,
    sessionFile: "/tmp/pin-move-on-open/none.jsonl",
    playerOneSessionVersion: 1,
    providerOverride: provider,
    modelOverride: model,
  } as SessionEntry;
}

beforeEach(() => {
  state.stored = {};
  state.updates = 0;
  state.gate = Promise.resolve();
});

describe("opening a chat brings its pin up to date", () => {
  it("shows a superseded pin as its successor at once, and persists it once", async () => {
    const key = "agent:main:aa:opus-4-8-open";
    state.stored[key] = pinned("anthropic", "claude-opus-4-8");

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.providerOverride).toBe("anthropic");
    expect(opened.modelOverride).toBe("claude-opus-5-6");

    await vi.waitFor(() => expect(state.stored[key].modelOverride).toBe("claude-opus-5-6"));
    expect(state.updates).toBe(1);

    // Opened again: the stored row already names the successor, so nothing more is written.
    const reopened = await resolveChatActivitySnapshot(key, context());
    expect(reopened.modelOverride).toBe("claude-opus-5-6");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(1);
  });

  it("leaves an operator's pick made before the move lands", async () => {
    const key = "agent:main:aa:opus-4-8-picked";
    state.stored[key] = pinned("anthropic", "claude-opus-4-8");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.modelOverride).toBe("claude-opus-5-6");
    // The operator picks another model before the store's locked update runs.
    state.stored[key] = pinned("openai-codex", "gpt-6-sol");
    release();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.stored[key].providerOverride).toBe("openai-codex");
    expect(state.stored[key].modelOverride).toBe("gpt-6-sol");
    expect(state.updates).toBe(0);
  });

  it("never folds an API-key pin across providers when opening a chat", async () => {
    const key = "agent:main:aa:api-pin-open";
    state.stored[key] = { ...pinned("openai", "gpt-6-sol"), authProfileOverride: "openai:default" } as SessionEntry;

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.providerOverride).toBe("openai");
    expect(opened.modelOverride).toBe("gpt-6-sol");

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.stored[key].providerOverride).toBe("openai");
    expect(state.stored[key].authProfileOverride).toBe("openai:default");
    expect(state.updates).toBe(0);
  });

  it("reports a current pin, and an unpinned chat, as stored and writes nothing", async () => {
    const key = "agent:main:aa:current-pin";
    state.stored[key] = pinned("anthropic", "claude-opus-5-6");
    expect((await resolveChatActivitySnapshot(key, context())).modelOverride).toBe("claude-opus-5-6");
    state.stored["agent:main:aa:unpinned"] = {
      sessionId: "s",
      updatedAt: 1,
      playerOneSessionVersion: 1,
    } as SessionEntry;
    expect((await resolveChatActivitySnapshot("agent:main:aa:unpinned", context())).modelOverride).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(0);
  });

  it("upgrades a legacy chat to the current session version alongside its pin move, keeping both", async () => {
    const key = "agent:main:aa:legacy-opus-4-8";
    const { playerOneSessionVersion: _dropped, ...legacy } = pinned("anthropic", "claude-opus-4-8");
    state.stored[key] = legacy as SessionEntry;

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.modelOverride).toBe("claude-opus-5-6");

    await vi.waitFor(() => {
      expect(state.stored[key].playerOneSessionVersion).toBe(1);
      expect(state.stored[key].modelOverride).toBe("claude-opus-5-6");
    });
    // Two point updates, one per fact, each over what the other left.
    expect(state.updates).toBe(2);

    await resolveChatActivitySnapshot(key, context());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(2);
  });

  it("skips ACP harness sessions so providerOverride/modelOverride never drift from acp.runtimeOptions.model", async () => {
    const supersededKey = "agent:robin:acp:superseded-pin";
    state.stored[supersededKey] = {
      ...pinned("anthropic", "claude-opus-4-8"),
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: `${supersededKey}:runtime`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        runtimeOptions: { model: "anthropic/claude-opus-4-8" },
      },
    } as SessionEntry;

    const apiPinSessionKey = "agent:robin:acp:api-pin";
    state.stored[apiPinSessionKey] = {
      ...pinned("openai", "gpt-6-sol"),
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: `${apiPinSessionKey}:runtime`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        runtimeOptions: { model: "openai/gpt-6-sol" },
      },
    } as SessionEntry;

    const supersededOpen = await resolveChatActivitySnapshot(supersededKey, context());
    expect(supersededOpen.providerOverride).toBe("anthropic");
    expect(supersededOpen.modelOverride).toBe("claude-opus-4-8");

    const apiOpen = await resolveChatActivitySnapshot(apiPinSessionKey, context());
    expect(apiOpen.providerOverride).toBe("openai");
    expect(apiOpen.modelOverride).toBe("gpt-6-sol");

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.stored[supersededKey].modelOverride).toBe("claude-opus-4-8");
    expect(state.stored[apiPinSessionKey].providerOverride).toBe("openai");
    expect(state.updates).toBe(0);
  });

  it("shows a pick whose account its router may have deleted, with what the chat was told, and writes nothing", async () => {
    await withStateDirEnv("pin-move-waiting-", async ({ stateDir }) => {
      vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
      recheckAuthSingleStoreEnabled();
      clearRuntimeAuthProfileStoreSnapshots();
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      try {
        saveAuthProfileStore({
          version: 1,
          profiles: { "anthropic:other": { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok: fixture
        });
        const picked = "anthropic:via:cliproxy:a1";
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
        });
        const key = "agent:main:aa:waiting-pick";
        const told = buildUnlistedAccountFallback({
          pinned: { provider: "anthropic", model: "claude-opus-5-6" },
          route: { provider: "openai", model: "gpt-5.5" },
        });
        state.stored[key] = {
          ...pinned("anthropic", "claude-opus-5-6"),
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
          temporaryFallback: told,
        };

        const opened = await resolveChatActivitySnapshot(key, context());
        expect(opened).toMatchObject({
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
          temporaryFallback: told,
        });
        expect(opened).not.toHaveProperty("repinNotice");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(state.updates).toBe(0);
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        clearRuntimeAuthProfileStoreSnapshots();
        vi.unstubAllEnvs();
        recheckAuthSingleStoreEnabled();
      }
    });
  });

  it("reports pinGone temporaryFallback ahead of a stored fallback on chat.activity and writes nothing", async () => {
    await withStateDirEnv("pin-move-gone-plan-", async ({ stateDir }) => {
      vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
      recheckAuthSingleStoreEnabled();
      clearRuntimeAuthProfileStoreSnapshots();
      applyPlayerOnePlanModel(undefined);
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
      try {
        const accountId = "anthropic:work";
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
        saveAuthProfileStore({
          version: 1,
          profiles: { [accountId]: { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok: fixture
          accountPlace: { [accountId]: "routable" },
          arcUse: { [accountId]: { allowed: true, by: "operator", at: "2026-12-30T10:00:00Z" } },
        });
        flushRouterCaches();
        _routerInternals.primedCatalogForTests = {
          known: new Set(["anthropic/claude-haiku-5-5"]),
          capabilities: new Map(),
          contextWindows: new Map(),
          inputs: new Map(),
          firstModelByProvider: new Map([["anthropic", "claude-haiku-5-5"]]),
          signature: "gone-plan-activity-fixture",
        };

        const key = "agent:main:aa:gone-plan-open";
        state.stored[key] = {
          ...pinned("player-one-trial", "player-one-ai"),
          temporaryFallback: {
            active: true,
            pinnedModel: "player-one-trial/player-one-ai",
            fallbackModel: "openai/stale-model",
            reason: "cooldown_account",
            retryAt: Date.now() + 60_000,
          },
        };

        const opened = await resolveChatActivitySnapshot(key, context());
        expect(opened.providerOverride).toBe("player-one-trial");
        expect(opened.modelOverride).toBe("player-one-ai");
        expect(opened.temporaryFallback).toEqual({
          active: true,
          pinnedModel: "player-one-trial/player-one-ai",
          fallbackModel: "anthropic/claude-haiku-5-5",
          reason: "plan_model_gone",
          pinGone: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(state.updates).toBe(0);
      } finally {
        _routerInternals.primedCatalogForTests = null;
        setProvidersDbPathForTests(null);
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        clearRuntimeAuthProfileStoreSnapshots();
        vi.unstubAllEnvs();
        recheckAuthSingleStoreEnabled();
        flushRouterCaches();
      }
    });
  });
});
