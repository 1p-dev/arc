import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildTokenChannelStatusSummary,
  type TelegramProbe,
  type ChannelPlugin as TelegramChannelPlugin,
} from "../../extensions/telegram/runtime-api.js";
import {
  listTelegramAccountIds,
  resolveTelegramAccount,
} from "../../extensions/telegram/src/accounts.js";
import { adaptScopedAccountAccessor } from "../plugin-sdk/channel-config-helpers.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import type { HealthSummary } from "./health.js";
import { getHealthSnapshot } from "./health.js";

let testConfig: Record<string, unknown> = {};
let testStore: Record<string, { updatedAt?: number }> = {};

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => testConfig,
  };
});

// Spread the real module: replacing it wholesale drops exports the code unde
// test reaches through (notably `SessionStore`), and because a module mock is
// hoisted per worker the missing export also breaks whichever other test file
// happens to share this worker.
vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    resolveStorePath: () => "/tmp/sessions.json",
    resolveSessionFilePath: vi.fn(() => "/tmp/sessions.json"),
    loadSessionStore: () => testStore,
    saveSessionStore: vi.fn().mockResolvedValue(undefined),
    readSessionUpdatedAt: vi.fn(() => undefined),
    recordSessionMetaFromInbound: vi.fn().mockResolvedValue(undefined),
    updateLastRoute: vi.fn().mockResolvedValue(undefined),
    // Back the store primitives with `testStore` so the summary sees the same
    // rows the old whole-store stream did: DESC by updatedAt, bounded by limit.
    SessionStore: {
      ...actual.SessionStore,
      getMany: (_storePath: string, sessionKeys: readonly string[]) =>
        new Map(
          sessionKeys
            .filter((key) => key in testStore)
            .map((key) => [key, testStore[key] as never]),
        ),
      count: () => Object.keys(testStore).length,
      listPage: (_storePath: string, opts: { limit?: number } = {}) => {
        const sorted = Object.entries(testStore).toSorted(
          ([, a], [, b]) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0),
        );
        const rows = (opts.limit != null && opts.limit >= 0 ? sorted.slice(0, opts.limit) : sorted)
          .map(([sessionKey, entry]) => ({ sessionKey, entry })) as never;
        return { rows, corruptRows: [], scanned: (rows as unknown[]).length };
      },
    },
  };
});

vi.mock("../../extensions/whatsapp/src/auth-store.js", () => ({
  webAuthExists: vi.fn(async () => true),
  getWebAuthAgeMs: vi.fn(() => 1234),
  readWebSelfId: vi.fn(() => ({ e164: null, jid: null })),
  logWebSelfId: vi.fn(),
  logoutWeb: vi.fn(),
}));

/**
 * The subject here is `getHealthSnapshot`: which accounts it decides to probe,
 * and how it folds a plugin's probe result into the channel summary. The probe
 * is therefore scripted rather than driven through Telegram's real network
 * layer -- that layer (retries, 401 handling, timeout budget, fetcher
 * resolution) is covered directly by `extensions/telegram/src/probe.test.ts`.
 */
let probeCalls: Array<{ token: string; timeoutMs: number; accountId: string }> = [];
let nextProbe: TelegramProbe = { ok: true, status: 200, error: null, elapsedMs: 1 };

const successfulProbe = (): TelegramProbe => ({
  ok: true,
  status: 200,
  error: null,
  elapsedMs: 1,
  bot: { id: 1, username: "bot" },
  webhook: { url: "https://example.com/h", hasCustomCert: false },
});

async function runTelegramHealthSnapshot(
  config: Record<string, unknown>,
  options?: { clearTokenEnv?: boolean; probe?: TelegramProbe },
) {
  testConfig = config;
  testStore = {};
  probeCalls = [];
  nextProbe = options?.probe ?? successfulProbe();
  vi.stubEnv("DISCORD_BOT_TOKEN", "");
  if (options?.clearTokenEnv) {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
  }

  const snap = await getHealthSnapshot({ timeoutMs: 25 });
  const telegram = snap.channels.telegram as {
    configured?: boolean;
    probe?: {
      ok?: boolean;
      status?: number;
      error?: string;
      bot?: { username?: string };
      webhook?: { url?: string };
    };
  };

  return { probeCalls, telegram };
}

const telegramHealthPlugin: Pick<
  TelegramChannelPlugin,
  "id" | "meta" | "capabilities" | "config" | "status"
> = {
  ...createChannelTestPluginBase({ id: "telegram", label: "Telegram" }),
  config: {
    listAccountIds: (cfg) => listTelegramAccountIds(cfg),
    resolveAccount: adaptScopedAccountAccessor(resolveTelegramAccount),
    isConfigured: (account) => Boolean(account.token?.trim()),
  },
  status: {
    buildChannelSummary: ({ snapshot }) => buildTokenChannelStatusSummary(snapshot),
    probeAccount: async ({ account, timeoutMs }) => {
      probeCalls.push({
        token: account.token ?? "",
        timeoutMs,
        accountId: account.accountId,
      });
      return nextProbe;
    },
  },
};

