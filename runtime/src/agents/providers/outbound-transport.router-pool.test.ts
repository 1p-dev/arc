import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { accountUsableInArc, routerPoolReachesAccountOffInArc } from "../auth-profiles/account-use-refusal.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { getApiKeyForModel } from "../model-auth.js";
import { runWithModelFallback } from "../model-fallback.js";
import { resetRoutingDbDegradedWarnForTests } from "../routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  UNREADABLE_ACCOUNT_POOL_ID,
  writeAccountPool,
} from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { OutboundTransportError, prepareOutboundStreamCall, resolveOutboundTransport } from "./outbound-transport.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "./router-account-lists.js";
import { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } from "./virtual-account-adapter.js";

// The router connection's plain pool (Use in Arc 03 row 7): an unprefixed call to `cliproxy:default` lets the router
// choose among every account it holds. While one of them is off in Arc, the connection is off in Arc too and an
// unprefixed call is refused before it is sent. Claude router copies stand in.

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture
const AT = "2026-12-06T16:00:00.000Z";

const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  key: ROUTER_KEY,
  accountKind: "subscription",
  servedModels: ["claude-opus-5-5"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

function store(
  overrides?: Partial<Pick<AuthProfileStore, "arcUse" | "unattendedUse" | "othersUse">>,
): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      "anthropic:via:cliproxy:a1": routerCopy("a1"),
      "anthropic:via:cliproxy:a2": routerCopy("a2"),
      "openai:key": { type: "api_key", provider: "openai", key: "fixture-openai-key" }, // secret-scan-ok: inert fixture
    },
    ...overrides,
  } as unknown as AuthProfileStore;
}

const a2Off = { arcUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT } } };

