import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AvailabilityVerdict } from "../canon/availability-verdict.js";
import { closeOrchestrationDb, getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import type { FoldIndexHealthReading, FoldIndexHealthReport, FoldReindexResponse } from "./fold-client.js";

const mockModelCatalog =
  vi.fn<
    () => Promise<Array<{ provider: string; id: string; manualOnly?: boolean; capabilities?: { chat?: string } }>>
  >();
const mockHasStaticProviderAuth = vi.fn<(params: { provider: string }) => boolean>();
const mockEvaluateVerdict = vi.fn<(ref: { provider: string; model: string }) => Partial<AvailabilityVerdict>>();
const mockListMemorySystems = vi.fn<
  () => Array<{
    slug: string;
    fold_project: string | null;
    fold_project_id: string | null;
    fold_endpoint_url: string | null;
  }>
>();
const mockGetFoldBaseUrl = vi.fn<() => string | null>();
const mockIsFoldConfigured = vi.fn<() => boolean>();

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: () => mockModelCatalog(),
}));

vi.mock("../agents/model-auth.js", () => ({
  hasStaticProviderAuth: (params: { provider: string }) => mockHasStaticProviderAuth(params),
}));

vi.mock("../agents/availability/evaluate.js", () => ({
  createBatchAvailabilityEvaluator: () => (ref: { provider: string; model: string }) => mockEvaluateVerdict(ref),
}));

vi.mock("../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store.js")>()),
  withAuthProfileStoreReadScope: <T>(fn: () => T) => fn(),
}));

vi.mock("../agents/agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/tmp/test-agent-dir",
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({}),
}));

vi.mock("./memory-systems.js", () => ({
  listMemorySystems: () => mockListMemorySystems(),
}));

vi.mock("./fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fold-client.js")>()),
  getFoldBaseUrl: () => mockGetFoldBaseUrl(),
  isFoldConfigured: () => mockIsFoldConfigured(),
}));

import {
  createFoldFirstModelReindexWatcher,
  foldReportHasFailedFiles,
  hasUsableChatModel,
  listManagedFoldProjects,
  notifyFoldFirstModelWatcher,
  reindexFailedFoldProjectsOnStartup,
  reindexManagedFoldProjects,
  resetFoldFirstModelWatcherForTests,
  startFoldFirstModelReindexWatcher,
  type ManagedFoldProject,
} from "./fold-first-model-reindex.js";

function makeReport(overrides: Partial<FoldIndexHealthReport> = {}): FoldIndexHealthReport {
  return {
    verdict: "healthy",
    files_seen: 10,
    files_indexed: 10,
    files_skipped: 0,
    files_failed: 0,
    unindexed_by_reason: {},
    failed_by_stage: {},
    unindexed: [],
    page: { offset: 0, limit: 1, total: 0, has_more: false },
    last_index_job: null,
    last_reindex_job: null,
    heal_history: [],
    shape: "nested",
    ...overrides,
  };
}

function makeReindexResponse(jobId = "job-1"): FoldReindexResponse {
  return {
    job_id: jobId,
    status: "pending",
    message: "Reindex queued",
    requested_force: false,
    effective_force: false,
    deduplicated: false,
  };
}

function makeProjects(count: number): ManagedFoldProject[] {
  return Array.from({ length: count }, (_, idx) => ({
    ref: `workspace:ws-${idx + 1}`,
    projectRef: `proj-${idx + 1}`,
  }));
}

let stateDir: string;
const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fold-first-model-reindex-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterAll(() => {
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  closeOrchestrationDb();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockModelCatalog.mockReset().mockResolvedValue([]);
  mockHasStaticProviderAuth.mockReset().mockReturnValue(false);
  mockEvaluateVerdict.mockReset().mockReturnValue({ automatic: false, reason: "not_connected", accounts: [] });
  mockListMemorySystems.mockReset().mockReturnValue([]);
  mockGetFoldBaseUrl.mockReset().mockReturnValue("http://fold.test:3030");
  mockIsFoldConfigured.mockReset().mockReturnValue(true);
  getOrchestrationDb().prepare("DELETE FROM workspaces").run();
});

