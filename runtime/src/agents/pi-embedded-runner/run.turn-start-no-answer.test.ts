import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store.js";
import { getStuckTurnNotice, resetDiagnosticStateForTest, startDiagnosticHeartbeat } from "../../logging/diagnostic.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import { resetModelsJsonReadyCacheForTest } from "../models-config.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";

const seen = vi.hoisted(() => ({ attempts: 0, catalogRuns: 0, silent: false, modelFound: true, answer: () => {} }));

vi.mock("./run/attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run/attempt.js")>()),
  runEmbeddedAttempt: async () => {
    seen.attempts += 1;
    return makeAttemptResult({ assistantTexts: ["ok"] });
  },
}));
vi.mock("../../plugins/provider-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-discovery.js")>()),
  resolvePluginDiscoveryProviders: (): ProviderPlugin[] => [
    {
      id: "slow-router",
      label: "Slow router",
      auth: [],
      catalog: {
        order: "simple",
        run: async () => {
          seen.catalogRuns += 1;
          if (seen.silent) {
            await new Promise<void>((resolve) => (seen.answer = resolve));
          }
          return null;
        },
      },
    },
  ],
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({ getGlobalHookRunner: vi.fn(() => undefined) }));
vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({ dispose: async () => undefined })),
}));
vi.mock("../runtime-plugins.js", () => ({ ensureRuntimePluginsLoaded: vi.fn() }));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
  resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
  readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
}));
vi.mock("./model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => {
    if (!seen.modelFound) {
      throw new Error("the model lookup failed");
    }
    return {
      model: {
        id: modelId,
        name: modelId,
        api: "anthropic-messages",
        provider,
        baseUrl: "https://example.com",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 4096,
      },
      error: undefined,
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    };
  },
}));

const { runEmbeddedPiAgent } = await import("./run.js");

let dir = "";
let cfg: PlayerOneConfig;
const realTick = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "start-stall-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
  recheckAuthSingleStoreEnabled();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  clearSessionStoreCacheForTest();
  resetModelsJsonReadyCacheForTest();
  resetDiagnosticStateForTest();
  cfg = { session: { store: path.join(dir, "sessions.json") } } as PlayerOneConfig;
  saveAuthProfileStore(
    {
      version: 1,
      profiles: { "anthropic:one": { type: "api_key", provider: "anthropic", key: "sample-key" } }, // secret-scan-ok
      accountPlace: { "anthropic:one": "routable" },
    },
    dir,
  );
  clearRuntimeAuthProfileStoreSnapshots();
  Object.assign(seen, { attempts: 0, catalogRuns: 0, silent: false, modelFound: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  resetDiagnosticStateForTest();
  vi.useRealTimers();
  clearRuntimeAuthProfileStoreSnapshots();
  clearSessionStoreCacheForTest();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  recheckAuthSingleStoreEnabled();
  fs.rmSync(dir, { recursive: true, force: true });
});

const realSetTimeout = globalThis.setTimeout;
let runs = 0;

function start(chat: string, goesOn = false) {
  const turn = { outcome: "running", key: `agent:main:${chat}` };
  runs += 1;
  void runEmbeddedPiAgent({
    sessionId: `s-${chat}`,
    sessionKey: turn.key,
    sessionFile: path.join(dir, `${chat}.jsonl`),
    workspaceDir: dir,
    agentDir: dir,
    config: cfg,
    prompt: "hello",
    provider: "anthropic",
    model: "claude-opus-5-5",
    timeoutMs: 60_000,
    runId: `run-${runs}`,
    ...(goesOn ? { resumeFailedTurn: true } : {}),
  }).then(
    () => (turn.outcome = "answered"),
    (error: unknown) => (turn.outcome = String(error)),
  );
  return turn;
}

/** Moves the clock on, with real turns of the event loop between for the file reads the start makes. */
async function advance(ms: number, done: () => boolean = () => false) {
  for (let passed = 0; passed < ms && !done(); passed += 1_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 20; i += 1) {
      await realTick();
    }
  }
}

/** Waits in real time, for the file reads a turn makes, while the clock moves on a little at each look. */
async function settled(...turns: Array<{ outcome: string }>) {
  const giveUpAt = performance.now() + 20_000;
  while (turns.some((turn) => turn.outcome === "running") && performance.now() < giveUpAt) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

const MINUTE = 60_000;

describe("a turn that waits before its first request", () => {
  beforeEach(() => startDiagnosticHeartbeat({ diagnostics: { enabled: false } }));

  it("is called stuck after five minutes, as one that has not started, until it goes on", async () => {
    seen.silent = true;
    const turn = start("chat");
    await advance(4 * MINUTE);
    expect(seen.catalogRuns).toBe(1);
    expect(getStuckTurnNotice(turn.key)).toBeNull();
    await advance(2 * MINUTE);
    expect(getStuckTurnNotice(turn.key)).toMatchObject({ starting: true });
    expect(turn.outcome).toBe("running");

    seen.answer();
    await settled(turn);
    expect(turn.outcome).toBe("answered");
    expect(getStuckTurnNotice(turn.key)).toBeNull();
  });

  it("is not said to be unstarted when it goes on after a fallback", async () => {
    seen.silent = true;
    const turn = start("chat", true);
    await advance(6 * MINUTE);
    expect(seen.catalogRuns).toBe(1);
    expect(getStuckTurnNotice(turn.key)).toBeNull();

    seen.answer();
    await settled(turn);
    expect(turn.outcome).toBe("answered");
  });

  it.each([{ modelFound: true }, { modelFound: false }])("is not called stuck once it is over (%o)", async (found) => {
    Object.assign(seen, found);
    const turn = start("chat");
    await settled(turn);
    expect(turn.outcome).toContain(found.modelFound ? "answered" : "the model lookup failed");
    await advance(12 * MINUTE);
    expect(getStuckTurnNotice(turn.key)).toBeNull();
  });
});
