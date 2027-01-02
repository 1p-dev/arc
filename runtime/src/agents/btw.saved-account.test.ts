import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A side question leaves the account saved for the chat as it is. The account order, the route, the key lookup and the
 * session store are the real ones; only the transcript, the model registry and the model call stand in.
 */

const streamSimple = vi.hoisted(() => vi.fn());

vi.mock("./pi-api-registry.js", () => ({ streamSimple }));
vi.mock("./simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
}));
vi.mock("@earendil-works/pi-coding-agent/core/session-manager", () => ({
  SessionManager: {
    open: () => ({
      getLeafEntry: () => null,
      buildSessionContext: () => ({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      }),
    }),
  },
}));
vi.mock("./models-config.js", () => ({ ensurePlayerOneModelsJson: async () => {} }));
vi.mock("./pi-model-discovery.js", () => ({ discoverAuthStorage: () => ({}), discoverModels: async () => ({}) }));
vi.mock("./pi-embedded-runner/model.js", () => ({
  resolveModelWithRegistry: ({ provider, modelId }: { provider: string; modelId: string }) => ({
    provider,
    id: modelId,
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  }),
}));

// Off for every other case: the provider then allows moves between its accounts, as its real catalogue file does.
const oneAccountProvider = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock("../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountProvider.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import { type SessionEntry, SessionStore } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearRestingAccountsForTests, noteAccountResting } from "./auth-profiles/account-rest.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { runBtwSideQuestion } from "./btw.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { flushRouterCaches } from "./routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";

const MODEL = "claude-opus-5-5";
const CHAT = "agent:main:main";

describe("the account saved for a chat that is asked a side question", () => {
  let tmpDir = "";
  let agentDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-saved-account-"));
    agentDir = path.join(tmpDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_STATE_DIR", tmpDir);
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledResolver(() => true);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "key-a" }, // secret-scan-ok: test fixture
        "anthropic:acct-b": { type: "api_key", provider: "anthropic", key: "key-b" }, // secret-scan-ok: test fixture
      },
      accountPlace: { "anthropic:acct-a": "routable", "anthropic:acct-b": "routable" },
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: [`anthropic/${MODEL}`] } });
    flushRouterCaches();
    streamSimple.mockReset().mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "Side answer." };
      },
    }));
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setSessionsDbPathForTests(null);
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    clearRestingAccountsForTests();
    oneAccountProvider.id = undefined;
    clearVirtualAccountAdaptersForTests();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    [
      "an account outside the chat's pool",
      { authProfileOverride: "anthropic:acct-b", authProfileOverrideSource: "user" },
    ],
    [
      "an account that isn't stored any more",
      { authProfileOverride: "anthropic:gone", authProfileOverrideSource: "user" },
    ],
    ["no account yet", {}],
  ] as const)("stays as it was: %s", async (_label, account) => {
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionEntry: SessionEntry = { sessionId: "s-1", sessionFile: "s-1.jsonl", updatedAt: 1, ...account };
    await SessionStore.upsert(storePath, CHAT, sessionEntry);
    const sessionStore = { [CHAT]: sessionEntry };

    await runBtwSideQuestion({
      cfg: {},
      agentDir,
      provider: "anthropic",
      model: MODEL,
      question: "Quick question?",
      sessionEntry,
      sessionStore,
      sessionKey: CHAT,
      storePath,
      resolvedReasoningLevel: "off",
      isNewSession: false,
    });

    const named = "authProfileOverride" in account ? account.authProfileOverride : undefined;
    const source = "authProfileOverrideSource" in account ? account.authProfileOverrideSource : undefined;
    for (const row of [sessionEntry, sessionStore[CHAT], SessionStore.get(storePath, CHAT)]) {
      expect(row?.authProfileOverride).toBe(named);
      expect(row?.authProfileOverrideSource).toBe(source);
      // Nothing was taken from the chat, so it isn't told that anything was.
      expect(row?.repinNotice).toBeUndefined();
    }
    // The question itself is answered by an account of the chat's pool.
    expect((streamSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey).toBe("key-a");
  });

  it("stays unset when another account answers while the first one rests", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
    noteAccountResting({ profileId: "anthropic:acct-a", modelId: MODEL, until: Date.now() + 60_000 });
    const sessionEntry: SessionEntry = { sessionId: "s-1", sessionFile: "s-1.jsonl", updatedAt: 1 };

    await runBtwSideQuestion({
      cfg: { auth: { placement: { strategy: "fill" } } },
      agentDir,
      provider: "anthropic",
      model: MODEL,
      question: "Quick question?",
      sessionEntry,
      sessionStore: { [CHAT]: sessionEntry },
      sessionKey: CHAT,
      resolvedReasoningLevel: "off",
      isNewSession: false,
    });

    expect((streamSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey).toBe("key-b");
    expect(sessionEntry.authProfileOverride).toBeUndefined();
  });

  it("answers, even while it rests, where the provider allows no move between accounts", async () => {
    oneAccountProvider.id = "anthropic";
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
    noteAccountResting({ profileId: "anthropic:acct-a", modelId: MODEL, until: Date.now() + 60_000 });
    const sessionEntry: SessionEntry = {
      sessionId: "s-1",
      sessionFile: "s-1.jsonl",
      updatedAt: 1,
      authProfileOverride: "anthropic:acct-a",
      authProfileOverrideSource: "auto",
    };

    await runBtwSideQuestion({
      cfg: { auth: { placement: { strategy: "fill" } } },
      agentDir,
      provider: "anthropic",
      model: MODEL,
      question: "Quick question?",
      sessionEntry,
      sessionStore: { [CHAT]: sessionEntry },
      sessionKey: CHAT,
      resolvedReasoningLevel: "off",
      isNewSession: false,
    });

    expect((streamSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey).toBe("key-a");
  });

  it.each([
    ["another account of its router serves the model", ["other-model"], [MODEL], "key-a"],
    ["no account of its router serves the model", ["other-model"], ["other-model"], "key-a"],
    ["it serves the model", [MODEL], [MODEL], "key-r1"],
  ])("a picked router account, when %s", async (_label, servedByPicked, servedByOther, key) => {
    const picked = "anthropic:via:cliproxy:r1";
    const routerAccount = (prefix: string, servedModels: string[]) => ({
      type: "api_key" as const,
      provider: "anthropic",
      key: `key-${prefix}`, // secret-scan-ok: test fixture
      accountKind: "subscription" as const,
      servedModels,
      servedKinds: ["chat" as const],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix,
        ref: `auth_${prefix}`,
        label: "CLIProxyAPI",
      },
    });
    const profiles: AuthProfileStore["profiles"] = {
      "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "key-a" }, // secret-scan-ok: test fixture
      [picked]: routerAccount("r1", servedByPicked),
      "anthropic:via:cliproxy:r2": routerAccount("r2", servedByOther),
    };
    const ids = Object.keys(profiles);
    const store: AuthProfileStore = {
      version: 1,
      profiles,
      accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ids,
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default", status: 500 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    const storePath = path.join(tmpDir, "sessions.json");
    const pick = {
      providerOverride: "anthropic",
      modelOverride: MODEL,
      authProfileOverride: picked,
      authProfileOverrideSource: "user" as const,
    };
    const sessionEntry: SessionEntry = { sessionId: "s-1", sessionFile: "s-1.jsonl", updatedAt: 1, ...pick };
    await SessionStore.upsert(storePath, CHAT, sessionEntry);

    await runBtwSideQuestion({
      cfg: { auth: { placement: { strategy: "fill" } } },
      agentDir,
      provider: "anthropic",
      model: MODEL,
      question: "Quick question?",
      sessionEntry,
      sessionStore: { [CHAT]: sessionEntry },
      sessionKey: CHAT,
      storePath,
      resolvedReasoningLevel: "off",
      isNewSession: false,
    });

    expect((streamSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey).toBe(key);
    expect(sessionEntry).toMatchObject(pick);
    expect(SessionStore.get(storePath, CHAT)).toMatchObject(pick);
  });
});