afterEach(() => {
  resetFoldFirstModelWatcherForTests();
  vi.useRealTimers();
});

describe("foldReportHasFailedFiles", () => {
  it("returns true when files_failed is positive", () => {
    expect(foldReportHasFailedFiles(makeReport({ files_failed: 2 }))).toBe(true);
  });

  it("returns true when unindexed_by_reason has any failure reason", () => {
    expect(foldReportHasFailedFiles(makeReport({ files_failed: 0, unindexed_by_reason: { index_failed: 1 } }))).toBe(
      true,
    );
    expect(
      foldReportHasFailedFiles(makeReport({ files_failed: null, unindexed_by_reason: { summary_failed: 3 } })),
    ).toBe(true);
    expect(
      foldReportHasFailedFiles(makeReport({ files_failed: null, unindexed_by_reason: { embedding_failed: 1 } })),
    ).toBe(true);
  });

  it("returns false when only deliberate or benign skips are present", () => {
    expect(
      foldReportHasFailedFiles(
        makeReport({
          files_failed: 0,
          files_skipped: 5,
          unindexed_by_reason: { tiny_file: 2, file_too_large: 1, binary_file: 1, unreadable: 1 },
        }),
      ),
    ).toBe(false);
  });
});

describe("listManagedFoldProjects", () => {
  it("collects workspaces and local memory systems, deduplicates shared bindings, normalises endpoints, and skips foreign endpoints", () => {
    const db = getOrchestrationDb();
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, foldProjectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)",
    ).run(...sqlParams("ws-1", "main", "Main", "", path.join(stateDir, "main"), "proj-shared", now, now));
    db.prepare(
      "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, foldProjectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)",
    ).run(...sqlParams("ws-2", "docs", "Docs", "", path.join(stateDir, "docs"), "proj-ws-only", now, now));

    mockGetFoldBaseUrl.mockReturnValue("http://fold.test");
    mockListMemorySystems.mockReturnValue([
      {
        slug: "engram",
        fold_project: "engram-mem",
        fold_project_id: "proj-shared",
        fold_endpoint_url: null,
      },
      {
        slug: "local-notes",
        fold_project: "local-notes",
        fold_project_id: "proj-mem-local",
        // Same endpoint after scheme/host case and default port normalisation.
        fold_endpoint_url: "HTTP://FOLD.TEST:80/",
      },
      {
        slug: "remote-kb",
        fold_project: "remote-kb",
        fold_project_id: "proj-remote",
        fold_endpoint_url: "https://remote.fold.example",
      },
    ]);

    const projects = listManagedFoldProjects();
    expect(projects.map((p) => p.projectRef)).toEqual(["proj-shared", "proj-mem-local", "proj-ws-only"]);
  });
});

