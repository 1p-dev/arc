// T-1208: Player One plan baseUrl allowlist in `player-one-plans.ts`.
// Approved proxy hosts (providers.1p.dev plus valid PLAYER_ONE_EXTRA_PROXY_HOSTS) are stored on the plan provider's row;
// unapproved baseUrls fail closed without writing Vault items, auth profiles, models, or closing okRevision.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOnePlan, PlayerOnePlanCheck, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { AuthProfileStore } from "../auth-profiles.js";
import { readPlayerOnePlanMarker, runPlayerOnePlanCheck, type PlayerOnePlanDeps } from "./player-one-plans.js";
import type { ProviderRecord } from "./store.js";

function planWithBaseUrl(
  id: string,
  opts: { tier?: PlayerOnePlan["tier"]; baseUrl?: string; modelRef?: string; key?: string } = {},
): PlayerOnePlan {
  return {
    id,
    name: id,
    status: "active",
    key: opts.key ?? `p1-${id}-key-0001`, // secret-scan-ok: fake plan key
    model: { ref: opts.modelRef ?? "anthropic/claude-haiku-5-5" },
    ...(opts.tier ? { tier: opts.tier } : {}),
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
  };
}

describe("player-one-plans proxy host allowlist", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let authStore: AuthProfileStore;
  let rows: Map<string, ProviderRecord>;
  let answer: () => Promise<PlayerOnePlanCheck>;
  let deps: Partial<PlayerOnePlanDeps>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-plan-hosts-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    authStore = { version: 1, profiles: {} } as AuthProfileStore;
    rows = new Map();
    answer = async () => ({ status: "ok", plans: [] });
    const source: PlayerOnePlanSource = { id: "fake-cloud", check: vi.fn(async () => await answer()) };
    deps = {
      getSource: () => source,
      getVaultService: async () => service,
      loadAuthProfileStore: () => authStore,
      upsertAuthProfileWithLock: vi.fn(async ({ profileId, credential }) => {
        authStore.profiles[profileId] = credential;
        return authStore;
      }),
      removeAuthProfilesWithLock: vi.fn(async (profileIds: readonly string[]) => {
        for (const profileId of profileIds) {
          delete authStore.profiles[profileId];
        }
        return true;
      }),
      getProvider: (id: string) => rows.get(id),
      upsertProvider: (record, updatedBy) => {
        rows.set(record.id, { ...record, updatedBy, position: rows.get(record.id)?.position ?? rows.size });
      },
      emitCatalogChanged: vi.fn(),
      applyPlanModel: vi.fn(() => true),
      now: () => 1_765_000_000_000,
      switchedOffProviders: () => new Set(),
      moveLegacyTrialAccounts: async () => {},
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes normalized PLAYER_ONE_EXTRA_PROXY_HOSTS baseUrl onto player-one-trial and updates platform-written rows", async () => {
    vi.stubEnv("PLAYER_ONE_EXTRA_PROXY_HOSTS", "proxy.example.com");
    rows.set("player-one-trial", {
      id: "player-one-trial",
      type: "player-one-trial",
      baseUrl: "https://providers.1p.dev",
      api: "openai-completions",
      enabled: true,
      discovery: false,
      position: 0,
      updatedBy: "plan-check",
    });
    answer = async () => ({
      status: "ok",
      plans: [planWithBaseUrl("trial", { tier: "free-trial", baseUrl: "https://PROXY.EXAMPLE.COM:443/v1/" })],
    });

    const result = await runPlayerOnePlanCheck({ trigger: "claim", revision: 1 }, deps);
    expect(result.status).toBe("ok");
    expect(rows.get("player-one-trial")?.baseUrl).toBe("https://proxy.example.com");
    expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
    expect(readPlayerOnePlanMarker(rows.get("player-one-provider"))?.okRevision).toBe(1);
  });

  it("writes PLAYER_ONE_EXTRA_PROXY_HOSTS onto player-one-provider for a paid plan without clobbering an operator-written row", async () => {
    vi.stubEnv("PLAYER_ONE_EXTRA_PROXY_HOSTS", "proxy.example.com");
    answer = async () => ({
      status: "ok",
      plans: [planWithBaseUrl("pro", { tier: "paid", baseUrl: "https://proxy.example.com" })],
    });

    await runPlayerOnePlanCheck({ trigger: "request", revision: 2 }, deps);
    expect(rows.get("player-one-provider")?.baseUrl).toBe("https://proxy.example.com");
    expect(authStore.profiles["player-one-provider:plan-pro"]).toBeDefined();

    // Operator-written row stays on the operator's host.
    rows.set("player-one-provider", {
      ...rows.get("player-one-provider")!,
      baseUrl: "https://providers.1p.dev",
      updatedBy: "rpc",
    });
    await runPlayerOnePlanCheck({ trigger: "request", revision: 3 }, deps);
    expect(rows.get("player-one-provider")?.baseUrl).toBe("https://providers.1p.dev");
  });

  it("refuses a fresh plan with an unapproved baseUrl without writing Vault items, profiles, rows, models, or okRevision", async () => {
    for (const hostileBaseUrl of [
      "https://proxy.example.com",
      "https://evil.example",
      "https://providers.1p.dev.evil.com",
      "https://providers.1p.dev.",
      "http://providers.1p.dev",
      "https://providers.1p.dev:8443",
      "https://x@providers.1p.dev", // pii-ok: synthetic hostile URL userinfo test fixture
    ]) {
      authStore = { version: 1, profiles: {} } as AuthProfileStore;
      rows = new Map();
      answer = async () => ({
        status: "ok",
        plans: [planWithBaseUrl("trial", { tier: "free-trial", baseUrl: hostileBaseUrl })],
      });

      const result = await runPlayerOnePlanCheck({ trigger: "claim", revision: 5 }, deps);
      expect(result.status, hostileBaseUrl).toBe("ok");
      expect(Object.keys(authStore.profiles), hostileBaseUrl).toEqual([]);
      expect(rows.get("player-one-trial"), hostileBaseUrl).toBeUndefined();
      const marker = readPlayerOnePlanMarker(rows.get("player-one-provider"));
      expect(marker?.models, hostileBaseUrl).toBeUndefined();
      expect(marker?.okRevision, hostileBaseUrl).toBeUndefined();
    }
  });

  it("keeps an already-held plan account, baseUrl, and model intact when a later update carries an unapproved baseUrl", async () => {
    vi.stubEnv("PLAYER_ONE_EXTRA_PROXY_HOSTS", "proxy.example.com");
    answer = async () => ({
      status: "ok",
      plans: [
        planWithBaseUrl("trial", {
          tier: "free-trial",
          baseUrl: "https://proxy.example.com",
          modelRef: "anthropic/claude-haiku-5-5",
          key: "p1-good-key-1", // secret-scan-ok: fake plan key
        }),
      ],
    });
    await runPlayerOnePlanCheck({ trigger: "claim", revision: 10 }, deps);
    expect(rows.get("player-one-trial")?.baseUrl).toBe("https://proxy.example.com");
    expect(readPlayerOnePlanMarker(rows.get("player-one-provider"))?.models?.trial?.ref).toBe(
      "anthropic/claude-haiku-5-5",
    );
    expect(readPlayerOnePlanMarker(rows.get("player-one-provider"))?.okRevision).toBe(10);

    // Later update tries to redirect the plan to an unapproved host and change its model.
    answer = async () => ({
      status: "ok",
      plans: [
        planWithBaseUrl("trial", {
          tier: "free-trial",
          baseUrl: "https://proxy.example.com.evil.com",
          modelRef: "openai/gpt-5-mini",
          key: "p1-hijack-key-2", // secret-scan-ok: fake plan key
        }),
      ],
    });
    await runPlayerOnePlanCheck({ trigger: "nudge", revision: 11 }, deps);

    expect(authStore.profiles["player-one-trial:plan-trial"]).toBeDefined();
    expect(rows.get("player-one-trial")?.baseUrl).toBe("https://proxy.example.com");
    const marker = readPlayerOnePlanMarker(rows.get("player-one-provider"));
    expect(marker?.models?.trial?.ref).toBe("anthropic/claude-haiku-5-5");
    expect(marker?.okRevision).toBe(10);
  });
});
