import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, loadSessionStore, saveSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetRouterManagementHoldsForTests } from "../../gateway/router-panel/management-hold.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import type { EvaluateAvailabilityDeps } from "../availability/evaluate.js";
import { readRouterSyncFailure, resetRouterSyncFailuresForTests } from "../providers/router-sync-failure.js";
import type { ProviderRecord } from "../providers/store.js";
import { clearAdapterSnapshotsForTests } from "../providers/virtual-account-adapter.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStoreForAgent } from "./store.js";
import type { VirtualAccountCredential } from "./types.js";

const MGMT_KEY = "fixture-management-key-for-model-list-tests"; // secret-scan-ok: inert fixture
const MGMT_ITEM_ID = "item-management-1";

type CredentialFile = {
  auth_index: string;
  name: string;
  provider: string;
  account_type: string;
  prefix: string;
  disabled?: boolean;
  requires_sign_in?: boolean;
};

type ModelAnswer =
  | { kind: "models"; ids: string[] }
  | { kind: "raw"; status: number; contentType: string; body: string };

type RouterState = {
  files: CredentialFile[];
  modelsByName: Record<string, ModelAnswer>;
};

async function startFakeRouter(initial: RouterState): Promise<{
  root: string;
  state: RouterState;
  close: () => Promise<void>;
}> {
  const state: RouterState = {
    files: [...initial.files],
    modelsByName: { ...initial.modelsByName },
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth !== `Bearer ${MGMT_KEY}`) {
      res.writeHead(401, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "invalid management key" }));
      return;
    }
    if (url.pathname === "/v8/management/credentials") {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ files: state.files }));
      return;
    }
    if (url.pathname === "/v8/management/credentials/models") {
      const name = url.searchParams.get("name") ?? "";
      const answer = state.modelsByName[name] ?? { kind: "models", ids: [] };
      if (answer.kind === "raw") {
        res.writeHead(answer.status, { "content-type": answer.contentType, connection: "close" });
        res.end(answer.body);
        return;
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ models: answer.ids.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected TCP address");
  }
  return {
    root: `http://127.0.0.1:${address.port}`,
    state,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const CLAUDE_ACCOUNT: CredentialFile = {
  auth_index: "1111111111111111",
  name: "claude-1.json",
  provider: "claude",
  account_type: "oauth",
  prefix: "a1",
};

const CODEX_ACCOUNT: CredentialFile = {
  auth_index: "2222222222222222",
  name: "codex-1.json",
  provider: "codex",
  account_type: "oauth",
  prefix: "a2",
};

const DEFAULT_ROUTE = () => ({
  primary: { provider: "openai-codex", model: "gpt-6-sol" },
  fallbacks: [],
  source: "default" as const,
});

describe("adapter sync keeps the last model list and chat picks on unreadable or all-empty router model reads", () => {
  let tmpDir = "";
  let agentDir = "";
  let storePath = "";
  let router: Awaited<ReturnType<typeof startFakeRouter>>;
  const prevEnv: Record<string, string | undefined> = {};

  const setEnv = (key: string, value: string) => {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  };

  function providerRecord(): ProviderRecord {
    return {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: `${router.root}/v1`,
      api: "openai-completions",
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: MGMT_ITEM_ID } },
    } as ProviderRecord;
  }

  async function sync() {
    return await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: createCliProxyVirtualAccountAdapter(),
      getProvider: () => providerRecord(),
      resolveManagementKey: async () => ({ ok: true, secret: MGMT_KEY, routerRoot: router.root }), // secret-scan-ok: inert fixture
      fetchFn: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2_000) }),
    });
  }

  function storedProfile(id: string): VirtualAccountCredential | undefined {
    clearRuntimeAuthProfileStoreSnapshots();
    const store = loadAuthProfileStoreForAgent(agentDir, { allowKeychainPrompt: false });
    return store.profiles[id] as VirtualAccountCredential | undefined;
  }

  async function reconcileChatPick(sessionKey: string, entry: SessionEntry) {
    clearRuntimeAuthProfileStoreSnapshots();
    const evaluateDeps: EvaluateAvailabilityDeps = {
      agentDir,
      getAdapter: (id: string) => (id === "cliproxy" ? { connectionHealth: () => ({ healthy: true }) } : undefined),
    };
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      storePath,
      sessionKey,
      deps: {
        evaluateDeps,
        resolveDefaultRoute: DEFAULT_ROUTE,
      },
    });
    await settleOffPathEntryWrites();
    return result;
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-sync-unreadable-models-"));
    agentDir = path.join(tmpDir, "agent");
    storePath = path.join(tmpDir, "sessions.json");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            keyRef: { source: "vault", provider: "player-one", id: "item-client" },
          },
        },
      }),
      "utf8",
    );
    setEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    setEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    setEnv("PI_CODING_AGENT_DIR", agentDir);
    recheckAuthSingleStoreEnabled();
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "player-one.db"));
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    router = await startFakeRouter({
      files: [CLAUDE_ACCOUNT, CODEX_ACCOUNT],
      modelsByName: {
        "claude-1.json": { kind: "models", ids: ["claude-opus-5-6", "a1/claude-opus-5-6"] },
        "codex-1.json": { kind: "models", ids: ["gpt-6-sol", "a2/gpt-6-sol"] },
      },
    });
  });

  afterEach(async () => {
    await router.close();
    resetRouterManagementHoldsForTests();
    resetRouterSyncFailuresForTests();
    clearCliProxyConnectionHealth();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    setSessionsDbPathForTests(null);
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
      delete prevEnv[key];
    }
    recheckAuthSingleStoreEnabled();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps the stored model list and a chat's picked model when an account answers 200 with malformed JSON or HTML", async () => {
    expect(await sync()).toBeDefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);

    const sessionKey = "agent:main:webchat:picked";
    const initialEntry: SessionEntry = {
      sessionId: "sess-picked-1",
      updatedAt: 1_000,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    };
    await saveSessionStore(storePath, { [sessionKey]: initialEntry });

    for (const bad of [
      { kind: "raw" as const, status: 200, contentType: "application/json", body: "{not json" },
      {
        kind: "raw" as const,
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({}),
      },
      {
        kind: "raw" as const,
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ models: [{}] }),
      },
    ]) {
      router.state.modelsByName["claude-1.json"] = bad;
      expect(await sync()).toBeDefined();
      expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("models_unreadable");
      expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("active");
      expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);

      const entry: SessionEntry = { ...initialEntry };
      const reconciled = await reconcileChatPick(sessionKey, entry);
      expect(reconciled.repinned).toBe(false);
      expect(entry.providerOverride).toBe("anthropic");
      expect(entry.modelOverride).toBe("claude-opus-5-6");
      clearSessionStoreCacheForTest();
      expect(loadSessionStore(storePath, "test")[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
    }

    router.state.modelsByName["claude-1.json"] = {
      kind: "raw",
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><title>Sign in</title>",
    };
    expect(await sync()).toBeUndefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("redirect_to_signin");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);
  });

  it("keeps the stored model list and a chat's picked model when every enabled account answers empty", async () => {
    expect(await sync()).toBeDefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);

    const sessionKey = "agent:main:webchat:startup-empty";
    const initialEntry: SessionEntry = {
      sessionId: "sess-picked-2",
      updatedAt: 1_000,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    };
    await saveSessionStore(storePath, { [sessionKey]: initialEntry });

    router.state.modelsByName["claude-1.json"] = { kind: "models", ids: [] };
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };

    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("models_unreadable");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("active");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);

    const entry: SessionEntry = { ...initialEntry };
    const reconciled = await reconcileChatPick(sessionKey, entry);
    expect(reconciled.repinned).toBe(false);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
    clearSessionStoreCacheForTest();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
  });

  it("still applies disabled, signed-out, and removed account changes when the only enabled account left lists no models", async () => {
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };
    expect(await sync()).toBeDefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("active");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("not_serving");

    // Disable the serving account while the only remaining enabled account lists no models.
    router.state.files = [{ ...CLAUDE_ACCOUNT, disabled: true }, CODEX_ACCOUNT];
    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("models_unreadable");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("disabled_upstream");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("not_serving");

    // Sign out the serving account while the only remaining enabled account lists no models.
    router.state.files = [{ ...CLAUDE_ACCOUNT, requires_sign_in: true }, CODEX_ACCOUNT];
    expect(await sync()).toBeDefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("sign_in_failed");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("not_serving");

    // Re-enable both with models, then remove the serving account while the remaining enabled one answers empty.
    router.state.files = [CLAUDE_ACCOUNT, CODEX_ACCOUNT];
    router.state.modelsByName["codex-1.json"] = {
      kind: "models",
      ids: ["gpt-6-sol", "a2/gpt-6-sol"],
    };
    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBeUndefined();
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.servedModels).toEqual(["gpt-6-sol"]);

    router.state.files = [CODEX_ACCOUNT];
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };
    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("models_unreadable");
    expect(storedProfile("anthropic:via:cliproxy:a1")).toBeUndefined();
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("active");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.servedModels).toEqual(["gpt-6-sol"]);
  });

  it("still moves a chat when a loaded model list genuinely drops that model", async () => {
    router.state.modelsByName["claude-1.json"] = {
      kind: "models",
      ids: ["claude-opus-5-6", "a1/claude-opus-5-6", "claude-sonnet-5-6", "a1/claude-sonnet-5-6"],
    };
    expect(await sync()).toBeDefined();

    const sessionKey = "agent:main:webchat:truly-gone";
    const entry: SessionEntry = {
      sessionId: "sess-gone-1",
      updatedAt: 1_000,
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    };
    await saveSessionStore(storePath, { [sessionKey]: entry });

    router.state.modelsByName["claude-1.json"] = {
      kind: "models",
      ids: ["claude-sonnet-5-6", "a1/claude-sonnet-5-6"],
    };
    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBeUndefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-sonnet-5-6"]);

    const reconciled = await reconcileChatPick(sessionKey, entry);
    expect(reconciled.repinned).toBe(true);
    expect(entry.modelOverride).not.toBe("claude-opus-5-6");
    clearSessionStoreCacheForTest();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.modelOverride).not.toBe("claude-opus-5-6");
  });

  it("still syncs disabled and signed-out accounts with empty model lists, and a single empty account beside a serving one", async () => {
    router.state.files = [
      { ...CLAUDE_ACCOUNT, disabled: true },
      { ...CODEX_ACCOUNT, requires_sign_in: true },
    ];
    router.state.modelsByName["claude-1.json"] = { kind: "models", ids: [] };
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };

    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBeUndefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("disabled_upstream");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("sign_in_failed");

    router.state.files = [CLAUDE_ACCOUNT, CODEX_ACCOUNT];
    router.state.modelsByName["claude-1.json"] = {
      kind: "models",
      ids: ["claude-opus-5-6", "a1/claude-opus-5-6"],
    };
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };

    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBeUndefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("active");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("not_serving");
  });

  it("keeps first-ever sync working as not_serving when every enabled account answers empty, then flips active once models load", async () => {
    router.state.modelsByName["claude-1.json"] = { kind: "models", ids: [] };
    router.state.modelsByName["codex-1.json"] = { kind: "models", ids: [] };

    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBe("models_unreadable");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("not_serving");
    expect(storedProfile("openai-codex:via:cliproxy:a2")?.display?.status).toBe("not_serving");

    router.state.modelsByName["claude-1.json"] = {
      kind: "models",
      ids: ["claude-opus-5-6", "a1/claude-opus-5-6"],
    };
    expect(await sync()).toBeDefined();
    expect(readRouterSyncFailure("cliproxy", MGMT_ITEM_ID)).toBeUndefined();
    expect(storedProfile("anthropic:via:cliproxy:a1")?.display?.status).toBe("active");
    expect(storedProfile("anthropic:via:cliproxy:a1")?.servedModels).toEqual(["claude-opus-5-6"]);
  });
});