describe("hasUsableChatModel", () => {
  it("returns false when no provider is connected", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(false);
    expect(await hasUsableChatModel()).toBe(false);
  });

  it("ignores non-chat and manualOnly models even when connected", async () => {
    mockModelCatalog.mockResolvedValue([
      { provider: "openai", id: "gpt-image-1", capabilities: { chat: "unsupported" } },
      { provider: "openai", id: "o3-deep-research", manualOnly: true },
    ]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });
    expect(await hasUsableChatModel()).toBe(false);
  });

  it("returns false when the only connected chat model is on billing hold or disabled", async () => {
    mockModelCatalog.mockResolvedValue([
      { provider: "openai", id: "gpt-5" },
      { provider: "anthropic", id: "claude-sonnet-4-6" },
    ]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockImplementation(({ provider }) =>
      provider === "openai"
        ? { automatic: false, reason: "billing_hold", accounts: [] }
        : { automatic: false, reason: "disabled_provider", accounts: [] },
    );
    expect(await hasUsableChatModel()).toBe(false);
  });

  it("returns false for a broken stored profile (not_connected with non-empty accounts)", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({
      automatic: false,
      reason: "not_connected",
      accounts: [{ profileId: "anthropic:default", status: "not_connected", canBill: false }],
    });
    expect(await hasUsableChatModel()).toBe(false);
  });

  it("returns true when a connected chat model is automatically routable", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });
    expect(await hasUsableChatModel()).toBe(true);
  });

  it("treats temporary cooldowns and connection_unreachable as configured-usable", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);

    mockEvaluateVerdict.mockReturnValue({ automatic: false, reason: "cooldown_account", accounts: [] });
    expect(await hasUsableChatModel()).toBe(true);

    mockEvaluateVerdict.mockReturnValue({ automatic: false, reason: "connection_unreachable", accounts: [] });
    expect(await hasUsableChatModel()).toBe(true);
  });

  it("returns true for a connected keyless local provider (not_connected with zero stored accounts)", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "ollama", id: "llama3.2" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: false, reason: "not_connected", accounts: [] });
    expect(await hasUsableChatModel()).toBe(true);
  });
});

