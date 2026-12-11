import fs from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { MINIMAL_TEST_GATEWAY_ENV, requestMinimalTestGateway } from "../canon/test-gateway-mode.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, parseConfigJson5 } from "../config/config.js";
import { resolveMainSessionKeyFromConfig, saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { drainSystemEvents, peekSystemEvents } from "../infra/system-events.js";
import { rawDataToString } from "../infra/ws.js";
import { resetLogger, setLoggerOverride } from "../logging.js";
import { closeOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { clearGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import {
  DEFAULT_AGENT_ID,
  normalizeMainKey,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { settleOffPathEntryWrites } from "../sessions/off-path-entry-writes.js";
import { captureEnv } from "../test-utils/env.js";
import { getDeterministicFreePortBlock } from "../test-utils/ports.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { buildDeviceAuthPayloadV3 } from "./device-auth.js";
import { PROTOCOL_VERSION } from "./protocol/index.js";
import type { GatewayServerOptions } from "./server.js";
import {
  agentCommand,
  cronIsolatedRun,
  embeddedRunMock,
  getReplyFromConfig,
  piSdkMock,
  resetTestPluginRegistry,
  sendWhatsAppMock,
  sessionStoreSaveDelayMs,
  setTestConfigRoot,
  testIsNixMode,
  testTailscaleWhois,
  testState,
  testTailnetIPv4,
} from "./test-helpers.mocks.js";

// Import lazily after test env/home setup so config/session paths resolve to test dirs.
// Keep one cached module per worker for speed.
let serverModulePromise: Promise<typeof import("./server.js")> | undefined;

async function getServerModule() {
  serverModulePromise ??= import("./server.js");
  return await serverModulePromise;
}

const GATEWAY_TEST_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
  "PLAYER_ONE_SKIP_GMAIL_WATCHER",
  "PLAYER_ONE_SKIP_CANVAS_HOST",
  "PLAYER_ONE_BUNDLED_PLUGINS_DIR",
  "PLAYER_ONE_SKIP_CHANNELS",
  "PLAYER_ONE_SKIP_PROVIDERS",
  "PLAYER_ONE_SKIP_CRON",
  MINIMAL_TEST_GATEWAY_ENV,
] as const;

let gatewayEnvSnapshot: ReturnType<typeof captureEnv> | undefined;
let tempHome: string | undefined;
let tempConfigRoot: string | undefined;
let suiteConfigRootSeq = 0;
let lastSyncedSessionStorePath: string | undefined;
let lastSyncedSessionConfigJson: string | undefined;

function resolveGatewayTestMainSessionKeys(): string[] {
  const resolved = resolveMainSessionKeyFromConfig();
  const keys = new Set<string>();
  if (resolved) {
    keys.add(resolved);
  }
  if (resolved !== "global") {
    const parsed = parseAgentSessionKey(resolved);
    const agentId = parsed?.agentId ?? DEFAULT_AGENT_ID;
    keys.add(`agent:${agentId}:main`);
    const configuredMainKey = normalizeMainKey(
      (testState.sessionConfig as { mainKey?: unknown } | undefined)?.mainKey as string | undefined,
    );
    keys.add(`agent:${agentId}:${configuredMainKey}`);
  }
  return [...keys];
}

function serializeGatewayTestSessionConfig(): string | undefined {
  if (!testState.sessionConfig) {
    return undefined;
  }
  return JSON.stringify(testState.sessionConfig);
}

function hasUnsyncedGatewayTestSessionConfig(): boolean {
  return (
    testState.sessionStorePath !== lastSyncedSessionStorePath ||
    serializeGatewayTestSessionConfig() !== lastSyncedSessionConfigJson
  );
}

async function persistTestSessionConfig(): Promise<void> {
  const configPaths = new Set<string>();
  if (process.env.PLAYER_ONE_CONFIG_PATH) {
    configPaths.add(process.env.PLAYER_ONE_CONFIG_PATH);
  }
  if (process.env.PLAYER_ONE_STATE_DIR) {
    configPaths.add(path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json"));
  }
  const parsedConfigs = new Map<string, Record<string, unknown>>();
  let preservedTemplateStore: string | undefined;
  for (const configPath of configPaths) {
    let config: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(configPath, "utf-8");
      const parsed = parseConfigJson5(raw);
      if (parsed.ok && parsed.parsed && typeof parsed.parsed === "object" && !Array.isArray(parsed.parsed)) {
        config = parsed.parsed as Record<string, unknown>;
      }
    } catch {
      config = {};
    }
    parsedConfigs.set(configPath, config);
    const session =
      config.session && typeof config.session === "object" && !Array.isArray(config.session)
        ? (config.session as Record<string, unknown>)
        : undefined;
    const existingStore = typeof session?.store === "string" ? session.store.trim() : "";
    if (!preservedTemplateStore && existingStore.includes("{agentId}")) {
      preservedTemplateStore = existingStore;
    }
  }
  const nextStoreValue =
    typeof testState.sessionStorePath === "string"
      ? preservedTemplateStore || testState.sessionStorePath
      : preservedTemplateStore;
  for (const configPath of configPaths) {
    const config = { ...parsedConfigs.get(configPath) };
    const session =
      config.session && typeof config.session === "object" && !Array.isArray(config.session)
        ? { ...(config.session as Record<string, unknown>) }
        : {};
    if (typeof nextStoreValue === "string" && nextStoreValue.trim().length > 0) {
      session.store = nextStoreValue;
    }
    if (testState.sessionConfig) {
      Object.assign(session, testState.sessionConfig);
    }
    config.session = session;
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  }
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  lastSyncedSessionStorePath = testState.sessionStorePath;
  lastSyncedSessionConfigJson = serializeGatewayTestSessionConfig();
}

export async function writeSessionStore(params: {
  entries: Record<string, Partial<SessionEntry>>;
  storePath?: string;
  agentId?: string;
  mainKey?: string;
}): Promise<void> {
  const storePath = params.storePath ?? testState.sessionStorePath;
  if (!storePath) {
    throw new Error("writeSessionStore requires testState.sessionStorePath");
  }
  const agentId = params.agentId ?? DEFAULT_AGENT_ID;
  const store: Record<string, Partial<SessionEntry>> = {};
  for (const [requestKey, entry] of Object.entries(params.entries)) {
    const rawKey = requestKey.trim();
    const storeKey =
      rawKey === "global" || rawKey === "unknown"
        ? rawKey
        : toAgentStoreSessionKey({
            agentId,
            requestKey,
            mainKey: params.mainKey,
          });
    store[storeKey] = entry;
  }
  // Seed the AUTHORITATIVE store, never the legacy import.
  //
  // Writing `sessions.json` and leaving the one-time legacy import to publish it is
  // a destructive, one-shot handover: `ensureSessionStoreMigrated` renames the file
  // to `.premigration.bak` the moment anything reads the path. Any concurrent read
  // therefore consumed the seed -- a still-settling run from the previous test
  // reaches `loadSessionEntry`, which resolves the store from LIVE config and so
  // lands on the store the current test has just published -- and the
  // `clearSessionStoreCacheForTest()` that used to follow the write then closed the
  // `:memory:` SQLite authority holding the imported rows. The handler answered
  // `session not found` (v0.3.193 tag battery, run 33989770615: `sessions.steer`
  // accepts dashboard follow-up messages). `rpcReq` below already carries the same
  // warning for the same reason.
  //
  // `saveSessionStore` writes the rows straight into SQLite, so the seed is
  // published by the call that returns it and no reader can consume it.
  const seedJson = JSON.stringify(store, null, 2);
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await saveSessionStore(storePath, store as Record<string, SessionEntry>, { skipMaintenance: true });
  // Keep the legacy file: it is the fallback the importer restores from if a suite
  // closes the database later. The migration marker `saveSessionStore` just wrote
  // keeps it inert until then.
  await fs.writeFile(storePath, seedJson, "utf-8");
  // Publish the path last, so that by the time the config names this store it
  // already holds the entries.
  await persistTestSessionConfig();
}

/**
 * Remove session-store fixture directories (the ones `testState.sessionStorePath`
 * pointed into). Reading or running a chat whose entry needs a correction (a
 * legacy entry with no session version, a superseded or per-token model pin)
 * answers first and writes the entry shortly after, under the store lock, which
 * creates `sessions.json.lock` in the fixture. Removing the fixture under that
 * write failed with ENOTEMPTY, so wait for those writes first
 * (sessions/off-path-entry-writes.ts). The retries cover the remaining
 * transient case of a writer this module does not own.
 */
export async function removeSessionStoreFixtures(dirs: readonly string[]): Promise<void> {
  await settleOffPathEntryWrites();
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })));
}

