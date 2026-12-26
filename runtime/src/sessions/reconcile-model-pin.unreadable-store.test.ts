import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTH_STORE_VERSION } from "../agents/auth-profiles/constants.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import type { VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import type { EvaluateAvailabilityDeps } from "../agents/availability/evaluate.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, loadSessionStore, saveSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";
import { reconcileSessionModelPinDetailed } from "./reconcile-model-pin.js";

const DEFAULT_ROUTE = () => ({
  primary: { provider: "openai", model: "gpt-5.5" },
  fallbacks: [],
  source: "default" as const,
});

function makeVirtualCred(): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "test-router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    display: { plan: "max", status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "auth_1",
      label: "CLIProxyAPI",
    },
  };
}

describe("reconcileSessionModelPin keeps :via: pins when auth-profiles.json is unreadable", () => {
  let tmpDir = "";
  let agentDir = "";
  let authPath = "";
  let storePath = "";
  const prevEnv: Record<string, string | undefined> = {};

  const setEnv = (key: string, value: string) => {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-reconcile-unreadable-via-"));
    agentDir = path.join(tmpDir, "agent");
    await fs.mkdir(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    storePath = path.join(tmpDir, "sessions.json");
    setEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    setEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    setEnv("PI_CODING_AGENT_DIR", agentDir);
    recheckAuthSingleStoreEnabled();
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "player-one.db"));
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
  });

  afterEach(async () => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    setSessionsDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
      delete prevEnv[key];
    }
    recheckAuthSingleStoreEnabled();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  const variants: Array<{ name: string; entryFields: Partial<SessionEntry> }> = [
    {
      name: "inline modelOverride@:via: pin",
      entryFields: {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5@anthropic:via:cliproxy:a1",
      },
    },
    {
      name: "plain modelOverride with user authProfileOverride :via: pin",
      entryFields: {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:via:cliproxy:a1",
        authProfileOverrideSource: "user",
      },
    },
  ];

  for (const variant of variants) {
    it(`preserves ${variant.name} while auth-profiles.json is corrupt, keeps it when readable with the account, and repins when absent`, async () => {
      await fs.writeFile(authPath, "{ not valid json", "utf-8");

      const sessionKey = "agent:main:main";
      const stored: SessionEntry = {
        sessionId: "sess-unreadable-via",
        updatedAt: 1000,
        ...variant.entryFields,
      };
      await saveSessionStore(storePath, { [sessionKey]: stored });

      const evaluateDeps: EvaluateAvailabilityDeps = {
        agentDir,
        getAdapter: (id: string) => (id === "cliproxy" ? { connectionHealth: () => ({ healthy: true }) } : undefined),
      };

      const entryWhileCorrupt: SessionEntry = { ...stored };
      const corruptResult = reconcileSessionModelPinDetailed({
        entry: entryWhileCorrupt,
        cfg: {},
        storePath,
        sessionKey,
        deps: {
          evaluateDeps,
          resolveDefaultRoute: DEFAULT_ROUTE,
        },
      });
      await settleOffPathEntryWrites();

      expect(corruptResult.repinned).toBe(false);
      expect(entryWhileCorrupt.providerOverride).toBe(variant.entryFields.providerOverride);
      expect(entryWhileCorrupt.modelOverride).toBe(variant.entryFields.modelOverride);
      expect(entryWhileCorrupt.authProfileOverride).toBe(variant.entryFields.authProfileOverride);
      expect(entryWhileCorrupt.authProfileOverrideSource).toBe(variant.entryFields.authProfileOverrideSource);
      expect(entryWhileCorrupt.repinNotice).toBeUndefined();

      clearSessionStoreCacheForTest();
      const persistedWhileCorrupt = loadSessionStore(storePath, "test")[sessionKey];
      expect(persistedWhileCorrupt?.providerOverride).toBe(variant.entryFields.providerOverride);
      expect(persistedWhileCorrupt?.modelOverride).toBe(variant.entryFields.modelOverride);
      expect(persistedWhileCorrupt?.authProfileOverride).toBe(variant.entryFields.authProfileOverride);
      expect(persistedWhileCorrupt?.authProfileOverrideSource).toBe(variant.entryFields.authProfileOverrideSource);
      expect(persistedWhileCorrupt?.repinNotice).toBeUndefined();

      // Once auth-profiles.json is readable again with the pinned :via: account present, the chat stays on its pick.
      await fs.writeFile(
        authPath,
        `${JSON.stringify({ version: AUTH_STORE_VERSION, profiles: { "anthropic:via:cliproxy:a1": makeVirtualCred() } }, null, 2)}\n`,
        "utf-8",
      );
      clearRuntimeAuthProfileStoreSnapshots();

      const entryWhenRestored: SessionEntry = { ...persistedWhileCorrupt };
      const restoredResult = reconcileSessionModelPinDetailed({
        entry: entryWhenRestored,
        cfg: {},
        storePath,
        sessionKey,
        deps: {
          evaluateDeps,
          resolveDefaultRoute: DEFAULT_ROUTE,
        },
      });
      await settleOffPathEntryWrites();

      expect(restoredResult.repinned).toBe(false);
      expect(entryWhenRestored.providerOverride).toBe(variant.entryFields.providerOverride);
      expect(entryWhenRestored.modelOverride).toBe(variant.entryFields.modelOverride);
      expect(entryWhenRestored.authProfileOverride).toBe(variant.entryFields.authProfileOverride);
      expect(entryWhenRestored.repinNotice).toBeUndefined();

      // Once auth-profiles.json is readable and the :via: account is genuinely absent, lazy repin runs as usual.
      await fs.writeFile(
        authPath,
        `${JSON.stringify({ version: AUTH_STORE_VERSION, profiles: {} }, null, 2)}\n`,
        "utf-8",
      );
      clearRuntimeAuthProfileStoreSnapshots();

      const entryWhenRemoved: SessionEntry = { ...entryWhenRestored };
      const removedResult = reconcileSessionModelPinDetailed({
        entry: entryWhenRemoved,
        cfg: {},
        storePath,
        sessionKey,
        deps: {
          evaluateDeps,
          resolveDefaultRoute: DEFAULT_ROUTE,
        },
      });
      await settleOffPathEntryWrites();

      expect(removedResult.repinned).toBe(true);
      expect(entryWhenRemoved.providerOverride).toBe("openai");
      expect(entryWhenRemoved.modelOverride).toBe("gpt-5.5");
      expect(entryWhenRemoved.authProfileOverride).toBeUndefined();
      expect(entryWhenRemoved.repinNotice).toBeDefined();

      clearSessionStoreCacheForTest();
      const persistedWhenRemoved = loadSessionStore(storePath, "test")[sessionKey];
      expect(persistedWhenRemoved?.providerOverride).toBe("openai");
      expect(persistedWhenRemoved?.modelOverride).toBe("gpt-5.5");
      expect(persistedWhenRemoved?.authProfileOverride).toBeUndefined();
      expect(persistedWhenRemoved?.repinNotice).toBeDefined();
    });
  }
});
