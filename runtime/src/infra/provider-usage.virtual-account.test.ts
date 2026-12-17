import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
  type VirtualAccountCredential,
} from "../agents/auth-profiles.js";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountVia,
} from "../agents/providers/virtual-account-adapter.js";
import {
  resetRouterManagementHoldsForTests,
  routerManagementHeldUntil,
} from "../gateway/router-panel/management-hold.js";

const ROUTER_CLIENT_KEY = "test-router-client-key-never-direct"; // secret-scan-ok: inert fixture
const MANAGEMENT_KEY = "test-router-management-key"; // secret-scan-ok: inert fixture
const DIRECT_OAUTH_TOKEN = "test-direct-anthropic-oauth-token"; // secret-scan-ok: inert fixture

const mocks = vi.hoisted(() => ({
  usageKey: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: false, linked: false })),
  usageAuthWithPlugin: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  snapshotWithPlugin: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
  routerSnapshotWithPlugin: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}));

vi.mock("../gateway/router-panel/usage-key.js", () => ({
  resolveRouterManagementUsageKey: mocks.usageKey,
}));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: mocks.usageAuthWithPlugin,
  resolveProviderUsageSnapshotWithPlugin: mocks.snapshotWithPlugin,
  resolveRouterManagementUsageSnapshotWithPlugin: mocks.routerSnapshotWithPlugin,
}));

import { resolveProviderAuths, resolveVirtualAccountUsageAuthForProfile } from "./provider-usage.auth.js";
import { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } from "./provider-usage.load.js";
import { ProviderUsageOrchestrator } from "./provider-usage.orchestrator.js";

function makeVirtualProfile(overrides: Partial<VirtualAccountCredential> = {}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: ROUTER_CLIENT_KEY,
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: {
      email: "private-operator@example.test", // pii-ok: synthetic redaction fixture
      plan: "max",
      orgName: "Secret Org",
      status: "active",
    },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "auth_idx_1",
      label: "CLIProxyAPI",
    },
    ...overrides,
  };
}

/**
 * The runtime snapshot, and the same store on disk: the account-use switches (`arcUse`) are read from disk over the
 * snapshot, as a switch changed on Accounts must stop the next turn, so a test that sets one writes it there too.
 * The store file sits in the test's own temporary home.
 */
function useStoreOnDiskToo(entries: Parameters<typeof replaceRuntimeAuthProfileStoreSnapshots>[0]): void {
  replaceRuntimeAuthProfileStoreSnapshots(entries);
  const file = resolveAuthStorePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries[0]?.store ?? { version: 1, profiles: {} }));
}

function makeStubAdapter(fetchAccountUsage: VirtualAccountAdapter["fetchAccountUsage"]): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage,
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default" },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