async function setupGatewayTestHome() {
  gatewayEnvSnapshot = captureEnv([...GATEWAY_TEST_ENV_KEYS]);
  tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-gateway-home-"));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
  delete process.env.PLAYER_ONE_CONFIG_PATH;
}

function applyGatewaySkipEnv(minimalGateway: boolean) {
  process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
  process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
  process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
  process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
  process.env.PLAYER_ONE_SKIP_PROVIDERS = "1";
  process.env.PLAYER_ONE_SKIP_CRON = "1";
  if (minimalGateway) {
    // Opt in through the canon writer, never a plain assignment: this runs
    // before EVERY gateway test, so an assignment would overwrite the explicit
    // off that `pnpm test:gateway:full-boot` (CI lane
    // `runtime-gateway-full-boot`) sets to make the whole lane boot the real
    // thing.
    requestMinimalTestGateway();
  } else {
    // A suite that named a system the minimal boot skips. Explicit, so it holds
    // in both lanes and against `requestMinimalTestGateway`'s default.
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
  }
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = tempHome
    ? path.join(tempHome, "player-one-test-no-bundled-extensions")
    : "player-one-test-no-bundled-extensions";
}

/**
 * `auto-reply/reply/queue/cleanup.ts` snapshots `resolveEmbeddedSessionLane` from
 * the `agents/pi-embedded.js` barrel into its default dependency object at import
 * time. This harness replaces that barrel with a `vi.mock` factory, and the module
 * graph can evaluate cleanup.ts before the factory has resolved, so it captures
 * `undefined` and every later session reset fails with
 * "queueCleanupDeps.resolveEmbeddedSessionLane is not a function". Repair the
 * binding through the module's own test seam.
 */
