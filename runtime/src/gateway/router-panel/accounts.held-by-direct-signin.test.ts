import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyAdapterOnDisconnect, syncAdapterAccounts } from "../../agents/auth-profiles/adapter-sync.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import {
  clearAdapterSnapshotsForTests,
  clearAdapterSyncRefusalsForTests,
  getAdapterSyncRefusals,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../../agents/providers/virtual-account-adapter.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { closeUsageDb, setUsageDbPathForTests } from "../usage-db/database.js";
import { readRouterAccounts } from "./accounts.js";

const ROUTER_PROFILE = "cliproxy:default";
const NOW = Date.parse("2026-12-06T12:00:00Z");

describe("adapter sync hand-made-profile refusal -> router-panel accounts heldByDirectSignIn", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-held-direct-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setUsageDbPathForTests(path.join(stateDir, "usage.db"));
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: true,
        discovery: true,
      },
      "seed",
    );
    clearAdapterSnapshotsForTests();
    clearAdapterSyncRefusalsForTests();
  });

  afterEach(() => {
    clearAdapterSnapshotsForTests();
    clearAdapterSyncRefusalsForTests();
    closeUsageDb();
    setUsageDbPathForTests(null);
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store), "utf-8");
  }

  function makeAdapter(snapshots: readonly VirtualAccountSnapshot[]): VirtualAccountAdapter {
    return {
      id: "cliproxy",
      listAccounts: async () => [...snapshots],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: ROUTER_PROFILE },
      }),
      connectionHealth: () => ({ healthy: true }),
    };
  }

  it("marks a router account heldByDirectSignIn when adapter sync records a hand-made-profile refusal and clears it once synced", async () => {
    writeAuthStore({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { source: "vault", provider: "vault", id: "router-key-1" },
        },
        // Direct OAuth sign-in occupying the router account's id (no `via` block).
        "anthropic:via:cliproxy:a5": {
          type: "oauth",
          provider: "anthropic",
          access: "inert-access-token", // secret-scan-ok: inert fixture
          refresh: "inert-refresh-token", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
      },
    });

    const snapshots: VirtualAccountSnapshot[] = [
      {
        provider: "anthropic",
        accountKind: "subscription",
        ref: "auth-a5-held",
        prefix: "a5",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat"],
        display: { email: "direct@example.test", status: "active" }, // pii-ok: fake
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
      {
        provider: "anthropic",
        accountKind: "subscription",
        ref: "auth-a1-synced",
        prefix: "a1",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat"],
        display: { email: "router@example.test", status: "active" }, // pii-ok: fake
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
    ];

    const adapter = makeAdapter(snapshots);
    const conn = {
      connectionProfileId: ROUTER_PROFILE,
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      operatorScoped: true,
    };

    const first = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir: authDir,
      adapter,
      conn,
      now: () => NOW,
    });

    expect(first?.refused).toEqual([
      { profileId: "anthropic:via:cliproxy:a5", ref: "auth-a5-held", reason: "hand-made-profile" },
    ]);
    expect(getAdapterSyncRefusals("cliproxy")).toEqual([
      { profileId: "anthropic:via:cliproxy:a5", ref: "auth-a5-held", reason: "hand-made-profile" },
    ]);

    const view = readRouterAccounts("cliproxy", {
      readUsage: () => new Map(),
      now: () => NOW,
    });
    const accounts = view?.upstreams.flatMap((u) => u.accounts) ?? [];
    const held = accounts.find((a) => a.ref === "auth-a5-held");
    const synced = accounts.find((a) => a.ref === "auth-a1-synced");

    expect(held?.heldByDirectSignIn).toBe(true);
    expect(held?.profileId).toBeUndefined();
    expect(held?.nameState).toBeUndefined();

    expect(synced?.heldByDirectSignIn).toBeUndefined();
    expect(synced?.profileId).toBe("anthropic:via:cliproxy:a1");

    // Once the direct sign-in is removed and sync runs again, the refusal clears.
    writeAuthStore({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { source: "vault", provider: "vault", id: "router-key-1" },
        },
      },
    });
    const second = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir: authDir,
      adapter,
      conn,
      now: () => NOW + 1_000,
    });
    expect(second?.refused).toEqual([]);
    expect(getAdapterSyncRefusals("cliproxy")).toBeUndefined();

    const afterClear = readRouterAccounts("cliproxy", {
      readUsage: () => new Map(),
      now: () => NOW + 1_000,
    });
    const clearedAccount = afterClear?.upstreams.flatMap((u) => u.accounts).find((a) => a.ref === "auth-a5-held");
    expect(clearedAccount?.heldByDirectSignIn).toBeUndefined();
    expect(clearedAccount?.profileId).toBe("anthropic:via:cliproxy:a5");
  });

  it("clears recorded refusals when the adapter connection disconnects", async () => {
    writeAuthStore({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { source: "vault", provider: "vault", id: "router-key-1" },
        },
        "anthropic:via:cliproxy:a5": {
          type: "oauth",
          provider: "anthropic",
          access: "inert-access-token", // secret-scan-ok: inert fixture
          refresh: "inert-refresh-token", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
      },
    });
    const adapter = makeAdapter([
      {
        provider: "anthropic",
        accountKind: "subscription",
        ref: "auth-a5-held",
        prefix: "a5",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat"],
        display: { email: "direct@example.test", status: "active" }, // pii-ok: fake
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
    ]);
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir: authDir,
      adapter,
      conn: {
        connectionProfileId: ROUTER_PROFILE,
        providerId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        operatorScoped: true,
      },
      now: () => NOW,
    });
    expect(getAdapterSyncRefusals("cliproxy")?.length).toBe(1);

    await notifyAdapterOnDisconnect({
      provider: "cliproxy",
      connectionProfileId: ROUTER_PROFILE,
      adapter,
    });
    expect(getAdapterSyncRefusals("cliproxy")).toBeUndefined();
  });
});
