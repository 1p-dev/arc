import "./isolated-agent.mocks.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { ensureAuthProfileStore, saveAuthProfileStore, type AuthProfileStore } from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { pickedAccountUnableToServe } from "../agents/auth-profiles/picked-account-extension-failure.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  setVirtualAccountAdapterLoader,
} from "../agents/providers/virtual-account-adapter.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../canon/provider-extension-installed.js";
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
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, openaiPlugin, ollamaPlugin]);

const NOW = Date.UTC(2026, 11, 22, 5, 0, 0);
const EMAIL_SUB = "anthropic:alice@example.com";
const FALLBACK_OPENAI = "openai:fallback-key";

function unmountAnthropicSubscription(): void {
  setProviderExtensionInstalledResolver((providerId, credType) => {
    if (providerId === "anthropic") {
      return credType === "api_key" || credType === undefined;
    }
    return true;
  });
}

type PickKind = "user-account" | "older-user-account-no-source" | "model-at-account" | "account-only";
const PICK_KINDS: readonly PickKind[] = [
  "user-account",
  "older-user-account-no-source",
  "model-at-account",
  "account-only",
];

/** A chat's row with the sign-in picked in each way a pick can be stored. */
function pickedRow(kind: PickKind, sessionId: string): SessionEntry {
  const base = { sessionId, updatedAt: NOW };
  const model = { providerOverride: "anthropic", modelOverride: "claude-opus-5-5" };
  switch (kind) {
    case "user-account":
      return { ...base, ...model, authProfileOverride: EMAIL_SUB, authProfileOverrideSource: "user" };
    case "older-user-account-no-source":
      return { ...base, ...model, authProfileOverride: EMAIL_SUB };
    case "model-at-account":
      return { ...base, ...model, modelOverride: `claude-opus-5-5@${EMAIL_SUB}` };
    case "account-only":
      return { ...base, authProfileOverride: EMAIL_SUB, authProfileOverrideSource: "user" };
  }
}

/** The extension list can't be read for the sign-in: whether its extension is installed is not known. */
function makeSignInExtensionUnreadable(): void {
  setProviderExtensionInstalledStateResolver((providerId, credType) =>
    providerId === "anthropic" && credType !== undefined && credType !== "api_key" ? "unknown" : "installed",
  );
}

/**
 * The extension list turns unreadable while the run waits. As the real run does after its wait, this one asks whether
 * the picked account it was handed can still serve; handed none, whatever account it was given answers.
 */
function turnUnreadableWhileTheRunWaits(): void {
  vi.mocked(runEmbeddedPiAgent).mockReset();
  vi.mocked(runEmbeddedPiAgent).mockImplementation(async (params) => {
    makeSignInExtensionUnreadable();
    const { provider = "", model = "" } = params;
    const unable = pickedAccountUnableToServe({
      store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
      pickedAccountId: params.pickedAccountId,
      provider,
      model,
      poolId: params.poolId,
    });
    if (unable) {
      throw unable;
    }
    return {
      payloads: [{ text: "answered" }],
      meta: { durationMs: 10, agentMeta: { sessionId: params.sessionId, provider, model } },
    } as never;
  });
}

