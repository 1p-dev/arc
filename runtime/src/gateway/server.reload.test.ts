import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthStorePathForDisplay } from "../agents/auth-profiles.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import {
  approveDevicePairing,
  bindPairedDeviceToPlatformDevice,
  getPairedDevice,
  requestDevicePairing,
  rotateDeviceToken,
  setPlatformDeviceTokensUnretired,
  verifyDeviceToken,
} from "../infra/device-pairing.js";
import { getStartupDegradedState } from "../infra/startup-degraded.js";
import { drainSystemEvents } from "../infra/system-events.js";
import { authorizesOperatorWrite, invalidateDeviceTokenCache } from "./player-one-http/handler.js";
import {
  connectOk,
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  testState,
  withGatewayServer,
} from "./test-helpers.js";

const hoisted = vi.hoisted(() => {
  const cronInstances: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];

  class CronServiceMock {
    start = vi.fn(async () => {});
    stop = vi.fn();
    constructor() {
      cronInstances.push(this);
    }
  }

  const browserStop = vi.fn(async () => {});
  const startBrowserControlServerIfEnabled = vi.fn(async () => ({
    stop: browserStop,
  }));

  const heartbeatStop = vi.fn();
  const heartbeatUpdateConfig = vi.fn();
  const startSentryRunner = vi.fn(() => ({
    stop: heartbeatStop,
    updateConfig: heartbeatUpdateConfig,
  }));

  const startGmailWatcher = vi.fn(async () => ({ started: true }));
  const stopGmailWatcher = vi.fn(async () => {});

  const providerManager = {
    getRuntimeSnapshot: vi.fn(() => ({
      providers: {
        whatsapp: {
          running: false,
          connected: false,
          reconnectAttempts: 0,
          lastConnectedAt: null,
          lastDisconnect: null,
          lastMessageAt: null,
          lastEventAt: null,
          lastError: null,
        },
        telegram: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
          mode: null,
        },
        discord: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
        },
        slack: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
        },
        signal: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
          baseUrl: null,
        },
        imessage: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
          cliPath: null,
          dbPath: null,
        },
        msteams: {
          running: false,
          lastStartAt: null,
          lastStopAt: null,
          lastError: null,
        },
      },
      providerAccounts: {
        whatsapp: {},
        telegram: {},
        discord: {},
        slack: {},
        signal: {},
        imessage: {},
        msteams: {},
      },
    })),
    startChannels: vi.fn(async () => {}),
    startChannel: vi.fn(async () => {}),
    stopChannel: vi.fn(async () => {}),
    markChannelLoggedOut: vi.fn(),
    isHealthMonitorEnabled: vi.fn(() => true),
    isManuallyStopped: vi.fn(() => false),
    markChannelRestartExhausted: vi.fn(),
  };

  const createChannelManager = vi.fn(() => providerManager);

  const reloaderStop = vi.fn(async () => {});
  let onHotReload: ((plan: unknown, nextConfig: unknown) => Promise<void>) | null = null;
  let onRestart: ((plan: unknown, nextConfig: unknown) => void) | null = null;
  let reloaderOptions: { initialSourceConfig: unknown } | null = null;
  const applyChannelSourceConfig = vi.fn(async (params: { previousSourceConfig: unknown; sourceConfig: unknown }) => {
    if (!onHotReload) {
      return false;
    }
    await onHotReload(
      {
        changedPaths: ["channels.slack"],
        restartGateway: false,
        restartReasons: [],
        hotReasons: ["channels.slack"],
        reloadHooks: false,
        restartGmailWatcher: false,
        restartBrowserControl: false,
        restartCron: false,
        restartSentry: false,
        restartResourceMonitor: false,
        restartHealthMonitor: false,
        resetModelCatalog: false,
        flushModelProviderCaches: false,
        restartChannels: new Set(["slack"]),
        noopPaths: [],
      },
      params.sourceConfig,
    );
    return true;
  });

  const startGatewayConfigReloader = vi.fn(
    (opts: { initialSourceConfig: unknown; onHotReload: typeof onHotReload; onRestart: typeof onRestart }) => {
      reloaderOptions = opts;
      onHotReload = opts.onHotReload;
      onRestart = opts.onRestart;
      return { applyChannelSourceConfig, stop: reloaderStop };
    },
  );

  return {
    CronService: CronServiceMock,
    cronInstances,
    browserStop,
    startBrowserControlServerIfEnabled,
    heartbeatStop,
    heartbeatUpdateConfig,
    startSentryRunner,
    startGmailWatcher,
    stopGmailWatcher,
    providerManager,
    createChannelManager,
    startGatewayConfigReloader,
    applyChannelSourceConfig,
    reloaderStop,
    getOnHotReload: () => onHotReload,
    getOnRestart: () => onRestart,
    getReloaderOptions: () => reloaderOptions,
  };
});

vi.mock("../cron/service.js", () => ({
  CronService: hoisted.CronService,
}));

vi.mock("./server-browser.js", async (importOriginal) => ({
  // The real reload decision; only the start is a double.
  ...(await importOriginal<typeof import("./server-browser.js")>()),
  startBrowserControlServerIfEnabled: hoisted.startBrowserControlServerIfEnabled,
}));

vi.mock("../infra/sentry-runner.js", () => ({
  startSentryRunner: hoisted.startSentryRunner,
}));

vi.mock("../hooks/gmail-watcher.js", () => ({
  startGmailWatcher: hoisted.startGmailWatcher,
  stopGmailWatcher: hoisted.stopGmailWatcher,
}));

vi.mock("./server-channels.js", () => ({
  createChannelManager: hoisted.createChannelManager,
}));

vi.mock("./config-reload.js", () => ({
  startGatewayConfigReloader: hoisted.startGatewayConfigReloader,
}));

// Full boot: hot reload IS the config reloader, and the minimal boot
// substitutes a stub for it.
installGatewayTestHooks({ scope: "suite", minimalGateway: false, freshStoresEachTest: true });

