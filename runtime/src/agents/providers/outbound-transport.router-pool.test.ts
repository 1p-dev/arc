import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { accountUsableInArc, routerPoolReachesAccountOffInArc } from "../auth-profiles/account-use-refusal.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { getApiKeyForModel } from "../model-auth.js";
import { resetRoutingDbDegradedWarnForTests } from "../routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  UNREADABLE_ACCOUNT_POOL_ID,
  writeAccountPool,
} from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { OutboundTransportError, prepareOutboundStreamCall, resolveOutboundTransport } from "./outbound-transport.js";

// The router connection's plain pool (Use in Arc 03 row 7): an unprefixed call to `cliproxy:default` lets the router
// choose among every account it holds. While one of them is off in Arc, the connection is off in Arc too and an
// unprefixed call is refused before it is sent. Claude router copies stand in.

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture
const AT = "2026-12-06T16:00:00.000Z";

const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  keyRef: { source: "vault", provider: "player-one", id: "k" },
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
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    resetRoutingDbDegradedWarnForTests();
  });

  afterEach(() => {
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

  it("resolves cliproxy:default through getApiKeyForModel on single-pool installs and refuses on cross-pool, unplaced, or G1 turns", async () => {
    const s = store();

    // Single pool: Default holds every router copy (and not cliproxy:default itself).
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });

    // All five call shapes resolve cliproxy:default cleanly.
    const forms = [
      { poolId: DEFAULT_ACCOUNT_POOL_ID },
      {},
      { profileId: "cliproxy:default", poolId: DEFAULT_ACCOUNT_POOL_ID },
      { profileId: "cliproxy:default", routableFor: "chat" as const },
      { profileId: "cliproxy:default" },
    ];
    for (const extra of forms) {
      const resolved = await getApiKeyForModel({
        model: cliproxyModel,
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
      (await getApiKeyForModel({ model: cliproxyModel, store: s, poolId: DEFAULT_ACCOUNT_POOL_ID })).profileId,
    ).toBe("cliproxy:default");
    await expect(
      getApiKeyForModel({ model: cliproxyModel, store: s, profileId: "cliproxy:default", poolId: "g1" }),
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
      {},
      { poolId: DEFAULT_ACCOUNT_POOL_ID },
      { profileId: "cliproxy:default" },
      { profileId: "cliproxy:default", poolId: DEFAULT_ACCOUNT_POOL_ID },
      { profileId: "cliproxy:default", poolId: "g1" },
    ]) {
      await expect(getApiKeyForModel({ model: cliproxyModel, store: s, ...extra })).rejects.toThrow();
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
      getApiKeyForModel({ model: cliproxyModel, store: s, profileId: "cliproxy:default" }),
    ).rejects.toThrow();

    // Unreadable pool: refused.
    await expect(
      getApiKeyForModel({
        model: cliproxyModel,
        store: s,
        profileId: "cliproxy:default",
        poolId: UNREADABLE_ACCOUNT_POOL_ID,
      }),
    ).rejects.toThrow();
  });

  it("refuses cliproxy:default on unattended or outside turns when any router copy has that switch off, while allowing attended operator turns", async () => {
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
        model: cliproxyModel,
        store: unattendedOffStore,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        turnContext: { unattended: true },
      }),
    ).rejects.toThrow();
    await expect(
      getApiKeyForModel({
        model: cliproxyModel,
        store: unattendedOffStore,
        profileId: "cliproxy:default",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        turnContext: { unattended: true },
      }),
    ).rejects.toThrow();
    expect(
      (
        await getApiKeyForModel({
          model: cliproxyModel,
          store: unattendedOffStore,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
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
        model: cliproxyModel,
        store: othersOffStore,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        turnContext: { outside: true },
      }),
    ).rejects.toThrow();
    await expect(
      getApiKeyForModel({
        model: cliproxyModel,
        store: othersOffStore,
        profileId: "cliproxy:default",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
        turnContext: { outside: true },
      }),
    ).rejects.toThrow();
    expect(
      (
        await getApiKeyForModel({
          model: cliproxyModel,
          store: othersOffStore,
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          routableFor: "chat",
          turnContext: { unattended: false, outside: false },
        })
      ).profileId,
    ).toBe("cliproxy:default");
  });
});
