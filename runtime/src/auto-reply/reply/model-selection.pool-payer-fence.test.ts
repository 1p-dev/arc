import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
    { id: "gpt-5", name: "GPT-5", provider: "openai" },
  ]),
}));

import * as authProfilesRuntime from "../../agents/auth-profiles.runtime.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import * as poolsStore from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { pendingPoolFenceNotice } from "../../sessions/repin-notice-delivery.js";
import { buildEmbeddedRunBaseParams, resolveModelFallbackOptions } from "./agent-runner-utils.js";
import { createModelSelectionState, resolveStoredModelOverride } from "./model-selection.js";
import type { FollowupRun } from "./queue/types.js";

describe("channel turn pool payer fence", () => {
  let routingTempDir = "";

  beforeEach(() => {
    routingTempDir = mkdtempSync(path.join(os.tmpdir(), "p1-chan-pool-fence-"));
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(routingTempDir, "routing.db"));
    setProvidersDbPathForTests(path.join(routingTempDir, "providers.db"));
    setPlayerOneDbPathForTests(path.join(routingTempDir, "1p.db"));
    flushRouterCaches();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    if (routingTempDir) {
      rmSync(routingTempDir, { recursive: true, force: true });
      routingTempDir = "";
    }
  });

  it("blocks an out-of-pool stored model pin and clears a stale out-of-pool authProfileOverride", async () => {
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b", "openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });

    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" },
        "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
      },
    });

    const cfg: PlayerOneConfig = {};
    const entry: SessionEntry = {
      sessionId: "chan-sess-1",
      updatedAt: Date.now(),
      poolId: "pool-2",
      // Stored pin targets openai (zero accounts in Pool #2), plus stale authProfileOverride from Default Pool.
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "anthropic:acct-a",
      authProfileOverrideSource: "auto",
    };
    const sessionStore: Record<string, SessionEntry> = { "agent:main:telegram:1": entry };

    const state = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore,
      sessionKey: "agent:main:telegram:1",
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        poolId: "pool-2",
        poolName: "Pool #2",
      },
    });

    // Out-of-pool openai pin must NOT override Pool #2's anthropic route.
    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-sonnet-4-6");
    // Stale out-of-pool authProfileOverride must be cleared.
    expect(entry.authProfileOverride).toBeUndefined();
  });

  it.each([
    ["an ordinary message clears it", undefined, undefined],
    ["a side question keeps it", true, "anthropic:acct-a"],
  ])("an account outside the pool, saved for the chat: %s", async (_label, sideQuestion, kept) => {
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" },
      },
    });
    const sessionKey = "agent:main:telegram:side-question";
    const entry: SessionEntry = {
      sessionId: "chan-side-question",
      updatedAt: Date.now(),
      poolId: "pool-2",
      authProfileOverride: "anthropic:acct-a",
      authProfileOverrideSource: "user",
    };
    await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
      ...(sideQuestion ? { sideQuestion } : {}),
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        poolId: "pool-2",
        poolName: "Pool #2",
      },
    });
    expect(entry.authProfileOverride).toBe(kept);
  });

  it("keeps a pin the pool holds no account for, runs the route, records the notice once, and clears it when the pin serves", async () => {
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    const storeSpy = vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: { "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" } },
    });
    const sessionKey = "agent:main:telegram:fenced-pin";
    const entry: SessionEntry = {
      sessionId: "chan-fenced-pin",
      updatedAt: Date.now(),
      poolId: "pool-2",
      providerOverride: "openai",
      modelOverride: "gpt-5",
    };
    const turn = () =>
      createModelSelectionState({
        cfg: {},
        agentId: "main",
        agentCfg: undefined,
        sessionEntry: entry,
        sessionStore: { [sessionKey]: entry },
        sessionKey,
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-6",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        hasModelDirective: false,
        route: {
          primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
          fallbacks: [],
          source: "default",
          poolId: "pool-2",
          poolName: "Pool #2",
        },
      });

    const fenced = await turn();
    // The fence is unchanged: the route runs, and the pin stays stored.
    expect(fenced.provider).toBe("anthropic");
    expect(fenced.pinned).toBeUndefined();
    expect(fenced.standsInForPick).toBe(true);
    expect(entry.providerOverride).toBe("openai");
    expect(entry.modelOverride).toBe("gpt-5");
    const expected = {
      active: true,
      pinnedModel: "openai/gpt-5",
      fallbackModel: "anthropic/claude-sonnet-4-6",
      reason: "No account for openai/gpt-5 is in Pool #2.",
      poolFence: true,
    };
    expect(entry.temporaryFallback).toEqual(expected);
    expect(pendingPoolFenceNotice(entry)).toEqual(expected);

    // Once an account of the pin's provider is in the pool, the pin serves and the record goes.
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b", "openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    storeSpy.mockReturnValue({
      version: 1,
      profiles: {
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" },
        "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
      },
    });
    const served = await turn();
    expect(served.provider).toBe("openai");
    expect(served.pinned).toBe(true);
    expect(entry.temporaryFallback).toBeUndefined();
  });

  it("records no switch when the picked model is the one the route runs, and drops an earlier record of one", async () => {
    poolsStore.writeAccountPool({
      id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
      name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["local-llm:config", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: { "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" } },
    });
    const sessionKey = "agent:main:telegram:picked-is-route";
    const entry: SessionEntry = {
      sessionId: "chan-picked-is-route",
      updatedAt: Date.now(),
      providerOverride: "local-llm",
      modelOverride: "small-model",
      temporaryFallback: {
        active: true,
        pinnedModel: "local-llm/small-model",
        fallbackModel: "local-llm/small-model",
        reason: "No account for local-llm/small-model is in Default Pool.",
        poolFence: true,
      },
    };
    const state = await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      defaultProvider: "local-llm",
      defaultModel: "small-model",
      provider: "local-llm",
      model: "small-model",
      hasModelDirective: false,
      route: {
        primary: { provider: "local-llm", model: "small-model" },
        fallbacks: [],
        source: "default",
        poolId: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        poolName: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
      },
    });
    expect(`${state.provider}/${state.model}`).toBe("local-llm/small-model");
    // It is the picked model, so it keeps the chat's own effort level.
    expect(state.standsInForPick).toBeUndefined();
    expect(entry.modelOverride).toBe("small-model");
    expect(entry.temporaryFallback).toBeUndefined();
  });

  it("names the chat's own pool when the turn has no route", async () => {
    poolsStore.writeAccountPool({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: { "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "k-b" } },
    });
    const sessionKey = "agent:main:telegram:fenced-pin-no-route";
    const entry: SessionEntry = {
      sessionId: "chan-fenced-pin-no-route",
      updatedAt: Date.now(),
      poolId: "pool-2",
      poolAssignedBy: "operator",
      providerOverride: "openai",
      modelOverride: "gpt-5",
    };
    const state = await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
    });
    expect(state.provider).toBe("anthropic");
    expect(entry.temporaryFallback?.reason).toBe("No account for openai/gpt-5 is in Pool #2.");
  });

  it("records no switch for a turn whose pool can't be confirmed, and leaves an earlier record alone", async () => {
    closeSessionsDb();
    setSessionsDbPathForTests(path.join(routingTempDir, "sessions.db"));
    try {
      vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
        version: 1,
        profiles: {
          "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
          "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
        },
      });
      // The pin is the thread parent's, and the channel names the turn's own model: the refused route names none.
      const storeDir = path.join(routingTempDir, "agents", "main", "sessions");
      mkdirSync(storeDir, { recursive: true });
      const storePath = path.join(storeDir, "sessions.json");
      const parentSessionKey = "agent:main:discord:channel:parent";
      await SessionStore.upsert(storePath, parentSessionKey, {
        sessionId: "chan-parent",
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "gpt-5",
      });
      const sessionKey = "agent:main:subagent:thread-child";
      const turn = async (earlier?: SessionEntry["temporaryFallback"]) => {
        const entry: SessionEntry = {
          sessionId: "thread-child",
          updatedAt: Date.now(),
          poolId: "pool-2",
          poolAssignedBy: "inherited",
          ...(earlier ? { temporaryFallback: earlier } : {}),
        };
        const state = await createModelSelectionState({
          cfg: {},
          agentId: "main",
          agentCfg: undefined,
          sessionEntry: entry,
          sessionStore: { [sessionKey]: entry },
          sessionKey,
          parentSessionKey,
          storePath,
          defaultProvider: "",
          defaultModel: undefined,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          hasModelDirective: false,
          route: {
            fallbacks: [],
            source: "none",
            reason: "Could not read the account pools.",
            poolRefused: true,
            poolId: poolsStore.UNREADABLE_ACCOUNT_POOL_ID,
            poolName: "Account pools",
            poolSource: "session_inherited",
            poolExists: false,
          },
        });
        expect(state.pinned).toBeUndefined();
        return entry.temporaryFallback;
      };

      expect(await turn()).toBeUndefined();
      const earlier = {
        active: true,
        pinnedModel: "openai/gpt-5",
        fallbackModel: "anthropic/claude-sonnet-4-6",
        reason: "No account for openai/gpt-5 is in Pool #2.",
        poolFence: true,
      } as const;
      expect(await turn({ ...earlier })).toEqual(earlier);
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });

  it("runs a child chat on its own pool's model and leaves its parent's saved pick as it was", async () => {
    vi.stubEnv("PLAYER_ONE_STATE_DIR", routingTempDir);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", path.join(routingTempDir, "agent"));
    closeSessionsDb();
    setSessionsDbPathForTests(path.join(routingTempDir, "sessions.db"));
    try {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
            "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
          },
        },
        process.env.PLAYER_ONE_AGENT_DIR,
      );
      clearRuntimeAuthProfileStoreSnapshots();
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      writeRoutingTable({
        providerOrder: ["anthropic", "openai"],
        default: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"] },
        rules: [],
      });
      poolsStore.writeAccountPool({
        id: poolsStore.DEFAULT_ACCOUNT_POOL_ID,
        name: poolsStore.DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:acct-a", "openai:acct-o"],
        strategy: { kind: "inherit" },
      });
      poolsStore.writeAccountPool({
        id: "pool-2",
        name: "Pool #2",
        isDefault: false,
        accountOrder: ["anthropic:acct-a"],
        strategy: { kind: "inherit" },
      });
      flushRouterCaches();

      const storeDir = path.join(routingTempDir, "agents", "main", "sessions");
      mkdirSync(storeDir, { recursive: true });
      const storePath = path.join(storeDir, "sessions.json");
      const parentSessionKey = "agent:main:discord:channel:parent";
      await SessionStore.upsert(storePath, parentSessionKey, {
        sessionId: "chan-parent",
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "gpt-5",
      });
      const savedParent = structuredClone(SessionStore.get(storePath, parentSessionKey));
      const sessionKey = `${parentSessionKey}:thread:1`;
      const entry: SessionEntry = {
        sessionId: "thread-child",
        updatedAt: Date.now(),
        poolId: "pool-2",
        poolAssignedBy: "operator",
      };

      // Two turns: the second reads the parent's row as the first one left it.
      for (let turn = 0; turn < 2; turn += 1) {
        const state = await createModelSelectionState({
          cfg: {},
          agentId: "main",
          agentCfg: undefined,
          sessionEntry: entry,
          sessionStore: { [sessionKey]: entry },
          sessionKey,
          parentSessionKey,
          storePath,
          defaultProvider: "anthropic",
          defaultModel: "claude-sonnet-4-6",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          hasModelDirective: false,
        });
        await settleOffPathEntryWrites();

        expect(`${state.provider}/${state.model}`).toBe("anthropic/claude-sonnet-4-6");
        expect(SessionStore.get(storePath, parentSessionKey)).toEqual(savedParent);
      }
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      vi.unstubAllEnvs();
      clearRuntimeAuthProfileStoreSnapshots();
    }
  });

  it("threads poolId through resolveModelFallbackOptions and buildEmbeddedRunBaseParams", () => {
    const run = {
      agentId: "main",
      agentDir: "/tmp/agent",
      sessionId: "chan-sess-2",
      sessionKey: "agent:main:telegram:2",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/ws",
      config: {},
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      poolId: "pool-2",
      timeoutMs: 30_000,
      blockReplyBreak: "text_end",
    } as FollowupRun["run"];

    const fallbackOpts = resolveModelFallbackOptions(run);
    expect(fallbackOpts).toMatchObject({ poolId: "pool-2" });

    const baseParams = buildEmbeddedRunBaseParams({
      run,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      runId: "run-1",
      authProfile: {},
    });
    expect(baseParams).toMatchObject({ poolId: "pool-2" });
  });

  it("does not leak an ignored sessionEntry.poolId on an unseeded Default Pool route, and resolves from the row with provenance when route is omitted", async () => {
    poolsStore.writeAccountPool({
      id: "pool-outside",
      name: "Outside Pool",
      isDefault: false,
      accountOrder: ["openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-project",
      name: "Project Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });

    const project = createProject({ name: "Scoped Chat Project" });
    updateProject(project.id, { defaultPoolId: "pool-project", allowedPools: ["pool-project"] });

    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue({
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
        "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
      },
    });

    const cfg: PlayerOneConfig = {};

    // Case 1: route IS present with unseeded Default Pool (route.poolId === undefined)
    // while sessionEntry carries an out-of-fence inherited poolId ("pool-outside").
    // The fallback must NOT leak sessionEntry.poolId into pin checks!
    const unseededKey = "agent:main:telegram:unseeded-1";
    const unseededEntry: SessionEntry = {
      sessionId: "unseeded-1",
      updatedAt: Date.now(),
      poolId: "pool-outside",
      poolAssignedBy: "inherited",
      providerOverride: "openai",
      modelOverride: "gpt-5",
    };
    // Seed an empty Default Pool? No: unseeded means no "default" row in account_pools, so route.poolId is undefined.
    // On unseeded Default Pool, both anthropic and openai are accessible unless fenced; make pool-outside have ONLY
    // anthropic so we can prove whether pool-outside leaked:
    poolsStore.writeAccountPool({
      id: "pool-outside",
      name: "Outside Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    const unseededState = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: unseededEntry,
      sessionStore: { [unseededKey]: unseededEntry },
      sessionKey: unseededKey,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        poolId: undefined,
        poolSource: "default",
        poolExists: true,
      },
    });
    // Because unseeded Default Pool admits openai:acct-o, the openai/gpt-5 pin must survive
    // (if sessionEntry.poolId="pool-outside" leaked, it would have blocked openai/gpt-5!).
    expect(unseededState.provider).toBe("openai");
    expect(unseededState.model).toBe("gpt-5");

    // Case 2: route is OMITTED while sessionEntry holds a legitimate operator-picked pool ("pool-outside",
    // which holds only anthropic:acct-a) outside the project's list ("pool-project").
    // Must still resolve from the row with provenance and enforce pool-outside (blocking openai/gpt-5)!
    const opKey = "agent:main:telegram:op-no-route";
    setSessionProjectId(opKey, project.id);
    const opEntry: SessionEntry = {
      sessionId: "op-no-route",
      updatedAt: Date.now(),
      poolId: "pool-outside",
      poolAssignedBy: "operator",
      providerOverride: "openai",
      modelOverride: "gpt-5",
    };
    const opState = await createModelSelectionState({
      cfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: opEntry,
      sessionStore: { [opKey]: opEntry },
      sessionKey: opKey,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
    });
    expect(opState.provider).toBe("anthropic");
    expect(opState.model).toBe("claude-sonnet-4-6");

    // Case 3: resolveStoredModelOverride called without poolId on a session with an out-of-fence inherited pool
    // must resolve against the project's pool (pool-project, which has anthropic:acct-a), NOT leak pool-outside.
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = routingTempDir;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(routingTempDir, "agent");
    try {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "k-a" },
            "openai:acct-o": { type: "api_key", provider: "openai", key: "k-o" },
          },
        },
        process.env.PLAYER_ONE_AGENT_DIR,
      );
      clearRuntimeAuthProfileStoreSnapshots();
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      writeRoutingTable({
        providerOrder: ["anthropic", "openai"],
        default: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"] },
        rules: [],
      });
      flushRouterCaches();
      poolsStore.writeAccountPool({
        id: "pool-outside",
        name: "Outside Pool",
        isDefault: false,
        accountOrder: ["openai:acct-o"],
        strategy: { kind: "inherit" },
      });
      const inheritedKey = "agent:main:telegram:inh-override";
      setSessionProjectId(inheritedKey, project.id);
      const inheritedEntry: SessionEntry = {
        sessionId: "inh-override",
        updatedAt: Date.now(),
        poolId: "pool-outside",
        poolAssignedBy: "inherited",
        providerOverride: "openai",
        modelOverride: "gpt-5",
      };
      const stored = resolveStoredModelOverride({
        sessionEntry: inheritedEntry,
        sessionKey: inheritedKey,
        cfg,
      });
      // Under pool-project (anthropic only), openai/gpt-5 is not in pool so reconciliation repins it to anthropic;
      // if pool-outside (openai only) had leaked, openai/gpt-5 would stay pinned!
      expect(stored?.provider).toBe("anthropic");

      // Case 4: an untyped resolvedPool passed through the public plugin-SDK resolveStoredModelOverride
      // is stripped at the boundary and still resolves under pool-project, never pool-outside.
      const untypedEntry: SessionEntry = {
        sessionId: "inh-override-untyped",
        updatedAt: Date.now(),
        poolId: "pool-outside",
        poolAssignedBy: "inherited",
        providerOverride: "openai",
        modelOverride: "gpt-5",
      };
      const untypedParams = {
        sessionEntry: untypedEntry,
        sessionKey: inheritedKey,
        cfg,
        resolvedPool: { poolId: "pool-outside", source: "session_explicit" },
      };
      const storedWithUntypedPool = resolveStoredModelOverride(untypedParams);
      expect(storedWithUntypedPool?.provider).toBe("anthropic");
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      clearRuntimeAuthProfileStoreSnapshots();
    }
  });
});
