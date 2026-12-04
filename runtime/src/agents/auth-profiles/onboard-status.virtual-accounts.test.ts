import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { withVirtualUsagePlans } from "../../gateway/server-methods/onboard.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { syncVirtualAccountPlanFromUsageSnapshot } from "./paid-extra.js";
import { loadAuthProfileStoreForAgent } from "./store.js";
import { formatVirtualAccountPlanLabel } from "./virtual-account-fields.js";

const ROUTER_PROFILE = "cliproxy:default";
const ROUTER_KEY = "inert-router-client-key"; // secret-scan-ok: inert fixture

describe("onboard.status: virtual account via binding, status flags, and plan tiers", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-virtual-accounts-"));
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
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store), "utf-8");
  }

  it("emits via binding, formatted planLabel, virtual status flags, paidExtra, and routerDown health", () => {
    const fakeAdapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: ROUTER_PROFILE },
      }),
      connectionHealth: (connId) =>
        connId === ROUTER_PROFILE
          ? { healthy: false, reason: "connection_unreachable", until: Date.now() + 20_000 }
          : { healthy: true },
    };
    registerVirtualAccountAdapter(fakeAdapter);

    writeAuthStore({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "inert-access-token", // secret-scan-ok: inert fixture
          refresh: "inert-refresh-token", // secret-scan-ok: inert fixture
          expires: Date.now() + 3600_000,
        },
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          metadata: { displayName: "D1", paidExtra: "on" },
          display: { email: "d1@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a1",
            ref: "ref-claude-1",
            label: "CLIProxyAPI",
          },
        },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key",
          provider: "openai-codex",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["gpt-5.4"],
          servedKinds: ["chat"],
          display: { email: "codex@example.test", plan: "plus", status: "disabled_upstream" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a6",
            ref: "ref-codex-6",
            label: "CLIProxyAPI",
          },
        },
        "google-antigravity:via:cliproxy:a2": {
          type: "api_key",
          provider: "google-antigravity",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: [],
          servedKinds: ["chat"],
          display: { email: "ag@example.test", status: "not_serving" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a2",
            ref: "ref-ag-2",
            label: "CLIProxyAPI",
          },
        },
      },
      accounts: {
        "anthropic:default": {
          provider: "anthropic",
          profileSource: "oauth",
          plan: "max",
          planLabel: "Claude Max 20x",
          fetchedAt: 1000,
        },
        "anthropic:via:cliproxy:a1": {
          provider: "anthropic",
          profileSource: "oauth",
          plan: "Claude Max 20x",
          planLabel: "Claude Max 20x",
          fetchedAt: 2000,
          details: { viaRef: "ref-claude-1" },
        },
      },
    });

    const status = checkOnboardStatus(stateDir);
    const byId = new Map(status.providers.map((row) => [row.id, row]));

    const directClaude = byId.get("anthropic:default");
    expect(directClaude?.via).toBeUndefined();
    expect(directClaude?.account?.planLabel).toBe("Claude Max 20x");

    const viaClaude = byId.get("anthropic:via:cliproxy:a1");
    expect(viaClaude?.via).toEqual({
      adapter: "cliproxy",
      connectionProfileId: ROUTER_PROFILE,
      prefix: "a1",
      ref: "ref-claude-1",
      label: "CLIProxyAPI",
    });
    expect(viaClaude?.account?.planLabel).toBe("Claude Max 20x");
    expect(viaClaude?.account?.email).toBe("d1@example.test"); // pii-ok: fake
    expect(viaClaude?.paidExtra).toBe(true);
    expect(viaClaude?.routerDown).toBe(true);
    expect(viaClaude?.disabledInRouter).toBeUndefined();
    expect(viaClaude?.notServing).toBeUndefined();

    const viaCodex = byId.get("openai-codex:via:cliproxy:a6");
    expect(viaCodex?.via?.label).toBe("CLIProxyAPI");
    expect(viaCodex?.account?.planLabel).toBe("ChatGPT Plus");
    expect(viaCodex?.disabledInRouter).toBe(true);
    expect(viaCodex?.notServing).toBeUndefined();
    expect(viaCodex?.routerDown).toBe(true);

    const viaAg = byId.get("google-antigravity:via:cliproxy:a2");
    expect(viaAg?.via?.label).toBe("CLIProxyAPI");
    expect(viaAg?.accountKind).toBe("subscription");
    expect(viaAg?.notServing).toBe(true);
    expect(viaAg?.account?.planLabel).toBeUndefined();

    const routerRow = byId.get(ROUTER_PROFILE);
    expect(routerRow?.via).toBeUndefined();
    expect(routerRow?.routerType).toBe("cliproxy");
    expect(routerRow?.routerDown).toBe(true);
  });

  it("ignores stale persisted account plan when viaRef mismatches and never fabricates unobserved tiers", () => {
    writeAuthStore({
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "new-owner@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a1",
            ref: "ref-new-owner",
            label: "CLIProxyAPI",
          },
        },
      },
      accounts: {
        "anthropic:via:cliproxy:a1": {
          provider: "anthropic",
          profileSource: "oauth",
          planLabel: "Claude Max 20x",
          fetchedAt: 1000,
          details: { viaRef: "ref-old-owner" },
        },
      },
    });

    const status = checkOnboardStatus(stateDir);
    const a1 = status.providers.find((row) => row.id === "anthropic:via:cliproxy:a1");
    expect(a1?.account?.email).toBe("new-owner@example.test"); // pii-ok: fake
    expect(a1?.account?.planLabel).toBeUndefined();

    const enriched = withVirtualUsagePlans(status, [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        plan: "Claude Max 5x",
        windows: [],
      },
    ]);
    expect(enriched.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.account?.planLabel).toBe(
      "Claude Max 5x",
    );
  });

  it("persists observed virtual account plan tier via syncVirtualAccountPlanFromUsageSnapshot", async () => {
    writeAuthStore({
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "d1@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a1",
            ref: "ref-claude-1",
            label: "CLIProxyAPI",
          },
        },
      },
    });

    const wrote = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        plan: "Claude Max 20x",
        windows: [],
      },
      expectedIdentity: {
        provider: "anthropic",
        isVirtual: true,
        viaRef: "ref-claude-1",
      },
      now: 5000,
    });
    expect(wrote).toBe(true);

    const store = loadAuthProfileStoreForAgent(authDir, { mode: "canonical-no-external-sync" });
    expect(
      (store as { accounts?: Record<string, { planLabel?: string }> }).accounts?.["anthropic:via:cliproxy:a1"]
        ?.planLabel,
    ).toBe("Claude Max 20x");

    const status = checkOnboardStatus(stateDir);
    expect(status.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.account?.planLabel).toBe(
      "Claude Max 20x",
    );
  });

  it("formats raw virtual plan codes consistently without fabricating generic labels", () => {
    expect(formatVirtualAccountPlanLabel("openai-codex", "plus")).toBe("ChatGPT Plus");
    expect(formatVirtualAccountPlanLabel("openai-codex", "plus ($12.50)")).toBe("ChatGPT Plus ($12.50)");
    expect(formatVirtualAccountPlanLabel("openai-codex", "ChatGPT Pro")).toBe("ChatGPT Pro");
    expect(formatVirtualAccountPlanLabel("anthropic", "Claude Max 20x")).toBe("Claude Max 20x");
    expect(formatVirtualAccountPlanLabel("anthropic", "max")).toBe("Claude Max");
    expect(formatVirtualAccountPlanLabel("google-antigravity", "pro")).toBe("Pro");
    expect(formatVirtualAccountPlanLabel("google-antigravity", "Google AI Pro")).toBe("Google AI Pro");
    expect(formatVirtualAccountPlanLabel("anthropic", "Claude")).toBeUndefined();
    expect(formatVirtualAccountPlanLabel("openai-codex", "ChatGPT")).toBeUndefined();
  });
});
