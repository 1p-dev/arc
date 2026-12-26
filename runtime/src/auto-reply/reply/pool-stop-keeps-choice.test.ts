import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
    { id: "gpt-5", name: "GPT-5", provider: "openai" },
  ]),
}));

const piEmbeddedMock = vi.hoisted(() => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  runEmbeddedPiAgent: vi.fn(),
  queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
}));

vi.mock("../../agents/pi-embedded.js", () => piEmbeddedMock);

import * as authProfilesRuntime from "../../agents/auth-profiles.runtime.js";
import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { resolveActivePoolForContext, resolvedPoolOfRoute } from "../../agents/routing/active-pool.js";
import { observePoolFence, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import * as poolsStore from "../../agents/routing/pools-store.js";
import { flushRouterCaches, OUTSIDE_POOL_REFUSAL_MESSAGE, resolveRoute } from "../../agents/routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { getReplyFromConfig } from "../reply.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { createFollowupRunner } from "./followup-runner.js";
import { resolveReplyDirectives } from "./get-reply-directives.js";
import { createModelSelectionState } from "./model-selection.js";
import type { TypingController } from "./typing.js";

const LLAMA3: ModelDefinitionConfig = {
  id: "llama3",
  name: "Llama 3",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
};

const REFUSED_POOL_CASES = [
  {
    name: "deleted pool",
    poolId: "pool-deleted",
    seedPool: () => {
      // Pool does not exist in routing.db; Default exists so pool fence is active.
      poolsStore.writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:acct-a", "openai:acct-o"],
        strategy: { kind: "inherit" },
      });
    },
    expectedPhrase: "under Admin → Routing",
  },
  {
    name: "empty pool",
    poolId: "pool-empty",
    seedPool: () => {
      poolsStore.writeAccountPool({
        id: "pool-empty",
        name: "Empty Pool",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
    },
    expectedPhrase: "has no accounts configured for chat",
  },
  {
    name: "pool whose account list can't be read",
    poolId: "pool-damaged",
    seedPool: () => {
      poolsStore.writeAccountPool({
        id: "pool-damaged",
        name: "Damaged Pool",
        isDefault: false,
        accountOrder: ["anthropic:acct-a", "openai:acct-o"],
        strategy: { kind: "inherit" },
      });
      const handle = openRoutingStoreHandle()!;
      handle.db.prepare("UPDATE account_pools SET account_order_json = ? WHERE id = ?").run("{bad", "pool-damaged");
      handle.bump();
    },
    expectedPhrase: 'Could not read which accounts are in account pool "Damaged Pool"',
  },
  {
    name: "chat-switched-off pool",
    poolId: "pool-chat-off",
    seedPool: () => {
      poolsStore.writeAccountPool({
        id: "pool-chat-off",
        name: "Chat Off Pool",
        isDefault: false,
        accountOrder: ["anthropic:acct-a", "openai:acct-o"],
        strategy: { kind: "inherit" },
        disabledKinds: { chat: true },
      });
    },
    expectedPhrase: "Chat is turned off",
  },
] as const;

describe("pool-stopped turns preserve chat choice and tell queued messages why", () => {
  let tmpDir = "";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "p1-pool-stop-keeps-choice-"));
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    closeSessionsDb();
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"] } });
    flushRouterCaches();
    vi.clearAllMocks();
  });

  afterEach(() => {
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    closeSessionsDb();
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setSessionsDbPathForTests(null);
    flushRouterCaches();
    vi.restoreAllMocks();
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it.each([
    ["Default", "default"],
    ["a named pool", "pool-team"],
  ])("keeps a picked account that is off in Arc when the others are only when picked, in %s", async (_name, poolId) => {
    const ids = ["openai:other", "openai:picked"];
    poolsStore.writeAccountPool({
      id: poolId,
      name: "Pool",
      isDefault: poolId === "default",
      accountOrder: ids,
      strategy: { kind: "inherit" },
    });
    const authStore = {
      version: 1,
      profiles: Object.fromEntries(
        ids.map((id) => [id, { type: "api_key" as const, provider: "openai", key: `test-${id}` }]), // secret-scan-ok: test fixture
      ),
      accountPlace: { "openai:other": "not_routable" as const, "openai:picked": "not_routable" as const },
      arcUse: { "openai:picked": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
    saveAuthProfileStore(authStore);
    flushRouterCaches();
    const sessionKey = "agent:main:picked-off";
    const entry: SessionEntry = {
      sessionId: "sess-picked-off",
      updatedAt: Date.now(),
      poolId,
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "openai:picked",
      authProfileOverrideSource: "user",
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
      route: resolveRoute({ cfg: {}, context: { poolId } }),
    });

    expect(`${state.provider}/${state.model}`).toBe("openai/gpt-5");
    expect(entry.authProfileOverride).toBe("openai:picked");
    expect(entry.authProfileOverrideSource).toBe("user");
    expect(entry.temporaryFallback).toBeUndefined();
  });

  for (const scenario of REFUSED_POOL_CASES) {
    it(`preserves stored model and account pin and records no pool-fence fallback on a ${scenario.name}`, async () => {
      scenario.seedPool();
      const authStore = {
        version: 1,
        profiles: {
          "anthropic:acct-a": { type: "api_key" as const, provider: "anthropic", key: "k-a" }, // secret-scan-ok: test fixture
          "openai:acct-o": { type: "api_key" as const, provider: "openai", key: "k-o" }, // secret-scan-ok: test fixture
        },
        accountPlace: { "anthropic:acct-a": "routable" as const, "openai:acct-o": "routable" as const },
      };
      vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
      saveAuthProfileStore(authStore);
      flushRouterCaches();

      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            // Allowlist and mocked catalogue both omit openai/gpt-5-missing so allowlist cleanup fires if unguarded.
            models: { "anthropic/claude-sonnet-4-6": {} },
          },
        },
      } as PlayerOneConfig;

      const storeDir = path.join(tmpDir, "agents", "main", "sessions");
      mkdirSync(storeDir, { recursive: true });
      const storePath = path.join(storeDir, "sessions.json");
      const sessionKey = `agent:main:telegram:${scenario.poolId}`;
      const entry: SessionEntry = {
        sessionId: `sess-${scenario.poolId}`,
        updatedAt: Date.now(),
        poolId: scenario.poolId,
        poolAssignedBy: "operator",
        providerOverride: "openai",
        modelOverride: "gpt-5-missing",
        authProfileOverride: "openai:acct-o",
        authProfileOverrideSource: "user",
      };
      writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

      const route = resolveRoute({
        cfg,
        context: { agentId: "main", sessionId: sessionKey, poolId: scenario.poolId, sessionPoolAssignedBy: "operator" },
      });
      expect(route.source).toBe("none");
      expect(route.source === "none" && route.poolRefused).toBe(true);

      await createModelSelectionState({
        cfg,
        agentId: "main",
        agentCfg: undefined,
        sessionEntry: entry,
        sessionStore: { [sessionKey]: entry },
        sessionKey,
        storePath,
        defaultProvider: "",
        defaultModel: undefined,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        hasModelDirective: false,
        route,
      });

      expect(entry.providerOverride).toBe("openai");
      expect(entry.modelOverride).toBe("gpt-5-missing");
      expect(entry.authProfileOverride).toBe("openai:acct-o");
      expect(entry.authProfileOverrideSource).toBe("user");
      expect(entry.temporaryFallback).toBeUndefined();
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBe("openai");
      expect(persisted?.modelOverride).toBe("gpt-5-missing");
      expect(persisted?.authProfileOverride).toBe("openai:acct-o");
      expect(persisted?.temporaryFallback).toBeUndefined();

      // Parent pin + channel model on the same refused pool must also record no pool-fence fallback notice.
      const parentKey = `agent:main:discord:parent-${scenario.poolId}`;
      const childKey = `agent:main:discord:child-${scenario.poolId}`;
      await SessionStore.upsert(storePath, parentKey, {
        sessionId: `parent-${scenario.poolId}`,
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "gpt-5",
      });
      const childEntry: SessionEntry = {
        sessionId: `child-${scenario.poolId}`,
        updatedAt: Date.now(),
        poolId: scenario.poolId,
        poolAssignedBy: "operator",
      };
      await createModelSelectionState({
        cfg: {},
        agentId: "main",
        agentCfg: undefined,
        sessionEntry: childEntry,
        sessionStore: { [childKey]: childEntry },
        sessionKey: childKey,
        parentSessionKey: parentKey,
        storePath,
        defaultProvider: "",
        defaultModel: undefined,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        hasModelDirective: false,
        route,
      });
      expect(childEntry.temporaryFallback).toBeUndefined();
    });

    it(`delivers the pool refusal reply to a queued message stopped by a ${scenario.name}`, async () => {
      scenario.seedPool();
      flushRouterCaches();

      const delivered: Array<{ text?: string; isError?: boolean }> = [];
      const typing: TypingController = {
        onReplyStart: async () => {},
        startTypingLoop: async () => {},
        startTypingOnText: async () => {},
        refreshTypingTtl: () => {},
        isActive: () => false,
        markRunComplete: () => {},
        markDispatchIdle: () => {},
        cleanup: () => {},
      };
      const sessionKey = `agent:main:queued:${scenario.poolId}`;
      const sessionEntry: SessionEntry = {
        sessionId: `s-queued-${scenario.poolId}`,
        updatedAt: Date.now(),
        poolId: scenario.poolId,
        poolAssignedBy: "operator",
        providerOverride: "openai",
        modelOverride: "gpt-5",
      };
      const runFollowup = createFollowupRunner({
        opts: {
          onBlockReply: async (payload) => {
            delivered.push(payload);
          },
        },
        typing,
        typingMode: "never",
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
        defaultModel: "anthropic/claude-sonnet-4-6",
      });

      await runFollowup({
        prompt: "queued message",
        enqueuedAt: Date.now(),
        run: {
          agentId: "main",
          agentDir: path.join(tmpDir, "agent"),
          sessionId: sessionEntry.sessionId,
          sessionKey,
          sessionFile: path.join(tmpDir, "queued.jsonl"),
          workspaceDir: tmpDir,
          config: {} as PlayerOneConfig,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          poolId: scenario.poolId,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          timeoutMs: 10_000,
          blockReplyBreak: "message_end",
        },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.isError).toBe(true);
      expect(delivered[0]?.text).toContain(scenario.expectedPhrase);

      // Outsider on a channel never receives a pool name or raw pool id.
      delivered.length = 0;
      await runFollowup({
        prompt: "outside queued message",
        enqueuedAt: Date.now(),
        originatingChannel: "telegram",
        run: {
          agentId: "main",
          agentDir: path.join(tmpDir, "agent"),
          sessionId: sessionEntry.sessionId,
          sessionKey,
          sessionFile: path.join(tmpDir, "queued.jsonl"),
          workspaceDir: tmpDir,
          config: {} as PlayerOneConfig,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          poolId: scenario.poolId,
          messageProvider: "telegram",
          senderIsOwner: false,
          timeoutMs: 10_000,
          blockReplyBreak: "message_end",
        },
      });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.text).toBe(OUTSIDE_POOL_REFUSAL_MESSAGE);
      expect(delivered[0]?.text).not.toContain(scenario.poolId);
      expect(delivered[0]?.text).not.toContain("Pool");

      // Deferred dispatch (used by chat.send) is settled with the pool refusal error, and nothing is sent to the chat.
      delivered.length = 0;
      const settle = vi.fn<(error?: unknown) => void>();
      await runFollowup({
        prompt: "deferred queued message",
        enqueuedAt: Date.now(),
        deferredDispatch: { settle },
        run: {
          agentId: "main",
          agentDir: path.join(tmpDir, "agent"),
          sessionId: sessionEntry.sessionId,
          sessionKey,
          sessionFile: path.join(tmpDir, "queued.jsonl"),
          workspaceDir: tmpDir,
          config: {} as PlayerOneConfig,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          poolId: scenario.poolId,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          timeoutMs: 10_000,
          blockReplyBreak: "message_end",
        },
      });
      expect(settle).toHaveBeenCalledTimes(1);
      const refusal = settle.mock.calls[0]?.[0];
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toContain(scenario.expectedPhrase);
      expect(delivered).toHaveLength(0);
    });
  }

  it("hides the pool name and id from outsiders on direct channel pool refusals too", async () => {
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
    const sessionKey = "agent:main:telegram:outside-direct";
    const entry: SessionEntry = {
      sessionId: "s-outside-direct",
      updatedAt: Date.now(),
      poolId: "pool-secret-id",
      poolAssignedBy: "operator",
    };
    const route = resolveRoute({
      cfg: {},
      context: { agentId: "main", sessionId: sessionKey, poolId: "pool-secret-id", sessionPoolAssignedBy: "operator" },
    });
    expect(route.source).toBe("none");
    const typing: TypingController = {
      onReplyStart: async () => {},
      startTypingLoop: async () => {},
      startTypingOnText: async () => {},
      refreshTypingTtl: () => {},
      isActive: () => false,
      markRunComplete: () => {},
      markDispatchIdle: () => {},
      cleanup: () => {},
    };
    const directRes = await resolveReplyDirectives({
      ctx: {
        Body: "hi",
        From: "telegram:outsider-99",
        To: "telegram:bot",
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        ChatType: "direct",
        SessionKey: sessionKey,
      } as MsgContext,
      cfg: {},
      agentId: "main",
      agentDir: path.join(tmpDir, "agent"),
      workspaceDir: tmpDir,
      agentCfg: undefined,
      sessionCtx: {
        Provider: "telegram",
        Surface: "telegram",
        From: "telegram:outsider-99",
        SenderId: "outsider-99",
      } as TemplateContext,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      sessionScope: "per-sender",
      groupResolution: undefined,
      isGroup: false,
      triggerBodyNormalized: "hi",
      commandAuthorized: false,
      defaultProvider: "",
      defaultModel: undefined,
      aliasIndex: { byAlias: new Map(), byKey: new Map() },
      route,
      provider: "anthropic",
      model: undefined,
      hasResolvedSentryModelOverride: false,
      typing,
    });
    expect(directRes.kind).toBe("reply");
    if (directRes.kind === "reply" && directRes.reply && !Array.isArray(directRes.reply)) {
      expect(directRes.reply.text).toBe(OUTSIDE_POOL_REFUSAL_MESSAGE);
      expect(directRes.reply.text).not.toContain("pool-secret-id");
    }
  });

  it("reconcileSessionModelPin does not save nearestOfferedModel when the pool refuses Arc, and saves nothing when Default pool cannot be read", async () => {
    // 1. Pool refusing Arc (`allowedHarnesses` excludes "arc") -> poolRefused -> no repin to nearestOfferedModel.
    poolsStore.writeAccountPool({
      id: "pool-no-arc",
      name: "Codex Only Pool",
      isDefault: false,
      accountOrder: ["openai:acct-o"],
      allowedHarnesses: ["codex"],
      strategy: { kind: "inherit" },
    });
    const authStore = {
      version: 1,
      profiles: {
        "openai:acct-o": {
          type: "api_key" as const,
          provider: "openai",
          key: "k-o", // secret-scan-ok: test fixture
          servedModels: ["gpt-5"],
        },
      },
      accountPlace: { "openai:acct-o": "routable" as const },
    };
    saveAuthProfileStore(authStore);
    flushRouterCaches();

    const arcRefusedEntry: SessionEntry = {
      sessionId: "s-no-arc",
      updatedAt: Date.now(),
      poolId: "pool-no-arc",
      poolAssignedBy: "operator",
      providerOverride: "openai",
      modelOverride: "gpt-5-missing",
    };
    const arcRefusedRes = reconcileSessionModelPinDetailed({
      entry: arcRefusedEntry,
      cfg: {},
      poolId: "pool-no-arc",
      resolvedPool: { poolId: "pool-no-arc", source: "session_explicit" },
      deps: {
        evaluateDeps: { store: authStore },
        evaluate: () => ({
          enabled: false,
          automatic: false,
          pickable: false,
          canBill: false,
          billingPhrase: "in_your_plan",
          reason: "model_not_served_by_account",
          explanation: "Model not offered",
          readyProfiles: [],
          accounts: [],
        }),
      },
    });
    expect(arcRefusedRes.repinned).toBe(false);
    expect(arcRefusedEntry.modelOverride).toBe("gpt-5-missing");

    // 2. Default pool unreadable while pools have been seen: reconcile, model-selection, and session-override save nothing;
    //    queued messages on a sign-in model get the unreadable-pool refusal while keyless providers can still run.
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    observePoolFence();
    closeRoutingStore();
    // Point routing.db at a directory so opening SQLite fails cleanly.
    const badDbDir = path.join(tmpDir, "unreadable-routing-dir");
    mkdirSync(badDbDir, { recursive: true });
    setRoutingDbPathForTests(badDbDir);
    flushRouterCaches();

    const unreadableEntry: SessionEntry = {
      sessionId: "s-default-unreadable",
      updatedAt: Date.now(),
      providerOverride: "openai",
      modelOverride: "gpt-5-missing",
      authProfileOverride: "openai:acct-o",
      authProfileOverrideSource: "user",
    };
    const storePath = path.join(tmpDir, "sessions-default-unreadable.json");
    writeFileSync(storePath, JSON.stringify({ "agent:main:unreadable": unreadableEntry }, null, 2));

    const unreadableReconcile = reconcileSessionModelPinDetailed({
      entry: unreadableEntry,
      cfg: {},
      storePath,
      sessionKey: "agent:main:unreadable",
      deps: {
        evaluateDeps: { store: authStore },
        evaluate: () => ({
          enabled: false,
          automatic: false,
          pickable: false,
          canBill: false,
          billingPhrase: "in_your_plan",
          reason: "disabled_account",
          explanation: "Account disabled",
          readyProfiles: [],
          accounts: [],
        }),
        resolveDefaultRoute: () => ({
          source: "default",
          primary: { provider: "ollama", model: "llama3" },
          fallbacks: [],
          dropped: [],
        }),
      },
    });
    expect(unreadableReconcile.repinned).toBe(false);
    expect(unreadableEntry.modelOverride).toBe("gpt-5-missing");

    await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "ollama",
      modelId: "llama3",
      agentDir: path.join(tmpDir, "agent"),
      sessionEntry: unreadableEntry,
      sessionStore: { "agent:main:unreadable": unreadableEntry },
      sessionKey: "agent:main:unreadable",
      storePath,
    });
    expect(unreadableEntry.authProfileOverride).toBe("openai:acct-o");
    expect(loadSessionStore(storePath, "test")["agent:main:unreadable"]?.authProfileOverride).toBe("openai:acct-o");

    const keylessOllamaCfg = {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [LLAMA3],
          },
        },
      },
    } as PlayerOneConfig;

    // 2a. Reply path with unreadable Default pool AND a keyless provider connected:
    //     a chat pinned to a sign-in model stops up front (owner vs outsider wording) and saves nothing.
    const routeWithKeyless = {
      source: "default" as const,
      primary: { provider: "ollama", model: "llama3" },
      fallbacks: [],
      dropped: [],
      poolId: "default",
      poolName: "Default Pool",
      poolSource: "default" as const,
      poolExists: true,
      poolStoreUnavailableFenced: true as const,
    };
    const replyStateSignIn = await createModelSelectionState({
      cfg: keylessOllamaCfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: unreadableEntry,
      sessionStore: { "agent:main:unreadable": unreadableEntry },
      sessionKey: "agent:main:unreadable",
      storePath,
      defaultProvider: "ollama",
      defaultModel: "llama3",
      provider: "ollama",
      model: "llama3",
      hasModelDirective: false,
      route: routeWithKeyless,
    });
    expect(replyStateSignIn.poolStoreUnavailableRefusal).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
    expect(unreadableEntry.temporaryFallback).toBeUndefined();
    expect(unreadableEntry.modelOverride).toBe("gpt-5-missing");
    expect(unreadableEntry.authProfileOverride).toBe("openai:acct-o");

    // Control 1 (reply path): chat pinned to keyless ollama keeps running on ollama with nothing saved.
    const keylessPinnedEntry: SessionEntry = {
      sessionId: "s-keyless-pinned",
      updatedAt: Date.now(),
      providerOverride: "ollama",
      modelOverride: "llama3",
    };
    const replyStateKeylessPin = await createModelSelectionState({
      cfg: keylessOllamaCfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: keylessPinnedEntry,
      sessionStore: { "agent:main:keyless-pin": keylessPinnedEntry },
      sessionKey: "agent:main:keyless-pin",
      storePath,
      defaultProvider: "ollama",
      defaultModel: "llama3",
      provider: "ollama",
      model: "llama3",
      hasModelDirective: false,
      route: routeWithKeyless,
    });
    expect(replyStateKeylessPin.poolStoreUnavailableRefusal).toBeUndefined();
    expect(replyStateKeylessPin.provider).toBe("ollama");
    expect(replyStateKeylessPin.model).toBe("llama3");

    // Control 2 (reply path): chat with nothing picked uses the keyless route with nothing saved.
    const unpinnedEntry: SessionEntry = {
      sessionId: "s-unpinned-default",
      updatedAt: Date.now(),
    };
    const replyStateUnpinned = await createModelSelectionState({
      cfg: keylessOllamaCfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: unpinnedEntry,
      sessionStore: { "agent:main:unpinned": unpinnedEntry },
      sessionKey: "agent:main:unpinned",
      storePath,
      defaultProvider: "ollama",
      defaultModel: "llama3",
      provider: "ollama",
      model: "llama3",
      hasModelDirective: false,
      route: routeWithKeyless,
    });
    expect(replyStateUnpinned.poolStoreUnavailableRefusal).toBeUndefined();
    expect(replyStateUnpinned.provider).toBe("ollama");
    expect(replyStateUnpinned.model).toBe("llama3");

    // 2b. Queued messages on unreadable Default pool with keyless provider connected:
    //     - chat with a sign-in pick stops up front before the walk (owner & outsider audiences);
    //     - chat pinned to keyless ollama runs;
    //     - unpinned chat hitting the real resolveApiKeyForProvider error delivers the refusal.
    const delivered: Array<{ text?: string; isError?: boolean }> = [];
    const typing: TypingController = {
      onReplyStart: async () => {},
      startTypingLoop: async () => {},
      startTypingOnText: async () => {},
      refreshTypingTtl: () => {},
      isActive: () => false,
      markRunComplete: () => {},
      markDispatchIdle: () => {},
      cleanup: () => {},
    };
    const runSignInPinnedFollowup = createFollowupRunner({
      opts: {
        onBlockReply: async (payload) => {
          delivered.push(payload);
        },
      },
      typing,
      typingMode: "never",
      sessionEntry: unreadableEntry,
      sessionStore: { "agent:main:unreadable": unreadableEntry },
      sessionKey: "agent:main:unreadable",
      defaultModel: "ollama/llama3",
    });

    piEmbeddedMock.runEmbeddedPiAgent.mockReset();
    await runSignInPinnedFollowup({
      prompt: "queued on sign-in pin even with keyless fallback",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: path.join(tmpDir, "agent"),
        sessionId: unreadableEntry.sessionId,
        sessionKey: "agent:main:unreadable",
        sessionFile: path.join(tmpDir, "queued.jsonl"),
        workspaceDir: tmpDir,
        config: keylessOllamaCfg,
        provider: "openai",
        model: "gpt-5-missing",
        pickedModel: true,
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        timeoutMs: 10_000,
        blockReplyBreak: "message_end",
      },
    });
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);

    // Outsider receives the neutral sentence without pool/store internals.
    delivered.length = 0;
    await runSignInPinnedFollowup({
      prompt: "queued outsider on sign-in pin",
      enqueuedAt: Date.now(),
      originatingChannel: "telegram",
      run: {
        agentId: "main",
        agentDir: path.join(tmpDir, "agent"),
        sessionId: unreadableEntry.sessionId,
        sessionKey: "agent:main:unreadable",
        messageProvider: "telegram",
        sessionFile: path.join(tmpDir, "queued.jsonl"),
        workspaceDir: tmpDir,
        config: keylessOllamaCfg,
        provider: "openai",
        model: "gpt-5-missing",
        pickedModel: true,
        senderIsOwner: false,
        timeoutMs: 10_000,
        blockReplyBreak: "message_end",
      },
    });
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toBe(OUTSIDE_POOL_REFUSAL_MESSAGE);

    // Control 1 (queued): chat pinned to keyless ollama runs and answers.
    delivered.length = 0;
    const runKeylessPinnedFollowup = createFollowupRunner({
      opts: {
        onBlockReply: async (payload) => {
          delivered.push(payload);
        },
      },
      typing,
      typingMode: "never",
      sessionEntry: keylessPinnedEntry,
      sessionStore: { "agent:main:keyless-pin": keylessPinnedEntry },
      sessionKey: "agent:main:keyless-pin",
      defaultModel: "ollama/llama3",
    });
    piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
      payloads: [{ text: "ollama keyless answer" }],
      meta: { agentMeta: { provider: "ollama", model: "llama3" } },
    });
    await runKeylessPinnedFollowup({
      prompt: "queued on keyless ollama",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: path.join(tmpDir, "agent"),
        sessionId: keylessPinnedEntry.sessionId,
        sessionKey: "agent:main:keyless-pin",
        sessionFile: path.join(tmpDir, "queued.jsonl"),
        workspaceDir: tmpDir,
        config: keylessOllamaCfg,
        provider: "ollama",
        model: "llama3",
        pickedModel: true,
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        timeoutMs: 10_000,
        blockReplyBreak: "message_end",
      },
    });
    expect(delivered.some((p) => p.text?.includes("ollama keyless answer"))).toBe(true);

    // Control 2 (queued): unpinned chat whose run hits the real resolveApiKeyForProvider error on unreadable Default
    // delivers the unreadable-pool refusal.
    delivered.length = 0;
    const runUnpinnedFollowup = createFollowupRunner({
      opts: {
        onBlockReply: async (payload) => {
          delivered.push(payload);
        },
      },
      typing,
      typingMode: "never",
      sessionEntry: unpinnedEntry,
      sessionStore: { "agent:main:unpinned": unpinnedEntry },
      sessionKey: "agent:main:unpinned",
      defaultModel: "anthropic/claude-sonnet-4-6",
    });
    piEmbeddedMock.runEmbeddedPiAgent.mockImplementationOnce(async () => {
      await resolveApiKeyForProvider({
        provider: "anthropic",
        cfg: {},
        store: authStore,
        poolId: "default",
      });
      throw new Error("expected resolveApiKeyForProvider to fail closed on unreadable Default pool");
    });
    await runUnpinnedFollowup({
      prompt: "queued unpinned hitting real key lookup",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: path.join(tmpDir, "agent"),
        sessionId: unpinnedEntry.sessionId,
        sessionKey: "agent:main:unpinned",
        sessionFile: path.join(tmpDir, "queued.jsonl"),
        workspaceDir: tmpDir,
        config: {} as PlayerOneConfig,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        timeoutMs: 10_000,
        blockReplyBreak: "message_end",
      },
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  });

  it("control: records pool-fence temporaryFallback on a readable pool whose accounts exclude the parent pin", async () => {
    poolsStore.writeAccountPool({
      id: "pool-anthropic-only",
      name: "Anthropic Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    const authStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key" as const, provider: "anthropic", key: "k-a" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "anthropic:acct-a": "routable" as const },
    };
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
    saveAuthProfileStore(authStore);
    flushRouterCaches();

    const storeDir = path.join(tmpDir, "agents", "main", "sessions");
    mkdirSync(storeDir, { recursive: true });
    const storePath = path.join(storeDir, "sessions.json");
    const parentKey = "agent:main:discord:parent-readable";
    const childKey = "agent:main:discord:child-readable";
    await SessionStore.upsert(storePath, parentKey, {
      sessionId: "parent-readable",
      updatedAt: Date.now(),
      providerOverride: "openai",
      modelOverride: "gpt-5",
    });
    const childEntry: SessionEntry = {
      sessionId: "child-readable",
      updatedAt: Date.now(),
      poolId: "pool-anthropic-only",
      poolAssignedBy: "operator",
    };

    const route = resolveRoute({
      cfg: {},
      context: {
        agentId: "main",
        sessionId: childKey,
        poolId: "pool-anthropic-only",
        sessionPoolAssignedBy: "operator",
      },
    });
    expect(route.source).not.toBe("none");

    await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: childEntry,
      sessionStore: { [childKey]: childEntry },
      sessionKey: childKey,
      parentSessionKey: parentKey,
      storePath,
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      hasModelDirective: false,
      route,
    });

    expect(childEntry.temporaryFallback).toMatchObject({
      active: true,
      poolFence: true,
      pinnedModel: "openai/gpt-5",
      fallbackModel: "anthropic/claude-sonnet-4-6",
    });
  });

  it("stops a sign-in pick through real getReplyFromConfig on unreadable Default pool with keyless ollama connected (owner and outsider)", async () => {
    upsertProvider({ id: "ollama", type: "ollama", enabled: true, discovery: false }, "operator");
    const authStore = {
      version: 1,
      profiles: {
        "openai:acct-o": { type: "api_key" as const, provider: "openai", key: "k-o" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "openai:acct-o": "routable" as const },
    };
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
    saveAuthProfileStore(authStore);

    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    // Only an install with a pool of its own stops here: with Default alone the connected accounts keep serving.
    poolsStore.writeAccountPool({
      id: "pool-other",
      name: "Other Pool",
      isDefault: false,
      accountOrder: ["openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    observePoolFence();
    closeRoutingStore();
    const badDbDir = path.join(tmpDir, "unreadable-routing-get-reply");
    mkdirSync(badDbDir, { recursive: true });
    setRoutingDbPathForTests(badDbDir);
    flushRouterCaches();

    const storeDir = path.join(tmpDir, "agents", "main", "sessions");
    mkdirSync(storeDir, { recursive: true });
    const storePath = path.join(storeDir, "sessions.json");
    const sessionKey = "agent:main:main";
    await SessionStore.upsert(storePath, sessionKey, {
      sessionId: "s-real-get-reply-unreadable",
      updatedAt: Date.now(),
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "openai:acct-o",
      authProfileOverrideSource: "user",
    });

    const cfg = {
      agents: { defaults: { workspace: tmpDir } },
      models: {
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [LLAMA3],
          },
        },
      },
      channels: { telegram: { allowFrom: ["*"] } },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;

    // 1. Owner turn (webchat) receives the full unreadable-pool refusal and saves nothing.
    piEmbeddedMock.runEmbeddedPiAgent.mockReset();
    const ownerRes = await getReplyFromConfig(
      {
        Body: "hello",
        From: "webchat:owner",
        To: "webchat:bot",
        Provider: "webchat",
        Surface: "webchat",
        ChatType: "direct",
        GatewayClientScopes: ["operator.admin"],
        SessionKey: sessionKey,
      },
      {},
      cfg,
    );
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    const ownerPayloads = ownerRes ? (Array.isArray(ownerRes) ? ownerRes : [ownerRes]) : [];
    expect(ownerPayloads[0]?.text).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
    const afterOwner = loadSessionStore(storePath, "test")[sessionKey];
    expect(afterOwner?.providerOverride).toBe("openai");
    expect(afterOwner?.modelOverride).toBe("gpt-5");
    expect(afterOwner?.authProfileOverride).toBe("openai:acct-o");
    expect(afterOwner?.temporaryFallback).toBeUndefined();

    // 2. Outside channel contact receives the neutral sentence without pool/store details.
    piEmbeddedMock.runEmbeddedPiAgent.mockReset();
    const outsiderRes = await getReplyFromConfig(
      {
        Body: "hello",
        From: "telegram:outsider-42",
        To: "telegram:bot",
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        ChatType: "direct",
        SessionKey: sessionKey,
      },
      {},
      cfg,
    );
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    const outsiderPayloads = outsiderRes ? (Array.isArray(outsiderRes) ? outsiderRes : [outsiderRes]) : [];
    expect(outsiderPayloads[0]?.text).toBe(OUTSIDE_POOL_REFUSAL_MESSAGE);

    // 3. A message of commands only that repeats one sets its model past the check of the chat's own pick: it stops too.
    const repeatedKey = "agent:main:repeated-model-command";
    await SessionStore.upsert(storePath, repeatedKey, { sessionId: "s-repeated-command", updatedAt: Date.now() });
    piEmbeddedMock.runEmbeddedPiAgent.mockReset();
    const repeatedRes = await getReplyFromConfig(
      {
        Body: "/model openai/gpt-5 /model openai/gpt-5",
        From: "webchat:owner",
        To: "webchat:bot",
        Provider: "webchat",
        Surface: "webchat",
        ChatType: "direct",
        GatewayClientScopes: ["operator.admin"],
        SessionKey: repeatedKey,
        CommandAuthorized: true,
      },
      {},
      cfg,
    );
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    const repeatedPayloads = repeatedRes ? (Array.isArray(repeatedRes) ? repeatedRes : [repeatedRes]) : [];
    expect(repeatedPayloads.map((payload) => payload.text)).toEqual([ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL]);
  });

  it("keeps a chat fenced and stops sign-in picks when the project database is unreadable even while routing.db is readable", async () => {
    upsertProvider({ id: "ollama", type: "ollama", enabled: true, discovery: false }, "operator");
    const authStore = {
      version: 1,
      profiles: {
        "openai:acct-o": { type: "api_key" as const, provider: "openai", key: "k-o" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "openai:acct-o": "routable" as const },
    };
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
    saveAuthProfileStore(authStore);

    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    observePoolFence();

    const sessionKey = "agent:main:project-unreadable";
    const project = createProject({ name: "Scoped Project", allowedPools: ["default"] });
    setSessionProjectId(sessionKey, project.id);

    // Make only the project database (1p.db) unreadable while routing.db stays readable with Default Pool live.
    closePlayerOneDb();
    const badProjectDbDir = path.join(tmpDir, "unreadable-project-db-dir");
    mkdirSync(badProjectDbDir, { recursive: true });
    setPlayerOneDbPathForTests(badProjectDbDir);
    flushRouterCaches();

    const keylessOllamaCfg = {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [LLAMA3],
          },
        },
      },
    } as PlayerOneConfig;

    const route = resolveRoute({
      cfg: keylessOllamaCfg,
      context: { agentId: "main", sessionId: sessionKey, projectId: project.id },
    });
    expect(route.poolStoreUnavailableFenced).toBe(true);

    // Handing the resolvedPool back into resolveActivePoolForContext must stay fenced and never read Default's live accounts.
    const resolvedFromRef = resolveActivePoolForContext({
      resolvedPool: resolvedPoolOfRoute(route),
      agentId: "main",
    });
    expect(resolvedFromRef.storeUnavailableFenced).toBe(true);
    expect(resolvedFromRef.pool?.accountOrder).toEqual([]);

    const entry: SessionEntry = {
      sessionId: "s-proj-unreadable",
      updatedAt: Date.now(),
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "openai:acct-o",
      authProfileOverrideSource: "user",
    };
    const state = await createModelSelectionState({
      cfg: keylessOllamaCfg,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      defaultProvider: "ollama",
      defaultModel: "llama3",
      provider: "ollama",
      model: "llama3",
      hasModelDirective: false,
      route,
    });
    expect(state.poolStoreUnavailableRefusal).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
    expect(entry.modelOverride).toBe("gpt-5");
    expect(entry.authProfileOverride).toBe("openai:acct-o");
  });

  it.each([
    ["no model picked", {}],
    ["a model picked", { providerOverride: "openai", modelOverride: "gpt-5" }],
  ])("replies that Default Pool is empty when every account is in another pool, with %s", async (_label, picked) => {
    const authStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key" as const, provider: "anthropic", key: "k-a" }, // secret-scan-ok: test fixture
        "openai:acct-o": { type: "api_key" as const, provider: "openai", key: "k-o" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "anthropic:acct-a": "routable" as const, "openai:acct-o": "routable" as const },
    };
    vi.spyOn(authProfilesRuntime, "ensureAuthProfileStore").mockReturnValue(authStore);
    saveAuthProfileStore(authStore);
    poolsStore.writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    poolsStore.writeAccountPool({
      id: "pool-other",
      name: "Other Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a", "openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const storeDir = path.join(tmpDir, "agents", "main", "sessions");
    mkdirSync(storeDir, { recursive: true });
    const storePath = path.join(storeDir, "sessions.json");
    const sessionKey = "agent:main:main";
    await SessionStore.upsert(storePath, sessionKey, {
      sessionId: "s-empty-default-pool",
      updatedAt: Date.now(),
      ...picked,
    });
    const cfg = {
      agents: { defaults: { workspace: tmpDir } },
      channels: { telegram: { allowFrom: ["*"] } },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    piEmbeddedMock.runEmbeddedPiAgent.mockReset();
    const textsOf = (res: Awaited<ReturnType<typeof getReplyFromConfig>>) =>
      (res ? (Array.isArray(res) ? res : [res]) : []).map((payload) => payload.text);

    const owner = textsOf(
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "webchat:owner",
          To: "webchat:bot",
          Provider: "webchat",
          Surface: "webchat",
          ChatType: "direct",
          GatewayClientScopes: ["operator.admin"],
          SessionKey: sessionKey,
        },
        {},
        cfg,
      ),
    );
    expect(owner).toEqual([
      expect.stringContaining('Account pool "Default Pool" has no accounts configured for chat. Add an account'),
    ]);
    expect(owner[0]).not.toContain("Select a model");

    const contact = textsOf(
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:outsider-42",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          OriginatingChannel: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      ),
    );
    expect(contact).toEqual([OUTSIDE_POOL_REFUSAL_MESSAGE]);

    // A web chat that isn't the owner's is no channel contact: it reads the same bare sentence, with no title before it.
    // A chat of its own, since the owner's message above may have marked that one as theirs.
    const visitorKey = "agent:main:visitor";
    await SessionStore.upsert(storePath, visitorKey, {
      sessionId: "s-empty-default-pool-visitor",
      updatedAt: Date.now(),
      ...picked,
    });
    const visitor = textsOf(
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "webchat:visitor",
          To: "webchat:bot",
          Provider: "webchat",
          Surface: "webchat",
          ChatType: "direct",
          GatewayClientScopes: [],
          SessionKey: visitorKey,
        },
        {},
        cfg,
      ),
    );
    expect(visitor).toEqual([OUTSIDE_POOL_REFUSAL_MESSAGE]);
    expect(piEmbeddedMock.runEmbeddedPiAgent).not.toHaveBeenCalled();
    expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject(picked);
  });
});