async function repairQueueCleanupDeps(): Promise<void> {
  const [{ __testing }, { resolveEmbeddedSessionLane }] = await Promise.all([
    import("../auto-reply/reply/queue/cleanup.js"),
    import("../agents/pi-embedded.js"),
  ]);
  __testing.setDepsForTests({ resolveEmbeddedSessionLane });
}

async function resetGatewayTestState(options: {
  uniqueConfigRoot: boolean;
  minimalGateway: boolean;
  /** Close the orchestration store and 1p.db before the wipe (see below). */
  closeStores: boolean;
}) {
  // Some tests intentionally use fake timers; ensure they don't leak into runtime suites.
  vi.useRealTimers();
  setLoggerOverride({ level: "silent", consoleLevel: "silent" });
  if (!tempHome) {
    throw new Error("resetGatewayTestState called before temp home was initialized");
  }
  applyGatewaySkipEnv(options.minimalGateway);
  const stateDir = process.env.PLAYER_ONE_STATE_DIR;
  if (stateDir) {
    // The orchestration store (`<stateDir>/jobs/orchestration.db`) and 1p.db
    // are process-wide singletons: an open connection outlives the file it was
    // opened on. Wiping the directory under a live handle leaves the previous
    // boot's rows readable through it, so the next boot found `coordinator-mem`
    // and `general-mem` already registered (provisioning skipped them) at roots
    // this wipe had just removed, and the Engram coordinator faulted both on
    // its 5 s tick with `memory_space_root_missing`, straight into the main
    // session's system-event queue (runtime-gateway-full-boot, the 0.3.223 and
    // 0.3.229 batteries; the reason read from an instrumented local run). Close
    // both with the wipe, so each boot starts from the empty registry its
    // empty state dir says it has.
    //
    // Not on every suite-scoped test, though: the suite scope wipes the state
    // dir before EVERY test while the suites register their rows once in
    // beforeAll (a phone line in openai-http, a labelled session in
    // sessions-send), and those rows only ever survived the per-test wipe
    // through the leak above. Closing the stores there made every phone turn
    // answer 401 (the 0.3.231 batteries). A suite that boots a gateway per test
    // and needs each boot to start from an empty registry opts in with
    // `freshStoresEachTest`; the suite's first reset always closes.
    if (options.closeStores) {
      closeOrchestrationDb();
    }
    await fs.rm(stateDir, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 25,
    });
    await fs.mkdir(stateDir, { recursive: true });
  }
  if (options.uniqueConfigRoot) {
    const suiteRoot = path.join(tempHome, ".player-one-test-suite");
    await fs.mkdir(suiteRoot, { recursive: true });
    tempConfigRoot = path.join(suiteRoot, `case-${suiteConfigRootSeq++}`);
    await fs.rm(tempConfigRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 25,
    });
    await fs.mkdir(tempConfigRoot, { recursive: true });
  } else {
    tempConfigRoot = path.join(tempHome, ".player-one-test");
    await fs.rm(tempConfigRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 25,
    });
    await fs.mkdir(tempConfigRoot, { recursive: true });
  }
  setTestConfigRoot(tempConfigRoot);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  resetTestPluginRegistry();
  clearGatewaySubagentRuntime();
  sessionStoreSaveDelayMs.value = 0;
  testTailnetIPv4.value = undefined;
  testTailscaleWhois.value = null;
  testState.gatewayBind = undefined;
  testState.gatewayAuth = { mode: "token", token: "test-gateway-token-1234567890" };
  testState.gatewayControlUi = undefined;
  testState.hooksConfig = undefined;
  testState.canvasHostPort = undefined;
  testState.legacyIssues = [];
  testState.legacyParsed = {};
  testState.migrationConfig = null;
  testState.migrationChanges = [];
  testState.cronEnabled = false;
  testState.cronStorePath = undefined;
  testState.sessionConfig = undefined;
  testState.sessionStorePath = undefined;
  testState.agentConfig = undefined;
  testState.agentsConfig = undefined;
  testState.bindingsConfig = undefined;
  testState.channelsConfig = undefined;
  testState.allowFrom = undefined;
  lastSyncedSessionStorePath = testState.sessionStorePath;
  lastSyncedSessionConfigJson = serializeGatewayTestSessionConfig();
  testIsNixMode.value = false;
  cronIsolatedRun.mockReset();
  cronIsolatedRun.mockResolvedValue({ status: "ok", summary: "ok" });
  agentCommand.mockReset();
  agentCommand.mockResolvedValue(undefined);
  getReplyFromConfig.mockReset();
  getReplyFromConfig.mockResolvedValue(undefined);
  sendWhatsAppMock.mockReset();
  sendWhatsAppMock.mockResolvedValue({ messageId: "msg-1", toJid: "jid-1" });
  embeddedRunMock.activeIds.clear();
  embeddedRunMock.abortCalls = [];
  embeddedRunMock.waitCalls = [];
  embeddedRunMock.waitResults.clear();
  for (const sessionKey of resolveGatewayTestMainSessionKeys()) {
    drainSystemEvents(sessionKey);
  }
  resetAgentRunContextForTest();
  await repairQueueCleanupDeps();
  const mod = await getServerModule();
  mod.__resetModelCatalogCacheForTest();
  piSdkMock.enabled = false;
  piSdkMock.discoverCalls = 0;
  piSdkMock.models = [];
}

