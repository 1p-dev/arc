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
    // The router's own disabled field, which "Pause in the router too" sets (Use in Arc 03 row 15).
    expect(viaClaude?.routerPaused).toBeUndefined();
    expect(viaClaude?.notServing).toBeUndefined();

    const viaCodex = byId.get("openai-codex:via:cliproxy:a6");
    expect(viaCodex?.via?.label).toBe("CLIProxyAPI");
    expect(viaCodex?.account?.planLabel).toBe("ChatGPT Plus");
    expect(viaCodex?.disabledInRouter).toBe(true);
    expect(viaCodex?.routerPaused).toBe(true);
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

  it("ignores stale or untagged persisted account plans, enforces viaRef/freshness on usage plans, and never leaks tiers onto API accounts", () => {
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
        "anthropic:via:cliproxy:a2": {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "legacy-slot@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a2",
            ref: "ref-a2",
            label: "CLIProxyAPI",
          },
        },
        "openai:via:cliproxy:a7": {
          type: "api_key",
          provider: "openai",
          key: ROUTER_KEY,
          accountKind: "api",
          servedModels: ["gpt-5"],
          servedKinds: ["chat"],
          display: { email: "api@example.test", plan: "plus", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a7",
            ref: "ref-api-7",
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
          display: { email: "downgraded@example.test", plan: "free", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a6",
            ref: "ref-codex-6",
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
        // P1-2: missing details.viaRef must fail closed and never be trusted for a virtual profile.
        "anthropic:via:cliproxy:a2": {
          provider: "anthropic",
          profileSource: "oauth",
          planLabel: "Claude Max 20x",
          fetchedAt: 1000,
        },
        // P1-3: fresh display.plan ("free") must beat stale persisted planLabel ("ChatGPT Plus").
        "openai-codex:via:cliproxy:a6": {
          provider: "openai-codex",
          profileSource: "oauth",
          plan: "ChatGPT Plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 1000,
          details: { viaRef: "ref-codex-6" },
        },
        // API virtual account must never inherit a subscription planLabel.
        "openai:via:cliproxy:a7": {
          provider: "openai",
          profileSource: "api_key",
          plan: "ChatGPT Plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 1000,
          details: { viaRef: "ref-api-7" },
        },
      },
    });

    const status = checkOnboardStatus(stateDir);
    const a1 = status.providers.find((row) => row.id === "anthropic:via:cliproxy:a1");
    expect(a1?.account?.email).toBe("new-owner@example.test"); // pii-ok: fake
    expect(a1?.account?.planLabel).toBeUndefined();

    const a2 = status.providers.find((row) => row.id === "anthropic:via:cliproxy:a2");
    expect(a2?.account?.planLabel).toBeUndefined();

    const a6 = status.providers.find((row) => row.id === "openai-codex:via:cliproxy:a6");
    expect(a6?.account?.planLabel).toBe("ChatGPT Free");

    const a7 = status.providers.find((row) => row.id === "openai:via:cliproxy:a7");
    expect(a7?.account?.profileSource).toBe("api_key");
    expect(a7?.account?.planLabel).toBeUndefined();

    // P1-1: stale, errored, untagged, or mismatched-viaRef snapshots and API virtual rows must be ignored.
    const rejected = withVirtualUsagePlans(status, [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "ref-old-owner",
        plan: "Claude Max 20x",
        windows: [],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a2",
        viaRef: "ref-a2",
        plan: "Claude Max 20x",
        stale: true,
        windows: [],
      },
      {
        provider: "openai",
        displayName: "OpenAI",
        profileId: "openai:via:cliproxy:a7",
        viaRef: "ref-api-7",
        plan: "ChatGPT Pro",
        windows: [],
      },
    ]);
    expect(
      rejected.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.account?.planLabel,
    ).toBeUndefined();
    expect(
      rejected.providers.find((row) => row.id === "anthropic:via:cliproxy:a2")?.account?.planLabel,
    ).toBeUndefined();
    expect(rejected.providers.find((row) => row.id === "openai:via:cliproxy:a7")?.account?.planLabel).toBeUndefined();

    // Fresh non-error snapshot with matching viaRef enriches the subscription virtual row.
    const enriched = withVirtualUsagePlans(status, [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "ref-new-owner",
        plan: "Claude Max 5x",
        windows: [],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a2",
        viaRef: "ref-a2",
        plan: "Claude Max 20x",
        error: "Rate limited",
        windows: [],
      },
    ]);
    expect(enriched.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.account?.planLabel).toBe(
      "Claude Max 5x",
    );
    expect(
      enriched.providers.find((row) => row.id === "anthropic:via:cliproxy:a2")?.account?.planLabel,
    ).toBeUndefined();
  });

  it("persists observed virtual plan tiers, fails closed when prior entry lacks viaRef, and clears stale persisted tiers on downgrade/API", async () => {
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
        "openai-codex:via:cliproxy:a6": {
          type: "api_key",
          provider: "openai-codex",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["gpt-5.4"],
          servedKinds: ["chat"],
          display: { email: "codex@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a6",
            ref: "ref-codex-6",
            label: "CLIProxyAPI",
          },
        },
        "openai:via:cliproxy:a7": {
          type: "api_key",
          provider: "openai",
          key: ROUTER_KEY,
          accountKind: "api",
          servedModels: ["gpt-5"],
          servedKinds: ["chat"],
          display: { email: "api@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a7",
            ref: "ref-api-7",
            label: "CLIProxyAPI",
          },
        },
      },
      accounts: {
        // Untagged legacy entry: sync must NOT spread orgName/email/details from it (P1-2).
        "anthropic:via:cliproxy:a1": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "stale-owner@example.test", // pii-ok: fake
          orgName: "Stale Org",
          plan: "Claude Pro",
          planLabel: "Claude Pro",
          fetchedAt: 1000,
          details: { legacyKey: "must-not-carry-over" },
        },
        "openai-codex:via:cliproxy:a6": {
          provider: "openai-codex",
          profileSource: "oauth",
          plan: "ChatGPT Plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 1000,
          details: { viaRef: "ref-codex-6" },
        },
        "openai:via:cliproxy:a7": {
          provider: "openai",
          profileSource: "api_key",
          plan: "ChatGPT Plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 1000,
          details: { viaRef: "ref-api-7" },
        },
      },
    });

    const wrote = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "ref-claude-1",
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

    let store = loadAuthProfileStoreForAgent(authDir, { mode: "canonical-no-external-sync" }) as {
      accounts?: Record<
        string,
        { email?: string; orgName?: string; plan?: string; planLabel?: string; details?: Record<string, unknown> }
      >;
    };
    expect(store.accounts?.["anthropic:via:cliproxy:a1"]?.planLabel).toBe("Claude Max 20x");
    expect(store.accounts?.["anthropic:via:cliproxy:a1"]?.email).toBe("d1@example.test"); // pii-ok: fake
    expect(store.accounts?.["anthropic:via:cliproxy:a1"]?.orgName).toBeUndefined();
    expect(store.accounts?.["anthropic:via:cliproxy:a1"]?.details).toEqual({ viaRef: "ref-claude-1" });

    // Transient Claude usage read without plan (best-effort profile fetch missed) keeps persisted tier.
    const transient = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "ref-claude-1",
        windows: [{ label: "5h", usedPercent: 10 }],
      },
      expectedIdentity: {
        provider: "anthropic",
        isVirtual: true,
        viaRef: "ref-claude-1",
      },
      now: 6000,
    });
    expect(transient).toBe(false);

    // Fresh Codex usage read without plan clears stale persisted ChatGPT Plus tier (P1-3).
    const clearedCodex = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "openai-codex",
        displayName: "Codex",
        profileId: "openai-codex:via:cliproxy:a6",
        viaRef: "ref-codex-6",
        windows: [{ label: "5h", usedPercent: 5 }],
      },
      expectedIdentity: {
        provider: "openai-codex",
        isVirtual: true,
        viaRef: "ref-codex-6",
      },
      now: 6000,
    });
    expect(clearedCodex).toBe(true);

    // API virtual account clears stale persisted plan tier even if a snapshot carries one (P1-3).
    const clearedApi = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "openai",
        displayName: "OpenAI",
        profileId: "openai:via:cliproxy:a7",
        viaRef: "ref-api-7",
        plan: "ChatGPT Pro",
        windows: [],
      },
      expectedIdentity: {
        provider: "openai",
        isVirtual: true,
        viaRef: "ref-api-7",
      },
      now: 6000,
    });
    expect(clearedApi).toBe(true);

    store = loadAuthProfileStoreForAgent(authDir, { mode: "canonical-no-external-sync" }) as typeof store;
    expect(store.accounts?.["anthropic:via:cliproxy:a1"]?.planLabel).toBe("Claude Max 20x");
    expect(store.accounts?.["openai-codex:via:cliproxy:a6"]?.planLabel).toBeUndefined();
    expect(store.accounts?.["openai:via:cliproxy:a7"]?.planLabel).toBeUndefined();

    const status = checkOnboardStatus(stateDir);
    expect(status.providers.find((row) => row.id === "anthropic:via:cliproxy:a1")?.account?.planLabel).toBe(
      "Claude Max 20x",
    );
    expect(
      status.providers.find((row) => row.id === "openai-codex:via:cliproxy:a6")?.account?.planLabel,
    ).toBeUndefined();
    expect(status.providers.find((row) => row.id === "openai:via:cliproxy:a7")?.account?.planLabel).toBeUndefined();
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

  it("refreshes stored fetchedAt on virtual plan reconfirmation and lets withVirtualUsagePlans supersede a stale persisted planLabel", async () => {
    const tOld = Date.parse("2026-12-10T18:52:00Z");
    const tFresh = Date.parse("2026-12-11T10:30:00Z");
    writeAuthStore({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
        "anthropic:via:cliproxy:a8": {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "d3@example.test", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a8",
            ref: "ref-claude-8",
            label: "CLIProxyAPI",
          },
        },
      },
      accounts: {
        "anthropic:via:cliproxy:a8": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "d3@example.test", // pii-ok: fake
          plan: "Claude Max 5x",
          planLabel: "Claude Max 5x",
          fetchedAt: tOld,
          details: { viaRef: "ref-claude-8" },
        },
      },
    });

    // 1. withVirtualUsagePlans replaces the stale persisted planLabel when an in-memory fresh snapshot has a newer plan.
    const statusBeforeWrite = checkOnboardStatus(stateDir);
    const overlaid = withVirtualUsagePlans(statusBeforeWrite, [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-claude-8",
        plan: "Claude Max 20x",
        planObservedAt: tFresh,
        lastSuccessAt: tFresh,
        windows: [{ label: "5h", usedPercent: 0 }],
      },
    ]);
    const row = overlaid.providers.find((entry) => entry.id === "anthropic:via:cliproxy:a8");
    expect(row?.account?.planLabel).toBe("Claude Max 20x");
    expect(row?.account?.fetchedAt).toBe(tFresh);

    // 1b. A snapshot carrying a planHint fallback WITHOUT planObservedAt must NOT supersede a persisted
    // planLabel or advance fetchedAt (even when lastSuccessAt is newer).
    const overlaidHintOnly = withVirtualUsagePlans(statusBeforeWrite, [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-claude-8",
        plan: "Claude Max 20x",
        lastSuccessAt: tFresh,
        windows: [{ label: "5h", usedPercent: 0 }],
      },
    ]);
    const hintRow = overlaidHintOnly.providers.find((entry) => entry.id === "anthropic:via:cliproxy:a8");
    expect(hintRow?.account?.planLabel).toBe("Claude Max 5x");
    expect(hintRow?.account?.fetchedAt).toBe(tOld);

    // 1c. syncVirtualAccountPlanFromUsageSnapshot must NOT advance fetchedAt on an unchanged plan
    // when snapshot.planObservedAt is omitted (e.g. stale planHint fallback).
    const hintReconfirmed = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-claude-8",
        plan: "Claude Max 5x",
        windows: [{ label: "5h", usedPercent: 10 }],
      },
      expectedIdentity: { provider: "anthropic", isVirtual: true, viaRef: "ref-claude-8" },
      now: tFresh,
    });
    expect(hintReconfirmed).toBe(false);
    const storeUnchanged = loadAuthProfileStoreForAgent(authDir, { mode: "canonical-no-external-sync" }) as {
      accounts?: Record<string, { planLabel?: string; fetchedAt?: number }>;
    };
    expect(storeUnchanged.accounts?.["anthropic:via:cliproxy:a8"]?.fetchedAt).toBe(tOld);

    // 2. Reconfirming an unchanged plan WITH an authoritative planObservedAt after 6h advances fetchedAt.
    const reconfirmed = await syncVirtualAccountPlanFromUsageSnapshot({
      agentDir: authDir,
      snapshot: {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-claude-8",
        plan: "Claude Max 5x",
        planObservedAt: tFresh,
        windows: [{ label: "5h", usedPercent: 10 }],
      },
      expectedIdentity: { provider: "anthropic", isVirtual: true, viaRef: "ref-claude-8" },
      now: tFresh,
    });
    expect(reconfirmed).toBe(true);
    const storeAfter = loadAuthProfileStoreForAgent(authDir, { mode: "canonical-no-external-sync" }) as {
      accounts?: Record<string, { planLabel?: string; fetchedAt?: number }>;
    };
    expect(storeAfter.accounts?.["anthropic:via:cliproxy:a8"]?.fetchedAt).toBe(tFresh);
  });
});