describe("runCronIsolatedAgentTurn missing-extension stop for picked accounts", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    setupIsolatedAgentTurnMocks({ fast: true });
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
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

  it("stops picked user account and model@account on a scheduled job without saving a fallback, and resumes when extension returns", async () => {
    for (const kind of ["user-account", "older-user-account-no-source", "model-at-account"] as const) {
      await withTempCronHome(async (home) => {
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
        const sessionKey = `agent:main:cron:missing-ext-${kind}`;
        const entry: SessionEntry =
          kind === "user-account"
            ? {
                sessionId: `s-cron-${kind}`,
                updatedAt: NOW,
                providerOverride: "anthropic",
                modelOverride: "claude-opus-5-5",
                authProfileOverride: EMAIL_SUB,
                authProfileOverrideSource: "user",
              }
            : kind === "older-user-account-no-source"
              ? {
                  sessionId: `s-cron-${kind}`,
                  updatedAt: NOW,
                  providerOverride: "anthropic",
                  modelOverride: "claude-opus-5-5",
                  authProfileOverride: EMAIL_SUB,
                }
              : {
                  sessionId: `s-cron-${kind}`,
                  updatedAt: NOW,
                  providerOverride: "anthropic",
                  modelOverride: `claude-opus-5-5@${EMAIL_SUB}`,
                };
        fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

        const cfg = makeCfg(home, storePath, {
          agents: { defaults: { workspace: path.join(home, "player-one") } },
        });
        const authStore: AuthProfileStore = {
          version: 1,
          profiles: {
            [EMAIL_SUB]: {
              type: "oauth",
              provider: "anthropic",
              access: "ant-access", // secret-scan-ok: test fixture
              refresh: "ant-refresh", // secret-scan-ok: test fixture
              expires: Date.now() + 3_600_000,
            },
            [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
          },
          accountPlace: { [EMAIL_SUB]: "routable", [FALLBACK_OPENAI]: "routable" },
          order: { anthropic: [EMAIL_SUB], openai: [FALLBACK_OPENAI] },
        };
        saveAuthProfileStore(authStore);
        saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [EMAIL_SUB, FALLBACK_OPENAI],
          strategy: { kind: "inherit" },
        });
        writeRoutingTable({
          default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
        });
        flushRouterCaches();

        unmountAnthropicSubscription();
        vi.mocked(runEmbeddedPiAgent).mockReset();

        const res = await runCronIsolatedAgentTurn({
          cfg,
          deps: createCliDeps(),
          job: makeJob({ kind: "agentTurn", message: "check status", deliver: false }),
          message: "check status",
          sessionKey,
          lane: "cron",
        });

        expect(res.status).toBe("error");
        expect(res.error).toContain("sign-in extension is not installed");
        expect(res.error).toContain("Nothing else was tried");
        expect(res.error).not.toContain("alice@example.com");
        expect(res.error).not.toContain(EMAIL_SUB);
        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();

        const persisted = loadSessionStore(storePath, "test")[sessionKey];
        if (kind === "user-account" || kind === "older-user-account-no-source") {
          expect(persisted?.authProfileOverride).toBe(EMAIL_SUB);
          expect(persisted?.modelOverride).toBe("claude-opus-5-5");
        } else {
          expect(persisted?.modelOverride).toBe(`claude-opus-5-5@${EMAIL_SUB}`);
        }

        // Reinstall extension: the scheduled job now dispatches on anthropic.
        setProviderExtensionInstalledResolver(undefined);
        flushRouterCaches();
        vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
          payloads: [{ text: "cron-resumed" }],
          meta: {
            durationMs: 10,
            agentMeta: { sessionId: entry.sessionId, provider: "anthropic", model: "claude-opus-5-5" },
          },
        } as never);

        const resumed = await runCronIsolatedAgentTurn({
          cfg,
          deps: createCliDeps(),
          job: makeJob({ kind: "agentTurn", message: "check again", deliver: false }),
          message: "check again",
          sessionKey,
          lane: "cron",
        });
        expect(resumed.status).toBe("ok");
        expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]?.provider).toBe("anthropic");
      });
    }
  });

  it("holds an older account pick with no recorded source on a scheduled job while its adapter is not loaded and the account is at its limit", async () => {
    await withTempCronHome(async (home) => {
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

      const viaProfile = "anthropic:via:cliproxy:a1";
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:cron:legacy-unknown-cooldown";
      const entry: SessionEntry = {
        sessionId: "s-cron-legacy-unknown",
        updatedAt: NOW,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: viaProfile,
      };
      fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [viaProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "cliproxy-client-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-5"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth_claude_1",
              label: "CLIProxyAPI",
            },
          },
          [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
        },
        usageStats: {
          [viaProfile]: {
            cooldownUntil: Date.now() + 10 * 60_000,
            errorCount: 1,
          },
        },
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] } });
      flushRouterCaches();

      clearVirtualAccountAdaptersForTests();
      // Nothing loads the adapter on demand either.
      setVirtualAccountAdapterLoader(undefined);
      setProviderExtensionInstalledResolver(() => true);
      vi.mocked(runEmbeddedPiAgent).mockReset();

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check status", deliver: false }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("error");
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      clearVirtualAccountAdaptersForTests();
    });
  });

  it.each(PICK_KINDS)("holds a %s pick on a scheduled job while the extension list can't be read", async (kind) => {
    await withTempCronHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      for (const id of ["anthropic", "openai"]) {
        if (!getProvider(id)) {
          upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
        }
      }

      const storePath = path.join(home, "sessions.json");
      const sessionKey = `agent:main:cron:unread-ext-${kind}`;
      const entry = pickedRow(kind, `s-cron-unread-${kind}`);
      fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));
      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [EMAIL_SUB]: {
            type: "oauth",
            provider: "anthropic",
            access: "ant-access", // secret-scan-ok: test fixture
            refresh: "ant-refresh", // secret-scan-ok: test fixture
            expires: Date.now() + 3_600_000,
          },
          [FALLBACK_OPENAI]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok: test fixture
        },
        accountPlace: { [EMAIL_SUB]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [EMAIL_SUB], openai: [FALLBACK_OPENAI] },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [EMAIL_SUB, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] } });
      flushRouterCaches();
      makeSignInExtensionUnreadable();
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockImplementation(
        async (params) =>
          ({
            payloads: [{ text: "answered" }],
            meta: {
              durationMs: 10,
              agentMeta: { sessionId: entry.sessionId, provider: params.provider, model: params.model },
            },
          }) as never,
      );

      const run = async (model?: string) =>
        await runCronIsolatedAgentTurn({
          cfg,
          deps: createCliDeps(),
          job: makeJob({ kind: "agentTurn", message: "check status", deliver: false, ...(model ? { model } : {}) }),
          message: "check status",
          sessionKey,
          lane: "cron",
        });

      const res = await run();
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([call]) => call.provider)).toEqual([]);
      expect(res.status).toBe("error");
      expect(res.error).toContain('can\'t read whether the "anthropic" sign-in extension is installed');
      expect(res.error).not.toContain("alice@example.com");
      const kept = loadSessionStore(storePath, "test")[sessionKey];
      expect(kept?.modelOverride).toBe(entry.modelOverride);
      expect(kept?.authProfileOverride).toBe(entry.authProfileOverride);

      // The same when the list turns unreadable only while the job's run waits.
      setProviderExtensionInstalledStateResolver(undefined);
      flushRouterCaches();
      turnUnreadableWhileTheRunWaits();
      const waited = await run();
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([call]) => call.provider)).toEqual(["anthropic"]);
      expect(waited.error).toContain("Nothing else was tried");
      vi.mocked(runEmbeddedPiAgent).mockClear();

      // A job with a model of its own on another provider isn't held to the chat's pick.
      expect((await run("openai/gpt-5.5")).status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([call]) => call.provider)).toEqual(["openai"]);
    });
  });
});