describe("the router's plain pool while an account behind it is off in Arc", () => {
  it("reaches an account off in Arc, while the connection itself keeps its own switch (its key still reads /v1/models)", () => {
    expect(routerPoolReachesAccountOffInArc(store(), "cliproxy:default")).toBe(false);
    const s = store(a2Off);
    expect(routerPoolReachesAccountOffInArc(s, "cliproxy:default")).toBe(true);
    expect(routerPoolReachesAccountOffInArc(s, "openai:key")).toBe(false);
    expect(accountUsableInArc(s, "cliproxy:default")).toBe(true);
    expect(accountUsableInArc(s, "anthropic:via:cliproxy:a1")).toBe(true);
    expect(accountUsableInArc(s, "anthropic:via:cliproxy:a2")).toBe(false);
  });

  it("refuses an unprefixed call to the connection, and sends the prefixed and direct ones as before", () => {
    const s = store(a2Off);
    expect(resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "not_used_in_arc",
      profileId: "cliproxy:default",
    });
    expect(resolveOutboundTransport(s, "openai:key", "openai/gpt-test-a", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
    expect(resolveOutboundTransport(store(), "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
  });
});

describe("the router's plain pool across account pools", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "outbound-transport-router-pool-"));
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => ({
        baseUrl: "http://127.0.0.1:8317",
        api: "anthropic-messages",
        token: ROUTER_KEY, // secret-scan-ok: inert fixture
        wireModelId: "a1/claude-opus-5-5",
        headers: {},
      }),
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    resetRoutingDbDegradedWarnForTests();
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const cliproxyModel = {
    id: "claude-opus-5-5",
    provider: "cliproxy",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8317/v1",
  } as never;

  const unservedCliproxyModel = {
    id: "unprefixed-model",
    provider: "cliproxy",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8317/v1",
  } as never;

  it("allows a bare router-connection call on a single-pool install when Default holds every router account", () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    const s = store();
    expect(resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
      }),
    ).toEqual({
      ok: true,
      mode: "direct",
    });
    expect(
      prepareOutboundStreamCall(cliproxyModel, { apiKey: ROUTER_KEY }, { store: s, profileId: "cliproxy:default" }),
    ).toEqual({ handled: false });
  });

  it("refuses a bare router-connection call when the router holds an account in another pool, while respecting the turn's poolId", () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    const s = store();
    expect(resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
      profileId: "cliproxy:default",
    });
    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
      }),
    ).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });

    // When Default holds all router copies and G1 holds only a direct key: allowed from Default, refused from G1.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["openai:key"],
      strategy: { kind: "inherit" },
    });

    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
      }),
    ).toEqual({ ok: true, mode: "direct" });
    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: "g1",
      }),
    ).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });
    expect(() =>
      prepareOutboundStreamCall(
        cliproxyModel,
        { apiKey: ROUTER_KEY },
        { store: s, profileId: "cliproxy:default", poolId: "g1" },
      ),
    ).toThrow(OutboundTransportError);
  });

  it("refuses a bare router-connection call when the router holds an unplaced copy", () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });

    // a2 is on cliproxy:default but placed in no pool.
    expect(resolveOutboundTransport(store(), "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
      profileId: "cliproxy:default",
    });
  });

  it("fails closed when the active pool cannot be read", () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    const s = store();
    // Explicit __unreadable__ or missing named pool fails closed.
    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
      }),
    ).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });
    expect(
      resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat", {
        poolId: "missing-pool",
      }),
    ).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });

    // Unopenable routing.db fails closed even when poolId is omitted.
    closeRoutingStore();
    const blockingFile = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(blockingFile, "x", "utf8");
    setRoutingDbPathForTests(path.join(blockingFile, "routing.db"));
    expect(resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "router_connection_with_pools",
    });
  });

  it("never admits cliproxy:default in automatic order or failover when synced copies exist, even with a stale pool row", async () => {
    const s = store();

    for (const accountOrder of [
      ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      ["cliproxy:default", "anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
    ]) {
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder,
        strategy: { kind: "inherit" },
      });

      // Automatic / unscoped order never includes the plain connection.
      expect(resolveAuthProfileOrder({ store: s, provider: "cliproxy", poolId: DEFAULT_ACCOUNT_POOL_ID })).toEqual([]);
      expect(
        resolveAuthProfileOrder({
          store: s,
          provider: "cliproxy",
          modelId: "unprefixed-model",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
        }),
      ).toEqual([]);
      expect(
        resolveAuthProfileOrder({
          store: s,
          provider: "cliproxy",
          modelId: "unprefixed-model",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "automatic",
        }),
      ).toEqual([]);
      expect(
        resolveAuthProfileOrder({
          store: s,
          provider: "cliproxy",
          modelId: "unprefixed-model",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "allowed",
        }),
      ).toEqual([]);
      expect(
        resolveAuthProfileOrder({
          store: s,
          provider: "cliproxy",
          modelId: "claude-opus-5-5",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "automatic",
        }),
      ).toEqual([]);

      // Unscoped getApiKeyForModel (no explicit use: "on-purpose" / profileId) never resolves cliproxy:default.
      await expect(
        getApiKeyForModel({ model: unservedCliproxyModel, store: s, poolId: DEFAULT_ACCOUNT_POOL_ID }),
      ).rejects.toThrow();
      await expect(getApiKeyForModel({ model: unservedCliproxyModel, store: s })).rejects.toThrow();
    }
  });

  it("routes an explicitly named cliproxy/<model> served by a synced copy through that via account, never cliproxy:default", async () => {
    const s = store();

    // Single pool (including when a stale cliproxy:default row sits ahead of copies): goes through via accounts.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["cliproxy:default", "anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    expect(
      resolveAuthProfileOrder({
        store: s,
        provider: "cliproxy",
        modelId: "claude-opus-5-5",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
      }),
    ).toEqual(["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"]);

    const resolved = await getApiKeyForModel({
      model: cliproxyModel,
      store: s,
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      routableFor: "chat",
      use: "on-purpose",
    });
    expect(resolved.profileId).toBe("anthropic:via:cliproxy:a1");
    expect(resolved.apiKey).toBe(ROUTER_KEY);

    // Even if a caller forces allowedProfiles: ["cliproxy:default"], plain connection is refused when copies serve it.
    await expect(
      getApiKeyForModel({
        model: cliproxyModel,
        store: s,
        profileId: "cliproxy:default",
        allowedProfiles: ["cliproxy:default"],
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
      }),
    ).rejects.toThrow();

    // Multi-pool: Default holds a1, G1 holds a2. Explicit cliproxy/claude-opus-5-5 uses each pool's own via account.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    expect(
      (
        await getApiKeyForModel({
          model: cliproxyModel,
          store: s,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "on-purpose",
        })
      ).profileId,
    ).toBe("anthropic:via:cliproxy:a1");
    expect(
      (
        await getApiKeyForModel({
          model: cliproxyModel,
          store: s,
          poolId: "g1",
          routableFor: "chat",
          use: "on-purpose",
        })
      ).profileId,
    ).toBe("anthropic:via:cliproxy:a2");

    // When all copies serving the model are switched off in Arc, explicit pick is refused (never falls back to plain connection).
    const allOff = store({
      arcUse: {
        "anthropic:via:cliproxy:a1": { allowed: false, by: "operator", at: AT },
        "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT },
      },
    });
    await expect(
      getApiKeyForModel({
        model: cliproxyModel,
        store: allOff,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
      }),
    ).rejects.toThrow();
  });

  it("admits cliproxy:default for an explicit model no synced copy serves on single-pool installs, and keeps multi-pool/unplaced/unreadable refusals", async () => {
    const s = store();

    // Single pool: Default holds every router copy (and not cliproxy:default itself).
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    // The operator's pick of a model no synced account serves (`use: "on-purpose"`, as the runner asks for it)
    // resolves cliproxy:default cleanly.
    const explicitForms = [
      { poolId: DEFAULT_ACCOUNT_POOL_ID, use: "on-purpose" as const },
      { use: "on-purpose" as const },
      { profileId: "cliproxy:default", poolId: DEFAULT_ACCOUNT_POOL_ID, use: "on-purpose" as const },
      { profileId: "cliproxy:default", routableFor: "chat" as const, use: "on-purpose" as const },
      { profileId: "cliproxy:default", use: "on-purpose" as const },
    ];
    // Naming the connection alone (a `@cliproxy:default` pin riding a failover hop) is not a pick of the model.
    for (const extra of [
      { profileId: "cliproxy:default", poolId: DEFAULT_ACCOUNT_POOL_ID },
      { profileId: "cliproxy:default", routableFor: "chat" as const },
      { profileId: "cliproxy:default" },
    ]) {
      await expect(getApiKeyForModel({ model: unservedCliproxyModel, store: s, ...extra })).rejects.toThrow();
    }
    for (const extra of explicitForms) {
      const resolved = await getApiKeyForModel({
        model: unservedCliproxyModel,
        store: s,
        ...extra,
      });
      expect(resolved.profileId).toBe("cliproxy:default");
      expect(resolved.apiKey).toBe(ROUTER_KEY);
    }

    // Two pools where Default holds all router copies and G1 holds only a direct key: Default resolves, G1 refuses.
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["openai:key"],
      strategy: { kind: "inherit" },
    });
    expect(
      (
        await getApiKeyForModel({
          model: unservedCliproxyModel,
          store: s,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          use: "on-purpose",
        })
      ).profileId,
    ).toBe("cliproxy:default");
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: s,
        profileId: "cliproxy:default",
        poolId: "g1",
        use: "on-purpose",
      }),
    ).rejects.toThrow();

    // Default holds a1 (even if cliproxy:default is left in Default's row) and G1 holds a2 -> refused everywhere.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["cliproxy:default", "anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    for (const extra of [
      { use: "on-purpose" as const },
      { poolId: DEFAULT_ACCOUNT_POOL_ID, use: "on-purpose" as const },
      { profileId: "cliproxy:default" },
      { profileId: "cliproxy:default", poolId: DEFAULT_ACCOUNT_POOL_ID },
      { profileId: "cliproxy:default", poolId: "g1" },
    ]) {
      await expect(getApiKeyForModel({ model: unservedCliproxyModel, store: s, ...extra })).rejects.toThrow();
    }

    // Unplaced copy (a2 in no pool): refused.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["openai:key"],
      strategy: { kind: "inherit" },
    });
    await expect(
      getApiKeyForModel({ model: unservedCliproxyModel, store: s, profileId: "cliproxy:default", use: "on-purpose" }),
    ).rejects.toThrow();

    // Unreadable pool: refused.
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: s,
        profileId: "cliproxy:default",
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
        use: "on-purpose",
      }),
    ).rejects.toThrow();
  });

  it("refuses cliproxy:default on unattended or outside turns when any router copy has that switch off, while allowing attended operator turns on unserved models", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    // Unattended work off on a2: unattended turns refused (order and explicit), attended operator turn resolves.
    const unattendedOffStore = store({
      unattendedUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT } },
    });
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: unattendedOffStore,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
        turnContext: { unattended: true },
      }),
    ).rejects.toThrow();
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: unattendedOffStore,
        profileId: "cliproxy:default",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
        turnContext: { unattended: true },
      }),
    ).rejects.toThrow();
    expect(
      (
        await getApiKeyForModel({
          model: unservedCliproxyModel,
          store: unattendedOffStore,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "on-purpose",
          turnContext: { unattended: false, outside: false },
        })
      ).profileId,
    ).toBe("cliproxy:default");

    // Other people's use off on a2: outside turns refused (order and explicit), attended operator turn resolves.
    const othersOffStore = store({
      othersUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT } },
    });
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: othersOffStore,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
        turnContext: { outside: true },
      }),
    ).rejects.toThrow();
    await expect(
      getApiKeyForModel({
        model: unservedCliproxyModel,
        store: othersOffStore,
        profileId: "cliproxy:default",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        use: "on-purpose",
        turnContext: { outside: true },
      }),
    ).rejects.toThrow();
    expect(
      (
        await getApiKeyForModel({
          model: unservedCliproxyModel,
          store: othersOffStore,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "on-purpose",
          turnContext: { unattended: false, outside: false },
        })
      ).profileId,
    ).toBe("cliproxy:default");
  });

  it("runWithModelFallback routes explicit cliproxy/<model> through via accounts when served, plain connection when unserved, and blocks plain connection on failover", async () => {
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    try {
      const agentDir = path.join(tmpDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const s: AuthProfileStore = {
        ...store(),
        accountPlace: {
          "cliproxy:default": "not_routable",
          "anthropic:via:cliproxy:a1": "routable",
          "anthropic:via:cliproxy:a2": "routable",
          "openai:key": "routable",
        },
      };
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(s), "utf8");
      clearRuntimeAuthProfileStoreSnapshots();

      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2", "openai:key"],
        strategy: { kind: "inherit" },
      });

      // 1. Explicit pick of cliproxy/claude-opus-5-5 (served by synced copies) dispatches on anthropic with via allowedProfileIds.
      const servedRun = vi.fn(async () => "served-via");
      const servedRes = await runWithModelFallback({
        cfg: {},
        agentDir,
        provider: "cliproxy",
        model: "claude-opus-5-5",
        pickedModel: true,
        operatorPickedModel: true,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        fallbacksOverride: [],
        run: servedRun,
      });
      expect(servedRes.provider).toBe("anthropic");
      expect(servedRes.model).toBe("claude-opus-5-5");
      expect(servedRun).toHaveBeenCalledWith(
        "anthropic",
        "claude-opus-5-5",
        expect.objectContaining({
          allowedProfileIds: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
        }),
      );

      // 2. The operator's pick of cliproxy/unprefixed-model (no synced copy serves it) dispatches on cliproxy, and tells
      // the runner so (operatorPickedModel).
      const unservedRun = vi.fn(async () => "served-plain");
      const unservedRes = await runWithModelFallback({
        cfg: {},
        agentDir,
        provider: "cliproxy",
        model: "unprefixed-model",
        pickedModel: true,
        operatorPickedModel: true,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        fallbacksOverride: [],
        run: unservedRun,
      });
      expect(unservedRes.provider).toBe("cliproxy");
      expect(unservedRes.model).toBe("unprefixed-model");
      expect(unservedRun).toHaveBeenCalledWith(
        "cliproxy",
        "unprefixed-model",
        expect.objectContaining({ operatorPickedModel: true }),
      );

      // 3. Failover to cliproxy/unprefixed-model (not an explicit pick) NEVER admits cliproxy:default, even if accountPlace lacks not_routable.
      const storeWithoutNotRoutable: AuthProfileStore = {
        ...store(),
        accountPlace: {
          "anthropic:via:cliproxy:a1": "routable",
          "anthropic:via:cliproxy:a2": "routable",
          "openai:key": "routable",
        },
      };
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(storeWithoutNotRoutable), "utf8");
      clearRuntimeAuthProfileStoreSnapshots();

      const failoverRun = vi.fn(async (provider: string) => {
        if (provider === "openai") {
          throw new Error("openai down");
        }
        return "unexpected-plain";
      });
      await expect(
        runWithModelFallback({
          cfg: {},
          agentDir,
          provider: "openai",
          model: "gpt-test-a",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          fallbacksOverride: ["cliproxy/unprefixed-model"],
          run: failoverRun,
        }),
      ).rejects.toThrow();
      expect(failoverRun.mock.calls.map(([p]) => p)).toEqual(["openai"]);
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      recheckAuthSingleStoreEnabled();
    }
  });
  it("refuses Auto's or an agent's pin on cliproxy/<model> plainly, served or not, and tries no other model", async () => {
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    try {
      const agentDir = path.join(tmpDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store()), "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2", "openai:key"],
        strategy: { kind: "inherit" },
      });
      for (const model of ["unprefixed-model", "claude-opus-5-5"]) {
        // A pin that is not the operator's (pickedModel without operatorPickedModel), with a fallback that would serve.
        const run = vi.fn(async () => "unexpected");
        await expect(
          runWithModelFallback({
            cfg: {},
            agentDir,
            provider: "cliproxy",
            model,
            pickedModel: true,
            poolId: DEFAULT_ACCOUNT_POOL_ID,
            fallbacksOverride: ["openai/gpt-test-a"],
            run,
          }),
        ).rejects.toThrow(/only the operator's own pick may use it.*Pick the model by hand, or ask the operator/);
        expect(run).not.toHaveBeenCalled();
      }
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      recheckAuthSingleStoreEnabled();
    }
  });

  it("admits the router only for a chat model picked on purpose: never an account named on the row, nor another kind", () => {
    const s = store();
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    const base = {
      store: s,
      provider: "cliproxy",
      modelId: "unprefixed-model",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    } as const;
    // A user `@cliproxy:default` pin rides every hop as `named`: it does not make a failover hop a pick.
    expect(resolveAuthProfileOrder({ ...base, routableFor: "chat", named: ["cliproxy:default"] })).toEqual([]);
    expect(resolveAuthProfileOrder({ ...base, named: ["cliproxy:default"] })).toEqual([]);
    // An agent's side call naming the model (an image, say) is on purpose for its kind, never the operator's chat pick.
    expect(resolveAuthProfileOrder({ ...base, routableFor: "image-generation", use: "on-purpose" })).toEqual([]);
    expect(resolveAuthProfileOrder({ ...base, routableFor: "chat", use: "on-purpose" })).toEqual(["cliproxy:default"]);
  });

  it("does not redirect to a copy whose own key's model list leaves the model out", () => {
    resetAccountModelListsForTests();
    try {
      const s = store();
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
        strategy: { kind: "inherit" },
      });
      void recordAccountModelList("cliproxy", "anthropic:via:cliproxy:a1", {
        models: [{ id: "claude-other" } as never],
        fetchedAt: Date.now(),
      });
      expect(
        resolveAuthProfileOrder({
          store: s,
          provider: "cliproxy",
          modelId: "claude-opus-5-5",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          use: "on-purpose",
        }),
      ).toEqual(["anthropic:via:cliproxy:a2"]);
    } finally {
      resetAccountModelListsForTests();
    }
  });
});