describe("getHealthSnapshot", () => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramHealthPlugin, source: "test" }]),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("skips telegram probe when not configured", async () => {
    testConfig = { session: { store: "/tmp/x" } };
    testStore = {
      global: { updatedAt: Date.now() },
      unknown: { updatedAt: Date.now() },
      main: { updatedAt: 1000 },
      foo: { updatedAt: 2000 },
    };
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    vi.stubEnv("DISCORD_BOT_TOKEN", "");
    const snap = (await getHealthSnapshot({
      timeoutMs: 10,
    })) satisfies HealthSummary;
    expect(snap.ok).toBe(true);
    const telegram = snap.channels.telegram as {
      configured?: boolean;
      probe?: unknown;
    };
    expect(telegram.configured).toBe(false);
    expect(telegram.probe).toBeUndefined();
    expect(snap.sessions.count).toBe(2);
    expect(snap.sessions.recent[0]?.key).toBe("foo");
  });

  it("probes the configured telegram account and surfaces its result", async () => {
    const { probeCalls, telegram } = await runTelegramHealthSnapshot({
      channels: { telegram: { botToken: "t-1" } },
    });
    expect(telegram.configured).toBe(true);
    expect(telegram.probe?.ok).toBe(true);
    expect(telegram.probe?.bot?.username).toBe("bot");
    expect(telegram.probe?.webhook?.url).toMatch(/^https:/);
    expect(probeCalls).toHaveLength(1);
    expect(probeCalls[0]?.token).toBe("t-1");
    expect(probeCalls[0]?.accountId).toBe("default");
  });

  it("treats telegram.tokenFile as configured", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-health-"));
    const tokenFile = path.join(tmpDir, "telegram-token");
    fs.writeFileSync(tokenFile, "t-file\n", "utf-8");
    const { probeCalls, telegram } = await runTelegramHealthSnapshot(
      { channels: { telegram: { tokenFile } } },
      { clearTokenEnv: true },
    );
    expect(telegram.configured).toBe(true);
    expect(telegram.probe?.ok).toBe(true);
    // The token the probe receives must come from the file, not the env.
    expect(probeCalls[0]?.token).toBe("t-file");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("surfaces a structured probe failure", async () => {
    const { telegram } = await runTelegramHealthSnapshot(
      { channels: { telegram: { botToken: "bad-token" } } },
      {
        probe: {
          ok: false,
          status: 401,
          error: "getMe failed: unauthorized",
          elapsedMs: 2,
        },
      },
    );
    expect(telegram.configured).toBe(true);
    expect(telegram.probe?.ok).toBe(false);
    expect(telegram.probe?.status).toBe(401);
    expect(telegram.probe?.error).toMatch(/unauthorized/i);
  });

  it("captures unexpected probe exceptions as errors", async () => {
    testConfig = { channels: { telegram: { botToken: "t-err" } } };
    testStore = {};
    probeCalls = [];
    vi.stubEnv("DISCORD_BOT_TOKEN", "");

    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          plugin: {
            ...telegramHealthPlugin,
            status: {
              ...telegramHealthPlugin.status,
              probeAccount: async () => {
                throw new Error("network down");
              },
            },
          },
          source: "test",
        },
      ]),
    );

    const snap = await getHealthSnapshot({ timeoutMs: 25 });
    const telegram = snap.channels.telegram as {
      configured?: boolean;
      probe?: { ok?: boolean; error?: string };
    };
    expect(telegram.configured).toBe(true);
    expect(telegram.probe?.ok).toBe(false);
    expect(telegram.probe?.error).toMatch(/network down/i);
  });

  it("disables the sentry heartbeat for agents without their own sentry block", async () => {
    // Once any agent carries an explicit `sentry` block, only those agents are
    // enabled -- `agents.defaults.sentry` no longer switches the rest on.
    testConfig = {
      agents: {
        defaults: {
          sentry: {
            every: "30m",
            target: "last",
          },
        },
        list: [
          { id: "main", default: true },
          { id: "ops", sentry: { every: "1h", target: "whatsapp" } },
        ],
      },
    };
    testStore = {};

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });
    const byAgent = new Map(snap.agents.map((agent) => [agent.agentId, agent] as const));
    const main = byAgent.get("main");
    const ops = byAgent.get("ops");

    expect(main?.heartbeat.everyMs).toBeNull();
    expect(main?.heartbeat.every).toBe("disabled");
    expect(ops?.heartbeat.everyMs).toBeTruthy();
    expect(ops?.heartbeat.every).toBe("1h");
  });
});
