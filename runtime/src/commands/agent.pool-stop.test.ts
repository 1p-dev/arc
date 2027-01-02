import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { isModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { observePoolFence, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches, OUTSIDE_POOL_REFUSAL_MESSAGE } from "../agents/routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand, agentCommandFromIngress } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin, openaiPlugin]);

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

vi.mock("../agents/command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/command/session-store.js")>();
  return {
    ...actual,
    updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
  };
});

vi.mock("../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

describe("agentCommand preserves chat model and account choice when stopped by its pool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
      { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 200_000 },
    ]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    clearSessionStoreCacheForTest();
  });

  for (const scenario of [
    {
      name: "deleted pool",
      poolId: "pool-deleted",
      seed: () => {
        writeAccountPool({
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
      seed: () => {
        writeAccountPool({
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
      seed: () => {
        writeAccountPool({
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
      seed: () => {
        writeAccountPool({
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
  ] as const) {
    it(`keeps modelOverride and authProfileOverride intact when stopped by a ${scenario.name}`, async () => {
      await withTempHome(async (home) => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
        fs.mkdirSync(stateDir, { recursive: true });
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(home, "providers.db"));

        if (!getProvider("anthropic")) {
          upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
        }
        if (!getProvider("openai")) {
          upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
        }

        const storePath = path.join(home, "sessions.json");
        const sessionKey = `agent:main:aa:${scenario.poolId}`;
        const entry: SessionEntry = {
          sessionId: `s-${scenario.poolId}`,
          updatedAt: Date.now(),
          poolId: scenario.poolId,
          poolAssignedBy: "operator",
          providerOverride: "openai",
          modelOverride: "gpt-5-missing",
          authProfileOverride: "openai:acct-o",
          authProfileOverrideSource: "user",
        };
        fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

        const cfg = {
          agents: {
            defaults: {
              workspace: path.join(home, "player-one"),
              // Allowlist and mocked catalogue both omit openai/gpt-5-missing so pre-stop allowlist cleanup fires if unguarded.
              models: { "anthropic/claude-sonnet-4-6": {} },
            },
          },
          session: { store: storePath, mainKey: "main" },
        } as PlayerOneConfig;
        vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);

        const authStore: authProfilesModule.AuthProfileStore = {
          version: 1,
          profiles: {
            "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok: test fixture
            "openai:acct-o": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok: test fixture
          },
          accountPlace: { "anthropic:acct-a": "routable", "openai:acct-o": "routable" },
        };
        vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
        authProfilesModule.saveAuthProfileStore(authStore);
        authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

        scenario.seed();
        writeRoutingTable({ default: { models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"] } });
        flushRouterCaches();

        let caught: unknown;
        try {
          await agentCommand(
            { message: "hello", sessionKey, senderIsOwner: true, ownerAuthoritySource: "connection" },
            runtime,
          );
        } catch (err) {
          caught = err;
        }

        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain(scenario.expectedPhrase);

        // At the command line the turn has no recorded origin: the person there still reads the reason.
        await expect(agentCommand({ message: "hello", sessionKey, printReply: true }, runtime)).rejects.toThrow(
          scenario.expectedPhrase,
        );
        // So does a caller the gateway marks as the operator on their own voice call; an app's turn doesn't.
        const fromApi = {
          message: "hello",
          sessionKey,
          senderIsOwner: true,
          allowModelOverride: true,
          inputProvenance: { kind: "external_user" as const, sourceChannel: "openai-http" },
        };
        await expect(agentCommandFromIngress({ ...fromApi, callerReadsPoolRefusal: true }, runtime)).rejects.toThrow(
          scenario.expectedPhrase,
        );
        await expect(agentCommandFromIngress(fromApi, runtime)).rejects.toThrow(OUTSIDE_POOL_REFUSAL_MESSAGE);
        // Any other caller without one gets the neutral sentence, and the reason goes to the log.
        await expect(agentCommand({ message: "hello", sessionKey }, runtime)).rejects.toThrow(
          OUTSIDE_POOL_REFUSAL_MESSAGE,
        );
        expect(runtime.error).toHaveBeenLastCalledWith(expect.stringContaining(scenario.expectedPhrase));
        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();

        const persisted = loadSessionStore(storePath, "test")[sessionKey];
        expect(persisted?.providerOverride).toBe("openai");
        expect(persisted?.modelOverride).toBe("gpt-5-missing");
        expect(persisted?.authProfileOverride).toBe("openai:acct-o");
        expect(persisted?.authProfileOverrideSource).toBe("user");
      });
    });
  }

  it("stops a sign-in pick on unreadable Default pool even when a keyless provider is connected, while keyless and unpinned controls run with nothing saved", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("ollama")) {
        upsertProvider({ id: "ollama", type: "ollama", enabled: true, discovery: false }, "operator");
      }

      const storePath = path.join(home, "sessions.json");
      const signInKey = "agent:main:aa:unreadable-signin";
      const keylessKey = "agent:main:aa:unreadable-keyless";
      const unpinnedKey = "agent:main:aa:unreadable-unpinned";
      fs.writeFileSync(
        storePath,
        JSON.stringify(
          {
            [signInKey]: {
              sessionId: "s-unreadable-signin",
              updatedAt: Date.now(),
              providerOverride: "openai",
              modelOverride: "gpt-5",
              authProfileOverride: "openai:acct-o",
              authProfileOverrideSource: "user",
            },
            [keylessKey]: {
              sessionId: "s-unreadable-keyless",
              updatedAt: Date.now(),
              providerOverride: "ollama",
              modelOverride: "llama3",
            },
            [unpinnedKey]: {
              sessionId: "s-unreadable-unpinned",
              updatedAt: Date.now(),
            },
          },
          null,
          2,
        ),
      );

      vi.mocked(loadModelCatalog).mockResolvedValue([
        { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 128_000 },
        { provider: "ollama", id: "llama3", name: "Llama 3", contextWindow: 8_192 },
      ]);

      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        models: {
          providers: {
            ollama: {
              baseUrl: "http://127.0.0.1:11434/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama3",
                  name: "Llama 3",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          "openai:acct-o": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok: test fixture
        },
        accountPlace: { "openai:acct-o": "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["openai:acct-o"],
        strategy: { kind: "inherit" },
      });
      // Only an install with a pool of its own stops here: with Default alone the connected accounts keep serving.
      writeAccountPool({
        id: "pool-other",
        name: "Other Pool",
        isDefault: false,
        accountOrder: ["openai:acct-o"],
        strategy: { kind: "inherit" },
      });
      observePoolFence();
      closeRoutingStore();
      const badDbDir = path.join(home, "unreadable-routing-dir");
      fs.mkdirSync(badDbDir, { recursive: true });
      setRoutingDbPathForTests(badDbDir);
      flushRouterCaches();

      // 1. Sign-in pick stops up front with no model run and nothing saved.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      let signInErr: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey: signInKey, printReply: true }, runtime);
      } catch (err) {
        signInErr = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(signInErr).toBeInstanceOf(Error);
      expect((signInErr as Error).message).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      const persistedSignIn = loadSessionStore(storePath, "test")[signInKey];
      expect(persistedSignIn?.providerOverride).toBe("openai");
      expect(persistedSignIn?.modelOverride).toBe("gpt-5");
      expect(persistedSignIn?.authProfileOverride).toBe("openai:acct-o");
      expect(persistedSignIn?.temporaryFallback).toBeUndefined();

      // 2. Control: chat pinned to keyless ollama runs on ollama and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ollama pin ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-unreadable-keyless", provider: "ollama", model: "llama3" } },
      } as never);
      await agentCommand({ message: "hello", sessionKey: keylessKey }, runtime);
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ provider: "ollama", model: "llama3" }),
      );
      expect(loadSessionStore(storePath, "test")[keylessKey]?.temporaryFallback).toBeUndefined();

      // 3. Control: unpinned chat uses keyless ollama and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ollama default ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-unreadable-unpinned", provider: "ollama", model: "llama3" } },
      } as never);
      await agentCommand({ message: "hello", sessionKey: unpinnedKey }, runtime);
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ provider: "ollama", model: "llama3" }),
      );
      expect(loadSessionStore(storePath, "test")[unpinnedKey]?.modelOverride).toBeUndefined();

      // 4. Explicit sign-in model override stops up front even when a keyless provider is connected.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      let explicitSignInErr: unknown;
      try {
        await agentCommand(
          { message: "hello", sessionKey: unpinnedKey, model: "openai/gpt-5", printReply: true },
          runtime,
        );
      } catch (err) {
        explicitSignInErr = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(explicitSignInErr).toBeInstanceOf(Error);
      expect((explicitSignInErr as Error).message).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(loadSessionStore(storePath, "test")[unpinnedKey]?.modelOverride).toBeUndefined();

      // 5. Control: explicit keyless model override runs on that keyless provider and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ollama explicit ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-unreadable-unpinned", provider: "ollama", model: "llama3" } },
      } as never);
      await agentCommand({ message: "hello", sessionKey: unpinnedKey, model: "ollama/llama3" }, runtime);
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ provider: "ollama", model: "llama3" }),
      );
      expect(loadSessionStore(storePath, "test")[unpinnedKey]?.modelOverride).toBeUndefined();
    });
  });

  async function setUpDefaultPool(
    home: string,
    params: {
      entry: Partial<SessionEntry>;
      defaultOrder: string[];
      models?: PlayerOneConfig["models"];
      connect: string[];
    },
  ) {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));
    for (const id of params.connect) {
      if (!getProvider(id)) {
        upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
      }
    }
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 128_000 },
      { provider: "ollama", id: "llama3", name: "Llama 3", contextWindow: 8_192 },
    ]);
    const storePath = path.join(home, "sessions.json");
    const sessionKey = "agent:main:aa:default-pool";
    const entry: SessionEntry = { sessionId: "s-default-pool", updatedAt: Date.now(), ...params.entry };
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));
    const cfg = {
      agents: { defaults: { workspace: path.join(home, "player-one") } },
      ...(params.models ? { models: params.models } : {}),
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    const authStore: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:acct-o": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "openai:acct-o": "routable" },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: params.defaultOrder,
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-other",
      name: "Other Pool",
      isDefault: false,
      accountOrder: ["openai:acct-o"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
    vi.mocked(runEmbeddedPiAgent).mockReset();
    return { sessionKey, row: () => loadSessionStore(storePath, "test")[sessionKey] };
  }

  it.each([
    ["no model picked", {}],
    ["a model picked", { providerOverride: "openai", modelOverride: "gpt-5" }],
  ])("says Default Pool is empty when the only account is in another pool, with %s", async (_label, picked) => {
    await withTempHome(async (home) => {
      const { sessionKey, row } = await setUpDefaultPool(home, {
        entry: picked,
        defaultOrder: [],
        connect: ["openai"],
      });
      const reason = 'Account pool "Default Pool" has no accounts configured for chat.';

      const caught = await agentCommand(
        { message: "hello", sessionKey, senderIsOwner: true, ownerAuthoritySource: "connection" },
        runtime,
      ).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(caught?.message).toContain(reason);
      expect(caught?.message).not.toContain("Select a model");

      // A caller nobody can place reads the bare neutral sentence, with no title or link: a plain error, not a model
      // failure the gateway would build a card from. The reason goes to the log.
      const outside = await agentCommand({ message: "hello", sessionKey }, runtime).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      expect(outside?.message).toBe(OUTSIDE_POOL_REFUSAL_MESSAGE);
      expect(isModelFallbackFailureError(outside)).toBe(false);
      expect(runtime.error).toHaveBeenLastCalledWith(expect.stringContaining(reason));

      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(row()).toMatchObject(picked);
      expect(row()?.temporaryFallback).toBeUndefined();
    });
  });

  it("says nothing about the pool when the picked local model in it is the one that answers", async () => {
    await withTempHome(async (home) => {
      const { sessionKey, row } = await setUpDefaultPool(home, {
        entry: {
          providerOverride: "ollama",
          modelOverride: "llama3",
          // Told by an earlier turn: it goes, since nothing was switched.
          temporaryFallback: {
            active: true,
            pinnedModel: "ollama/llama3",
            fallbackModel: "ollama/llama3",
            reason: "No account for ollama/llama3 is in Default Pool.",
            poolFence: true,
          },
        },
        defaultOrder: ["ollama:config"],
        connect: ["ollama"],
        models: {
          providers: {
            ollama: {
              baseUrl: "http://127.0.0.1:11434/v1",
              api: "openai-completions",
              models: [
                {
                  id: "llama3",
                  name: "Llama 3",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
      });
      writeRoutingTable({ default: { models: ["ollama/llama3"] } });
      flushRouterCaches();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-default-pool", provider: "ollama", model: "llama3" } },
      } as never);

      await agentCommand({ message: "hello", sessionKey }, runtime);

      const call = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
      expect(call).toEqual(expect.objectContaining({ provider: "ollama", model: "llama3" }));
      expect(call?.preDispatchFallbackTransition).toBeUndefined();
      expect(row()?.temporaryFallback).toBeUndefined();
      expect(row()?.modelOverride).toBe("llama3");
    });
  });
});
