import "./isolated-agent.mocks.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { saveAuthProfileStore, type AuthProfileStore } from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { resolveConfiguredModelRef } from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { observePoolFence, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createCliDeps } from "./isolated-agent.delivery.test-helpers.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, withTempCronHome } from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin, openaiPlugin]);

// A job first reads its agent's read-only setting from the same database as the project, and stops when it can't. The
// check is the real one; this runs right after it, so that only the project read fails.
const afterSettingsRead = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("../agents/harness-permissions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/harness-permissions/index.js")>();
  return {
    ...actual,
    readOnlyHarnessArcCheckAsync: async (...args: Parameters<typeof actual.readOnlyHarnessArcCheckAsync>) => {
      const check = await actual.readOnlyHarnessArcCheckAsync(...args);
      afterSettingsRead.run?.();
      return check;
    },
  };
});

const NOW = Date.UTC(2026, 11, 22, 6, 0, 0);

describe("runCronIsolatedAgentTurn stops sign-in picks on unreadable Default pool", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    setupIsolatedAgentTurnMocks({ fast: true });
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    afterSettingsRead.run = undefined;
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    clearSessionStoreCacheForTest();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
  });

  function seedUnreadableDefaultWithKeyless(
    home: string,
    entries: Record<string, SessionEntry>,
    unreadable: "routing" | "project" = "routing",
  ) {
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
    fs.writeFileSync(storePath, JSON.stringify(entries, null, 2));

    const cfg = makeCfg(home, storePath, {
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
    });
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:acct-o": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "openai:acct-o": "routable" },
    };
    saveAuthProfileStore(authStore);
    saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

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
    // A directory in the database's place: it can't be opened.
    const badDbDir = path.join(home, `unreadable-${unreadable}-dir`);
    fs.mkdirSync(badDbDir, { recursive: true });
    if (unreadable === "routing") {
      closeRoutingStore();
      setRoutingDbPathForTests(badDbDir);
    } else {
      afterSettingsRead.run = () => {
        closePlayerOneDb();
        setPlayerOneDbPathForTests(badDbDir);
        flushRouterCaches();
      };
    }
    flushRouterCaches();
    return { cfg, storePath };
  }

  it("stops jobs with a chat sign-in pick, chat account-only pick, or job sign-in model while allowing keyless and unpinned controls", async () => {
    await withTempCronHome(async (home) => {
      const chatModelPinKey = "agent:main:cron:unreadable-model-pin";
      const chatAccountPinKey = "agent:main:cron:unreadable-acct-pin";
      const jobModelPinKey = "agent:main:cron:unreadable-job-pin";
      const keylessPinKey = "agent:main:cron:unreadable-keyless-pin";
      const unpinnedKey = "agent:main:cron:unreadable-unpinned";

      const { cfg, storePath } = seedUnreadableDefaultWithKeyless(home, {
        [chatModelPinKey]: {
          sessionId: "s-cron-model-pin",
          updatedAt: NOW,
          providerOverride: "openai",
          modelOverride: "gpt-5",
          authProfileOverride: "openai:acct-o",
          authProfileOverrideSource: "user",
        },
        [chatAccountPinKey]: {
          sessionId: "s-cron-acct-pin",
          updatedAt: NOW,
          authProfileOverride: "openai:acct-o",
          authProfileOverrideSource: "user",
        },
        [jobModelPinKey]: {
          sessionId: "s-cron-job-pin",
          updatedAt: NOW,
        },
        [keylessPinKey]: {
          sessionId: "s-cron-keyless-pin",
          updatedAt: NOW,
          providerOverride: "ollama",
          modelOverride: "llama3",
        },
        [unpinnedKey]: {
          sessionId: "s-cron-unpinned",
          updatedAt: NOW,
        },
      });

      // 1. Job in a chat pinned to a sign-in model stops and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      const resChatModel = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check", deliver: false }),
        message: "check",
        sessionKey: chatModelPinKey,
        lane: "cron",
      });
      expect(resChatModel.status).toBe("error");
      expect(resChatModel.error).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      const persistedChatModel = loadSessionStore(storePath, "test")[chatModelPinKey];
      expect(persistedChatModel?.modelOverride).toBe("gpt-5");
      expect(persistedChatModel?.authProfileOverride).toBe("openai:acct-o");

      // 2. Job in a chat with only a picked sign-in account (decidedBy === "route") stops and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      const resChatAcct = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check", deliver: false }),
        message: "check",
        sessionKey: chatAccountPinKey,
        lane: "cron",
      });
      expect(resChatAcct.status).toBe("error");
      expect(resChatAcct.error).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[chatAccountPinKey]?.authProfileOverride).toBe("openai:acct-o");

      // 3. Job with its own sign-in model stops and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      const resJobModel = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check", model: "openai/gpt-5", deliver: false }),
        message: "check",
        sessionKey: jobModelPinKey,
        lane: "cron",
      });
      expect(resJobModel.status).toBe("error");
      expect(resJobModel.error).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[jobModelPinKey]?.modelOverride).toBeUndefined();

      // 4. Control: job in a chat pinned to keyless ollama runs on ollama and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ollama pin ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-cron-keyless-pin", provider: "ollama", model: "llama3" } },
      } as never);
      const resKeyless = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check", deliver: false }),
        message: "check",
        sessionKey: keylessPinKey,
        lane: "cron",
      });
      expect(resKeyless.status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]?.provider).toBe("ollama");

      // 5. Control: job in an unpinned chat runs on keyless ollama and saves nothing.
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ollama default ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-cron-unpinned", provider: "ollama", model: "llama3" } },
      } as never);
      const resUnpinned = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check", deliver: false }),
        message: "check",
        sessionKey: unpinnedKey,
        lane: "cron",
      });
      expect(resUnpinned.status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]?.provider).toBe("ollama");
      expect(loadSessionStore(storePath, "test")[unpinnedKey]?.modelOverride).toBeUndefined();
    });
  });

  it("passes over a job's own fallbacks that need a sign-in while only the project database is unreadable", async () => {
    await withTempCronHome(async (home) => {
      const sessionKey = "agent:main:cron:unreadable-project-fallbacks";
      const { cfg } = seedUnreadableDefaultWithKeyless(
        home,
        {
          [sessionKey]: {
            sessionId: "s-cron-project-fallbacks",
            updatedAt: NOW,
            providerOverride: "ollama",
            modelOverride: "llama3",
          },
        },
        "project",
      );
      // The provider a fallback written without one is read against: not the provider the job runs on.
      expect(resolveConfiguredModelRef({ cfg })?.provider).toBe("anthropic");
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent)
        .mockRejectedValueOnce(new Error("the first model failed"))
        .mockResolvedValueOnce({
          payloads: [{ text: "second keyless model ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s", provider: "ollama", model: "llama3-small" } },
        } as never);

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check",
          fallbacks: ["gpt-5", "openai/gpt-5", "openai/gpt-5@openai:acct-o", "ollama/llama3-small"],
          deliver: false,
        }),
        message: "check",
        sessionKey,
        lane: "cron",
      });

      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([run]) => `${run.provider}/${run.model}`)).toEqual([
        "ollama/llama3",
        "ollama/llama3-small",
      ]);
      expect(res.status).toBe("ok");
    });
  });
});
