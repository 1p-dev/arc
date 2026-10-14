/**
 * Boot-time event wiring (chunk 20 pins, 2026-08-30).
 *
 * `initializePluginEvents` and `getReindexSchedulerStats` had no suite at all,
 * and this function is what decides -- once per process -- which sinks see
 * every domain event, whether the workspace watcher runs, and whether the
 * indexer is told to catch up on what changed while the runtime was down.
 * Called twice it must do nothing the second time: two bus initialisations mean
 * two of every sink, and every event indexed twice.
 *
 * The event-bus, publisher and watcher modules are doubled at the REAL runtime
 * modules rather than at their `player-one/plugin-sdk/*` seams, so the same doubles
 * bite after this module moves and imports them directly. `createSearchIndexerSink`
 * is deliberately NOT doubled: its specifier changed with the move, and it answers honestly for both cases here -- null with no
 * indexer configured, a sink with one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV } from "../../runtime/src/canon/env-names.js";

const bus = vi.hoisted(() => ({
  initializeDomainEventBus: vi.fn(),
  registerDomainEventSink: vi.fn(),
}));
const publishers = vi.hoisted(() => ({
  emitAgentsUpdated: vi.fn(),
  emitSkillsUpdated: vi.fn(),
}));
const watcher = vi.hoisted(() => ({
  stop: vi.fn(),
  stats: vi.fn(() => ({ watched: 3, pending: 0 })),
  startWorkspaceWatcher: vi.fn(),
}));

vi.mock("../../runtime/src/infra/domain-events/bus.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/domain-events/bus.js")>()),
  initializeDomainEventBus: bus.initializeDomainEventBus,
  registerDomainEventSink: bus.registerDomainEventSink,
}));
vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/domain-events/publishers.js")>()),
  emitAgentsUpdated: publishers.emitAgentsUpdated,
  emitSkillsUpdated: publishers.emitSkillsUpdated,
}));
vi.mock("../../runtime/src/infra/domain-events/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/domain-events/store.js")>()),
  createDomainEventStoreSink: () => ({ name: "store-sink" }),
}));
vi.mock("../../runtime/src/events/workspace-watcher.js", () => ({
  startWorkspaceWatcher: watcher.startWorkspaceWatcher,
}));
vi.mock("../../runtime/src/events/workspace-sync.js", () => ({
  createWorkspaceSyncSink: () => ({ name: "workspace-sync-sink" }),
}));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const api = { logger } as never;

let directory: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["SEARCH_INDEXER_URL", PLAYER_ONE_CONFIG_PATH_ENV.easy, PLAYER_ONE_CONFIG_PATH_ENV.legacy, "HOME", "USERPROFILE"] as const;

/** A fresh module AND a fresh boot record. The initialised flag lives on a
 *  `resolveGlobalSingleton` slot, so `vi.resetModules()` alone hands back a new
 *  module holding the same state -- every case after the first would then see
 *  an already-initialised wiring and assert nothing. */
async function freshInit() {
  vi.resetModules();
  const mod = await import("../../runtime/src/events/init.js");
  mod.resetPluginEventsForTests();
  return mod;
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  directory = mkdtempSync(join(tmpdir(), "plugin-events-init-"));
  // No skills roots and no config file on disk: the watchers this module starts
  // are the two things a unit test cannot clean up, so neither is armed here and
  // both have their own case below.
  process.env.HOME = directory;
  delete process.env.USERPROFILE;
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "config", "1p.json");
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.legacy] = process.env.PLAYER_ONE_CONFIG_PATH;
  delete process.env.SEARCH_INDEXER_URL;
  bus.initializeDomainEventBus.mockClear();
  bus.registerDomainEventSink.mockClear();
  publishers.emitAgentsUpdated.mockClear();
  publishers.emitSkillsUpdated.mockClear();
  watcher.startWorkspaceWatcher.mockClear().mockReturnValue({ stop: watcher.stop, stats: watcher.stats });
  logger.info.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("initializePluginEvents", () => {
  it("initialises the bus once and registers the store and workspace-sync sinks", async () => {
    const { initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    expect(bus.initializeDomainEventBus).toHaveBeenCalledTimes(1);
    expect(bus.initializeDomainEventBus).toHaveBeenCalledWith(logger);
    const registered = bus.registerDomainEventSink.mock.calls.map(([sink]) => (sink as { name: string }).name);
    // No indexer configured: two sinks, and the search sink is absent rather
    // than a no-op registration.
    expect(registered).toEqual(["store-sink", "workspace-sync-sink"]);
  });

  it("registers the search-indexer sink as well once an indexer is configured", async () => {
    process.env.SEARCH_INDEXER_URL = "http://127.0.0.1:9/never-called";
    const { initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    expect(bus.registerDomainEventSink).toHaveBeenCalledTimes(3);
  });

  it("does nothing at all on a second call", async () => {
    const { initializePluginEvents } = await freshInit();
    initializePluginEvents(api);
    const sinksAfterFirst = bus.registerDomainEventSink.mock.calls.length;

    initializePluginEvents(api);

    // Two bus initialisations would mean two of every sink and every event
    // indexed twice, which nothing downstream would report.
    expect(bus.initializeDomainEventBus).toHaveBeenCalledTimes(1);
    expect(bus.registerDomainEventSink.mock.calls.length).toBe(sinksAfterFirst);
    expect(watcher.startWorkspaceWatcher).toHaveBeenCalledTimes(1);
  });

  it("emits the startup catch-up fifteen seconds in, not at boot", async () => {
    vi.useFakeTimers();
    const { initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    // The delay exists so the indexer service has finished starting; emitting
    // at boot is how the catch-up gets dropped on a cold start.
    expect(publishers.emitAgentsUpdated).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(publishers.emitAgentsUpdated).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(publishers.emitAgentsUpdated).toHaveBeenCalledWith({ action: "startup" });
    expect(publishers.emitSkillsUpdated).toHaveBeenCalledWith({ action: "startup" });
  });

  it("starts the workspace watcher with the plugin's logger", async () => {
    const { initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    // With the boot's wait: only the first walk of the tree is deferred (#878).
    expect(watcher.startWorkspaceWatcher).toHaveBeenCalledWith(logger, {
      waitForBootWindow: expect.any(Function),
    });
  });
});

describe("getReindexSchedulerStats", () => {
  it("answers null before the watcher exists", async () => {
    const { getReindexSchedulerStats } = await freshInit();
    expect(getReindexSchedulerStats()).toBeNull();
  });

  it("answers the watcher's own stats once it is running", async () => {
    const { getReindexSchedulerStats, initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    expect(getReindexSchedulerStats()).toEqual({ watched: 3, pending: 0 });
    expect(watcher.stats).toHaveBeenCalled();
  });

  it("answers null rather than throwing when the watcher failed to start", async () => {
    watcher.startWorkspaceWatcher.mockReturnValue(null as never);
    const { getReindexSchedulerStats, initializePluginEvents } = await freshInit();
    initializePluginEvents(api);

    // This value is rendered in `search.index.status` and in the
    // `search_index_status` tool, so a throw here is an operator-facing failure
    // of the whole status call, not of the watcher.
    expect(getReindexSchedulerStats()).toBeNull();
  });
});