async function cleanupGatewayTestHome(options: { restoreEnv: boolean }) {
  vi.useRealTimers();
  clearGatewaySubagentRuntime();
  resetLogger();
  if (options.restoreEnv) {
    gatewayEnvSnapshot?.restore();
    gatewayEnvSnapshot = undefined;
  }
  if (options.restoreEnv && tempHome) {
    await fs.rm(tempHome, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 25,
    });
    tempHome = undefined;
  }
  tempConfigRoot = undefined;
  if (options.restoreEnv) {
    suiteConfigRootSeq = 0;
  }
}

/**
 * @param options.minimalGateway Default true: the boot skips about forty side
 *   systems (`canon/test-gateway-mode.ts`). Pass `false` when the suite asserts
 *   on one of them -- the config reloader, the transcript listener, the agent
 *   event listener, Sentry, the session-input delivery service -- and say WHICH
 *   at the call site. The mode is never widened to keep a suite green; the suite
 *   opts out, one file at a time, so what a full boot is still for stays
 *   readable. Seven files did on 2026-09-04, when the mode started working.
 */
export function installGatewayTestHooks(options?: {
  scope?: "test" | "suite";
  minimalGateway?: boolean;
  /**
   * Suite scope only: close the orchestration store and 1p.db before each
   * test's state-dir wipe, so a gateway booted by the test starts from an
   * empty registry. Off by default because suite-scoped suites keep rows they
   * registered in beforeAll across their tests.
   */
  freshStoresEachTest?: boolean;
}) {
  const scope = options?.scope ?? "test";
  const minimalGateway = options?.minimalGateway ?? true;
  const freshStoresEachTest = options?.freshStoresEachTest ?? false;
  if (scope === "suite") {
    beforeAll(async () => {
      await setupGatewayTestHome();
      await resetGatewayTestState({ uniqueConfigRoot: false, minimalGateway, closeStores: true });
    });
    beforeEach(async () => {
      await resetGatewayTestState({ uniqueConfigRoot: false, minimalGateway, closeStores: freshStoresEachTest });
    }, 60_000);
    afterEach(async () => {
      await cleanupGatewayTestHome({ restoreEnv: false });
    });
    afterAll(async () => {
      await cleanupGatewayTestHome({ restoreEnv: true });
    });
    return;
  }

  beforeEach(async () => {
    await setupGatewayTestHome();
    await resetGatewayTestState({ uniqueConfigRoot: false, minimalGateway, closeStores: false });
  }, 60_000);

  afterEach(async () => {
    await cleanupGatewayTestHome({ restoreEnv: true });
  });
}

