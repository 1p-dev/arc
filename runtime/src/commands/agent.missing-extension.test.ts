import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { EXTENSION_NOT_INSTALLED_ERROR_CODE } from "../agents/auth-profiles/extension-ready.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { pickedAccountUnableToServe } from "../agents/auth-profiles/picked-account-extension-failure.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { formatTerminalModelFailureForUser, isModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  setVirtualAccountAdapterLoader,
} from "../agents/providers/virtual-account-adapter.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches, primeRouterCatalog } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, openaiPlugin, ollamaPlugin]);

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
      store: authProfilesModule.ensureAuthProfileStore(params.agentDir),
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

describe("agentCommand missing-extension stop for picked accounts", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus", contextWindow: 200_000 },
      { provider: "openai", id: "gpt-5.5", name: "GPT 5.5", contextWindow: 200_000 },
    ]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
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

  async function seedWebEnv(home: string, sessionKey: string, entry: SessionEntry) {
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
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

    const cfg = {
      agents: { defaults: { workspace: path.join(home, "player-one") } },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);

    const authStore: authProfilesModule.AuthProfileStore = {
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
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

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
    return { storePath, cfg };
  }

  it("stops picked user account and model@account on web chat without saving a fallback, and resumes once the extension returns", async () => {
    for (const kind of ["user-account", "model-at-account"] as const) {
      await withTempHome(async (home) => {
        const sessionKey = `agent:main:aa:missing-ext-${kind}`;
        const entry: SessionEntry =
          kind === "user-account"
            ? {
                sessionId: `s-${kind}`,
                updatedAt: NOW,
                providerOverride: "anthropic",
                modelOverride: "claude-opus-5-5",
                authProfileOverride: EMAIL_SUB,
                authProfileOverrideSource: "user",
              }
            : {
                sessionId: `s-${kind}`,
                updatedAt: NOW,
                providerOverride: "anthropic",
                modelOverride: `claude-opus-5-5@${EMAIL_SUB}`,
              };
        const { storePath } = await seedWebEnv(home, sessionKey, entry);
        unmountAnthropicSubscription();
        vi.mocked(runEmbeddedPiAgent).mockReset();

        let caught: unknown;
        try {
          await agentCommand({ message: "hello", sessionKey }, runtime);
        } catch (err) {
          caught = err;
        }

        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
        expect(isModelFallbackFailureError(caught)).toBe(true);
        if (isModelFallbackFailureError(caught)) {
          expect(caught.attempts[0]?.code).toBe(EXTENSION_NOT_INSTALLED_ERROR_CODE);
          expect(caught.attempts[0]?.error).toContain("sign-in extension is not installed");
          expect(caught.attempts[0]?.error).not.toContain("alice@example.com");
          expect(caught.attempts[0]?.error).not.toContain(EMAIL_SUB);
          expect(caught.presentation.title).toBe("Extension is not installed");
          expect(caught.presentation.message).toContain("sign-in extension is not installed");
          expect(caught.presentation.message).not.toContain("credentials rejected");
          expect(caught.presentation.message).not.toContain("alice@example.com");
          expect(formatTerminalModelFailureForUser(caught)).toContain("sign-in extension is not installed");
        }

        const persisted = loadSessionStore(storePath, "test")[sessionKey];
        if (kind === "user-account") {
          expect(persisted?.authProfileOverride).toBe(EMAIL_SUB);
          expect(persisted?.authProfileOverrideSource).toBe("user");
          expect(persisted?.modelOverride).toBe("claude-opus-5-5");
        } else {
          expect(persisted?.modelOverride).toBe(`claude-opus-5-5@${EMAIL_SUB}`);
        }

        // Reinstall the extension: the same chat now dispatches on anthropic.
        setProviderExtensionInstalledResolver(undefined);
        flushRouterCaches();
        vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
          payloads: [{ text: "back-online" }],
          meta: {
            durationMs: 10,
            agentMeta: { sessionId: entry.sessionId, provider: "anthropic", model: "claude-opus-5-5" },
          },
        } as never);

        await agentCommand({ message: "hello again", sessionKey }, runtime);
        expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]?.provider).toBe("anthropic");
      });
    }
  });

  it("control: auto-placed account still falls back to another model on web chat", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:missing-ext-auto";
      const entry: SessionEntry = {
        sessionId: "s-auto",
        updatedAt: NOW,
        authProfileOverride: EMAIL_SUB,
        authProfileOverrideSource: "auto",
      };
      await seedWebEnv(home, sessionKey, entry);
      unmountAnthropicSubscription();
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (params) => {
        if (params.provider === "anthropic") {
          throw new FailoverError("extension missing", {
            reason: "auth_permanent",
            code: EXTENSION_NOT_INSTALLED_ERROR_CODE,
            provider: "anthropic",
            model: params.model,
            profileId: EMAIL_SUB,
          });
        }
        return {
          payloads: [{ text: "openai-answered" }],
          meta: {
            durationMs: 10,
            agentMeta: { sessionId: entry.sessionId, provider: params.provider, model: params.model },
          },
        } as never;
      });

      await agentCommand({ message: "hello", sessionKey }, runtime);
      const providersCalled = vi.mocked(runEmbeddedPiAgent).mock.calls.map((c) => c[0]?.provider);
      expect(providersCalled).toContain("openai");
    });
  });

  it("stops an account-only pin (no stored modelOverride) on agentCommand even when the route moves to another provider or has no model left", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:missing-ext-acct-only";
      const entry: SessionEntry = {
        sessionId: "s-acct-only-web",
        updatedAt: NOW,
        authProfileOverride: EMAIL_SUB,
        authProfileOverrideSource: "user",
      };
      const { storePath } = await seedWebEnv(home, sessionKey, entry);
      unmountAnthropicSubscription();
      vi.mocked(runEmbeddedPiAgent).mockReset();

      // 1. Default chain has openai/gpt-5.5 fallback, so route drops anthropic onto openai -> must still stop.
      let caughtWithFallback: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caughtWithFallback = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caughtWithFallback)).toBe(true);
      if (isModelFallbackFailureError(caughtWithFallback)) {
        expect(caughtWithFallback.presentation.message).toContain("sign-in extension is not installed");
        expect(caughtWithFallback.presentation.message).not.toContain("alice@example.com");
      }
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);

      // 2. With only the missing-extension account in the pool (no route model left) -> refuses with missing-extension text.
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [EMAIL_SUB],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
      flushRouterCaches();

      let caughtNoRoute: unknown;
      try {
        await agentCommand({ message: "hello again", sessionKey }, runtime);
      } catch (err) {
        caughtNoRoute = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(caughtNoRoute).toBeInstanceOf(Error);
      expect((caughtNoRoute as Error).message).toContain("sign-in extension is not installed");
      expect((caughtNoRoute as Error).message).not.toContain("alice@example.com");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(EMAIL_SUB);
    });
  });

  it("keeps an account-only router pin on agentCommand when its adapter is not registered yet at start and runs only that account", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:router-startup-acct-only";
      const viaProfile = "anthropic:via:cliproxy:a1";
      const entry: SessionEntry = {
        sessionId: "s-acct-only-router-web",
        updatedAt: NOW,
        authProfileOverride: viaProfile,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = await seedWebEnv(home, sessionKey, entry);
      const routerStore: authProfilesModule.AuthProfileStore = {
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
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] } });
      flushRouterCaches();

      // Adapter not registered in memory yet, while manifest says installed -> unknown state.
      clearVirtualAccountAdaptersForTests();
      setProviderExtensionInstalledResolver(() => true);

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "router answered" }],
        meta: {
          durationMs: 10,
          agentMeta: { sessionId: "s-acct-only-router-web", provider: "anthropic", model: "claude-opus-5-5" },
        },
      } as never);

      await agentCommand({ message: "hello", sessionKey }, runtime);
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "anthropic",
          model: "claude-opus-5-5",
          authProfileId: viaProfile,
        }),
      );
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).toBe("user");
      clearVirtualAccountAdaptersForTests();
    });
  });

  it("keeps an account-only router pin on agentCommand with no default models written when its adapter is not registered yet", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:router-startup-no-defaults";
      const viaProfile = "anthropic:via:cliproxy:a1";
      const entry: SessionEntry = {
        sessionId: "s-acct-only-router-web-no-defaults",
        updatedAt: NOW,
        authProfileOverride: viaProfile,
        authProfileOverrideSource: "user",
      };
      const { cfg, storePath } = await seedWebEnv(home, sessionKey, entry);
      const routerStore: authProfilesModule.AuthProfileStore = {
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
        accountPlace: { [viaProfile]: "routable", [FALLBACK_OPENAI]: "routable" },
        order: { anthropic: [viaProfile], openai: [FALLBACK_OPENAI] },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore);
      authProfilesModule.saveAuthProfileStore(routerStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [viaProfile, FALLBACK_OPENAI],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: [] } });
      flushRouterCaches();

      clearVirtualAccountAdaptersForTests();
      // Nothing loads the adapter on demand either.
      setVirtualAccountAdapterLoader(undefined);
      setProviderExtensionInstalledResolver(() => true);
      await primeRouterCatalog(cfg);

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "router implicit default answered" }],
        meta: {
          durationMs: 10,
          agentMeta: {
            sessionId: "s-acct-only-router-web-no-defaults",
            provider: "anthropic",
            model: "claude-opus-5-5",
          },
        },
      } as never);

      await agentCommand({ message: "hello", sessionKey }, runtime);
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "anthropic",
          authProfileId: viaProfile,
        }),
      );
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(viaProfile);
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).toBe("user");
      clearVirtualAccountAdaptersForTests();
    });
  });

  it.each(PICK_KINDS)("holds a %s pick while the extension list can't be read", async (kind) => {
    await withTempHome(async (home) => {
      const sessionKey = `agent:main:aa:unread-ext-${kind}`;
      const entry = pickedRow(kind, `s-unread-${kind}`);
      const { storePath } = await seedWebEnv(home, sessionKey, entry);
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

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([run]) => run.provider)).toEqual([]);
      expect(isModelFallbackFailureError(caught)).toBe(true);
      const text = formatTerminalModelFailureForUser(caught as never);
      expect(text).toContain('can\'t read whether the "anthropic" sign-in extension is installed');
      expect(text).toContain("Nothing else was tried");
      expect(text).not.toContain("alice@example.com");

      const kept = loadSessionStore(storePath, "test")[sessionKey];
      expect(kept?.modelOverride).toBe(entry.modelOverride);
      expect(kept?.authProfileOverride).toBe(entry.authProfileOverride);
      expect(kept?.temporaryFallback).toBeUndefined();
    });
  });

  it.each(PICK_KINDS)("ends the turn on a %s pick when the list turns unreadable while the run waits", async (kind) => {
    await withTempHome(async (home) => {
      const sessionKey = `agent:main:aa:waits-${kind}`;
      await seedWebEnv(home, sessionKey, pickedRow(kind, `s-waits-${kind}`));
      turnUnreadableWhileTheRunWaits();
      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.map(([run]) => run.provider)).toEqual(["anthropic"]);
      expect(isModelFallbackFailureError(caught)).toBe(true);
      expect(formatTerminalModelFailureForUser(caught as never)).toContain("Nothing else was tried");
    });
  });
});