describe("provider-usage via virtual account delegation", () => {
  beforeEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();
    resetProviderUsageSummaryCacheForTests();
    resetRouterManagementHoldsForTests();
    for (const mock of Object.values(mocks)) {
      mock.mockClear();
    }
    mocks.usageKey.mockResolvedValue({ ok: false, linked: false });
  });

  afterEach(() => {
    fs.rmSync(resolveAuthStorePath(), { force: true });
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();
    resetProviderUsageSummaryCacheForTests();
    resetRouterManagementHoldsForTests();
  });

  it("delegates credential.via profiles to adapter.fetchAccountUsage and never sends router client key to direct endpoints", async () => {
    mocks.usageKey.mockResolvedValue({
      ok: true,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });

    useStoreOnDiskToo([
      {
        store: {
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
            "anthropic:via:cliproxy:a1": makeVirtualProfile(),
            "openai-codex:via:cliproxy:a6": makeVirtualProfile({
              provider: "openai-codex",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a6",
                ref: "auth_idx_6",
                label: "CLIProxyAPI",
              },
            }),
            "google-antigravity:via:cliproxy:a8": makeVirtualProfile({
              provider: "google-antigravity",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a8",
                ref: "auth_idx_8",
                label: "CLIProxyAPI",
              },
            }),
          },
          // Antigravity is off in Arc unless the operator turns it on (catalogue rev 231): on here, as the test is about
          // delegation.
          arcUse: {
            "google-antigravity:via:cliproxy:a8": { allowed: true, by: "operator", at: "2026-12-06T15:00:00.000Z" },
          },
        } as AuthProfileStore,
      },
    ]);

    const calls: Array<{ conn: AdapterConnectionContext; via: VirtualAccountVia }> = [];
    registerVirtualAccountAdapter(
      makeStubAdapter(async (conn, via) => {
        calls.push({ conn, via });
        return {
          provider: conn.upstreamProvider ?? "cliproxy",
          displayName: `${conn.upstreamProvider} via ${via.label}`,
          windows: [{ label: "5h", usedPercent: 12 }],
        };
      }),
    );

    const summary = await loadProviderUsageSummary({
      providers: ["anthropic", "openai-codex", "cliproxy"],
      config: {},
      now: Date.parse("2026-12-04T00:00:00Z"),
      fetch: (async () => new Response("{}")) as typeof fetch,
    });

    expect(mocks.snapshotWithPlugin).not.toHaveBeenCalled();
    expect(mocks.usageAuthWithPlugin).not.toHaveBeenCalled();
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => `${c.conn.upstreamProvider}:${c.via.prefix}`).toSorted()).toEqual([
      "anthropic:a1",
      "google-antigravity:a8",
      "openai-codex:a6",
    ]);

    for (const { conn } of calls) {
      expect(conn.managementToken).toBe(MANAGEMENT_KEY);
      expect(conn.clientToken).toBeUndefined();
      expect(conn.managementRoot).toBe("https://router.example.test");
      expect(conn.operatorScoped).toBe(false);
    }

    const byProfile = new Map(summary.providers.filter((p) => p.profileId).map((p) => [p.profileId, p]));
    expect(byProfile.get("anthropic:via:cliproxy:a1")?.windows).toEqual([{ label: "5h", usedPercent: 12 }]);
    expect(byProfile.get("openai-codex:via:cliproxy:a6")?.windows).toEqual([{ label: "5h", usedPercent: 12 }]);
    expect(byProfile.get("google-antigravity:via:cliproxy:a8")?.windows).toEqual([{ label: "5h", usedPercent: 12 }]);

    // PII redaction & clean fallback label: no email/orgName, no `· via ...` clutter, separate viaLabel.
    for (const snap of byProfile.values()) {
      expect(snap.accountLabel).not.toContain("private-operator@example.test"); // pii-ok: synthetic redaction fixture
      expect(snap.accountLabel).not.toContain("· via ");
      expect(snap.viaLabel).toBe("CLIProxyAPI");
      expect(JSON.stringify(snap)).not.toContain("private-operator@example.test"); // pii-ok: synthetic redaction fixture
      expect(JSON.stringify(snap)).not.toContain("Secret Org");
    }
  });

  it("passes accountKind: api to adapter.fetchAccountUsage and keeps API-key virtual accounts visible", async () => {
    mocks.usageKey.mockResolvedValue({
      ok: true,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });

    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
            "anthropic:via:cliproxy:a9": makeVirtualProfile({
              accountKind: "api",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a9",
                ref: "auth_idx_9",
                label: "CLIProxyAPI",
              },
            }),
          },
        } as AuthProfileStore,
      },
    ]);

    const observedKinds: Array<string | undefined> = [];
    registerVirtualAccountAdapter(
      makeStubAdapter(async (conn) => {
        observedKinds.push(conn.accountKind);
        return {
          provider: conn.upstreamProvider ?? "anthropic",
          displayName: "Claude",
          status: "active",
          windows: [],
        };
      }),
    );

    const summary = await loadProviderUsageSummary({
      providers: ["anthropic"],
      config: {},
      now: Date.parse("2026-12-04T00:00:00Z"),
      fetch: (async () => new Response("{}")) as typeof fetch,
    });

    expect(observedKinds).toEqual(["api"]);
    const apiVirtual = summary.providers.find((p) => p.profileId === "anthropic:via:cliproxy:a9");
    expect(apiVirtual).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a9",
      accountLabel: "a9",
      viaLabel: "CLIProxyAPI",
      status: "active",
    });
  });

  it("never passes router client key to direct api-key or plugin usage auth when management key is unlinked", async () => {
    mocks.usageKey.mockResolvedValue({ ok: false, linked: false });

    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "kimi:via:cliproxy:a9": makeVirtualProfile({
              provider: "kimi",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a9",
                ref: "auth_idx_9",
                label: "CLIProxyAPI",
              },
            }),
            "xai:via:cliproxy:a7": makeVirtualProfile({
              provider: "xai",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a7",
                ref: "auth_idx_7",
                label: "CLIProxyAPI",
              },
            }),
          },
        } as AuthProfileStore,
      },
    ]);

    const auths = await resolveProviderAuths({ providers: ["kimi", "xai"], config: {} });
    expect(auths).toEqual([]);
    expect(mocks.usageAuthWithPlugin).not.toHaveBeenCalled();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "coexists cleanly with direct OAuth accounts on the same provider without cross-talk",
    async () => {
      mocks.usageKey.mockResolvedValue({
        ok: true,
        secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
        routerRoot: "https://router.example.test",
      });
      mocks.snapshotWithPlugin.mockResolvedValueOnce({
        provider: "anthropic",
        displayName: "Claude",
        windows: [{ label: "5h", usedPercent: 40 }],
      });

      replaceRuntimeAuthProfileStoreSnapshots([
        {
          store: {
            version: 1,
            profiles: {
              "anthropic:default": {
                type: "token",
                provider: "anthropic",
                token: DIRECT_OAUTH_TOKEN,
              },
              "anthropic:via:cliproxy:a1": makeVirtualProfile(),
            },
          } as AuthProfileStore,
        },
      ]);

      registerVirtualAccountAdapter(
        makeStubAdapter(async () => ({
          provider: "anthropic",
          displayName: "Claude via CLIProxyAPI",
          windows: [{ label: "5h", usedPercent: 8 }],
        })),
      );

      const summary = await loadProviderUsageSummary({
        providers: ["anthropic"],
        config: {},
        now: Date.parse("2026-12-04T00:00:00Z"),
        fetch: (async () => new Response("{}")) as typeof fetch,
      });

      expect(mocks.snapshotWithPlugin).toHaveBeenCalledTimes(1);
      expect(mocks.snapshotWithPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "anthropic",
          context: expect.objectContaining({ token: DIRECT_OAUTH_TOKEN }),
        }),
      );

      const directSnap = summary.providers.find((p) => p.profileId === "anthropic:default");
      const viaSnap = summary.providers.find((p) => p.profileId === "anthropic:via:cliproxy:a1");
      expect(directSnap?.windows).toEqual([{ label: "5h", usedPercent: 40 }]);
      expect(viaSnap?.windows).toEqual([{ label: "5h", usedPercent: 8 }]);
    },
  );

  it("wraps adapter.fetchAccountUsage managementFetch with guardRouterManagementFetch (zero retries on 401)", async () => {
    const t0 = Date.parse("2026-12-04T00:00:00Z");
    const rawFetch = vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));

    registerVirtualAccountAdapter(
      makeStubAdapter(async (conn) => {
        await conn.managementFetch?.("https://router.example.test/v8/management/credentials");
        await conn.managementFetch?.("https://router.example.test/v8/management/credentials");
        return {
          provider: "anthropic",
          displayName: "Claude",
          windows: [],
          error: "Management key rejected",
        };
      }),
    );

    await loadProviderUsageSummary({
      config: {},
      now: t0,
      fetch: rawFetch as unknown as typeof fetch,
      auth: [
        {
          provider: "anthropic",
          token: MANAGEMENT_KEY,
          profileId: "anthropic:via:cliproxy:a1",
          credentialType: "oauth",
          virtualAccount: {
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "auth_idx_1",
              label: "CLIProxyAPI",
            },
            connectionProviderId: "cliproxy",
            baseUrl: "https://router.example.test",
            routerRoot: "https://router.example.test",
            upstreamProvider: "anthropic",
            accountKind: "subscription",
          },
        },
      ],
    });

    expect(rawFetch).toHaveBeenCalledTimes(1);
    expect(routerManagementHeldUntil("cliproxy", MANAGEMENT_KEY, t0)).toBeGreaterThan(t0);
  });

  it("emits a tokenless management-key issue when management key is linked but unreadable", async () => {
    mocks.usageKey.mockResolvedValue({ ok: false, linked: true, message: "Vault is locked." });
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "anthropic:via:cliproxy:a1": makeVirtualProfile(),
          },
        } as AuthProfileStore,
      },
    ]);

    const auths = await resolveProviderAuths({ providers: ["anthropic"], config: {} });
    expect(auths).toHaveLength(1);
    expect(auths[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a1",
      token: "",
      resolutionIssue: { title: "Management key unavailable" },
    });
    expect(auths[0].virtualAccount).toBeUndefined();
  });

  it("never passes a corrupted :via: profile without a via block to direct api-key usage auth", async () => {
    mocks.usageKey.mockResolvedValue({ ok: false, linked: false });
    replaceRuntimeAuthProfileStoreSnapshots([
      {
        store: {
          version: 1,
          profiles: {
            "kimi:via:cliproxy:a9": {
              type: "api_key",
              provider: "kimi",
              key: ROUTER_CLIENT_KEY,
            },
          },
        } as AuthProfileStore,
      },
    ]);

    const auths = await resolveProviderAuths({ providers: ["kimi"], config: {} });
    expect(auths).toEqual([]);
    expect(mocks.usageAuthWithPlugin).not.toHaveBeenCalled();
  });

  it("loads google-antigravity:via:cliproxy accounts directly without cold-loading a plugin or metering Mode 2 machine sign-ins", async () => {
    mocks.usageKey.mockResolvedValue({
      ok: true,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });
    useStoreOnDiskToo([
      {
        store: {
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
            "google-antigravity:via:cliproxy:a8": makeVirtualProfile({
              provider: "google-antigravity",
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a8",
                ref: "d2-ref",
                label: "CLIProxyAPI",
              },
            }),
            "google-antigravity:node-pc": {
              type: "machine",
              provider: "google-antigravity",
              nodeId: "node-pc",
              status: "signed-in",
              statusAt: Date.parse("2026-12-04T09:16:00Z"),
            },
          },
          // On in Arc explicitly (Antigravity is off unless turned on, catalogue rev 231): this test is about loading it.
          arcUse: {
            "google-antigravity:via:cliproxy:a8": { allowed: true, by: "operator", at: "2026-12-06T15:00:00.000Z" },
          },
        } as AuthProfileStore,
      },
    ]);

    registerVirtualAccountAdapter(
      makeStubAdapter(async (conn, via) => ({
        provider: conn.upstreamProvider ?? "google-antigravity",
        displayName: "Antigravity",
        viaLabel: via.label,
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 0, accountWide: false },
          { label: "Gemini Models · Week", usedPercent: 45, accountWide: false },
        ],
      })),
    );

    const summary = await loadProviderUsageSummary({
      providers: ["google-antigravity"],
      config: {},
      now: Date.parse("2026-12-04T09:16:00Z"),
    });

    expect(mocks.usageAuthWithPlugin).not.toHaveBeenCalled();
    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "google-antigravity",
      profileId: "google-antigravity:via:cliproxy:a8",
      viaLabel: "CLIProxyAPI",
      viaRef: "d2-ref",
      windows: [
        { label: "Gemini Models · 5h", usedPercent: 0, accountWide: false },
        { label: "Gemini Models · Week", usedPercent: 45, accountWide: false },
      ],
    });
  });

  it("makes no usage read for an account the router reports switched off, whatever its type, and reads the rest", async () => {
    mocks.usageKey.mockResolvedValue({
      ok: true,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });
    const via = (prefix: string) => ({
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `ref-${prefix}`,
      label: "CLIProxyAPI",
    });
    useStoreOnDiskToo([
      {
        store: {
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
            "google-antigravity:via:cliproxy:a2": makeVirtualProfile({
              provider: "google-antigravity",
              display: { status: "disabled_upstream" },
              via: via("a2"),
            }),
            "openai-codex:via:cliproxy:a6": makeVirtualProfile({
              provider: "openai-codex",
              display: { status: "disabled_upstream" },
              via: via("a6"),
            }),
            "anthropic:via:cliproxy:a1": makeVirtualProfile({ via: via("a1") }),
            "anthropic:via:cliproxy:a3": makeVirtualProfile({ via: via("a3") }),
          },
          // a2 on in Arc explicitly (Antigravity is off unless turned on, catalogue rev 231), so its skip is the router's;
          // a3 off in Arc: no read, and its meter says why (Use in Arc 03 row 5).
          arcUse: {
            "google-antigravity:via:cliproxy:a2": { allowed: true, by: "operator", at: "2026-12-06T15:00:00.000Z" },
            "anthropic:via:cliproxy:a3": { allowed: false, by: "operator", at: "2026-12-06T15:00:00.000Z" },
          },
        } as AuthProfileStore,
      },
    ]);
    const read: string[] = [];
    registerVirtualAccountAdapter(
      makeStubAdapter(async (conn, account) => {
        read.push(account.prefix);
        return {
          provider: conn.upstreamProvider ?? "cliproxy",
          displayName: "router account",
          windows: [{ label: "Week", usedPercent: 12 }],
        };
      }),
    );

    const summary = await loadProviderUsageSummary({
      providers: ["google-antigravity", "openai-codex", "anthropic"],
      config: {},
      now: Date.parse("2026-12-06T15:45:00Z"),
    });

    expect(read).toEqual(["a1"]);
    const byProfile = new Map(summary.providers.map((p) => [p.profileId, p]));
    for (const paused of ["google-antigravity:via:cliproxy:a2", "openai-codex:via:cliproxy:a6"]) {
      expect(byProfile.get(paused)).toMatchObject({
        status: "disabled",
        error: "Disabled in CLIProxyAPI",
        windows: [],
      });
    }
    expect(byProfile.get("anthropic:via:cliproxy:a1")?.windows).toEqual([{ label: "Week", usedPercent: 12 }]);
    expect(byProfile.get("anthropic:via:cliproxy:a3")).toMatchObject({
      status: "disabled",
      error: "Usage not read: not used in Arc",
      windows: [],
    });
  });

  it("marks a router account's usage auth with why it may not be read (Use in Arc 03 row 5)", async () => {
    const via = (prefix: string) => ({
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `ref-${prefix}`,
      label: "CLIProxyAPI",
    });
    // The live store's operatorDisabled and arcUse come from disk over the runtime snapshot, so the builder is given
    // the store directly here.
    const store = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
        "anthropic:via:cliproxy:a1": makeVirtualProfile({ via: via("a1") }),
        "anthropic:via:cliproxy:a3": makeVirtualProfile({ via: via("a3") }),
        "anthropic:via:cliproxy:a4": makeVirtualProfile({ via: via("a4") }),
      },
      operatorDisabled: { "anthropic:via:cliproxy:a1": { setAt: Date.parse("2026-12-06T15:00:00Z") } },
      arcUse: { "anthropic:via:cliproxy:a4": { allowed: false, by: "operator", at: "2026-12-06T15:00:00.000Z" } },
    } as AuthProfileStore;
    const resolveManagementKey = async () => ({
      ok: true as const,
      secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "https://router.example.test",
    });
    const skipOf = async (profileId: string) =>
      (
        await resolveVirtualAccountUsageAuthForProfile({
          store,
          profileId,
          resolveManagementKey: resolveManagementKey as never,
        })
      )?.readSkip;

    expect(await skipOf("anthropic:via:cliproxy:a1")).toBe("turned_off");
    expect(await skipOf("anthropic:via:cliproxy:a3")).toBeUndefined();
    expect(await skipOf("anthropic:via:cliproxy:a4")).toBe("not_used_in_arc");
  });

  it("stamps viaRef onto virtual snapshots and clears cached plan/windows when viaRef changes on the same profileId (P1-1)", async () => {
    const t0 = Date.parse("2026-12-04T10:00:00Z");
    const orchestrator = new ProviderUsageOrchestrator();
    const makeAuth = (ref: string) => ({
      provider: "anthropic" as const,
      token: MANAGEMENT_KEY,
      profileId: "anthropic:via:cliproxy:a1",
      credentialType: "oauth" as const,
      virtualAccount: {
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref,
          label: "CLIProxyAPI",
        },
        connectionProviderId: "cliproxy",
        baseUrl: "https://router.example.test",
        routerRoot: "https://router.example.test",
        upstreamProvider: "anthropic",
        accountKind: "subscription" as const,
      },
    });

    const first = await orchestrator.load({
      auths: [makeAuth("ref-owner-1")],
      now: t0,
      read: async (auth) => ({
        provider: "anthropic",
        displayName: "Claude",
        profileId: auth.profileId,
        viaLabel: "CLIProxyAPI",
        viaRef: auth.virtualAccount?.via.ref,
        plan: "Claude Max 20x",
        windows: [{ label: "5h", usedPercent: 60 }],
      }),
    });
    expect(first.providers[0]).toMatchObject({
      profileId: "anthropic:via:cliproxy:a1",
      viaRef: "ref-owner-1",
      plan: "Claude Max 20x",
      windows: [{ label: "5h", usedPercent: 60 }],
    });

    // Slot is replaced by a different upstream account (ref-owner-2) whose first read fails:
    // old owner's lastSuccessful plan and windows MUST NOT leak onto ref-owner-2.
    const replaced = await orchestrator.load({
      auths: [makeAuth("ref-owner-2")],
      now: t0 + 10_000,
      read: async (auth) => ({
        provider: "anthropic",
        displayName: "Claude",
        profileId: auth.profileId,
        viaLabel: "CLIProxyAPI",
        viaRef: auth.virtualAccount?.via.ref,
        windows: [],
        error: "Rate limited",
      }),
    });
    expect(replaced.providers[0]).toMatchObject({
      profileId: "anthropic:via:cliproxy:a1",
      viaRef: "ref-owner-2",
      error: "Rate limited",
      windows: [],
    });
    expect(replaced.providers[0]?.plan).toBeUndefined();
  });

  it("feeds matching viaRef fetchedAt from store.accounts into resolveVirtualAccountUsageAuthForProfile for the daily plan backstop", async () => {
    const tOld = Date.parse("2026-12-10T10:00:00Z");
    const baseStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key" as const,
          provider: "cliproxy",
          key: ROUTER_CLIENT_KEY,
        },
        "anthropic:via:cliproxy:a8": {
          type: "api_key" as const,
          provider: "anthropic",
          key: ROUTER_CLIENT_KEY,
          accountKind: "subscription" as const,
          display: { plan: "Claude Max 5x" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a8",
            ref: "ref-a8",
            label: "CLIProxyAPI",
          },
        },
      },
      accounts: {
        "anthropic:via:cliproxy:a8": {
          provider: "anthropic",
          profileSource: "oauth" as const,
          planLabel: "Claude Max 5x",
          fetchedAt: tOld,
          details: { viaRef: "ref-a8" },
        },
      },
    };
    const resolveManagementKey = async () => ({
      ok: true as const,
      secret: MANAGEMENT_KEY, // secret-scan-ok: test fixture
      routerRoot: "https://router.example.test",
    });

    const matchingAuth = await resolveVirtualAccountUsageAuthForProfile({
      store: baseStore as unknown as Parameters<typeof resolveVirtualAccountUsageAuthForProfile>[0]["store"],
      profileId: "anthropic:via:cliproxy:a8",
      resolveManagementKey,
    });
    expect(matchingAuth?.account?.fetchedAt).toBe(tOld);

    // Mismatched viaRef in store.accounts must NOT leak fetchedAt onto a different upstream slot.
    const mismatchedStore = {
      ...baseStore,
      accounts: {
        "anthropic:via:cliproxy:a8": {
          ...baseStore.accounts["anthropic:via:cliproxy:a8"],
          details: { viaRef: "ref-other-slot" },
        },
      },
    };
    const mismatchedAuth = await resolveVirtualAccountUsageAuthForProfile({
      store: mismatchedStore as unknown as Parameters<typeof resolveVirtualAccountUsageAuthForProfile>[0]["store"],
      profileId: "anthropic:via:cliproxy:a8",
      resolveManagementKey,
    });
    expect(mismatchedAuth?.account?.fetchedAt).toBeUndefined();
  });
});
