import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardStatus } from "../agents/auth-profiles/onboard-status.js";
import type { PlayerOneConfig } from "../config/config.js";
import { withUsageMetadata } from "../gateway/server-methods/onboard.js";
import { loadPluginManifest } from "../plugins/manifest.js";
import type { ProviderAuth } from "./provider-usage.auth.js";
import { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } from "./provider-usage.load.js";
import { ProviderUsageOrchestrator } from "./provider-usage.orchestrator.js";

const resolveProviderUsageSnapshotWithPlugin = vi.hoisted(() =>
  vi.fn(async (_params?: unknown): Promise<unknown> => null),
);
const resolveRouterManagementUsageSnapshotWithPlugin = vi.hoisted(() =>
  vi.fn(async (_params?: unknown): Promise<unknown> => null),
);

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageSnapshotWithPlugin,
  resolveRouterManagementUsageSnapshotWithPlugin,
}));

const NOW = Date.UTC(2026, 10, 30, 22, 0, 0);
const cfg = {} as PlayerOneConfig;

const p1Auth = (over: Partial<ProviderAuth> = {}): ProviderAuth => ({
  provider: "player-one-provider",
  token: "sk-test-key", // secret-scan-ok: inert unit fixture
  profileId: "player-one-provider:default",
  credentialType: "api_key",
  ...over,
});

/**
 * Review P2-1 of #691: core synthetic snapshots (outer Timeout, thrown read, Unsupported provider,
 * orchestrator placeholder and thrown-error commit) must carry manifest-declared `usageKind`, and
 * `onboard.status` must project `usageKind` + `usageLabel` so the UI keeps a placeholder tile before
 * `usage.status` first answers.
 */