export async function getFreePort(): Promise<number> {
  return await getDeterministicFreePortBlock({ offsets: [0, 1, 2, 3, 4] });
}

export async function occupyPort(): Promise<{
  server: ReturnType<typeof createServer>;
  port: number;
}> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port });
    });
  });
}

type GatewayTestMessage = {
  type?: string;
  id?: string;
  ok?: boolean;
  event?: string;
  payload?: Record<string, unknown> | null;
  seq?: number;
  stateVersion?: Record<string, unknown>;
  [key: string]: unknown;
};

const CONNECT_CHALLENGE_NONCE_KEY = "__playerOneTestConnectChallengeNonce";
const CONNECT_CHALLENGE_TRACKED_KEY = "__playerOneTestConnectChallengeTracked";
type TrackedWs = WebSocket & Record<string, unknown>;

export function getTrackedConnectChallengeNonce(ws: WebSocket): string | undefined {
  const tracked = (ws as TrackedWs)[CONNECT_CHALLENGE_NONCE_KEY];
  return typeof tracked === "string" && tracked.trim().length > 0 ? tracked.trim() : undefined;
}

export function trackConnectChallengeNonce(ws: WebSocket): void {
  const trackedWs = ws as TrackedWs;
  if (trackedWs[CONNECT_CHALLENGE_TRACKED_KEY] === true) {
    return;
  }
  trackedWs[CONNECT_CHALLENGE_TRACKED_KEY] = true;
  ws.on("message", (data) => {
    try {
      const obj = JSON.parse(rawDataToString(data)) as GatewayTestMessage;
      if (obj.type !== "event" || obj.event !== "connect.challenge") {
        return;
      }
      const nonce = (obj.payload as { nonce?: unknown } | undefined)?.nonce;
      if (typeof nonce === "string" && nonce.trim().length > 0) {
        trackedWs[CONNECT_CHALLENGE_NONCE_KEY] = nonce.trim();
      }
    } catch {
      // ignore parse errors in nonce tracker
    }
  });
}

export function onceMessage<T extends GatewayTestMessage = GatewayTestMessage>(
  ws: WebSocket,
  filter: (obj: T) => boolean,
  // Full-suite runs can saturate the event loop (581+ files). Keep this high
  // enough to avoid flaky RPC timeouts, but still fail fast when a response
  // never arrives. Pass Number.POSITIVE_INFINITY for event-driven waits that
  // settle on the matching message or socket close.
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      reject(new Error("closed: socket already closed"));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      ws.off("message", handler);
      ws.off("close", closeHandler);
    };
    const closeHandler = (code: number, reason: Buffer) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`closed ${code}: ${reason.toString()}`));
    };
    const handler = (data: WebSocket.RawData) => {
      if (settled) {
        return;
      }
      const obj = JSON.parse(rawDataToString(data)) as T;
      if (filter(obj)) {
        settled = true;
        cleanup();
        resolve(obj);
      }
    };
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error("timeout"));
      }, timeoutMs);
      timer.unref?.();
    }
    ws.on("message", handler);
    ws.once("close", closeHandler);
  });
}

export async function startGatewayServer(port: number, opts?: GatewayServerOptions) {
  const mod = await getServerModule();
  const resolvedOpts = opts?.controlUiEnabled === undefined ? { ...opts, controlUiEnabled: false } : opts;
  return await mod.startGatewayServer(port, resolvedOpts);
}

async function startGatewayServerWithRetries(params: {
  port: number;
  opts?: GatewayServerOptions;
}): Promise<{ port: number; server: Awaited<ReturnType<typeof startGatewayServer>> }> {
  let port = params.port;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return {
        port,
        server: await startGatewayServer(port, params.opts),
      };
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (code !== "EADDRINUSE") {
        throw err;
      }
      port = await getFreePort();
    }
  }
  throw new Error("failed to start gateway server after retries");
}