describe("Trigger 1: first usable chat model connecting", () => {
  it("queues one non-force reindex per managed project on none -> one, and ignores second model, edits, and reconnects", async () => {
    let usable = false;
    const reindexProject = vi.fn(async (_id: string, _opts?: { force?: boolean; signal?: AbortSignal }) =>
      makeReindexResponse(),
    );
    const logger = { info: vi.fn(), warn: vi.fn() };
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      logger,
      reindexProjects: ({ signal }) =>
        reindexManagedFoldProjects({
          isConfigured: () => true,
          getClient: async () => ({ reindexProject }),
          listProjects: () => makeProjects(2),
          paceMs: 0,
          signal,
          logger,
        }),
    });

    watcher.start();
    await watcher.whenIdle();
    expect(reindexProject).not.toHaveBeenCalled();

    // Still none usable (e.g. voice-only provider or pay-per-use key on billing hold)
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProject).not.toHaveBeenCalled();

    // First usable chat model connects -> queues one non-force reindex per project
    usable = true;
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProject).toHaveBeenCalledTimes(2);
    expect(reindexProject).toHaveBeenNthCalledWith(1, "proj-1", { signal: expect.any(AbortSignal) });
    expect(reindexProject).toHaveBeenNthCalledWith(2, "proj-2", { signal: expect.any(AbortSignal) });
    for (const [, opts] of reindexProject.mock.calls) {
      expect(opts).not.toHaveProperty("force");
    }

    // Second model, provider edit, and OAuth reconnect stay latched -> no further reindex
    watcher.notify("providers.connect");
    watcher.notify("providers.set");
    watcher.notify("auth:providers.changed");
    watcher.notify("flush");
    await watcher.whenIdle();
    expect(reindexProject).toHaveBeenCalledTimes(2);

    watcher.stop();
  });

  it("latches permanently and never re-fires after connection_unreachable recovery, auth_expired reconnect, or empty catalog", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });

    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 2, queued: 2, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      reindexProjects,
    });

    // Already usable at boot -> latched immediately
    watcher.start();
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // 1) Temporary router outage (`connection_unreachable`) followed by recovery
    mockEvaluateVerdict.mockReturnValue({ automatic: false, reason: "connection_unreachable", accounts: [] });
    watcher.notify("discovery");
    await watcher.whenIdle();
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });
    watcher.notify("discovery");
    await watcher.whenIdle();

    // 2) Sole OAuth account expires (`auth_expired`) then reconnects
    mockEvaluateVerdict.mockReturnValue({
      automatic: false,
      reason: "auth_expired",
      accounts: [{ profileId: "anthropic:default", status: "auth_expired", canBill: false }],
    });
    watcher.notify("flush");
    await watcher.whenIdle();
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });
    watcher.notify("auth:providers.changed");
    await watcher.whenIdle();

    // 3) Transient empty catalog (`loadModelCatalog()` returns `[]`) then full catalog returns
    mockModelCatalog.mockResolvedValueOnce([]);
    watcher.notify("flush");
    await watcher.whenIdle();
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    watcher.notify("flush");
    await watcher.whenIdle();

    expect(reindexProjects).not.toHaveBeenCalled();
    watcher.stop();
  });

  it("latches permanently after Trigger 1 fires once and never re-fires after auth_expired reconnect or empty catalog", async () => {
    let usable = false;
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    // First connect fires once
    usable = true;
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    // Later drop (`auth_expired` / empty catalog) followed by recovery never re-fires
    usable = false;
    watcher.notify("flush");
    await watcher.whenIdle();
    usable = true;
    watcher.notify("auth:providers.changed");
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    watcher.stop();
  });

  it("does not fire when boot discovery times out (>5s) and later settles with a usable model", async () => {
    let usable = false;
    let resolveBackgroundDiscovery!: (settled: boolean) => void;
    const waitForBootDiscovery = vi
      .fn<(timeoutMs: number) => Promise<boolean>>()
      // First call (5s seed budget) times out
      .mockResolvedValueOnce(false)
      // Background wait stays pending until slow discovery lands
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveBackgroundDiscovery = resolve;
          }),
      );
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 2, queued: 2, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => true,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    // Slow boot discovery lands with the already-configured provider's models -> settles & latches without firing
    usable = true;
    resolveBackgroundDiscovery(true);
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // Subsequent events stay latched -> still no fire
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("never fires during a null baseline on user connect while another model is usable, then latches on settle (case 4)", async () => {
    let usable = false;
    let resolveBackgroundDiscovery!: (settled: boolean) => void;
    const waitForBootDiscovery = vi
      .fn<(timeoutMs: number) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveBackgroundDiscovery = resolve;
          }),
      );
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 11, queued: 11, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => true,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    // Inside the null-baseline discovery window, a second provider is removed/re-added while stubmodel is usable -> 0
    usable = true;
    watcher.notify("providers.connect");
    watcher.notify("auth:providers.changed");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // Background settle completes -> sees usable model on an already-configured install -> latches with 0
    resolveBackgroundDiscovery(true);
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // Later connects remain latched -> still 0
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("latches immediately with a usable profile at boot even with slow discovery, so a reconnect inside the window fires 0", async () => {
    mockModelCatalog.mockResolvedValue([{ provider: "anthropic", id: "claude-sonnet-4-6" }]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });

    const waitForBootDiscovery = vi.fn<(timeoutMs: number) => Promise<boolean>>(() => new Promise<boolean>(() => {}));
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 11, queued: 11, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => true,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();
    // Latched immediately from the usability filter without waiting on slow boot discovery
    expect(waitForBootDiscovery).not.toHaveBeenCalled();

    // Reconnect inside the window -> 0 and stays latched
    watcher.notify("auth:providers.changed");
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("fires once after settle when a truly model-less fresh install connects during the boot window", async () => {
    // Only a billing-held / broken / manualOnly profile exists at boot -> usability filter says false
    mockModelCatalog.mockResolvedValue([
      { provider: "openai", id: "gpt-5" },
      { provider: "openai", id: "o3-deep-research", manualOnly: true },
    ]);
    mockHasStaticProviderAuth.mockReturnValue(true);
    mockEvaluateVerdict.mockReturnValue({ automatic: false, reason: "billing_hold", accounts: [] });

    let discoverableNow = false;
    let resolveSeedWait!: (settled: boolean) => void;
    let resolveBackgroundDiscovery!: (settled: boolean) => void;
    const waitForBootDiscovery = vi
      .fn<(timeoutMs: number) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSeedWait = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveBackgroundDiscovery = resolve;
          }),
      );
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 2, queued: 2, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => discoverableNow,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    // Wait for initial checkUsable() (false) to finish and enter waitForBootDiscovery(5_000)
    await new Promise((resolve) => setImmediate(resolve));

    // User adds a slow discoverable provider during the boot window; seed wait times out -> baseline stays null
    discoverableNow = true;
    resolveSeedWait(false);
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // User's model becomes usable and emits connect while baseline is still null -> does not fire prematurely
    mockEvaluateVerdict.mockReturnValue({ automatic: true, reason: "ready", accounts: [] });
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // Background settle finishes -> sees usable=true on a truly model-less boot -> fires ONCE and latches
    resolveBackgroundDiscovery(true);
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    // Subsequent connects stay latched
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    watcher.stop();
  });

  it("settles in background on silent discovery completion (no emit), then fires once on providers.connect", async () => {
    let usable = false;
    let resolveBackgroundDiscovery!: (settled: boolean) => void;
    const waitForBootDiscovery = vi
      .fn<(timeoutMs: number) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveBackgroundDiscovery = resolve;
          }),
      );
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => true,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    // Boot discovery finishes silently (changed === false, so NO "discovery" notification is emitted)
    resolveBackgroundDiscovery(true);
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // User later connects their first real chat model -> fires once and latches
    usable = true;
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    watcher.stop();
  });

  it("fails closed when initial checkUsable throws during start() and never fires while baseline is null", async () => {
    let firstCall = true;
    let usable = false;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => {
        if (firstCall) {
          firstCall = false;
          throw new Error("transient store read failure");
        }
        return usable;
      },
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      logger,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(reindexProjects).not.toHaveBeenCalled();

    // Baseline stayed null (unknown): notifications never fire a spurious whole-instance reindex
    usable = true;
    watcher.notify("auth:providers.changed");
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    watcher.stop();
  });

  it("arms after timed-out boot discovery settles with zero usable models, then fires on a real connect", async () => {
    let usable = false;
    let resolveBackgroundDiscovery!: (settled: boolean) => void;
    const waitForBootDiscovery = vi
      .fn<(timeoutMs: number) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveBackgroundDiscovery = resolve;
          }),
      );
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery,
      hasDiscoverableProviders: () => true,
      debounceMs: 0,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    // Boot discovery finishes with no usable models -> background settle arms watcher (`false`)
    resolveBackgroundDiscovery(true);
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.whenIdle();
    expect(reindexProjects).not.toHaveBeenCalled();

    // User later connects a real chat model -> fires once
    usable = true;
    watcher.notify("providers.connect");
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    watcher.stop();
  });

  it("coalesces bursts of notifications within the debounce window into one trigger", async () => {
    vi.useFakeTimers();
    let usable = false;
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 500,
      reindexProjects,
    });

    watcher.start();
    await watcher.whenIdle();

    usable = true;
    watcher.notify("auth:providers.changed");
    watcher.notify("flush");
    watcher.notify("providers.connect");

    await vi.advanceTimersByTimeAsync(499);
    expect(reindexProjects).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await watcher.whenIdle();
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    watcher.stop();
  });

  it("stops remaining reindex calls when aborted mid-pass", async () => {
    let usable = false;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resolveCall!: () => void;
    const reindexProject = vi.fn(async (_id: string, opts?: { signal?: AbortSignal }) => {
      releaseFirst();
      await new Promise<void>((resolve) => {
        resolveCall = resolve;
        opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      if (opts?.signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      return makeReindexResponse();
    });
    const logger = { info: vi.fn(), warn: vi.fn() };
    const watcher = createFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      logger,
      reindexProjects: ({ signal }) =>
        reindexManagedFoldProjects({
          isConfigured: () => true,
          getClient: async () => ({ reindexProject }),
          listProjects: () => makeProjects(4),
          concurrency: 1,
          paceMs: 0,
          signal,
          logger,
        }),
    });

    watcher.start();
    await watcher.whenIdle();

    usable = true;
    watcher.notify("providers.connect");
    await firstStarted;

    // Stop watcher mid-pass: aborts in-flight call and skips remaining 3 projects
    watcher.stop();
    resolveCall();
    await watcher.whenIdle();

    expect(reindexProject).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("bounds concurrent Fold reindex calls and logs once with no retry loop when Fold is unreachable", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const reindexProject = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      throw new Error("fetch failed: ECONNREFUSED");
    });
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await reindexManagedFoldProjects({
      isConfigured: () => true,
      getClient: async () => ({ reindexProject }),
      listProjects: () => makeProjects(5),
      concurrency: 2,
      paceMs: 0,
      logger,
    });

    expect(result).toEqual({ ran: true, projects: 5, queued: 0, failed: 5 });
    expect(maxInFlight).toBeLessThanOrEqual(2);
    // Each project attempted once — no retry loop
    expect(reindexProject).toHaveBeenCalledTimes(5);
    // Failure logged once as a summary, not 5 warnings
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("5/5 project(s)");
    expect(logger.warn.mock.calls[0]?.[0]).toContain("ECONNREFUSED");
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("wires the process-wide singleton notify helper cleanly and stops on teardown", async () => {
    let usable = false;
    const reindexProjects = vi.fn(async () => ({ ran: true, projects: 1, queued: 1, failed: 0 }));
    const stop = startFoldFirstModelReindexWatcher({
      hasUsableChatModel: async () => usable,
      waitForBootDiscovery: async () => true,
      hasDiscoverableProviders: () => false,
      debounceMs: 0,
      reindexProjects,
    });

    await new Promise((resolve) => setImmediate(resolve));

    usable = true;
    notifyFoldFirstModelWatcher("providers.connect");
    await new Promise((resolve) => setImmediate(resolve));
    expect(reindexProjects).toHaveBeenCalledTimes(1);

    stop();
    notifyFoldFirstModelWatcher("providers.connect");
    await new Promise((resolve) => setImmediate(resolve));
    expect(reindexProjects).toHaveBeenCalledTimes(1);
  });
});