describe("core usageKind stamping from manifest metadata (B-5d P2-1)", () => {
  beforeEach(() => {
    resetProviderUsageSummaryCacheForTests();
    resolveProviderUsageSnapshotWithPlugin.mockReset();
    resolveRouterManagementUsageSnapshotWithPlugin.mockReset();
  });

  it("stamps usageKind on the Unsupported provider fallback when no plugin answers", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockResolvedValueOnce(null);
    const summary = await loadProviderUsageSummary({ now: NOW, auth: [p1Auth()], config: cfg });
    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "player-one-provider",
      profileId: "player-one-provider:default",
      usageKind: "cpa-key-billing",
      error: "Unsupported provider",
    });
  });

  it("stamps usageKind on thrown-read catch snapshots in load.ts", async () => {
    resolveProviderUsageSnapshotWithPlugin.mockRejectedValueOnce(new Error("socket hang up"));
    const summary = await loadProviderUsageSummary({ now: NOW, auth: [p1Auth()], config: cfg });
    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      provider: "player-one-provider",
      profileId: "player-one-provider:default",
      usageKind: "cpa-key-billing",
      error: "socket hang up",
    });
  });

  it("stamps usageKind on the outer Timeout snapshot in load.ts", async () => {
    vi.useFakeTimers();
    try {
      resolveProviderUsageSnapshotWithPlugin.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = loadProviderUsageSummary({
        now: NOW,
        timeoutMs: 50,
        auth: [p1Auth()],
        config: cfg,
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const summary = await pending;
      expect(summary.providers).toHaveLength(1);
      expect(summary.providers[0]).toMatchObject({
        provider: "player-one-provider",
        profileId: "player-one-provider:default",
        usageKind: "cpa-key-billing",
        error: "Timeout",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps usageKind on orchestrator placeholder and thrown-error snapshots", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = orchestrator.load({
      auths: [p1Auth({ usageKind: "cpa-key-billing" })],
      now: NOW,
      read: async () => {
        await gate;
        throw new Error("boom");
      },
    });
    // While the first read is still in flight, peek returns placeholderSnapshot with usageKind.
    const during = orchestrator.peekSnapshots(NOW);
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({
      provider: "player-one-provider",
      profileId: "player-one-provider:default",
      usageKind: "cpa-key-billing",
      refreshing: true,
    });

    release();
    const after = await inFlight;
    expect(after.providers).toHaveLength(1);
    expect(after.providers[0]).toMatchObject({
      provider: "player-one-provider",
      profileId: "player-one-provider:default",
      usageKind: "cpa-key-billing",
      error: "boom",
    });
  });

  it("projects manifest usageKind and usageLabel onto onboard.status rows when declared", () => {
    const status: OnboardStatus = {
      hasCredentials: true,
      sources: ["profile:player-one-provider:default", "profile:kimi:default", "profile:cliproxy:default"],
      providers: [
        {
          id: "player-one-provider:default",
          provider: "player-one-provider",
          source: "profile",
          type: "api_key",
          preview: "Vault key",
          providerSwitchedOff: false,
        },
        {
          id: "env:PLAYER_ONE_API_KEY",
          provider: "player-one-provider",
          source: "env",
          preview: "env...",
          providerSwitchedOff: false,
        },
        {
          id: "kimi:default",
          provider: "kimi",
          source: "profile",
          type: "api_key",
          preview: "Vault key",
          providerSwitchedOff: false,
        },
        {
          id: "cliproxy:default",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          preview: "Vault key",
          providerSwitchedOff: false,
        },
      ],
    };

    const enriched = withUsageMetadata(status);
    expect(enriched.providers[0]).toMatchObject({
      id: "player-one-provider:default",
      usageKind: "cpa-key-billing",
      usageLabel: "Player One",
    });
    expect(enriched.providers[1]).toMatchObject({
      id: "env:PLAYER_ONE_API_KEY",
      usageKind: "cpa-key-billing",
      usageLabel: "Player One",
    });
    expect(enriched.providers[2].usageKind).toBeUndefined();
    // Unlinked cliproxy row carries no usageKind or routerUpstreams.
    expect(enriched.providers[3].usageKind).toBeUndefined();
    expect(enriched.providers[3].routerUpstreams).toBeUndefined();
  });

  it("stamps usageKind router-accounts on cliproxy core timeouts and linked onboard.status rows with B-3 upstreams", async () => {
    vi.useFakeTimers();
    try {
      resolveRouterManagementUsageSnapshotWithPlugin.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = loadProviderUsageSummary({
        now: NOW,
        timeoutMs: 50,
        auth: [
          {
            provider: "cliproxy",
            token: "mgmt-test-key", // secret-scan-ok: inert unit fixture
            credentialType: "api_key",
            routerManagement: { pluginId: "cliproxy", routerRoot: "https://providers.1p.dev" },
          },
        ],
        config: cfg,
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const summary = await pending;
      expect(summary.providers).toHaveLength(1);
      expect(summary.providers[0]).toMatchObject({
        provider: "cliproxy",
        usageKind: "router-accounts",
        error: "Timeout",
      });
    } finally {
      vi.useRealTimers();
    }

    const linkedStatus: OnboardStatus = {
      hasCredentials: true,
      sources: ["profile:cliproxy:default"],
      providers: [
        {
          id: "cliproxy:default",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          preview: "Vault key",
          providerSwitchedOff: false,
          routerKeyLinked: true,
        },
      ],
    };
    const enriched = withUsageMetadata(linkedStatus, {
      getUpstreams: (provider) =>
        provider === "cliproxy"
          ? [
              {
                id: "claude-code",
                company: "anthropic",
                kind: "subscription",
                label: "Claude Code",
                accounts: [{ ref: "c1", label: "secret@example.com", status: "active" }],
                models: ["claude-opus-5-5"],
                source: "management",
              },
              {
                id: "codex",
                company: "openai",
                kind: "subscription",
                label: "Codex",
                plan: "plus",
                accounts: [],
                models: ["gpt-5-codex"],
                source: "management",
              },
            ]
          : undefined,
    });
    expect(enriched.providers[0]).toMatchObject({
      id: "cliproxy:default",
      usageKind: "router-accounts",
      usageLabel: "CLIProxyAPI",
      routerUpstreams: [
        { id: "claude-code", company: "anthropic", kind: "subscription", label: "Claude Code" },
        { id: "codex", company: "openai", kind: "subscription", label: "Codex", plan: "plus" },
      ],
    });
    // Never leaks account emails onto onboard.status.
    expect(JSON.stringify(enriched.providers[0])).not.toContain("secret@example.com");
  });

  it("preserves providerUsage.usageKind when loading a plugin manifest from disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-usage-kind-"));
    try {
      fs.writeFileSync(
        path.join(dir, "1p.plugin.json"),
        JSON.stringify({
          id: "disk-usage-kind",
          configSchema: { type: "object", additionalProperties: false, properties: {} },
          providerUsage: {
            "disk-billing": { authMode: "api-key", cooldownMeter: false, usageKind: "cpa-key-billing" },
            "disk-router": { authMode: "router-management", cooldownMeter: false, usageKind: "router-accounts" },
            "disk-invalid": { authMode: "api-key", usageKind: "unknown-kind" },
          },
        }),
      );
      const loaded = loadPluginManifest(dir);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        return;
      }
      expect(loaded.manifest.providerUsage).toEqual({
        "disk-billing": { authMode: "api-key", cooldownMeter: false, usageKind: "cpa-key-billing" },
        "disk-router": { authMode: "router-management", cooldownMeter: false, usageKind: "router-accounts" },
        "disk-invalid": { authMode: "api-key" },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