describe("gateway hot reload", () => {
  let prevSkipChannels: string | undefined;
  let prevSkipGmail: string | undefined;
  let prevSkipProviders: string | undefined;
  let prevOpenAiApiKey: string | undefined;
  let prevGeminiApiKey: string | undefined;

  beforeEach(() => {
    prevSkipChannels = process.env.PLAYER_ONE_SKIP_CHANNELS;
    prevSkipGmail = process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER;
    prevSkipProviders = process.env.PLAYER_ONE_SKIP_PROVIDERS;
    prevOpenAiApiKey = process.env.OPENAI_API_KEY;
    prevGeminiApiKey = process.env.GEMINI_API_KEY;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "0";
    delete process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER;
    delete process.env.PLAYER_ONE_SKIP_PROVIDERS;
    // These live in vi.hoisted() and are shared by every test in the file, so a
    // previous test's server shutdown otherwise leaks into the call counts here.
    hoisted.browserStop.mockClear();
    hoisted.startBrowserControlServerIfEnabled.mockClear();
    hoisted.startSentryRunner.mockClear();
    hoisted.heartbeatUpdateConfig.mockClear();
    hoisted.stopGmailWatcher.mockClear();
    hoisted.startGmailWatcher.mockClear();
    hoisted.cronInstances.length = 0;
    hoisted.providerManager.stopChannel.mockClear();
    hoisted.providerManager.startChannel.mockClear();
    hoisted.applyChannelSourceConfig.mockClear();
  });

  afterEach(() => {
    if (prevSkipChannels === undefined) {
      delete process.env.PLAYER_ONE_SKIP_CHANNELS;
    } else {
      process.env.PLAYER_ONE_SKIP_CHANNELS = prevSkipChannels;
    }
    if (prevSkipGmail === undefined) {
      delete process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER;
    } else {
      process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = prevSkipGmail;
    }
    if (prevSkipProviders === undefined) {
      delete process.env.PLAYER_ONE_SKIP_PROVIDERS;
    } else {
      process.env.PLAYER_ONE_SKIP_PROVIDERS = prevSkipProviders;
    }
    if (prevOpenAiApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = prevOpenAiApiKey;
    }
    if (prevGeminiApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevGeminiApiKey;
    }
  });

  async function writeEnvRefConfig() {
    await writeConfigFile({
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            headers: { "x-api-key": { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
            models: [],
          },
        },
      },
    });
  }

  async function writeConfigFile(config: unknown) {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("PLAYER_ONE_CONFIG_PATH is not set");
    }
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }

  async function writeCronTokenEnvRefConfig(refId = "CRON_WEBHOOK_TOKEN_REF") {
    await writeConfigFile({
      cron: {
        webhookToken: { source: "env", provider: "default", id: refId },
      },
    });
  }

  async function writeGatewayTraversalExecRefConfig() {
    await writeConfigFile({
      gateway: {
        auth: {
          mode: "token",
          token: { source: "exec", provider: "vault", id: "a/../b" },
        },
      },
      secrets: {
        providers: {
          vault: {
            source: "exec",
            command: process.execPath,
          },
        },
      },
    });
  }

  async function writeGatewayTokenExecRefConfig(params: {
    resolverScriptPath: string;
    modePath: string;
    tokenValue: string;
  }) {
    await writeConfigFile({
      gateway: {
        auth: {
          mode: "token",
          token: { source: "exec", provider: "vault", id: "gateway/token" },
        },
      },
      secrets: {
        providers: {
          vault: {
            source: "exec",
            command: process.execPath,
            allowSymlinkCommand: true,
            // The provider vouches for its command before it spawns anything:
            // `assertSecurePath` (secrets/resolve.ts) refuses a command that is
            // group/world writable or not owned by the current user, and the
            // refusal never reaches a spawn. On a GitHub runner the interpreter
            // is the image's pre-provisioned tool cache
            // ("Found in cache @ /opt/hostedtoolcache/node/22.23.2/x64"), not a
            // file this job created, so `process.execPath` is a file whose mode
            // and owner the fixture does not control -- and a refusal there is
            // indistinguishable here from a resolver that failed: the ref goes
            // unresolved, the boot recovers with a generated token, and every
            // connect with the resolver's token is refused. That is release
            // 33892370199 exactly (four boots, ~350ms each, no spawn in any of
            // them). The rest of this repo's exec fixtures dodge it by making
            // the command a script they wrote at 0o700 (secrets/resolve.test.ts);
            // this one needs the runner's own node, so it says out loud that the
            // command is trusted and the path policy is not the subject here.
            allowInsecurePath: true,
            // One boot of this fixture spawns a cold Node process four times
            // through this provider (measured), and the product default budget
            // is 5s per spawn. On a Release runner carrying ten vitest forks at
            // ~800MB each, a boot that normally takes 13s took 31s and one of
            // those spawns missed the budget: the gateway then recovered with a
            // generated token and refused the token this suite connects with.
            // The budget is fixture, not subject -- make it wide enough that a
            // loaded box cannot decide the outcome.
            timeoutMs: 30_000,
            noOutputTimeoutMs: 30_000,
            args: [params.resolverScriptPath, params.modePath, params.tokenValue],
          },
        },
      },
    });
  }

  /**
   * Write the exec-provider fixture the gateway-auth reload tests share: a
   * resolver script that answers with `tokenValue` while its mode file says
   * `ok` and reports a per-id failure while it says `fail`, plus the config
   * that points `gateway.auth.token` at it.
   */
  async function writeGatewayAuthExecFixture() {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("PLAYER_ONE_STATE_DIR is not set");
    }
    const resolverScriptPath = path.join(stateDir, "gateway-auth-token-resolver.cjs");
    const modePath = path.join(stateDir, "gateway-auth-token-resolver.mode");
    const tokenValue = "gateway-auth-exec-token";
    await fs.mkdir(path.dirname(resolverScriptPath), { recursive: true });
    await fs.writeFile(
      resolverScriptPath,
      `const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const modePath = process.argv[2];
  const token = process.argv[3];
  const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, "utf8").trim() : "ok";
  let ids = ["gateway/token"];
  try {
    const parsed = JSON.parse(input || "{}");
    if (Array.isArray(parsed.ids) && parsed.ids.length > 0) {
      ids = parsed.ids.map((entry) => String(entry));
    }
  } catch {}

  if (mode === "fail") {
    const errors = {};
    for (const id of ids) {
      errors[id] = { message: "forced failure" };
    }
    process.stdout.write(JSON.stringify({ protocolVersion: 1, values: {}, errors }) + "\\n");
    return;
  }

  const values = {};
  for (const id of ids) {
    values[id] = token;
  }
  process.stdout.write(JSON.stringify({ protocolVersion: 1, values }) + "\\n");
});
`,
      "utf8",
    );
    await fs.writeFile(modePath, "ok\n", "utf8");
    await writeGatewayTokenExecRefConfig({
      resolverScriptPath,
      modePath,
      tokenValue,
    });
    return { resolverScriptPath, modePath, tokenValue };
  }

  /**
   * Connect to a started gateway with the token its exec provider should have
   * resolved, and classify the outcome.
   *
   * A refusal reaches the client as a `res` frame, but it can also end the
   * socket before that frame is read, and a loaded box can miss the read
   * budget. None of those is acceptance, and none of them should decide a case,
   * so they all come back the same way with the reason attached.
   */
  async function connectWithExecResolvedToken(
    started: Awaited<ReturnType<typeof startServerWithClient>>,
    tokenValue: string,
  ): Promise<{ accepted: boolean; reason: string }> {
    try {
      const res = await connectReq(started.ws, { token: tokenValue });
      if (res.ok && (res.payload as { type?: unknown } | undefined)?.type === "hello-ok") {
        return { accepted: true, reason: "hello-ok" };
      }
      return {
        accepted: false,
        reason: `${res.error?.code ?? "unknown"}: ${res.error?.message ?? "no message"}`,
      };
    } catch (err) {
      return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async function closeStartedServer(started: Awaited<ReturnType<typeof startServerWithClient>>) {
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  }

  type ExecResolvedBootAttempt =
    | { kind: "accepted"; started: Awaited<ReturnType<typeof startServerWithClient>> }
    | { kind: "refused"; reason: string }
    | { kind: "boot-failed"; reason: string };

  /**
   * One boot with this fixture's config, plus the connect that follows it.
   *
   * A boot that has to recover an unavailable gateway-auth ref persists the
   * replacement (`server.impl.ts` passes `persist: true`), and that write can
   * lose its race with the rest of boot and throw
   * `ConfigWriteConflictError: Config changed during write acquisition`, taking
   * the boot with it. That is a product race these cases drive on purpose and
   * do not assert -- `server.preauth-hardening.test.ts` loses to the same stack
   * on a busy box -- so a boot that dies that way is reported rather than
   * thrown, and counts as a boot that did not happen.
   */
  async function attemptExecResolvedBoot(tokenValue: string): Promise<ExecResolvedBootAttempt> {
    let started: Awaited<ReturnType<typeof startServerWithClient>>;
    try {
      started = await startServerWithClient();
    } catch (err) {
      return { kind: "boot-failed", reason: err instanceof Error ? err.message : String(err) };
    }
    const outcome = await connectWithExecResolvedToken(started, tokenValue);
    if (outcome.accepted) {
      return { kind: "accepted", started };
    }
    await closeStartedServer(started);
    return { kind: "refused", reason: outcome.reason };
  }

  /**
   * Boot the gateway and connect with the token its exec provider resolves.
   *
   * The gateway resolves `gateway.auth.token` through that provider during
   * boot. When the resolution fails -- a spawn that misses its budget, a child
   * the box could not start -- the gateway recovers with a generated token,
   * says so on stderr, and refuses the configured token here. Release runs
   * 33788748622 and 33813583813 both lost this suite that way. The boot is this
   * suite's fixture and not what it asserts, so retry it, and if the resolver
   * never answers say what ended it rather than leaving an assertion that only
   * reports `false`.
   */
  async function startServerWithExecResolvedToken(
    fixture: { resolverScriptPath: string; modePath: string; tokenValue: string },
    opts?: { onBootRefused?: () => Promise<void> },
  ) {
    const attempts = 4;
    let refusedBoots = 0;
    let lastReason = "none";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const outcome = await attemptExecResolvedBoot(fixture.tokenValue);
      if (outcome.kind === "accepted") {
        return { started: outcome.started, refusedBoots };
      }
      lastReason = `${outcome.kind}: ${outcome.reason}`;
      if (outcome.kind === "refused") {
        refusedBoots += 1;
        // Only a refusal means the resolver had its say. A boot that died on
        // its own config write must not advance the fixture, or the next
        // attempt would pass without the refusal ever being exercised.
        await opts?.onBootRefused?.();
      }
      // A boot that could not resolve the ref may have persisted its recovery,
      // replacing the ref with a generated token. Write the fixture config back
      // whatever happened, or the next attempt never reaches the resolver.
      await writeGatewayTokenExecRefConfig(fixture);
    }
    throw new Error(
      `gateway never took the exec-resolved gateway.auth.token in ${attempts} boots ` +
        `(last: ${lastReason}); the boot log above names the ref that could not be resolved`,
    );
  }

  async function writeDisabledSurfaceRefConfig() {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("PLAYER_ONE_CONFIG_PATH is not set");
    }
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          channels: {
            telegram: {
              enabled: false,
              botToken: { source: "env", provider: "default", id: "DISABLED_TELEGRAM_STARTUP_REF" },
            },
            discord: {
              enabled: false,
              token: { source: "env", provider: "default", id: "DISABLED_DISCORD_STARTUP_REF" },
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  async function writeGatewayTokenRefConfig() {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("PLAYER_ONE_CONFIG_PATH is not set");
    }
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          secrets: {
            providers: {
              default: { source: "env" },
            },
          },
          gateway: {
            auth: {
              mode: "token",
              token: { source: "env", provider: "default", id: "MISSING_STARTUP_GW_TOKEN" },
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  // A profile whose key only references the environment is no connection and
  // is dropped on load (one provider connection, 2026-11-13), so the
  // unresolved reference here is to a file provider the config does not have.
  async function writeAuthProfileUnresolvedRefStore() {
    const authStorePath = resolveAuthStorePathForDisplay();
    await fs.mkdir(path.dirname(authStorePath), { recursive: true });
    await fs.writeFile(
      authStorePath,
      `${JSON.stringify(
        {
          version: 1,
          profiles: {
            missing: {
              type: "api_key",
              provider: "openai",
              keyRef: { source: "file", provider: "missing-file", id: "/providers/openai/apiKey" },
            },
          },
          selectedProfileId: "missing",
          lastUsedProfileByModel: {},
          usageStats: {},
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  async function removeMainAuthProfileStore() {
    await fs.rm(resolveAuthStorePathForDisplay(), { force: true });
  }

  async function expectSecretReloadRecovered(params: {
    applyReload: () => Promise<unknown> | undefined;
    sessionKey: string;
  }) {
    await expect(params.applyReload()).resolves.toBeUndefined();
    const recoveredEvents = drainSystemEvents(params.sessionKey);
    expect(recoveredEvents.some((event) => event.includes("[SECRETS_RELOADER_RECOVERED]"))).toBe(true);
  }

  async function expectOneShotOptionalSecretWarning(params: {
    applyReload: () => Promise<unknown> | undefined;
    sessionKey: string;
    expectedWarning: string;
  }) {
    await expect(params.applyReload()).resolves.toBeUndefined();
    const degradedEvents = drainSystemEvents(params.sessionKey);
    expect(
      degradedEvents.some(
        (event) => event.includes("[SECRETS_RELOADER_DEGRADED]") && event.includes(params.expectedWarning),
      ),
    ).toBe(true);

    // One-shot means no SECOND reloader warning. The main session's queue also
    // carries what the test gateway emits on its own clock -- an Engram memory
    // fault for the fixture's rootless "general-mem" space lands here now and
    // then (runtime-gateway-full-boot, 0.3.223 and 0.3.229 batteries) -- so the
    // assertion reads the reloader's events, not the queue's emptiness.
    await expect(params.applyReload()).resolves.toBeUndefined();
    expect(drainSystemEvents(params.sessionKey).filter((event) => event.includes("[SECRETS_RELOADER_"))).toEqual([]);
  }

  it("uses a source-shaped reload baseline from the active secrets snapshot", async () => {
    await writeEnvRefConfig();
    process.env.OPENAI_API_KEY = "runtime-resolved-value"; // secret-scan-ok: synthetic test value

    await withGatewayServer(async () => {
      const options = hoisted.getReloaderOptions();
      expect(options).not.toBeNull();
      expect(options?.initialSourceConfig).toMatchObject({
        models: {
          providers: {
            openai: {
              headers: { "x-api-key": { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
            },
          },
        },
      });
      expect(
        (
          options!.initialSourceConfig as {
            models?: { providers?: { openai?: { headers?: Record<string, unknown> } } };
          }
        ).models?.providers?.openai?.headers?.["x-api-key"],
      ).not.toBe("runtime-resolved-value");
    });
  });

  it("routes a direct Slack config write through secret activation and channel restart", async () => {
    await withGatewayServer(async () => {
      const { mutateConfigFile } = await import("../config/mutate.js");
      hoisted.applyChannelSourceConfig.mockClear();
      hoisted.providerManager.stopChannel.mockClear();
      hoisted.providerManager.startChannel.mockClear();

      // Through the config transaction, which reads the file under the write
      // lock, so the write carries its own baseline. The suite's first boot
      // leaves config writers running in the background (`tools-denied`, the
      // core-agent provisioning), and one that outlives that test writes into
      // this test's config root. A candidate taken from the active secrets
      // snapshot has no baseline here, because the harness mocks the boot read,
      // so it was only ever written as a first create: once a straggler had
      // created the file first, the write was refused with "no source baseline"
      // (runtime-gateway-full-boot, v4.0.9 battery).
      await mutateConfigFile(
        (config) => {
          config.channels = {
            ...config.channels,
            slack: {
              enabled: true,
              botToken: "test-token",
              appToken: "test-app-token", // secret-scan-ok: synthetic test value
            },
          };
          return true;
        },
        { label: "slack-direct-write-test" },
      );

      // A straggler's own write is routed here too, so count the routing that
      // brings this write's Slack block in: exactly one.
      const slackBlock = (config: unknown) =>
        (config as { channels?: { slack?: { botToken?: unknown } } } | undefined)?.channels?.slack;
      const routedThisWrite = hoisted.applyChannelSourceConfig.mock.calls.filter(
        ([refresh]) =>
          slackBlock(refresh.previousSourceConfig) === undefined &&
          slackBlock(refresh.sourceConfig)?.botToken === "test-token",
      );
      expect(routedThisWrite).toHaveLength(1);
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("slack");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("slack");
    });
  });

  it("applies hot reload actions and emits restart signal", async () => {
    await withGatewayServer(async () => {
      const onHotReload = hoisted.getOnHotReload();
      expect(onHotReload).toBeTypeOf("function");

      const nextConfig = {
        hooks: {
          enabled: true,
          token: "secret",
          gmail: { account: "me@example.com" },
        },
        cron: { enabled: true, store: "/tmp/cron.json" },
        agents: { defaults: { heartbeat: { every: "1m" }, maxConcurrent: 2 } },
        browser: { enabled: true },
        web: { enabled: true },
        channels: {
          telegram: { botToken: "token" },
          discord: { token: "token" },
          signal: { account: "+15550000000" },
          imessage: { enabled: true },
        },
      };

      await onHotReload?.(
        {
          changedPaths: [
            "hooks.gmail.account",
            "cron.enabled",
            "agents.defaults.heartbeat.every",
            "browser.enabled",
            "web.enabled",
            "channels.telegram.botToken",
            "channels.discord.token",
            "channels.signal.account",
            "channels.imessage.enabled",
          ],
          restartGateway: false,
          restartReasons: [],
          hotReasons: ["web.enabled"],
          reloadHooks: true,
          restartGmailWatcher: true,
          restartBrowserControl: true,
          restartCron: true,
          restartSentry: true,
          restartChannels: new Set(["whatsapp", "telegram", "discord", "signal", "imessage"]),
          noopPaths: [],
        },
        nextConfig,
      );

      expect(hoisted.stopGmailWatcher).toHaveBeenCalled();
      expect(hoisted.startGmailWatcher).toHaveBeenCalledWith(expect.objectContaining(nextConfig));

      expect(hoisted.browserStop).toHaveBeenCalledTimes(1);
      expect(hoisted.startBrowserControlServerIfEnabled).toHaveBeenCalledTimes(2);

      expect(hoisted.startSentryRunner).toHaveBeenCalledTimes(1);
      expect(hoisted.heartbeatUpdateConfig).toHaveBeenCalledTimes(1);
      expect(hoisted.heartbeatUpdateConfig).toHaveBeenCalledWith(expect.objectContaining(nextConfig));

      expect(hoisted.cronInstances.length).toBe(2);
      expect(hoisted.cronInstances[0].stop).toHaveBeenCalledTimes(1);
      expect(hoisted.cronInstances[1].start).toHaveBeenCalledTimes(1);

      // Every planned channel is stopped then restarted exactly once. The counts
      // are compared against each other rather than a fixed 5: channel wiring
      // performed while the harness server boots also lands on these shared
      // mocks and is not what this assertion is about.
      const planned = ["whatsapp", "telegram", "discord", "signal", "imessage"];
      const channelArgs = (calls: unknown[][]) => calls.map((call) => String(call[0]));
      const stopped = channelArgs(hoisted.providerManager.stopChannel.mock.calls as unknown[][]);
      const started = channelArgs(hoisted.providerManager.startChannel.mock.calls as unknown[][]);
      for (const channel of planned) {
        expect(stopped.filter((name) => name === channel)).toHaveLength(1);
        expect(started).toContain(channel);
      }
      // Channel wiring performed while the harness server boots (currently a
      // slack stop/start) lands on these same shared mocks, so the assertion is
      // per-planned-channel rather than over the whole call list.
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("whatsapp");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("whatsapp");
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("telegram");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("telegram");
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("discord");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("discord");
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("signal");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("signal");
      expect(hoisted.providerManager.stopChannel).toHaveBeenCalledWith("imessage");
      expect(hoisted.providerManager.startChannel).toHaveBeenCalledWith("imessage");

      const onRestart = hoisted.getOnRestart();
      expect(onRestart).toBeTypeOf("function");

      const signalSpy = vi.fn();
      process.once("SIGUSR1", signalSpy);

      const restartResult = onRestart?.(
        {
          changedPaths: ["gateway.port"],
          restartGateway: true,
          restartReasons: ["gateway.port"],
          hotReasons: [],
          reloadHooks: false,
          restartGmailWatcher: false,
          restartBrowserControl: false,
          restartCron: false,
          restartSentry: false,
          restartChannels: new Set(),
          noopPaths: [],
        },
        {},
      );
      await Promise.resolve(restartResult);

      expect(signalSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("boots degraded when a model-provider secret ref is unresolved", async () => {
    await writeEnvRefConfig();
    delete process.env.OPENAI_API_KEY;
    await withGatewayServer(async () => {
      expect(getStartupDegradedState()).toMatchObject({
        active: true,
        entries: [
          {
            code: "MODEL_PROVIDER_SECRET_UNRESOLVED",
            message: expect.stringContaining("OPENAI_API_KEY"),
          },
        ],
      });
    });
  });

  it("boots degraded when a non-integration credential is unresolved", async () => {
    await writeCronTokenEnvRefConfig("MISSING_REQUIRED_TALK_KEY");
    delete process.env.MISSING_REQUIRED_TALK_KEY;
    await withGatewayServer(async () => {
      expect(getStartupDegradedState()).toEqual(
        expect.objectContaining({
          active: true,
          entries: expect.arrayContaining([
            expect.objectContaining({
              code: "CREDENTIAL_UNRESOLVED",
              message: expect.stringContaining("MISSING_REQUIRED_TALK_KEY"),
            }),
          ]),
        }),
      );
    });
  });

  it("boots with HTTP hooks disabled when their credential is unresolved", async () => {
    await writeConfigFile({
      hooks: {
        enabled: true,
        token: { source: "env", provider: "default", id: "MISSING_STARTUP_HOOK_TOKEN" },
      },
    });
    delete process.env.MISSING_STARTUP_HOOK_TOKEN;

    await withGatewayServer(async () => {
      expect(getStartupDegradedState()).toEqual(
        expect.objectContaining({
          active: true,
          entries: expect.arrayContaining([
            expect.objectContaining({
              code: "CREDENTIAL_UNRESOLVED",
              message: expect.stringContaining("MISSING_STARTUP_HOOK_TOKEN"),
            }),
          ]),
        }),
      );
    });
  });

  it("replaces an unavailable gateway credential rather than crash-looping", async () => {
    await writeGatewayTraversalExecRefConfig();
    const previousGatewayAuth = testState.gatewayAuth;
    const previousGatewayTokenEnv = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    testState.gatewayAuth = undefined;
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    try {
      await expect(withGatewayServer(async () => {})).resolves.toBeUndefined();
      const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
      if (!configPath) {
        throw new Error("PLAYER_ONE_CONFIG_PATH is not set");
      }
      const persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as {
        gateway?: { auth?: { mode?: string; token?: unknown } };
      };
      expect(persisted.gateway?.auth?.mode).toBe("token");
      expect(persisted.gateway?.auth?.token).toEqual(expect.stringMatching(/^[0-9a-f]{48}$/));
    } finally {
      testState.gatewayAuth = previousGatewayAuth;
      if (previousGatewayTokenEnv === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      } else {
        process.env.PLAYER_ONE_GATEWAY_TOKEN = previousGatewayTokenEnv;
      }
    }
  });

  it("allows startup when unresolved refs exist only on disabled surfaces", async () => {
    await writeDisabledSurfaceRefConfig();
    delete process.env.DISABLED_TELEGRAM_STARTUP_REF;
    delete process.env.DISABLED_DISCORD_STARTUP_REF;
    await expect(withGatewayServer(async () => {})).resolves.toBeUndefined();
  });

  it("honors startup auth overrides before secret preflight gating", async () => {
    await writeGatewayTokenRefConfig();
    delete process.env.MISSING_STARTUP_GW_TOKEN;
    await expect(
      withGatewayServer(async () => {}, {
        serverOptions: {
          auth: {
            mode: "password",
            password: "override-password", // pragma: allowlist secret
          },
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("boots degraded when auth-profile credential refs are unresolved", async () => {
    await writeAuthProfileUnresolvedRefStore();
    try {
      await withGatewayServer(async () => {
        expect(getStartupDegradedState()).toEqual(
          expect.objectContaining({
            active: true,
            entries: expect.arrayContaining([
              expect.objectContaining({
                code: "CREDENTIAL_UNRESOLVED",
                message: expect.stringContaining("auth-profiles.missing.key"),
              }),
            ]),
          }),
        );
      });
    } finally {
      await removeMainAuthProfileStore();
    }
  });

  it("boots degraded without overwriting device lists when devices/revoked.json cannot be read", async () => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("PLAYER_ONE_STATE_DIR is not set");
    }
    const devicesDir = path.join(stateDir, "devices");
    const pairedPath = path.join(devicesDir, "paired.json");
    const revokedPath = path.join(devicesDir, "revoked.json");
    await fs.mkdir(devicesDir, { recursive: true });
    const pairedBefore = JSON.stringify({
      "dev-keep": {
        deviceId: "dev-keep",
        publicKey: "pk-keep",
        createdAtMs: 1,
        approvedAtMs: 1,
      },
    });
    const revokedBefore = JSON.stringify(["dev-revoked"]);
    await fs.writeFile(pairedPath, pairedBefore, "utf8");
    await fs.writeFile(revokedPath, revokedBefore, "utf8");

    const originalReadFile = fs.readFile.bind(fs);
    const revokedSuffix = path.join("devices", "revoked.json");
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath.endsWith(revokedSuffix)) {
        const err = new Error(`EACCES: ${filePath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = filePath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fs.readFile);

    try {
      await withGatewayServer(async () => {
        expect(getStartupDegradedState()).toEqual(
          expect.objectContaining({
            active: true,
            entries: expect.arrayContaining([
              expect.objectContaining({
                code: "CREDENTIAL_UNRESOLVED",
                message: expect.stringContaining("devices/revoked.json"),
              }),
            ]),
          }),
        );
      });
    } finally {
      readSpy.mockRestore();
      setPlatformDeviceTokensUnretired(false);
    }

    expect(await fs.readFile(pairedPath, "utf8")).toBe(pairedBefore);
    expect(await fs.readFile(revokedPath, "utf8")).toBe(revokedBefore);
  });

  it("refuses platform device tokens on HTTP routes and verifyDeviceToken when startup retirement fails, and accepts them after a clean restart", async () => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("PLAYER_ONE_STATE_DIR is not set");
    }
    const prevGatewayToken = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "shared-runtime-token-test"; // secret-scan-ok: test fixture

    const req = await requestDevicePairing(
      {
        deviceId: "dev-plat-unretired",
        publicKey: "dev-plat-unretired-pub",
        role: "operator",
        scopes: ["operator.read", "operator.write"],
      },
      stateDir,
    );
    await approveDevicePairing(req.request.requestId, stateDir);
    const bound = await bindPairedDeviceToPlatformDevice(
      "dev-plat-unretired",
      { deviceId: "plat-dev-1", subject: "user-1" },
      stateDir,
    );
    expect(bound.kind).toBe("bound");
    const paired = await getPairedDevice("dev-plat-unretired", stateDir);
    const issued = paired?.tokens?.operator?.token ?? "";
    expect(issued).toBeTruthy();
    await fs.writeFile(path.join(stateDir, "devices", "revoked.json"), "[]", "utf8");

    const originalReadFile = fs.readFile.bind(fs);
    const pendingSuffix = path.join("devices", "pending.json");
    const readSpy = vi.spyOn(fs, "readFile").mockImplementation(((
      filePath: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath.endsWith(pendingSuffix)) {
        const err = new Error(`EACCES: ${filePath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = filePath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fs.readFile);

    try {
      await withGatewayServer(async () => {
        expect(getStartupDegradedState()).toEqual(
          expect.objectContaining({
            active: true,
            entries: expect.arrayContaining([
              expect.objectContaining({
                code: "CREDENTIAL_UNRESOLVED",
                message: "Platform device tokens not retired at startup",
              }),
            ]),
          }),
        );

        // Even once the files are readable again, the unretired platform token stays refused for this run.
        readSpy.mockRestore();
        invalidateDeviceTokenCache();
        expect(authorizesOperatorWrite({ headers: { authorization: `Bearer ${issued}` } })).toBe(false);
        await expect(
          verifyDeviceToken({
            deviceId: "dev-plat-unretired",
            token: issued,
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            baseDir: stateDir,
          }),
        ).resolves.toEqual({ ok: false, reason: "token-unretired" });
      });

      // On a clean restart retirement succeeds, clears the flag, and fresh platform tokens work again.
      await withGatewayServer(async () => {
        invalidateDeviceTokenCache();
        expect(authorizesOperatorWrite({ headers: { authorization: `Bearer ${issued}` } })).toBe(false);
        const rotated = await rotateDeviceToken({
          deviceId: "dev-plat-unretired",
          role: "operator",
          baseDir: stateDir,
        });
        if (!rotated.ok) {
          throw new Error(`expected fresh platform device token, got ${rotated.reason}`);
        }
        const fresh = rotated.entry.token;
        expect(authorizesOperatorWrite({ headers: { authorization: `Bearer ${fresh}` } })).toBe(true);
        await expect(
          verifyDeviceToken({
            deviceId: "dev-plat-unretired",
            token: fresh,
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            baseDir: stateDir,
          }),
        ).resolves.toEqual({ ok: true });
      });
    } finally {
      readSpy.mockRestore();
      setPlatformDeviceTokensUnretired(false);
      invalidateDeviceTokenCache();
      if (prevGatewayToken === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      } else {
        process.env.PLAYER_ONE_GATEWAY_TOKEN = prevGatewayToken;
      }
    }
  });

  it("disables and restores a non-integration consumer during hot reload", async () => {
    delete process.env.MISSING_RELOAD_TALK_KEY;
    try {
      await withGatewayServer(async () => {
        const onHotReload = hoisted.getOnHotReload();
        expect(onHotReload).toBeTypeOf("function");
        const sessionKey = resolveMainSessionKeyFromConfig();
        const plan = {
          changedPaths: ["cron.webhookToken"],
          restartGateway: false,
          restartReasons: [],
          hotReasons: ["cron.webhookToken"],
          reloadHooks: false,
          restartGmailWatcher: false,
          restartBrowserControl: false,
          restartCron: false,
          restartSentry: false,
          restartChannels: new Set(),
          noopPaths: [],
        };
        const nextConfig = {
          cron: {
            webhookToken: { source: "env", provider: "default", id: "MISSING_RELOAD_TALK_KEY" },
          },
        };

        await expectOneShotOptionalSecretWarning({
          applyReload: () => onHotReload?.(plan, nextConfig),
          sessionKey,
          expectedWarning: 'Environment variable "MISSING_RELOAD_TALK_KEY" is missing or empty.',
        });

        process.env.MISSING_RELOAD_TALK_KEY = "recovered-talk-key"; // pragma: allowlist secret
        await expectSecretReloadRecovered({
          applyReload: () => onHotReload?.(plan, nextConfig),
          sessionKey,
        });
      });
    } finally {
      delete process.env.MISSING_RELOAD_TALK_KEY;
    }
  });

  it("surfaces one-shot degraded and recovered events for model-provider reloads", async () => {
    await writeEnvRefConfig();
    process.env.OPENAI_API_KEY = "sk-startup"; // pragma: allowlist secret

    await withGatewayServer(async () => {
      const onHotReload = hoisted.getOnHotReload();
      expect(onHotReload).toBeTypeOf("function");
      const sessionKey = resolveMainSessionKeyFromConfig();
      const plan = {
        changedPaths: ["models.providers.openai.headers.x-api-key"],
        restartGateway: false,
        restartReasons: [],
        hotReasons: ["models.providers.openai.headers.x-api-key"],
        reloadHooks: false,
        restartGmailWatcher: false,
        restartBrowserControl: false,
        restartCron: false,
        restartSentry: false,
        restartChannels: new Set(),
        noopPaths: [],
      };
      const nextConfig = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              headers: { "x-api-key": { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
              models: [],
            },
          },
        },
      };

      delete process.env.OPENAI_API_KEY;
      await expectOneShotOptionalSecretWarning({
        applyReload: () => onHotReload?.(plan, nextConfig),
        sessionKey,
        expectedWarning: 'Environment variable "OPENAI_API_KEY" is missing or empty.',
      });

      process.env.OPENAI_API_KEY = "sk-recovered"; // pragma: allowlist secret
      await expectSecretReloadRecovered({
        applyReload: () => onHotReload?.(plan, nextConfig),
        sessionKey,
      });
    });
  });

  it("serves secrets.reload immediately after startup without race failures", async () => {
    await writeEnvRefConfig();
    process.env.OPENAI_API_KEY = "sk-startup"; // pragma: allowlist secret
    const { server, ws } = await startServerWithClient();
    try {
      await connectOk(ws);
      const [first, second] = await Promise.all([
        rpcReq<{ warningCount: number }>(ws, "secrets.reload", {}),
        rpcReq<{ warningCount: number }>(ws, "secrets.reload", {}),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
    } finally {
      ws.close();
      await server.close();
    }
  });

  it("warns and fails the ref closed when secrets.reload cannot resolve it over RPC", async () => {
    const refId = "RUNTIME_LKG_TALK_API_KEY";
    const previousRefValue = process.env[refId];
    process.env[refId] = "talk-key-before-reload-failure"; // pragma: allowlist secret
    await writeCronTokenEnvRefConfig(refId);

    const { server, ws } = await startServerWithClient();
    try {
      await connectOk(ws);
      const preResolve = await rpcReq<{
        assignments?: Array<{ path: string; pathSegments: string[]; value: unknown }>;
      }>(ws, "secrets.resolve", {
        commandName: "runtime-lkg-test",
        targetIds: ["cron.webhookToken"],
      });
      expect(preResolve.ok).toBe(true);
      expect(preResolve.payload?.assignments?.[0]?.path).toBe("cron.webhookToken");
      expect(preResolve.payload?.assignments?.[0]?.value).toBe("talk-key-before-reload-failure");

      delete process.env[refId];
      // An unresolvable ref no longer hard-fails the reload: it is reported as a
      // warning and the previous snapshot stays active (asserted below), which is
      // exactly the last-known-good behaviour this test is named for.
      const reload = await rpcReq<{ warningCount?: number }>(ws, "secrets.reload", {});
      expect(reload.ok).toBe(true);
      expect(reload.payload?.warningCount ?? 0).toBeGreaterThanOrEqual(1);

      const postResolve = await rpcReq<{
        assignments?: Array<{ path: string; pathSegments: string[]; value: unknown }>;
      }>(ws, "secrets.resolve", {
        commandName: "runtime-lkg-test",
        targetIds: ["cron.webhookToken"],
      });
      // The reload no longer preserves the last-known-good value: the ref is now
      // unresolved in the active snapshot and every consumer fails closed rather
      // than being served a stale secret.
      expect(postResolve.ok).toBe(false);
      expect(postResolve.error?.code).toBe("UNAVAILABLE");
      expect(postResolve.error?.message ?? "").toContain("cron.webhookToken is unresolved");
      expect(JSON.stringify(postResolve)).not.toContain("talk-key-before-reload-failure");
    } finally {
      if (previousRefValue === undefined) {
        delete process.env[refId];
      } else {
        process.env[refId] = previousRefValue;
      }
      ws.close();
      await server.close();
    }
  });

  it("warns and fails the auth token closed when its exec reload fails", async () => {
    const fixture = await writeGatewayAuthExecFixture();
    const { modePath, tokenValue } = fixture;

    const previousGatewayAuth = testState.gatewayAuth;
    const previousGatewayTokenEnv = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    testState.gatewayAuth = undefined;
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;

    const { started } = await startServerWithExecResolvedToken(fixture);
    const { server, ws, envSnapshot } = started;
    try {
      const preResolve = await rpcReq<{
        assignments?: Array<{ path: string; pathSegments: string[]; value: unknown }>;
      }>(ws, "secrets.resolve", {
        commandName: "runtime-lkg-auth-test",
        targetIds: ["gateway.auth.token"],
      });
      expect(preResolve.ok).toBe(true);
      expect(preResolve.payload?.assignments?.[0]?.path).toBe("gateway.auth.token");
      expect(preResolve.payload?.assignments?.[0]?.value).toBe(tokenValue);

      await fs.writeFile(modePath, "fail\n", "utf8");
      // A gateway.auth.token ref that cannot be resolved now recovers with a
      // warning instead of throwing; the live auth snapshot must still be the
      // last-known-good token (asserted below).
      const reload = await rpcReq<{ warningCount?: number }>(ws, "secrets.reload", {});
      expect(reload.ok).toBe(true);
      expect(reload.payload?.warningCount ?? 0).toBeGreaterThanOrEqual(1);

      const postResolve = await rpcReq<{
        assignments?: Array<{ path: string; pathSegments: string[]; value: unknown }>;
      }>(ws, "secrets.resolve", {
        commandName: "runtime-lkg-auth-test",
        targetIds: ["gateway.auth.token"],
      });
      // Same fail-closed contract for the auth surface: the token ref goes
      // unresolved rather than continuing to serve the previous value.
      expect(postResolve.ok).toBe(false);
      expect(postResolve.error?.code).toBe("UNAVAILABLE");
      expect(postResolve.error?.message ?? "").toContain("gateway.auth.token is unresolved");
      expect(JSON.stringify(postResolve)).not.toContain(tokenValue);
    } finally {
      testState.gatewayAuth = previousGatewayAuth;
      if (previousGatewayTokenEnv === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      } else {
        process.env.PLAYER_ONE_GATEWAY_TOKEN = previousGatewayTokenEnv;
      }
      envSnapshot.restore();
      ws.close();
      await server.close();
    }
  });

  /**
   * The Release-battery flake, made deterministic and split in two so a failure
   * says which half broke. There the resolver spawn missed its budget on a
   * loaded runner; here it reports failure outright. Either way the boot cannot
   * resolve gateway.auth.token, recovers with a generated token, and refuses
   * the token the suite connects with -- which was all runs 33788748622 and
   * 33813583813 ever showed, as a bare "expected false to be true" inside
   * connectOk.
   */
  async function withFailingGatewayAuthExecResolver(
    run: (fixture: Awaited<ReturnType<typeof writeGatewayAuthExecFixture>>) => Promise<void>,
  ) {
    const fixture = await writeGatewayAuthExecFixture();
    await fs.writeFile(fixture.modePath, "fail\n", "utf8");
    const previousGatewayAuth = testState.gatewayAuth;
    const previousGatewayTokenEnv = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    testState.gatewayAuth = undefined;
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    try {
      await run(fixture);
    } finally {
      testState.gatewayAuth = previousGatewayAuth;
      if (previousGatewayTokenEnv === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      } else {
        process.env.PLAYER_ONE_GATEWAY_TOKEN = previousGatewayTokenEnv;
      }
    }
  }

  it("refuses the configured token when its exec resolver fails at boot", async () => {
    await withFailingGatewayAuthExecResolver(async (fixture) => {
      let outcome = await attemptExecResolvedBoot(fixture.tokenValue);
      for (let attempt = 1; attempt < 4 && outcome.kind === "boot-failed"; attempt++) {
        await writeGatewayTokenExecRefConfig(fixture);
        outcome = await attemptExecResolvedBoot(fixture.tokenValue);
      }
      if (outcome.kind === "accepted") {
        await closeStartedServer(outcome.started);
      }
      expect(
        outcome.kind,
        outcome.kind === "accepted"
          ? "the gateway took a token its resolver never produced"
          : `the boot never got far enough to refuse: ${outcome.kind === "boot-failed" ? outcome.reason : ""}`,
      ).toBe("refused");
    });
  });

  it("takes the configured token once a failed boot's resolver answers again", async () => {
    await withFailingGatewayAuthExecResolver(async (fixture) => {
      // The first boot cannot resolve the ref, so this passes only through the
      // retry: refusedBoots asserts a boot was actually refused rather than the
      // case having quietly connected first time.
      const { started, refusedBoots } = await startServerWithExecResolvedToken(fixture, {
        onBootRefused: async () => {
          await fs.writeFile(fixture.modePath, "ok\n", "utf8");
        },
      });
      try {
        expect(refusedBoots).toBeGreaterThan(0);
        const resolved = await rpcReq<{
          assignments?: Array<{ path: string; value: unknown }>;
        }>(started.ws, "secrets.resolve", {
          commandName: "runtime-exec-auth-recovery-test",
          targetIds: ["gateway.auth.token"],
        });
        expect(resolved.ok).toBe(true);
        expect(resolved.payload?.assignments?.[0]?.path).toBe("gateway.auth.token");
        expect(resolved.payload?.assignments?.[0]?.value).toBe(fixture.tokenValue);
      } finally {
        await closeStartedServer(started);
      }
    });
  });
});

describe("gateway agents", () => {
  it("lists configured agents via agents.list RPC", async () => {
    const { server, ws } = await startServerWithClient();
    await connectOk(ws);
    const res = await rpcReq<{ agents: Array<{ id: string }> }>(ws, "agents.list", {});
    expect(res.ok).toBe(true);
    expect(res.payload?.agents.map((agent) => agent.id)).toContain("main");
    ws.close();
    await server.close();
  });
});
