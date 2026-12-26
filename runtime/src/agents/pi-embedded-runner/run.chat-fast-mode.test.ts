/**
 * A chat's fast mode switch through the runner itself: the account it starts on asks for fast, and one it moves to
 * after a limit does not. The accounts, their order and the move are real; only the model call is replaced.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";

const attempts = vi.hoisted(() => [] as Array<{ account?: string; fastMode?: boolean }>);

vi.mock("./run/attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run/attempt.js")>()),
  runEmbeddedAttempt: async (params: { authProfileId?: string; fastMode?: boolean }) => {
    attempts.push({ account: params.authProfileId, fastMode: params.fastMode });
    return attempts.length === 1
      ? makeAttemptResult({ assistantTexts: [], promptError: new Error("429 rate_limit_error: rate limit reached") })
      : makeAttemptResult({ assistantTexts: ["ok"] });
  },
}));
vi.mock("../models-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../models-config.js")>()),
  ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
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
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: "anthropic-messages",
      provider,
      baseUrl: `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
    },
    error: undefined,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  }),
}));

const { runEmbeddedPiAgent } = await import("./run.js");

const FIRST = "anthropic:first";
const SECOND = "anthropic:second";
const SESSION_KEY = "agent:main:fast-chat";

describe("a chat's fast mode switch when the run moves to another account", () => {
  let dir = "";
  let cfg: PlayerOneConfig;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-chat-fast-mode-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    clearSessionStoreCacheForTest();
    cfg = { session: { store: path.join(dir, "sessions.json") } } as PlayerOneConfig;
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [FIRST]: { type: "api_key", provider: "anthropic", key: "sk-first" }, // secret-scan-ok: test fixture
          [SECOND]: { type: "api_key", provider: "anthropic", key: "sk-second" }, // secret-scan-ok: test fixture
        },
        accountPlace: { [FIRST]: "routable", [SECOND]: "routable" },
      },
      dir,
    );
    clearRuntimeAuthProfileStoreSnapshots();
    attempts.length = 0;
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["on", { fastMode: true, fastModeCostShown: true as const }, { chatFastMode: true as const }, [true, undefined]],
    ["on from before its cost was shown", { fastMode: true }, { chatFastMode: true as const }, [undefined, undefined]],
    ["turned off before the run started", { fastMode: false }, { chatFastMode: true as const }, [false, false]],
    ["off", { fastMode: false }, { fastMode: false }, [false, false]],
  ])("with the switch %s", async (_name, row, handed, expected) => {
    await upsertSessionStoreEntry({
      storePath: path.join(dir, "sessions.json"),
      sessionKey: SESSION_KEY,
      entry: {
        sessionId: "s-fast",
        updatedAt: Date.now(),
        ...row,
        authProfileOverride: FIRST,
        authProfileOverrideSource: "auto",
      },
    });

    await runEmbeddedPiAgent({
      sessionId: "s-fast",
      sessionKey: SESSION_KEY,
      sessionFile: path.join(dir, "s-fast.jsonl"),
      workspaceDir: dir,
      agentDir: dir,
      config: cfg,
      prompt: "hello",
      provider: "anthropic",
      model: "claude-fable-5-2",
      authProfileId: FIRST,
      authProfileIdSource: "auto",
      timeoutMs: 10_000,
      runId: "run-fast",
      ...handed,
    });

    expect(attempts).toEqual([
      { account: FIRST, fastMode: expected[0] },
      { account: SECOND, fastMode: expected[1] },
    ]);
  });
});
