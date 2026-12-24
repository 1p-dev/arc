import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { placeAccountForAllowedModel } from "./auth-profiles/account-place.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveCompactionAccount } from "./compaction-account.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";

const HOUR = 3_600_000;
const cfg = {} as PlayerOneConfig;

function makeHealthyAdapter(id: string): VirtualAccountAdapter {
  return {
    id,
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: id, displayName: id, windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: `${id}:default`, status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

let dir = "";
const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;

beforeEach(() => {
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-account-model-id-"));
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  fs.rmSync(dir, { recursive: true, force: true });
  clearRuntimeAuthProfileStoreSnapshots();
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
});

function writeStore(store: AuthProfileStore) {
  saveAuthProfileStore(store, dir);
  clearRuntimeAuthProfileStoreSnapshots();
}

function makeLastTurnEntry(provider: string, model: string, profileId: string): SessionEntry {
  return {
    sessionId: "session-1",
    updatedAt: 1,
    lastTurn: {
      sessionId: "session-1",
      turn: {
        sessionId: "session-1",
        sessionKey: "agent:main:main",
        sessionFile: "/tmp/s1.jsonl",
        workspaceDir: "/tmp/ws",
        provider,
        model,
        timeoutMs: 60_000,
      },
      request: { startedAt: 1, provider, model, authProfileId: profileId, promptTokens: 10 },
    },
  };
}

describe("resolveCompactionAccount with session modelId", () => {
  it("stays on A for a chat on an allowed Free model when another account B is on for chat", async () => {
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "my-router:a": { type: "api_key", provider: "my-router", key: "fixture-a" }, // secret-scan-ok
      },
      accountPlace: { "my-router:a": "not_routable" },
      ownerBilling: {
        "my-router:a": {
          models: {
            "free-x": { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" },
          },
        },
      },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "my-router",
        kind: "chat",
        modelId: "free-x",
        rowPhrase: "free",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("my-router:a");

    const afterAllow = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    writeStore({
      ...afterAllow,
      profiles: {
        ...afterAllow.profiles,
        "my-router:b": { type: "api_key", provider: "my-router", key: "fixture-b" }, // secret-scan-ok
      },
      order: { "my-router": ["my-router:a", "my-router:b"] },
      accountPlace: { ...afterAllow.accountPlace, "my-router:b": "routable" },
      accountYes: {
        ...afterAllow.accountYes,
        "my-router:b": { chat: { by: "operator", at: now, via: "page", phrase: "pay_per_use" } },
      },
    });

    const recorded = makeLastTurnEntry("my-router", "free-x", "my-router:a");
    expect(
      resolveCompactionAccount({
        cfg,
        entry: recorded,
        provider: "my-router",
        modelId: "free-x",
        agentDir: dir,
        personsOwnChat: true,
      }),
    ).toEqual({ profileId: "my-router:a" });

    expect(
      resolveCompactionAccount({
        cfg,
        entry: {
          sessionId: "session-1",
          updatedAt: 1,
          authProfileOverride: "my-router:a",
          authProfileOverrideSource: "auto",
        },
        provider: "my-router",
        modelId: "free-x",
        agentDir: dir,
        personsOwnChat: true,
      }),
    ).toEqual({ profileId: "my-router:a" });
  });

  it("keeps a user-picked chat account even when it is held for the model", () => {
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "my-router:a": { type: "api_key", provider: "my-router", key: "fixture-a" }, // secret-scan-ok
        "my-router:b": { type: "api_key", provider: "my-router", key: "fixture-b" }, // secret-scan-ok
      },
      order: { "my-router": ["my-router:b", "my-router:a"] },
      accountPlace: { "my-router:a": "not_routable", "my-router:b": "routable" },
      accountYes: {
        "my-router:b": { chat: { by: "operator", at: now, via: "page", phrase: "pay_per_use" } },
      },
    });

    expect(
      resolveCompactionAccount({
        cfg,
        entry: {
          sessionId: "session-1",
          updatedAt: 1,
          authProfileOverride: "my-router:a",
          authProfileOverrideSource: "user",
        },
        provider: "my-router",
        modelId: "paid-y",
        agentDir: dir,
        personsOwnChat: true,
      }),
    ).toEqual({ profileId: "my-router:a" });
  });

  it("does not choose a router copy that does not serve the chat's model", () => {
    registerVirtualAccountAdapter(makeHealthyAdapter("cliproxy"));
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-router" }, // secret-scan-ok
        "my-router:via:cliproxy:a1": {
          type: "api_key",
          provider: "my-router",
          key: "sk-virtual", // secret-scan-ok
          accountKind: "api",
          servedKinds: ["chat"],
          servedModels: ["other-model"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "router-1",
            label: "CLIProxyAPI",
          },
        },
        "my-router:key": { type: "api_key", provider: "my-router", key: "sk-direct" }, // secret-scan-ok
      },
      order: { "my-router": ["my-router:via:cliproxy:a1", "my-router:key"] },
      accountPlace: { "my-router:via:cliproxy:a1": "routable", "my-router:key": "routable" },
      accountYes: {
        "my-router:via:cliproxy:a1": { chat: { by: "operator", at: now, via: "page", phrase: "pay_per_use" } },
        "my-router:key": { chat: { by: "operator", at: now, via: "page", phrase: "pay_per_use" } },
      },
    });

    // The healthy copy is eligible for a model it serves.
    expect(
      resolveCompactionAccount({
        cfg,
        entry: { sessionId: "session-1", updatedAt: 1 },
        provider: "my-router",
        modelId: "other-model",
        agentDir: dir,
        personsOwnChat: false,
      }),
    ).toEqual({ profileId: "my-router:via:cliproxy:a1" });

    // Unplaced session picks the serving key, not the earlier copy that does not list model-x.
    expect(
      resolveCompactionAccount({
        cfg,
        entry: { sessionId: "session-1", updatedAt: 1 },
        provider: "my-router",
        modelId: "model-x",
        agentDir: dir,
        personsOwnChat: false,
      }),
    ).toEqual({ profileId: "my-router:key" });

    // A recorded account that does not serve model-x is skipped rather than returned.
    expect(
      resolveCompactionAccount({
        cfg,
        entry: makeLastTurnEntry("my-router", "model-x", "my-router:via:cliproxy:a1"),
        provider: "my-router",
        modelId: "model-x",
        agentDir: dir,
        personsOwnChat: true,
      }),
    ).toEqual({ skip: "account_unavailable" });
  });
});