describe("Trigger 2: gateway startup failed-files-only reindex", () => {
  it("reindexes only projects with failed files when a chat model is connected", async () => {
    const getProjectIndexHealth = vi.fn(async (id: string): Promise<FoldIndexHealthReading> => {
      if (id === "proj-2") {
        return {
          supported: true,
          report: makeReport({ files_failed: 2, unindexed_by_reason: { index_failed: 2 } }),
        };
      }
      return {
        supported: true,
        report: makeReport({ files_failed: 0, files_skipped: 1, unindexed_by_reason: { tiny_file: 1 } }),
      };
    });
    const reindexProject = vi.fn(async (_id: string, _opts?: { force?: boolean; signal?: AbortSignal }) =>
      makeReindexResponse(),
    );
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => true,
      getClient: async () => ({ getProjectIndexHealth, reindexProject }),
      listProjects: () => makeProjects(3),
      paceMs: 0,
      logger,
    });

    expect(result).toEqual({ ran: true, checked: 3, withFailedFiles: 1, queued: 1, failed: 0 });
    expect(getProjectIndexHealth).toHaveBeenCalledTimes(3);
    expect(getProjectIndexHealth).toHaveBeenCalledWith("proj-1", { offset: 0, limit: 1 });
    expect(reindexProject).toHaveBeenCalledTimes(1);
    expect(reindexProject).toHaveBeenCalledWith("proj-2", undefined);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("queues zero reindexes on a normal restart when nothing failed", async () => {
    const getProjectIndexHealth = vi.fn(
      async (): Promise<FoldIndexHealthReading> => ({
        supported: true,
        report: makeReport({ files_failed: 0 }),
      }),
    );
    const reindexProject = vi.fn(async (_id: string, _opts?: { force?: boolean; signal?: AbortSignal }) =>
      makeReindexResponse(),
    );
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => true,
      getClient: async () => ({ getProjectIndexHealth, reindexProject }),
      listProjects: () => makeProjects(3),
      paceMs: 0,
      logger,
    });

    expect(result).toEqual({ ran: true, checked: 3, withFailedFiles: 0, queued: 0, failed: 0 });
    expect(getProjectIndexHealth).toHaveBeenCalledTimes(3);
    expect(reindexProject).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("short-circuits after one health call when Fold does not expose the #44 index-health report", async () => {
    const getProjectIndexHealth = vi.fn(
      async (): Promise<FoldIndexHealthReading> => ({
        supported: false,
        reason: "report_missing",
      }),
    );
    const reindexProject = vi.fn(async (_id: string, _opts?: { force?: boolean; signal?: AbortSignal }) =>
      makeReindexResponse(),
    );

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => true,
      getClient: async () => ({ getProjectIndexHealth, reindexProject }),
      listProjects: () => makeProjects(5),
      paceMs: 0,
    });

    expect(result).toEqual({ ran: true, checked: 1, withFailedFiles: 0, queued: 0, failed: 0 });
    expect(getProjectIndexHealth).toHaveBeenCalledTimes(1);
    expect(reindexProject).not.toHaveBeenCalled();
  });

  it("stops further health/reindex calls when aborted mid-pass", async () => {
    const controller = new AbortController();
    const getProjectIndexHealth = vi.fn(async (id: string): Promise<FoldIndexHealthReading> => {
      if (id === "proj-1") {
        controller.abort(new Error("gateway closing"));
      }
      return {
        supported: true,
        report: makeReport({ files_failed: 1, unindexed_by_reason: { index_failed: 1 } }),
      };
    });
    const reindexProject = vi.fn(async (_id: string, _opts?: { force?: boolean; signal?: AbortSignal }) =>
      makeReindexResponse(),
    );

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => true,
      getClient: async () => ({ getProjectIndexHealth, reindexProject }),
      listProjects: () => makeProjects(4),
      concurrency: 2,
      paceMs: 0,
      signal: controller.signal,
    });

    expect(result.reason).toBe("aborted");
    // Aborted while proj-1 health was in flight: withFailedFiles not incremented, no reindex called, and proj-2..4 skipped
    expect(result.withFailedFiles).toBe(0);
    expect(getProjectIndexHealth).toHaveBeenCalledTimes(1);
    expect(reindexProject).not.toHaveBeenCalled();
  });

  it("skips completely without calling Fold when no chat model is connected", async () => {
    const getClient = vi.fn();
    const listProjects = vi.fn();

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => false,
      getClient,
      listProjects,
      paceMs: 0,
    });

    expect(result).toEqual({
      ran: false,
      reason: "no_usable_chat_model",
      checked: 0,
      withFailedFiles: 0,
      queued: 0,
      failed: 0,
    });
    expect(getClient).not.toHaveBeenCalled();
    expect(listProjects).not.toHaveBeenCalled();
  });

  it("bounds concurrency and logs once with no retry loop when Fold is unreachable at startup", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const getProjectIndexHealth = vi.fn(async (): Promise<FoldIndexHealthReading> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      throw new Error("Fold unreachable");
    });
    const reindexProject = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await reindexFailedFoldProjectsOnStartup({
      isConfigured: () => true,
      hasUsableChatModel: async () => true,
      getClient: async () => ({ getProjectIndexHealth, reindexProject }),
      listProjects: () => makeProjects(4),
      concurrency: 2,
      paceMs: 0,
      logger,
    });

    expect(result).toEqual({ ran: true, checked: 0, withFailedFiles: 0, queued: 0, failed: 4 });
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(getProjectIndexHealth).toHaveBeenCalledTimes(4);
    expect(reindexProject).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain("4/4 project(s)");
  });
});
