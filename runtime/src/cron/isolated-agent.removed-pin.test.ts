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
import { saveAuthProfileStore, type AuthProfileStore } from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { reconcilePendingRouterDrops, recordRemovedAccounts } from "../agents/routing/removed-accounts.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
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

describe("runCronIsolatedAgentTurn removed account pins", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    setupIsolatedAgentTurnMocks({ fast: true });
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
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

  it("stops and preserves a model@<direct removed account> pin on a scheduled job targeting a chat", async () => {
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
      const sessionKey = "agent:main:cron:pinned-direct";
      const removedProfile = "anthropic:removed-cron";
      const liveProfile = "anthropic:live-sibling";
      const fallbackProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-cron-pinned",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${removedProfile}`,
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const cfg = makeCfg(home, storePath, {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
          },
        },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
        },
        accountPlace: { [liveProfile]: "routable", [fallbackProfile]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [liveProfile, fallbackProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
      });
      flushRouterCaches();

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
        }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("error");
      expect(res.error).toContain("2026-12-21");
      expect(res.error).toContain("Nothing else was tried");
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-5@${removedProfile}`);
      expect(persisted[sessionKey]?.authProfileOverride).toBeUndefined();
    });
  });

  it("scheduled job with its own model on another provider runs without erasing the chat's removed user pin", async () => {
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
      const sessionKey = "agent:main:cron:own-model-other-provider";
      const removedProfile = "anthropic:removed-cron-keep";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-cron-keep-pin",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [openaiProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { models: ["openai/gpt-5.5"] } });
      flushRouterCaches();

      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "job-done" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-cron-keep-pin", provider: "openai", model: "gpt-5.5" },
        },
      });

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
          model: "openai/gpt-5.5",
        }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it.each([
    { cause: "router-dropped" as const, status: "ok", what: "goes on with the next model when its router deleted it" },
    { cause: "provider-disconnect" as const, status: "error", what: "stops when it was removed in Arc" },
  ])("a scheduled job that names an account itself $what", async ({ cause, status }) => {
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
      fs.writeFileSync(storePath, "{}");
      const gone = "anthropic:via:cliproxy:a1";
      const other = "openai:live-key";
      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: { [other]: { type: "api_key", provider: "openai", key: "sk-openai" } }, // secret-scan-ok
        accountPlace: { [other]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [other],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([gone], cause, Date.UTC(2026, 0, 5));
      writeRoutingTable({ default: { models: ["openai/gpt-5.5"] } });
      flushRouterCaches();
      vi.mocked(runEmbeddedPiAgent).mockClear();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "job-done" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-job-account", provider: "openai", model: "gpt-5.5" } },
      });

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
          model: `anthropic/claude-opus-5-5@${gone}`,
        }),
        message: "check status",
        sessionKey: "agent:main:cron:own-account",
        lane: "cron",
      });

      expect(res.status).toBe(status);
      const asked = vi.mocked(runEmbeddedPiAgent).mock.calls.map(([call]) => call.provider);
      expect(asked).toEqual(status === "ok" ? ["openai"] : []);
    });
  });

  it("a scheduled job that names its own account is asked on that one while the chat's picked account isn't listed by its router", async () => {
    await withTempCronHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:cron:names-its-account";
      const picked = "anthropic:via:cliproxy:a1";
      const jobs = "anthropic:job-key";
      const off = "anthropic:switched-off";
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-job-names-account",
          updatedAt: Date.now(),
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [jobs]: { type: "api_key", provider: "anthropic", key: "sk-job" }, // secret-scan-ok
          [off]: { type: "api_key", provider: "anthropic", key: "sk-off" }, // secret-scan-ok
        },
        accountPlace: { [jobs]: "not_routable", [off]: "routable" },
        arcUse: { [off]: { allowed: false, by: "operator", at: "2026-01-05T00:00:00.000Z" } },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [off, jobs],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
      flushRouterCaches();
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
      });
      vi.mocked(runEmbeddedPiAgent).mockClear();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "job-done" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-job-names-account", provider: "anthropic", model: "claude-opus-5-5" },
        },
      });

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
          model: `anthropic/claude-opus-5-5@${jobs}`,
        }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0].authProfileId).toBe(jobs);
      expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe(picked);
    });
  });

  it("a scheduled job tells its run which account the route names", async () => {
    await withTempCronHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      const storePath = path.join(home, "sessions.json");
      const named = "anthropic:named";
      fs.writeFileSync(storePath, JSON.stringify({}, null, 2));
      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: { [named]: { type: "api_key", provider: "anthropic", key: "sk-named" } }, // secret-scan-ok
        accountPlace: { [named]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeRoutingTable({ default: { models: [`anthropic/claude-opus-5-5@${named}`] } });
      flushRouterCaches();
      vi.mocked(runEmbeddedPiAgent).mockClear();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "job-done" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-job-route-account", provider: "anthropic", model: "claude-opus-5-5" },
        },
      });

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({ kind: "agentTurn", message: "check status", deliver: false }),
        message: "check status",
        sessionKey: "agent:main:cron:route-account",
        lane: "cron",
      });

      expect(res.status).toBe("ok");
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toMatchObject({
        authProfileId: named,
        routeAccount: { profileId: named },
      });
    });
  });

  it("scheduled job without its own model stops when chat has only a removed account pin and default route is another provider", async () => {
    await withTempCronHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:cron:only-acct-pin";
      const removedProfile = "anthropic:removed-cron-only-acct";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-cron-only-acct",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [openaiProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { models: ["openai/gpt-5.5"] } });
      flushRouterCaches();

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
        }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("error");
      expect(res.error).toContain("2026-12-21");
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("stops and preserves a removed router (:via:) account pin on a scheduled job", async () => {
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
      const sessionKey = "agent:main:cron:pinned-via-removed";
      const viaProfile = "anthropic:via:cliproxy:a2";
      const fallbackProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-cron-via",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${viaProfile}`,
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const cfg = makeCfg(home, storePath, {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
      });
      const authStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fb" }, // secret-scan-ok
        },
        accountPlace: { [fallbackProfile]: "routable" },
      };
      saveAuthProfileStore(authStore);
      saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [fallbackProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([viaProfile], "provider-disconnect", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
      });
      flushRouterCaches();

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: makeJob({
          kind: "agentTurn",
          message: "check status",
          deliver: false,
        }),
        message: "check status",
        sessionKey,
        lane: "cron",
      });

      expect(res.status).toBe("error");
      expect(res.error).toContain("Claude · via CLIProxyAPI");
      expect(res.error).toContain("2026-12-21");
      expect(res.error).toContain("Nothing else was tried");
      expect(res.error).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect(res.error).not.toContain("a2");
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test", { skipCache: true });
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-5@${viaProfile}`);
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
    });
  });
});
