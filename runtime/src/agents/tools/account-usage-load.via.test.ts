import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const NOW = Date.parse("2026-12-04T09:16:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ROUTER_CLIENT_KEY = "test-router-client-key"; // secret-scan-ok: inert fixture

const mocks = vi.hoisted(() => ({
  peekProviderUsageSummary: vi.fn(),
  loadProviderUsageSummary: vi.fn(async () => ({ updatedAt: NOW, providers: [] })),
}));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  peekProviderUsageSummary: mocks.peekProviderUsageSummary,
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

import { readAccountUsage } from "./account-usage-load.js";

async function writeStore(agentDir: string, store: Record<string, unknown>): Promise<void> {
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`,
    "utf8",
  );
}

/** Real migrated store shape: CLIProxyAPI `via` accounts + Mode 2 machine sign-in. */
function migratedProfiles(): Record<string, unknown> {
  return {
    "cliproxy:default": {
      type: "api_key",
      provider: "cliproxy",
      key: ROUTER_CLIENT_KEY,
    },
    "google-antigravity:via:cliproxy:a8": {
      type: "api_key",
      provider: "google-antigravity",
      key: ROUTER_CLIENT_KEY,
      accountKind: "subscription",
      servedModels: ["gemini-3.1-pro", "claude-opus-4-6-thinking"],
      servedKinds: ["chat", "image-description"],
      display: { plan: "Antigravity", status: "active" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a8",
        ref: "d2-antigravity-ref",
        label: "CLIProxyAPI",
      },
    },
    "google-antigravity:via:cliproxy:a2": {
      type: "api_key",
      provider: "google-antigravity",
      key: ROUTER_CLIENT_KEY,
      accountKind: "subscription",
      servedModels: ["gemini-3.1-pro", "claude-opus-4-6-thinking"],
      servedKinds: ["chat", "image-description"],
      display: { plan: "Antigravity", status: "active" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a2",
        ref: "d1-antigravity-ref",
        label: "CLIProxyAPI",
      },
    },
    "anthropic:via:cliproxy:a1": {
      type: "api_key",
      provider: "anthropic",
      key: ROUTER_CLIENT_KEY,
      accountKind: "subscription",
      servedModels: ["claude-sonnet-4-6"],
      servedKinds: ["chat"],
      display: { plan: "Claude Max", status: "active" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "claude-ref",
        label: "CLIProxyAPI",
      },
    },
    "openai-codex:via:cliproxy:a6": {
      type: "api_key",
      provider: "openai-codex",
      key: ROUTER_CLIENT_KEY,
      accountKind: "subscription",
      servedModels: ["gpt-5.4"],
      servedKinds: ["chat"],
      display: { plan: "ChatGPT Plus", status: "active" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a6",
        ref: "codex-ref",
        label: "CLIProxyAPI",
      },
    },
    "google-antigravity:node-pc": {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      nodeName: "PC",
      harness: "antigravity",
      status: "signed-in",
      statusAt: NOW,
    },
  };
}

describe("readAccountUsage for migrated :via: accounts", () => {
  let root: string;
  let savedSingleStore: string | undefined;
  let savedStateDir: string | undefined;
  let savedAgentDir: string | undefined;

  beforeEach(async () => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    savedAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "account-usage-via-"));
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_STATE_DIR = root;
    delete process.env.PLAYER_ONE_AGENT_DIR;
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    mocks.peekProviderUsageSummary.mockReset();
    mocks.loadProviderUsageSummary.mockClear();
  });

  afterEach(async () => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    if (savedAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = savedAgentDir;
    }
    recheckAuthSingleStoreEnabled();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("reports Antigravity, Claude, and Codex via snapshots while leaving Mode 2 google-antigravity unmetered", async () => {
    const a2ResetAt = NOW + 4 * DAY;
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: migratedProfiles(),
      usageStats: {
        "google-antigravity:via:cliproxy:a2": {
          usageCooldownUntil: a2ResetAt,
          usageCooldownReason: "weekly-limit",
        },
      },
    });

    const snapshots: ProviderUsageSnapshot[] = [
      {
        provider: "google-antigravity",
        displayName: "Antigravity",
        profileId: "google-antigravity:via:cliproxy:a8",
        viaLabel: "CLIProxyAPI",
        plan: "Antigravity",
        status: "active",
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 0, resetAt: NOW + 4 * HOUR, accountWide: false },
          { label: "Gemini Models · Week", usedPercent: 45, resetAt: NOW + 4 * DAY, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 20, resetAt: NOW + 4 * DAY, accountWide: false },
        ],
        lastSuccessAt: NOW - 9 * 60_000,
      },
      {
        provider: "google-antigravity",
        displayName: "Antigravity",
        profileId: "google-antigravity:via:cliproxy:a2",
        viaLabel: "CLIProxyAPI",
        plan: "Antigravity",
        status: "blocked",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 100, resetAt: a2ResetAt, blocked: true, accountWide: false },
          {
            label: "Claude and GPT models · Week",
            usedPercent: 100,
            resetAt: a2ResetAt,
            blocked: true,
            accountWide: false,
          },
        ],
        lastSuccessAt: NOW - 5 * 60_000,
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaLabel: "CLIProxyAPI",
        windows: [{ label: "5h", usedPercent: 19, resetAt: NOW + 3 * HOUR }],
        lastSuccessAt: NOW - 60_000,
      },
      {
        provider: "openai-codex",
        displayName: "ChatGPT",
        profileId: "openai-codex:via:cliproxy:a6",
        viaLabel: "CLIProxyAPI",
        windows: [{ label: "5h", usedPercent: 12, resetAt: NOW + 3 * HOUR }],
        lastSuccessAt: NOW - 60_000,
      },
    ];

    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: ["google-antigravity", "anthropic", "openai-codex"],
      providers: snapshots,
    });

    const lookup = readAccountUsage({ refresh: ["google-antigravity"], now: NOW });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // whoami / providers(list) refreshes warm google-antigravity via accounts instead of dropping them.
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith(
      expect.objectContaining({ providers: ["google-antigravity"] }),
    );

    const a8 = lookup({ id: "google-antigravity:via:cliproxy:a8", provider: "google-antigravity" });
    expect(a8).toMatchObject({
      reported: true,
      plan: "Antigravity",
      cooldown: null,
      windows: expect.arrayContaining([
        expect.objectContaining({ label: "Gemini Models · 5h", usedPercent: 0, accountWide: false, full: false }),
        expect.objectContaining({ label: "Gemini Models · Week", usedPercent: 45, accountWide: false, full: false }),
      ]),
    });

    const a2 = lookup({ id: "google-antigravity:via:cliproxy:a2", provider: "google-antigravity" });
    expect(a2).toMatchObject({
      reported: true,
      cooldown: { until: new Date(a2ResetAt).toISOString(), reason: "weekly-limit" },
    });

    expect(lookup({ id: "anthropic:via:cliproxy:a1", provider: "anthropic" })).toMatchObject({
      reported: true,
      windows: [expect.objectContaining({ label: "5h", usedPercent: 19 })],
    });
    expect(lookup({ id: "openai-codex:via:cliproxy:a6", provider: "openai-codex" })).toMatchObject({
      reported: true,
      windows: [expect.objectContaining({ label: "5h", usedPercent: 12 })],
    });

    // Direct Mode 2 machine sign-ins stay unchanged (no usage meter).
    expect(lookup({ id: "google-antigravity:node-pc", provider: "google-antigravity" })).toEqual({
      reported: false,
      reason: "Arc reads no usage meter for google-antigravity accounts.",
    });
  });

  it("reports 'Not read yet' rather than 'no usage meter' for an unread google-antigravity:via:cliproxy account", async () => {
    await writeStore(path.join(root, "agents", "main", "agent"), {
      profiles: migratedProfiles(),
    });
    mocks.peekProviderUsageSummary.mockReturnValue({
      warmProviders: [],
      providers: [],
    });

    const lookup = readAccountUsage({ refresh: [], now: NOW });
    const a8 = lookup({ id: "google-antigravity:via:cliproxy:a8", provider: "google-antigravity" });
    expect(a8.reported).toBe(false);
    if (!a8.reported) {
      expect(a8.reason).toContain("Not read yet");
      expect(a8.reason).not.toContain("reads no usage meter");
    }

    // Mode 2 machine sign-in still says Arc reads no usage meter.
    expect(lookup({ id: "google-antigravity:node-pc", provider: "google-antigravity" })).toEqual({
      reported: false,
      reason: "Arc reads no usage meter for google-antigravity accounts.",
    });
  });
});
