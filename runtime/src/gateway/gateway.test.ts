import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearAllBootstrapSnapshots } from "../agents/bootstrap-cache.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import { clearGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import { captureEnv } from "../test-utils/env.js";
import { startGatewayServer } from "./server.js";
import {
  connectDeviceAuthReq,
  disconnectGatewayClient,
  connectGatewayClient,
  getFreeGatewayPort,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { installOpenAiResponsesMock } from "./test-helpers.openai-mock.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

let writeConfigFile: typeof import("../config/config.js").writeConfigFile;
let resolveConfigPath: typeof import("../config/config.js").resolveConfigPath;
let readConfigFileSnapshot: typeof import("../config/config.js").readConfigFileSnapshot;
// The repo-wide default (vitest.config.ts testTimeout), not the tighter 90s
// this file carried from June: these are FULL runtime boots, and since the
// chunk-23 flip (cdcf1ddd7) every boot also runs the Player One boot sequence
// (skills sync into the temp HOME, skill-catalog scan, agent provisioning).
// Measured in a contended 16-file batch on 2026-09-01: boot completed at
// +111s, blowing the 90s ceiling while the run itself was healthy.
const GATEWAY_E2E_TIMEOUT_MS = 120_000;
/**
 * The warm-up boot's budget. Not a race with anything: it is the ceiling that
 * turns a boot that never finishes into a message naming the warm-up, instead
 * of a case that reports a timeout on an assertion it never reached.
 */
const WARMUP_BOOT_BUDGET_MS = 600_000;
let gatewayTestSeq = 0;

function nextGatewayId(prefix: string): string {
  return `${prefix}-${process.pid}-${process.env.VITEST_POOL_ID ?? "0"}-${gatewayTestSeq++}`;
}

describe("gateway e2e", () => {
  beforeEach(() => {
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearSessionStoreCacheForTest();
    resetAgentRunContextForTest();
    clearAllBootstrapSnapshots();
    clearGatewaySubagentRuntime();
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearSessionStoreCacheForTest();
    resetAgentRunContextForTest();
    clearAllBootstrapSnapshots();
    clearGatewaySubagentRuntime();
  });

  // Teardown is owned by afterEach, never by a `finally` inside the test
  // body. When a test times out, vitest starts the next test while the
  // timed-out body keeps running in the background; a leaked `finally` that
  // called envSnapshot.restore() mid-flight repointed the NEXT test's
  // process.env, so its resolveConfigPath() read the worker-level test home
  // and died with ENOENT (measured 2026-09-01: the wizard case failed on
  // /tmp/player-one-test-home-*/.1p/1p.json after the e2e case
  // timed out in a contended batch). afterEach hooks are awaited before the
  // next test starts, and this cleanup awaits the pending boot itself, so
  // everything the test started is fully torn down first.
  let pendingCleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    const cleanup = pendingCleanup;
    pendingCleanup = null;
    if (cleanup) {
      await cleanup();
    }
  });

  beforeAll(async () => {
    ({ writeConfigFile, resolveConfigPath, readConfigFileSnapshot } = await import("../config/config.js"));
  });

  /**
   * Pay the process's cold-boot cost here, not inside a case with a clock on it.
   *
   * The FIRST full runtime boot in a worker is enormously more expensive than
   * every later one: in release 33892370199 this file's first case timed out at
   * 128563ms with its boot still going (`[skill-catalog] ready in 127168ms`,
   * against 526-568ms for the same init in sibling suites in the same run),
   * while the wizard case that ran straight afterwards -- in the same process,
   * booting TWO gateways -- finished in 1769ms. Reproduced on a 6-core box by
   * running the whole gateway lane under eight spinners plus a looping
   * typecheck: this case took 199820ms and the same init reported 178456ms and
   * 191287ms, while every other init in that run took 0.7-1.4s.
   *
   * Nothing about that cost belongs to what these cases assert, so a throwaway
   * boot absorbs it, in a hook whose own budget is a hang detector. Its home is
   * its own, and it is closed before any case runs.
   */
  beforeAll(async () => {
    const envSnapshot = captureEnv([
      "HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "PLAYER_ONE_SKIP_CHANNELS",
      "PLAYER_ONE_SKIP_GMAIL_WATCHER",
      "PLAYER_ONE_SKIP_CRON",
      "PLAYER_ONE_SKIP_CANVAS_HOST",
      "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
    ]);
    const warmHome = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-gw-warmup-home-"));
    process.env.HOME = warmHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(warmHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    const token = nextGatewayId("warmup-token");
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;
    const configDir = path.join(warmHome, ".1p");
    await fs.mkdir(configDir, { recursive: true });
    const workspaceDir = path.join(warmHome, "player-one");
    await fs.mkdir(workspaceDir, { recursive: true });
    // The same config the first case boots, so whatever the one-off cost
    // belongs to -- provider catalogue, agent provisioning, the skill trees --
    // is genuinely absorbed and not merely a boot of a different shape.
    const { baseUrl: openaiBaseUrl, restore } = installOpenAiResponsesMock();
    const mockProvider = buildMockOpenAiResponsesProvider(openaiBaseUrl);
    try {
      const started = await startGatewayWithClient({
        cfg: {
          agents: {
            list: [{ id: "dev" }],
            defaults: {
              workspace: workspaceDir,
              model: { primary: mockProvider.modelRef },
              models: {
                [mockProvider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
              },
            },
          },
          models: { mode: "replace", providers: { [mockProvider.providerId]: mockProvider.config } },
          gateway: { auth: { token } },
        },
        configPath: path.join(configDir, "1p.json"),
        token,
        clientDisplayName: "vitest-gateway-warmup",
      });
      await disconnectGatewayClient(started.client);
      await started.server.close({ reason: "gateway e2e warmup complete" });
    } finally {
      restore();
      // Same retry as the cases: the boot-time skills sync is fire-and-forget
      // and may still be copying into this home.
      await fs.rm(warmHome, { recursive: true, force: true, maxRetries: 120, retryDelay: 500 });
      envSnapshot.restore();
    }
  }, WARMUP_BOOT_BUDGET_MS);

  it("accepts a gateway agent request over ws and returns a run id", { timeout: GATEWAY_E2E_TIMEOUT_MS }, async () => {
    const envSnapshot = captureEnv([
      "HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "PLAYER_ONE_SKIP_CHANNELS",
      "PLAYER_ONE_SKIP_GMAIL_WATCHER",
      "PLAYER_ONE_SKIP_CRON",
      "PLAYER_ONE_SKIP_CANVAS_HOST",
      "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
    ]);

    const { baseUrl: openaiBaseUrl, restore } = installOpenAiResponsesMock();

    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-gw-mock-home-"));
    process.env.HOME = tempHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";

    const token = nextGatewayId("test-token");
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;

    const workspaceDir = path.join(tempHome, "player-one");
    await fs.mkdir(workspaceDir, { recursive: true });

    const configDir = path.join(tempHome, ".1p");
    await fs.mkdir(configDir, { recursive: true });
    const configPath = path.join(configDir, "1p.json");
    const mockProvider = buildMockOpenAiResponsesProvider(openaiBaseUrl);

    const cfg = {
      agents: {
        // The registration-authority gate rejects a session key whose agent is
        // not in agents.list, so "dev" has to be registered explicitly.
        list: [{ id: "dev" }],
        defaults: {
          workspace: workspaceDir,
          model: { primary: mockProvider.modelRef },
          models: {
            [mockProvider.modelRef]: {
              params: {
                transport: "sse",
                openaiWsWarmup: false,
              },
            },
          },
        },
      },
      models: {
        mode: "replace",
        providers: {
          [mockProvider.providerId]: mockProvider.config,
        },
      },
      gateway: { auth: { token } },
    };

    // The cleanup is registered BEFORE the first await on the boot and it
    // awaits the boot itself, so a test that times out mid-boot is still
    // fully torn down (server closed, env restored) before the next test
    // starts.
    const startPromise = startGatewayWithClient({
      cfg,
      configPath,
      token,
      clientDisplayName: "vitest-mock-openai",
    });
    pendingCleanup = async () => {
      try {
        const started = await startPromise.catch(() => null);
        if (started) {
          await disconnectGatewayClient(started.client);
          await started.server.close({ reason: "mock openai test complete" });
        }
      } finally {
        // Retried: the boot-time skills sync (player-one-boot.ts, fire-and-forget
        // by design) may still be copying the bundled skill trees into this
        // mock HOME when teardown runs -- the copy is bounded, so retrying
        // the sweep wins once it finishes. Surfaced when the install
        // idempotency fix let these boots complete (deploy-63 class).
        await fs.rm(tempHome, { recursive: true, force: true, maxRetries: 120, retryDelay: 500 });
        restore();
        envSnapshot.restore();
      }
    };

    const { client } = await startPromise;
    const sessionKey = "agent:dev:mock-openai";

    const runId = nextGatewayId("run");
    const payload = await client.request<{
      status?: unknown;
      runId?: unknown;
    }>(
      "agent",
      {
        sessionKey,
        idempotencyKey: `idem-${runId}`,
        message: "Reply with ok.",
        deliver: false,
      },
      { expectFinal: false },
    );

    expect(payload?.status).toBe("accepted");
    expect(typeof payload?.runId).toBe("string");
  });

  it("runs wizard over ws and writes auth token config", { timeout: GATEWAY_E2E_TIMEOUT_MS }, async () => {
    const envSnapshot = captureEnv([
      "HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "PLAYER_ONE_SKIP_CHANNELS",
      "PLAYER_ONE_SKIP_GMAIL_WATCHER",
      "PLAYER_ONE_SKIP_CRON",
      "PLAYER_ONE_SKIP_CANVAS_HOST",
      "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
    ]);

    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;

    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-wizard-home-"));
    process.env.HOME = tempHome;
    delete process.env.PLAYER_ONE_STATE_DIR;
    delete process.env.PLAYER_ONE_CONFIG_PATH;

    // Reverse-order teardown, run by the suite's afterEach so it completes
    // before the next test starts even when this test times out mid-flight.
    const cleanups: Array<() => Promise<void> | void> = [];
    pendingCleanup = async () => {
      for (const fn of cleanups.splice(0).toReversed()) {
        await fn();
      }
    };
    cleanups.push(() => envSnapshot.restore());
    cleanups.push(async () => {
      // Retried: the boot-time skills sync (player-one-boot.ts, fire-and-forget
      // by design) may still be copying the bundled skill trees into this
      // mock HOME when teardown runs -- the copy is bounded, so retrying
      // the sweep wins once it finishes. Surfaced when the install
      // idempotency fix let these boots complete (deploy-63 class).
      await fs.rm(tempHome, { recursive: true, force: true, maxRetries: 120, retryDelay: 500 });
    });

    const wizardToken = nextGatewayId("wiz-token");
    const port = await getFreeGatewayPort();
    let wizardServer: Awaited<ReturnType<typeof startGatewayServer>> | null = null;
    let wizardClient: Awaited<ReturnType<typeof connectGatewayClient>> | null = null;
    cleanups.push(async () => {
      if (wizardClient) {
        await disconnectGatewayClient(wizardClient);
      }
      if (wizardServer) {
        await wizardServer.close({ reason: "wizard e2e cleanup" });
      }
    });
    const server = await startGatewayServer(port, {
      bind: "loopback",
      auth: { mode: "token", token: wizardToken },
      controlUiEnabled: false,
      wizardRunner: async (_opts, _runtime, prompter) => {
        await prompter.intro("Wizard E2E");
        await prompter.note("write token");
        const token = await prompter.text({ message: "token" });
        // As the real setup wizard does (`wizard/setup.ts`): from the config as read, never a naked object. A full boot
        // writes the turn limit to a fresh home's config at its first start (`turn-limit-seed.ts`, #228), and a write
        // with no source baseline is refused once a config file exists (A-1125-33: this test went red on it).
        const snapshot = await readConfigFileSnapshot();
        await writeConfigFile({
          ...snapshot.config,
          gateway: { ...snapshot.config.gateway, auth: { mode: "token", token: token } },
        });
        await prompter.outro("ok");
      },
    });
    wizardServer = server;

    const client = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: wizardToken,
      clientDisplayName: "vitest-wizard",
    });
    wizardClient = client;

    // The first start's turn limit seed is a boot job; the wizard starts once it has written, so the two never race.
    const seeded = async () => {
      try {
        return Boolean(
          JSON.parse(await fs.readFile(resolveConfigPath(), "utf8"))?.agents?.defaults?.maxConcurrentTurns,
        );
      } catch {
        return false;
      }
    };
    for (let waited = 0; !(await seeded()) && waited < 30_000; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    {
      const start = await client.request<{
        sessionId?: string;
        done: boolean;
        status: "running" | "done" | "cancelled" | "error";
        step?: {
          id: string;
          type: "note" | "select" | "text" | "confirm" | "multiselect" | "progress";
        };
        error?: string;
      }>("wizard.start", { mode: "local" });
      const sessionId = start.sessionId;
      expect(typeof sessionId).toBe("string");

      let next = start;
      let didSendToken = false;
      while (!next.done) {
        const step = next.step;
        if (!step) {
          throw new Error("wizard missing step");
        }
        const value = step.type === "text" ? wizardToken : null;
        if (step.type === "text") {
          didSendToken = true;
        }
        next = await client.request("wizard.next", {
          sessionId,
          answer: { stepId: step.id, value },
        });
      }

      expect(didSendToken).toBe(true);
      expect(next.status).toBe("done");

      const parsed = JSON.parse(await fs.readFile(resolveConfigPath(), "utf8"));
      const token = (parsed as Record<string, unknown>)?.gateway as Record<string, unknown> | undefined;
      expect((token?.auth as { token?: string } | undefined)?.token).toBe(wizardToken);
      // What the boot wrote is kept by the wizard's write.
      expect(
        (parsed as { agents?: { defaults?: { maxConcurrentTurns?: unknown } } }).agents?.defaults?.maxConcurrentTurns,
      ).toEqual(expect.any(Number));
    }

    // Happy-path close of the wizard server, then null the slots so the
    // afterEach cleanup does not close them a second time.
    wizardClient = null;
    wizardServer = null;
    await disconnectGatewayClient(client);
    await server.close({ reason: "wizard e2e complete" });

    const port2 = await getFreeGatewayPort();
    const server2 = await startGatewayServer(port2, {
      bind: "loopback",
      controlUiEnabled: false,
    });
    cleanups.push(async () => {
      await server2.close({ reason: "wizard auth verify" });
    });
    const resNoToken = await connectDeviceAuthReq({
      url: `ws://127.0.0.1:${port2}`,
    });
    expect(resNoToken.ok).toBe(false);
    expect(resNoToken.error?.message ?? "").toContain("unauthorized");

    const resToken = await connectDeviceAuthReq({
      url: `ws://127.0.0.1:${port2}`,
      token: wizardToken,
    });
    expect(resToken.ok).toBe(true);
  });
});
