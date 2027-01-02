import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { recheckAuthSingleStoreEnabled, resolveAuthStorePath } from "../auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import {
  ACCOUNTS_UNREADABLE_MESSAGE,
  ACCOUNTS_UNREADABLE_TITLE,
  isModelFallbackFailureError,
} from "../model-fallback-failure.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { flushRouterCaches } from "../routing/router.js";
import { setRoutingDbPathForTests } from "../routing/store.js";

vi.mock("../../plugins/hook-runner-global.js", () => ({ getGlobalHookRunner: vi.fn(() => undefined) }));
vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({ dispose: async () => undefined })),
}));
vi.mock("../runtime-plugins.js", () => ({ ensureRuntimePluginsLoaded: vi.fn() }));

const { runEmbeddedPiAgent } = await import("./run.js");

describe("runEmbeddedPiAgent when no model resolves and the accounts store is unreadable", () => {
  let dir = "";
  let cfg: PlayerOneConfig;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-unreadable-accounts-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    clearSessionStoreCacheForTest();
    flushRouterCaches();
    cfg = { session: { store: path.join(dir, "sessions.json") } } as PlayerOneConfig;
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setProvidersDbPathForTests(null);
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports unreadable accounts instead of No model provider is connected on a trial-only install", async () => {
    upsertProvider({ id: "player-one-trial", type: "player-one-trial", enabled: true, discovery: false }, "plan-check");
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "player-one-trial:plan-free-trial": {
          type: "api_key",
          provider: "player-one-trial",
          key: "sk-trial-fixture", // secret-scan-ok: inert fixture
        },
      },
    });
    const authFile = resolveAuthStorePath();
    const intact = fs.readFileSync(authFile, "utf8");
    fs.writeFileSync(authFile, "{ damaged", "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();

    try {
      const caught = await runEmbeddedPiAgent({
        sessionId: "s-unreadable",
        sessionKey: "agent:main:unreadable",
        sessionFile: path.join(dir, "s-unreadable.jsonl"),
        workspaceDir: dir,
        agentDir: dir,
        config: cfg,
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-unreadable",
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(isModelFallbackFailureError(caught)).toBe(true);
      if (isModelFallbackFailureError(caught)) {
        expect(caught.presentation.title).toBe(ACCOUNTS_UNREADABLE_TITLE);
        expect(caught.presentation.message).toBe(ACCOUNTS_UNREADABLE_MESSAGE);
      }
    } finally {
      fs.writeFileSync(authFile, intact, "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    }
  });

  it("keeps No model provider is connected when the store is readable and empty", async () => {
    saveAuthProfileStore({ version: 1, profiles: {} });
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();

    const caught = await runEmbeddedPiAgent({
      sessionId: "s-empty",
      sessionKey: "agent:main:empty",
      sessionFile: path.join(dir, "s-empty.jsonl"),
      workspaceDir: dir,
      agentDir: dir,
      config: cfg,
      prompt: "hello",
      timeoutMs: 10_000,
      runId: "run-empty",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      expect(caught.presentation.title).toBe("No model provider is connected");
    }
  });
});