async function waitForWebSocketOpen(ws: WebSocket, timeoutMs = 10_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws open")), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: unknown) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(new Error(`closed ${code}: ${reason.toString()}`));
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

async function openTrackedWebSocket(params: { port: number; headers?: Record<string, string> }): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}`, params.headers ? { headers: params.headers } : undefined);
  trackConnectChallengeNonce(ws);
  await waitForWebSocketOpen(ws);
  return ws;
}

export async function withGatewayServer<T>(
  fn: (ctx: { port: number; server: Awaited<ReturnType<typeof startGatewayServer>> }) => Promise<T>,
  opts?: { port?: number; serverOptions?: GatewayServerOptions },
): Promise<T> {
  const started = await startGatewayServerWithRetries({
    port: opts?.port ?? (await getFreePort()),
    opts: opts?.serverOptions,
  });
  try {
    return await fn({ port: started.port, server: started.server });
  } finally {
    await started.server.close();
  }
}

export async function createGatewaySuiteHarness(opts?: {
  port?: number;
  serverOptions?: GatewayServerOptions;
}): Promise<{
  port: number;
  server: Awaited<ReturnType<typeof startGatewayServer>>;
  openWs: (headers?: Record<string, string>) => Promise<WebSocket>;
  close: () => Promise<void>;
}> {
  const started = await startGatewayServerWithRetries({
    port: opts?.port ?? (await getFreePort()),
    opts: opts?.serverOptions,
  });
  return {
    port: started.port,
    server: started.server,
    openWs: async (headers?: Record<string, string>) => {
      return await openTrackedWebSocket({
        port: started.port,
        headers,
      });
    },
    close: async () => {
      await started.server.close();
    },
  };
}

export async function startServerWithClient(
  token?: string,
  opts?: GatewayServerOptions & { wsHeaders?: Record<string, string> },
) {
  const { wsHeaders, ...gatewayOpts } = opts ?? {};
  let port = await getFreePort();
  const envSnapshot = captureEnv(["PLAYER_ONE_GATEWAY_TOKEN"]);
  const prev = process.env.PLAYER_ONE_GATEWAY_TOKEN;
  if (typeof token === "string") {
    testState.gatewayAuth = { mode: "token", token };
  }
  const fallbackToken =
    token ??
    (typeof (testState.gatewayAuth as { token?: unknown } | undefined)?.token === "string"
      ? (testState.gatewayAuth as { token?: string }).token
      : undefined);
  if (fallbackToken === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
  } else {
    process.env.PLAYER_ONE_GATEWAY_TOKEN = fallbackToken;
  }

  const started = await startGatewayServerWithRetries({ port, opts: gatewayOpts });
  port = started.port;
  const server = started.server;

  const ws = await openTrackedWebSocket({ port, headers: wsHeaders });
  return { server, ws, port, prevToken: prev, envSnapshot };
}

export async function startConnectedServerWithClient(
  token?: string,
  opts?: GatewayServerOptions & { wsHeaders?: Record<string, string> },
) {
  const started = await startServerWithClient(token, opts);
  await connectOk(started.ws);
  return started;
}

type ConnectResponse = {
  type: "res";
  id: string;
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: { message?: string; code?: string; details?: unknown };
};

function resolveDefaultTestDeviceIdentityPath(params: {
  clientId: string;
  clientMode: string;
  platform: string;
  deviceFamily?: string;
  role: string;
}) {
  const safe =
    `${params.clientId}-${params.clientMode}-${params.platform}-${params.deviceFamily ?? "none"}-${params.role}`
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .toLowerCase();
  const suiteRoot = process.env.PLAYER_ONE_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  return path.join(suiteRoot, "test-device-identities", `${safe}.json`);
}

export async function readConnectChallengeNonce(ws: WebSocket, timeoutMs = 2_000): Promise<string | undefined> {
  const cached = getTrackedConnectChallengeNonce(ws);
  if (cached) {
    return cached;
  }
  trackConnectChallengeNonce(ws);
  try {
    const evt = await onceMessage<{
      type?: string;
      event?: string;
      payload?: Record<string, unknown> | null;
    }>(ws, (o) => o.type === "event" && o.event === "connect.challenge", timeoutMs);
    const nonce = (evt.payload as { nonce?: unknown } | undefined)?.nonce;
    if (typeof nonce === "string" && nonce.trim().length > 0) {
      (ws as TrackedWs)[CONNECT_CHALLENGE_NONCE_KEY] = nonce.trim();
      return nonce.trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function connectReq(
  ws: WebSocket,
  opts?: {
    token?: string;
    deviceToken?: string;
    bootstrapToken?: string;
    password?: string;
    /** An Arc app's credential (`apps/app-credential.ts`); pair it with `device: null` and `skipDefaultAuth`. */
    appCredential?: string;
    /** An instance token from the platform (`platform-token.ts`); pair it with `skipDefaultAuth`. Signed like the rest. */
    platformToken?: string;
    skipDefaultAuth?: boolean;
    minProtocol?: number;
    maxProtocol?: number;
    client?: {
      id: string;
      displayName?: string;
      version: string;
      platform: string;
      mode: string;
      deviceFamily?: string;
      modelIdentifier?: string;
      machineId?: string;
      instanceId?: string;
    };
    role?: string;
    scopes?: string[];
    caps?: string[];
    commands?: string[];
    permissions?: Record<string, boolean>;
    device?: {
      id: string;
      publicKey: string;
      signature: string;
      signedAt: number;
      nonce?: string;
    } | null;
    deviceIdentityPath?: string;
    skipConnectChallengeNonce?: boolean;
    timeoutMs?: number;
  },
): Promise<ConnectResponse> {
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID();
  const client = opts?.client ?? {
    id: GATEWAY_CLIENT_NAMES.TEST,
    version: "1.0.0",
    platform: "test",
    mode: GATEWAY_CLIENT_MODES.TEST,
  };
  const role = opts?.role ?? "operator";
  const defaultToken =
    opts?.skipDefaultAuth === true
      ? undefined
      : typeof (testState.gatewayAuth as { token?: unknown } | undefined)?.token === "string"
        ? ((testState.gatewayAuth as { token?: string }).token ?? undefined)
        : process.env.PLAYER_ONE_GATEWAY_TOKEN;
  const defaultPassword =
    opts?.skipDefaultAuth === true
      ? undefined
      : typeof (testState.gatewayAuth as { password?: unknown } | undefined)?.password === "string"
        ? ((testState.gatewayAuth as { password?: string }).password ?? undefined)
        : process.env.PLAYER_ONE_GATEWAY_PASSWORD;
  const token = opts?.token ?? defaultToken;
  const deviceToken = opts?.deviceToken?.trim() || undefined;
  const bootstrapToken = opts?.bootstrapToken?.trim() || undefined;
  const password = opts?.password ?? defaultPassword;
  // Same precedence the server uses to rebuild the signed payload
  // (`resolveSignatureToken` in handshake-auth-helpers.ts).
  const authTokenForSignature = token ?? deviceToken ?? bootstrapToken ?? opts?.platformToken;
  const requestedScopes = Array.isArray(opts?.scopes) ? opts.scopes : role === "operator" ? ["operator.admin"] : [];
  if (opts?.skipConnectChallengeNonce && opts?.device === undefined) {
    throw new Error("skipConnectChallengeNonce requires an explicit device override");
  }
  const connectChallengeNonce = opts?.device !== undefined ? undefined : await readConnectChallengeNonce(ws);
  const device = (() => {
    if (opts?.device === null) {
      return undefined;
    }
    if (opts?.device) {
      return opts.device;
    }
    if (!connectChallengeNonce) {
      throw new Error("missing connect.challenge nonce");
    }
    const identityPath =
      opts?.deviceIdentityPath ??
      resolveDefaultTestDeviceIdentityPath({
        clientId: client.id,
        clientMode: client.mode,
        platform: client.platform,
        deviceFamily: client.deviceFamily,
        role,
      });
    const identity = loadOrCreateDeviceIdentity(identityPath);
    const signedAtMs = Date.now();
    const payload = buildDeviceAuthPayloadV3({
      deviceId: identity.deviceId,
      clientId: client.id,
      clientMode: client.mode,
      role,
      scopes: requestedScopes,
      signedAtMs,
      token: authTokenForSignature ?? null,
      nonce: connectChallengeNonce,
      platform: client.platform,
      deviceFamily: client.deviceFamily,
    });
    return {
      id: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      signature: signDevicePayload(identity.privateKeyPem, payload),
      signedAt: signedAtMs,
      nonce: connectChallengeNonce,
    };
  })();
  ws.send(
    JSON.stringify({
      type: "req",
      id,
      method: "connect",
      params: {
        minProtocol: opts?.minProtocol ?? PROTOCOL_VERSION,
        maxProtocol: opts?.maxProtocol ?? PROTOCOL_VERSION,
        client,
        caps: opts?.caps ?? [],
        commands: opts?.commands ?? [],
        permissions: opts?.permissions ?? undefined,
        role,
        scopes: requestedScopes,
        auth:
          token ||
          password ||
          deviceToken ||
          bootstrapToken ||
          opts?.appCredential !== undefined ||
          opts?.platformToken !== undefined
            ? {
                token,
                deviceToken,
                bootstrapToken,
                password,
                appCredential: opts?.appCredential, // secret-scan-ok -- the wire field, not a value
                platformToken: opts?.platformToken, // secret-scan-ok -- the wire field, not a value
              }
            : undefined,
        device,
      },
    }),
  );
  const isResponseForId = (o: unknown): boolean => {
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      return false;
    }
    const rec = o as Record<string, unknown>;
    return rec.type === "res" && rec.id === id;
  };
  return await onceMessage<ConnectResponse>(ws, isResponseForId, opts?.timeoutMs);
}

export async function connectOk(ws: WebSocket, opts?: Parameters<typeof connectReq>[1]) {
  const res = await connectReq(ws, opts);
  // A refused connect used to read as a bare "expected false to be true" with
  // nothing about what the gateway objected to, so a flake here cost a lane two
  // hours and a wrong hypothesis (Release runs 33788748622 and 33813583813).
  // The gateway always sends a reason; put it in the assertion.
  expect(res.ok, `connect refused: ${res.error?.code ?? "unknown"}: ${res.error?.message ?? "(no message)"}`).toBe(
    true,
  );
  expect((res.payload as { type?: unknown } | undefined)?.type).toBe("hello-ok");
  return res.payload as { type: "hello-ok" };
}

export async function connectWebchatClient(params: {
  port: number;
  origin?: string;
  client?: NonNullable<Parameters<typeof connectReq>[1]>["client"];
}): Promise<WebSocket> {
  const origin = params.origin ?? `http://127.0.0.1:${params.port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}`, {
    headers: { origin },
  });
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for ws open")), 10_000);
    const onOpen = () => {
      clearTimeout(timer);
      ws.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      ws.off("open", onOpen);
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
  });
  await connectOk(ws, {
    client:
      params.client ??
      ({
        id: GATEWAY_CLIENT_NAMES.WEBCHAT,
        version: "1.0.0",
        platform: "test",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      } as NonNullable<Parameters<typeof connectReq>[1]>["client"]),
  });
  return ws;
}

