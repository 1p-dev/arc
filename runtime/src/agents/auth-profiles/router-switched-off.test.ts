import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderExtensionInstalledResolver } from "../../canon/provider-extension-installed.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import { resolvePiCredentialMapFromStore } from "../pi-auth-credentials.js";
import { resolveCuratedProviderGates } from "../pi-model-discovery.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { OUTSIDE_ANY_TURN } from "../turn-use-scope.js";
import { resolveAuthProfileOrder } from "./order.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import { RecentPlacements } from "./placement-recent.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";
import { staysOnItsAccount } from "./stays-on-account.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

// The account of a chat while the router it is behind is switched off.

const VIA = "anthropic:via:cliproxy:a1";
const DIRECT = "anthropic:direct";
const KEY = { type: "api_key", provider: "anthropic", key: "fixture" }; // secret-scan-ok: test fixture
const STORE = {
  version: 1,
  profiles: {
    "cliproxy:default": { ...KEY, provider: "cliproxy" },
    [VIA]: {
      ...KEY,
      accountKind: "subscription",
      servedModels: [],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "a1", label: "Router" },
    },
    [DIRECT]: KEY,
  },
  accountPlace: { [DIRECT]: "routable" },
} as unknown as AuthProfileStore;

describe("an account behind a switched-off router", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "router-switched-off-"));
    setProvidersDbPathForTests(join(root, "providers.db"));
    setRoutingDbPathForTests(join(root, "routing.db"));
    setProviderExtensionInstalledResolver(() => true);
    clearRuntimeAuthProfileStoreSnapshots();
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
  });
  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledResolver(undefined);
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    rmSync(root, { recursive: true, force: true });
  });

  const order = (params: { poolId?: string; keepSwitchedOffRouters?: boolean } = {}) =>
    resolveAuthProfileOrder({ store: STORE, provider: "anthropic", routableFor: "chat", ...params });

  it("leaves a chat's order, and comes back with the switch", () => {
    expect(order()).toEqual([DIRECT]);
    expect(order({ keepSwitchedOffRouters: true })).toContain(VIA);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
    expect(order()).toContain(VIA);
  });

  it("never gives way to an account outside the pool", () => {
    writeAccountPool({
      id: "pool-router",
      name: "Router",
      isDefault: false,
      accountOrder: [VIA],
      strategy: { kind: "inherit" },
    });
    expect(order({ poolId: "pool-router" })).toEqual([]);
  });

  async function settle(source: "auto" | "user") {
    const agentDir = join(root, "agent");
    saveAuthProfileStore(STORE, agentDir);
    const entry: SessionEntry = {
      sessionId: "s-1",
      updatedAt: 1,
      authProfileOverride: VIA,
      authProfileOverrideSource: source,
    };
    const account = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      agentDir,
      sessionEntry: entry,
      sessionStore: { main: entry },
      sessionKey: "main",
    });
    return { account, entry };
  }

  it("moves a chat Arc placed on it to a direct account, and the chat says so", async () => {
    const { account, entry } = await settle("auto");
    expect(account).toBe(DIRECT);
    expect(entry.repinNotice).toMatchObject({ accountOnly: true, reason: expect.stringContaining('"cliproxy"') });
  });

  it.each([
    ["in a pool", "pool-both"],
    ["with no pool", undefined],
  ])("takes a chat that started on a key once the router is back on, %s", (_name, poolId) => {
    const model = "claude-opus-5-5";
    const store = {
      ...STORE,
      profiles: { ...STORE.profiles, [VIA]: { ...STORE.profiles[VIA], servedModels: [model] } },
      accountPlace: { [VIA]: "routable", [DIRECT]: "routable" },
    } as unknown as AuthProfileStore;
    if (poolId) {
      writeAccountPool({
        id: poolId,
        name: "Both",
        isDefault: false,
        accountOrder: [VIA, DIRECT],
        strategy: { kind: "inherit" },
      });
    }
    const entry: SessionEntry = { sessionId: "s-new", updatedAt: 1 };
    const nextTurn = () => {
      settleSessionAccountForTurn({
        entry,
        store,
        provider: "anthropic",
        modelId: model,
        startsTurn: true,
        ...(poolId ? { poolId } : {}),
        deps: {
          usageOf: () => ({ windows: [{ label: "5h", usedPercent: 0, accountWide: true }], fresh: true }),
          profileOf: () => ({ weight: 1, windows: ["5h"] }),
          recent: new RecentPlacements(),
          requestRead: () => {},
        },
      });
      return entry.authProfileOverride;
    };
    expect(nextTurn()).toBe(DIRECT);
    expect(entry.authProfileMove).toMatchObject({ from: VIA, to: DIRECT, cause: "started_in_place" });
    expect(nextTurn()).toBe(DIRECT);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
    expect(nextTurn()).toBe(VIA);
  });

  it("holds no chat to it where the provider allows no move between accounts, until the router is back on", () => {
    const provider = "google-antigravity";
    const profileId = `${provider}:via:cliproxy:g1`;
    const store = {
      ...STORE,
      profiles: { ...STORE.profiles, [profileId]: { ...STORE.profiles[VIA], provider, servedModels: ["model-a"] } },
      // This provider's accounts start off in Arc.
      arcUse: { [profileId]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00Z" } },
    } as unknown as AuthProfileStore;
    const held = () => staysOnItsAccount({ store, profileId, provider, modelId: "model-a", failedWith: "rate_limit" });
    expect(held()).toBe(false);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
    expect(held()).toBe(true);
  });

  it("stays saved on a chat somebody picked it for", async () => {
    const { entry } = await settle("user");
    expect(entry).toMatchObject({ authProfileOverride: VIA, authProfileOverrideSource: "user" });
  });

  it("gives no key to a call that names it, on an install with no pools, and one to a test of the account", async () => {
    const ask = (turnContext?: typeof OUTSIDE_ANY_TURN) =>
      resolveApiKeyForProvider({
        provider: "anthropic",
        profileId: VIA,
        store: STORE,
        agentDir: join(root, "agent"),
        ...(turnContext ? { turnContext } : { turnContext: { outside: false, unattended: false } }),
      });
    await expect(ask()).rejects.toMatchObject({ code: "router_switched_off" });
    expect((await ask(OUTSIDE_ANY_TURN)).profileId).toBe(VIA);
  });

  it("is still found by the inference endpoints' lookup, whose walk refuses it", async () => {
    const only = {
      ...STORE,
      profiles: { "cliproxy:default": STORE.profiles["cliproxy:default"], [VIA]: STORE.profiles[VIA] },
    };
    const ask = (keep: boolean) =>
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: only as AuthProfileStore,
        agentDir: join(root, "agent"),
        routableFor: "chat",
        turnContext: { outside: false, unattended: false },
        ...(keep ? { keepSwitchedOffRouters: true } : {}),
      });
    expect((await ask(true)).profileId).toBe(VIA);
    await expect(ask(false)).rejects.toThrow();
  });

  it("still counts its provider as connected, and gives no key for it", () => {
    const xai = {
      version: 1,
      profiles: { "xai:via:cliproxy:x1": { ...STORE.profiles[VIA], provider: "xai" } },
    } as unknown as AuthProfileStore;
    // Its models stay registered, so a chat's pick on one is kept.
    saveAuthProfileStore(xai, join(root, "agent"));
    expect(resolveCuratedProviderGates(join(root, "agent")).registerXai).toBe(true);
    expect(resolvePiCredentialMapFromStore(xai)).toEqual({});
    expect(resolvePiCredentialMapFromStore(xai, Date.now(), { keepSwitchedOffRouters: true })).toHaveProperty("xai");
  });
});
