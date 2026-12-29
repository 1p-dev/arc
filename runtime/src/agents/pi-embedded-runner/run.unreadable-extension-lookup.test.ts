/**
 * A run looks its model up in a registry that leaves out a provider whose extension can't be read. When the list turns
 * unreadable while a turn on a picked account waits for its chat's lane, the turn stops on the pick: its model is not
 * taken for one that doesn't exist, and no other model answers. The walk, the run and the lookup are the real ones.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import { isModelFallbackFailureError } from "../model-fallback-failure.js";
import { runWithModelFallback, shouldPromoteFallback } from "../model-fallback.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolveSessionLane } from "./lanes.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";

const seen = vi.hoisted(() => ({
  accounts: [] as Array<string | undefined>,
  markUnavailable: vi.fn(),
}));

vi.mock("./run/attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run/attempt.js")>()),
  runEmbeddedAttempt: async (params: { authProfileId?: string }) => {
    seen.accounts.push(params.authProfileId);
    return makeAttemptResult({ assistantTexts: ["ok"] });
  },
}));
vi.mock("../routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/router.js")>()),
  markRouteModelUnavailable: seen.markUnavailable,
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

const { runEmbeddedPiAgent } = await import("./run.js");

const PICKED = "anthropic:picked";
const OTHER = "anthropic:other";
const SESSION_KEY = "agent:main:lookup-after-wait";
const MODEL = "claude-opus-5-6";

describe("the model lookup of a turn on a picked account whose provider's extension can't be read", () => {
  let dir = "";
  let cfg: PlayerOneConfig;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "unreadable-extension-lookup-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    clearSessionStoreCacheForTest();
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: {} }));
    cfg = { session: { store: path.join(dir, "sessions.json") } } as PlayerOneConfig;
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [PICKED]: { type: "api_key", provider: "anthropic", key: "sk-picked" }, // secret-scan-ok
          [OTHER]: { type: "api_key", provider: "anthropic", key: "sk-other" }, // secret-scan-ok
          "openai:live": { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [PICKED]: "routable", [OTHER]: "routable", "openai:live": "routable" },
      },
      dir,
    );
    clearRuntimeAuthProfileStoreSnapshots();
    await upsertSessionStoreEntry({
      storePath: path.join(dir, "sessions.json"),
      sessionKey: SESSION_KEY,
      entry: { sessionId: "s-lookup", updatedAt: Date.now() },
    });
    seen.accounts = [];
    seen.markUnavailable.mockClear();
    setProviderExtensionInstalledStateResolver(() => "installed");
  });

  afterEach(() => {
    setProviderExtensionInstalledStateResolver(undefined);
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The turn waits behind another one in its chat; `meanwhile` runs before it gets the lane. */
  async function runBehindAnotherTurn(
    turn: { pickedProfileId?: string; given: string; source: "auto" | "user" },
    meanwhile: () => void,
  ) {
    const models: string[] = [];
    let release = () => {};
    const busy = enqueueCommandInLane(
      resolveSessionLane(SESSION_KEY),
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    let queued = () => {};
    const isQueued = new Promise<void>((resolve) => (queued = resolve));
    const walk = runWithModelFallback<unknown>({
      cfg,
      provider: "anthropic",
      model: MODEL,
      agentDir: dir,
      ...(turn.pickedProfileId ? { pickedProfileId: turn.pickedProfileId } : {}),
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (provider, model, options) => {
        models.push(`${provider}/${model}`);
        if (provider !== "anthropic") {
          return "another model answered";
        }
        return await runEmbeddedPiAgent({
          sessionId: "s-lookup",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(dir, "s-lookup.jsonl"),
          workspaceDir: dir,
          agentDir: dir,
          config: cfg,
          prompt: "hello",
          provider,
          model,
          authProfileId: turn.given,
          authProfileIdSource: turn.source,
          ...(options?.pickedAccountId ? { pickedAccountId: options.pickedAccountId } : {}),
          onQueued: () => queued(),
          timeoutMs: 10_000,
          runId: "run-lookup",
        });
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await isQueued;
    meanwhile();
    release();
    await busy;
    return { error: await walk, models };
  }

  const turnUnreadable = () =>
    setProviderExtensionInstalledStateResolver((id) => (id === "anthropic" ? "unknown" : "installed"));

  it("finds the model and runs on the pick while the list can be read", async () => {
    const { error, models } = await runBehindAnotherTurn(
      { pickedProfileId: PICKED, given: PICKED, source: "auto" },
      () => {},
    );
    expect(error).toBeUndefined();
    expect(models).toEqual([`anthropic/${MODEL}`]);
    expect(seen.accounts).toEqual([PICKED]);
  });

  it.each([
    { label: "the picked account itself", pickedProfileId: PICKED, given: PICKED, source: "auto" as const },
    { label: "another account Arc placed it on", pickedProfileId: PICKED, given: OTHER, source: "auto" as const },
    { label: "the pick as a person's own alone", pickedProfileId: undefined, given: PICKED, source: "user" as const },
  ])("stops on the pick when the run was given $label", async ({ pickedProfileId, given, source }) => {
    const { error, models } = await runBehindAnotherTurn(
      { ...(pickedProfileId ? { pickedProfileId } : {}), given, source },
      turnUnreadable,
    );
    expect(models).toEqual([`anthropic/${MODEL}`]);
    expect(seen.accounts).toEqual([]);
    if (!isModelFallbackFailureError(error)) {
      throw new Error(`the turn didn't stop: ${String(error)}`);
    }
    expect(error.attempts.map((entry) => entry.code)).toEqual(["extension_state_unreadable"]);
    expect(shouldPromoteFallback(error.attempts)).toBe(false);
    expect(seen.markUnavailable).not.toHaveBeenCalled();
  });

  it("control: with no pick, the model isn't found and the next one answers", async () => {
    const { error, models } = await runBehindAnotherTurn({ given: OTHER, source: "auto" }, turnUnreadable);
    expect(error).toBeUndefined();
    expect(models).toEqual([`anthropic/${MODEL}`, "openai/gpt-5.5"]);
    expect(seen.accounts).toEqual([]);
  });
});