export async function rpcReq<T extends Record<string, unknown>>(
  ws: WebSocket,
  method: string,
  params?: unknown,
  timeoutMs?: number,
) {
  if (hasUnsyncedGatewayTestSessionConfig()) {
    await persistTestSessionConfig();
  }
  // Runtime suites often mutate testState-backed config inputs between RPCs
  // while reusing one server instance. Flush only the config caches so the next
  // request observes the updated fixture. Do not reset the session store here:
  // Vitest uses an in-memory SQLite authority, so closing it after sessions.json
  // was migrated and renamed would erase the only live copy between RPCs.
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  const { randomUUID } = await import("node:crypto");
  const id = randomUUID();
  ws.send(JSON.stringify({ type: "req", id, method, params }));
  return await onceMessage<{
    type: "res";
    id: string;
    ok: boolean;
    payload?: T | null | undefined;
    error?: { message?: string; code?: string };
  }>(
    ws,
    (o) => {
      if (!o || typeof o !== "object" || Array.isArray(o)) {
        return false;
      }
      const rec = o as Record<string, unknown>;
      return rec.type === "res" && rec.id === id;
    },
    timeoutMs,
  );
}

/**
 * Resolve with the queued system events for a main session key.
 *
 * Pass `match` when waiting for a specific event: without it the first queued
 * batch wins, which races any unrelated system event the runtime emits first.
 */
export async function waitForSystemEvent(timeoutMs = 2000, opts?: { match?: (event: string) => boolean }) {
  const sessionKeys = resolveGatewayTestMainSessionKeys();
  const match = opts?.match;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sessionKey of sessionKeys) {
      const events = peekSystemEvents(sessionKey);
      if (events.length > 0 && (!match || events.some((event) => match(event)))) {
        return events;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for system event");
}
