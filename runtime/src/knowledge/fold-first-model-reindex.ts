/**
 * Automatic non-force Fold reindex triggers for files that failed initial
 * indexing while no chat model provider was connected.
 *
 * On a fresh install with no AI account, a file written through Arc goes to a
 * Fold job that retries on LLM 401 ("no model provider is connected") and then
 * ends `failed`, leaving files unindexed until a later non-force pass. Two
 * bounded triggers close that gap without turning every gateway restart into a
 * fleet-wide reindex storm:
 *
 * 1. First usable chat model connects (`false -> true`, latched once per
 *    process): queues one non-force project-level `POST /projects/:id/reindex`
 *    per Fold project Arc manages. Must be a project reindex (not
 *    `retryFoldUnindexed` on `index_failed` paths alone): Fold's push route
 *    (`notify-changes` -> `index_repo` with a file list -> single-file
 *    `index_file`) writes no `index_failed` marker on failure, so walking the
 *    project is what picks up those files. While the startup baseline is still
 *    unknown (`null`), no notification fires a reindex, whatever the reason.
 *    Once the boot settle establishes the baseline, `false` arms the watcher
 *    and `true` latches with zero reindexes (except on a truly model-less
 *    install with zero usable chat models and zero discoverable chat providers
 *    at boot, where a usable model arriving during the boot window fires once
 *    and latches). Once latched `true`, temporary outages, `auth_expired`
 *    reconnects, transient empty catalogs, further models, and edits never
 *    re-arm a whole-instance pass.
 * 2. Gateway startup: when a usable chat model is already connected, reads each
 *    managed project's `/projects/:id/health` index-health report and queues a
 *    non-force reindex ONLY for projects with failed files. Because push-route
 *    failures carry no `index_failed` marker (a Fold fix after the cut), this
 *    boot check covers walk-path failures only, and the first-model trigger is
 *    the main cover. A normal restart with nothing failed queues zero
 *    reindexes, and pre-#44 Fold servers short-circuit after the first
 *    `report_missing` response.
 *
 * Both paths cap concurrency (`FOLD_REINDEX_CONCURRENCY`) and pace requests so
 * a ~0.2 CPU Fold container is never flooded, cancel cleanly on `AbortSignal`,
 * and log failures once with no retry loop.
 */

import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { withAuthProfileStoreReadScope } from "../agents/auth-profiles/store.js";
import { createBatchAvailabilityEvaluator } from "../agents/availability/evaluate.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { isDiscoverableProvider, waitForProviderDiscoveryInFlight } from "../agents/providers/discovery-cache.js";
import { isNonChatProviderRecord } from "../agents/providers/player-one-plans-own-chat.js";
import { readProviders } from "../agents/providers/store.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import { isCuratedChatUnsupported } from "../catalog/curated-models.js";
import { loadConfig } from "../config/config.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  getFoldBaseUrl,
  getFoldClient,
  isFoldConfigured,
  type FoldClient,
  type FoldIndexHealthReport,
} from "./fold-client.js";
import { normaliseEndpoint } from "./fold-runtime/service.js";
import { FOLD_FAILURE_UNINDEXED_REASONS } from "./fold-unindexed.js";
import { listMemorySystems } from "./memory-systems.js";

const defaultLog = createSubsystemLogger("fold-first-model-reindex");

/** Same conservative concurrency cap as `fold-unindexed-sweep.ts`. */
export const FOLD_REINDEX_CONCURRENCY = 2;

/** Spacing between consecutive Fold requests per worker (ms). */
export const FOLD_REINDEX_PACE_MS = 100;

/**
 * Coalesce bursts of provider/auth change signals and let the 250 ms
 * pool-membership watcher and router re-prime settle before evaluating whether
 * a chat model is usable and before Fold calls back into `/v1`.
 */
export const FOLD_FIRST_MODEL_DEBOUNCE_MS = 500;

/** Bounded wait for in-flight boot discovery before seeding the initial state. */
const BOOT_DISCOVERY_SEED_WAIT_MS = 5_000;

/**
 * Extended background wait when boot discovery outlives the 5 s seed budget,
 * so a silent completion (`changed === false`, no `"discovery"` event) still
 * settles `knownUsable`. Aborted immediately on `stop()`.
 */
const BOOT_DISCOVERY_BACKGROUND_WAIT_MS = 60_000;

export type FoldReindexLog = {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
};

export type ManagedFoldProject = {
  /** Human-readable label for logs (e.g. `workspace:main`, `memory-system:engram`). */
  ref: string;
  /** Fold project UUID (preferred) or slug. */
  projectRef: string;
};

export type FoldFirstModelReindexResult = {
  ran: boolean;
  reason?: "fold_not_configured" | "no_projects" | "aborted";
  projects: number;
  queued: number;
  failed: number;
};

export type FoldStartupFailedReindexResult = {
  ran: boolean;
  reason?: "fold_not_configured" | "no_usable_chat_model" | "no_projects" | "aborted";
  checked: number;
  withFailedFiles: number;
  queued: number;
  failed: number;
};

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === "AbortError";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasConfiguredDiscoverableProviders(): boolean {
  try {
    return readProviders().some(
      (row) => isDiscoverableProvider(row) && !isVoiceOnlyProvider(row.id) && !isNonChatProviderRecord(row),
    );
  } catch {
    // Fail closed: if providers.db cannot be read at boot, assume a discoverable
    // provider may exist so we never fire a spurious whole-instance reindex.
    return true;
  }
}

/**
 * Enumerate the Fold projects this Arc instance manages on its configured Fold
 * endpoint: bound memory systems (excluding foreign remote endpoints) and bound
 * workspaces, deduplicated by project reference so a shared 0.2.2 binding is
 * processed once.
 */
export function listManagedFoldProjects(): ManagedFoldProject[] {
  const rawConfiguredEndpoint = getFoldBaseUrl()?.trim() || "";
  const configuredEndpoint = rawConfiguredEndpoint ? normaliseEndpoint(rawConfiguredEndpoint) : "";
  const seen = new Set<string>();
  const projects: ManagedFoldProject[] = [];

  const add = (ref: string, projectRef: string | null | undefined) => {
    const trimmed = projectRef?.trim();
    if (!trimmed) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    projects.push({ ref, projectRef: trimmed });
  };

  try {
    for (const row of listMemorySystems()) {
      const rawBoundEndpoint = row.fold_endpoint_url?.trim() || "";
      if (rawBoundEndpoint && configuredEndpoint && normaliseEndpoint(rawBoundEndpoint) !== configuredEndpoint) {
        continue;
      }
      add(`memory-system:${row.slug}`, row.fold_project_id || row.fold_project);
    }
  } catch {
    // Best effort: continue with workspace bindings if memory systems cannot be read.
  }

  try {
    const db = getOrchestrationDb();
    const rows = db
      .prepare(
        "SELECT id, name, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != '' ORDER BY name, id",
      )
      .all() as Array<{ id: string; name?: string | null; foldProjectId: string }>;
    for (const row of rows) {
      add(`workspace:${row.name?.trim() || row.id}`, row.foldProjectId);
    }
  } catch {
    // Best effort: return whatever bindings were already collected.
  }

  return projects;
}

/**
 * Whether Fold's `#44` index-health report shows any failed files that a
 * non-force reindex can retry. Deliberate skips (`tiny_file`, `file_too_large`,
 * `binary_file`, `no_chunks`, `excluded_by_pattern`, `unreadable`) return false.
 */
export function foldReportHasFailedFiles(
  report: Pick<FoldIndexHealthReport, "files_failed" | "unindexed_by_reason">,
): boolean {
  if (typeof report.files_failed === "number" && report.files_failed > 0) {
    return true;
  }
  for (const reason of FOLD_FAILURE_UNINDEXED_REASONS) {
    if ((report.unindexed_by_reason[reason] ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Whether this gateway currently has at least one connected, chat-capable model
 * that Arc can route to automatically (the same condition Fold's `/v1`
 * passthrough endpoint needs to summarize files).
 *
 * Temporary unavailability (`cooldown_account`, `cooldown_account_model`,
 * `connection_unreachable` -- matching `canon/availability-verdict.ts`'s
 * `isTemporaryReason`) still counts as configured/usable so transient outages
 * or cooldowns never look like "no model connected". Models marked
 * `manualOnly`, on billing hold, placed `only_when_picked`, switched off,
 * backed only by a broken stored profile, or non-chat only do not count.
 */
export async function hasUsableChatModel(): Promise<boolean> {
  const cfg = loadConfig();
  const agentDir = resolvePlayerOneCodingAgentDir();
  const catalog = await loadModelCatalog({ config: cfg });
  if (catalog.length === 0) {
    return false;
  }

  return withAuthProfileStoreReadScope(() => {
    const now = Date.now();
    const evaluateVerdict = createBatchAvailabilityEvaluator({
      kind: "chat",
      caller: "automatic",
      now,
      deps: { agentDir },
    });
    const connectedByProvider = new Map<string, boolean>();
    for (const entry of catalog) {
      if (entry.manualOnly === true) {
        continue;
      }
      const chatCapable =
        entry.capabilities?.chat !== "unsupported" && !isCuratedChatUnsupported(entry.provider, entry.id);
      if (!chatCapable) {
        continue;
      }
      let connected = connectedByProvider.get(entry.provider);
      if (connected === undefined) {
        try {
          connected = hasStaticProviderAuth({ provider: entry.provider, cfg, agentDir });
        } catch {
          connected = false;
        }
        connectedByProvider.set(entry.provider, connected);
      }
      if (!connected) {
        continue;
      }
      const verdict = evaluateVerdict({ provider: entry.provider, model: entry.id });
      if (
        verdict.automatic ||
        verdict.reason === "cooldown_account" ||
        verdict.reason === "cooldown_account_model" ||
        verdict.reason === "connection_unreachable" ||
        // Keyless local endpoints (Ollama/vLLM/llama.cpp), host cloud auth, and
        // the test harness have no stored auth-profile row (`accounts: []`),
        // while `hasStaticProviderAuth` above already verified them and
        // `evaluateVerdict` already rejected disabled providers/models. A
        // broken stored profile also yields `reason: "not_connected"` but has
        // `accounts.length > 0`, so requiring an empty `accounts` list excludes
        // broken stored profiles.
        (verdict.reason === "not_connected" && (verdict.accounts?.length ?? 0) === 0)
      ) {
        return true;
      }
    }
    return false;
  });
}

async function runBounded<T>(
  items: readonly T[],
  opts: {
    concurrency: number;
    paceMs: number;
    signal?: AbortSignal;
    shouldStop?: () => boolean;
  },
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(Math.max(1, opts.concurrency), items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    let handled = 0;
    while (!opts.signal?.aborted && !opts.shouldStop?.()) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      if (handled > 0 && opts.paceMs > 0) {
        try {
          await sleepWithAbort(opts.paceMs, opts.signal);
        } catch {
          return;
        }
      }
      if (opts.signal?.aborted || opts.shouldStop?.()) {
        return;
      }
      handled += 1;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}

export type ReindexManagedFoldProjectsDeps = {
  isConfigured?: () => boolean;
  getClient?: () => Promise<Pick<FoldClient, "reindexProject"> | null>;
  listProjects?: () => ManagedFoldProject[];
  concurrency?: number;
  paceMs?: number;
  signal?: AbortSignal;
  logger?: FoldReindexLog;
};

/**
 * Trigger 1 work: queue one non-force `POST /projects/:id/reindex` per Fold
 * project Arc manages. Bounded concurrency and spacing; logs failures once with
 * no retry loop.
 */
export async function reindexManagedFoldProjects(
  deps: ReindexManagedFoldProjectsDeps = {},
): Promise<FoldFirstModelReindexResult> {
  const logger = deps.logger ?? defaultLog;
  if (!(deps.isConfigured ?? isFoldConfigured)()) {
    return { ran: false, reason: "fold_not_configured", projects: 0, queued: 0, failed: 0 };
  }
  const client = await (deps.getClient ?? getFoldClient)();
  if (!client) {
    return { ran: false, reason: "fold_not_configured", projects: 0, queued: 0, failed: 0 };
  }
  if (deps.signal?.aborted) {
    return { ran: false, reason: "aborted", projects: 0, queued: 0, failed: 0 };
  }
  const projects = (deps.listProjects ?? listManagedFoldProjects)();
  if (projects.length === 0) {
    return { ran: true, reason: "no_projects", projects: 0, queued: 0, failed: 0 };
  }

  let queued = 0;
  let failed = 0;
  let firstError: string | null = null;

  await runBounded(
    projects,
    {
      concurrency: deps.concurrency ?? FOLD_REINDEX_CONCURRENCY,
      paceMs: deps.paceMs ?? FOLD_REINDEX_PACE_MS,
      signal: deps.signal,
    },
    async (project) => {
      try {
        await client.reindexProject(project.projectRef, deps.signal ? { signal: deps.signal } : undefined);
        queued += 1;
      } catch (err) {
        if (isAbortError(err, deps.signal)) {
          return;
        }
        failed += 1;
        firstError ??= `${project.ref}: ${errorMessage(err)}`;
      }
    },
  );

  if (failed > 0) {
    logger.warn?.(
      `[fold-first-model-reindex] failed to queue reindex for ${failed}/${projects.length} project(s) (${firstError})`,
    );
  }
  if (queued > 0) {
    logger.info?.(
      `[fold-first-model-reindex] first chat model connected: queued non-force reindex for ${queued}/${projects.length} project(s)`,
    );
  }
  return {
    ran: true,
    ...(deps.signal?.aborted ? { reason: "aborted" as const } : {}),
    projects: projects.length,
    queued,
    failed,
  };
}

export type ReindexFailedFoldProjectsOnStartupDeps = {
  isConfigured?: () => boolean;
  hasUsableChatModel?: () => Promise<boolean>;
  getClient?: () => Promise<Pick<FoldClient, "getProjectIndexHealth" | "reindexProject"> | null>;
  listProjects?: () => ManagedFoldProject[];
  concurrency?: number;
  paceMs?: number;
  signal?: AbortSignal;
  logger?: FoldReindexLog;
};

/**
 * Trigger 2 work: at gateway startup, only when a usable chat model is
 * connected, inspect each managed Fold project's `/projects/:id/health` report
 * and queue a non-force reindex ONLY for projects with failed files.
 *
 * Probes the first project before fanning out so an older Fold server without
 * the `#44` index-health report (`report_missing`) short-circuits after one
 * request instead of N.
 */
export async function reindexFailedFoldProjectsOnStartup(
  deps: ReindexFailedFoldProjectsOnStartupDeps = {},
): Promise<FoldStartupFailedReindexResult> {
  const logger = deps.logger ?? defaultLog;
  if (!(deps.isConfigured ?? isFoldConfigured)()) {
    return { ran: false, reason: "fold_not_configured", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }
  if (deps.signal?.aborted) {
    return { ran: false, reason: "aborted", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }
  let modelConnected = false;
  try {
    modelConnected = await (deps.hasUsableChatModel ?? hasUsableChatModel)();
  } catch (err) {
    logger.warn?.(`[fold-startup-reindex] could not check chat model availability: ${errorMessage(err)}`);
    return { ran: false, reason: "no_usable_chat_model", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }
  if (!modelConnected) {
    return { ran: false, reason: "no_usable_chat_model", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }
  const client = await (deps.getClient ?? getFoldClient)();
  if (!client) {
    return { ran: false, reason: "fold_not_configured", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }
  const projects = (deps.listProjects ?? listManagedFoldProjects)();
  if (projects.length === 0) {
    return { ran: true, reason: "no_projects", checked: 0, withFailedFiles: 0, queued: 0, failed: 0 };
  }

  let checked = 0;
  let withFailedFiles = 0;
  let queued = 0;
  let failed = 0;
  let firstError: string | null = null;
  let reportMissing = false;

  const inspectOne = async (project: ManagedFoldProject): Promise<void> => {
    if (deps.signal?.aborted || reportMissing) {
      return;
    }
    try {
      const reading = await client.getProjectIndexHealth(project.projectRef, {
        offset: 0,
        limit: 1,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (deps.signal?.aborted) {
        return;
      }
      checked += 1;
      if (!reading.supported) {
        if (reading.reason === "report_missing") {
          reportMissing = true;
        }
        return;
      }
      if (!foldReportHasFailedFiles(reading.report)) {
        return;
      }
      if (deps.signal?.aborted) {
        return;
      }
      withFailedFiles += 1;
      await client.reindexProject(project.projectRef, deps.signal ? { signal: deps.signal } : undefined);
      queued += 1;
    } catch (err) {
      if (isAbortError(err, deps.signal)) {
        return;
      }
      failed += 1;
      firstError ??= `${project.ref}: ${errorMessage(err)}`;
    }
  };

  // Probe the first project before fanning out so an older server without the
  // #44 report (`report_missing`, a property of the endpoint) costs one call
  // rather than N.
  const [first, ...rest] = projects;
  await inspectOne(first);
  if (rest.length > 0 && !reportMissing && !deps.signal?.aborted) {
    await runBounded(
      rest,
      {
        concurrency: deps.concurrency ?? FOLD_REINDEX_CONCURRENCY,
        paceMs: deps.paceMs ?? FOLD_REINDEX_PACE_MS,
        signal: deps.signal,
        shouldStop: () => reportMissing,
      },
      inspectOne,
    );
  }

  if (failed > 0) {
    logger.warn?.(
      `[fold-startup-reindex] failed to check or reindex ${failed}/${projects.length} project(s) (${firstError})`,
    );
  }
  if (queued > 0) {
    logger.info?.(
      `[fold-startup-reindex] queued non-force reindex for ${queued} project(s) with failed files (checked ${checked})`,
    );
  }
  return {
    ran: true,
    ...(deps.signal?.aborted ? { reason: "aborted" as const } : {}),
    checked,
    withFailedFiles,
    queued,
    failed,
  };
}

// ---------------------------------------------------------------------------
// First-model connect watcher
// ---------------------------------------------------------------------------

export type FoldFirstModelWatcherDeps = {
  hasUsableChatModel?: () => Promise<boolean>;
  reindexProjects?: (opts: { signal: AbortSignal; reason?: string }) => Promise<FoldFirstModelReindexResult>;
  waitForBootDiscovery?: (timeoutMs: number) => Promise<boolean>;
  hasDiscoverableProviders?: () => boolean;
  debounceMs?: number;
  logger?: FoldReindexLog;
};

export type FoldFirstModelWatcher = {
  /** Seed the startup baseline without triggering a reindex. */
  start: () => void;
  /** Signal that provider/model availability may have changed. */
  notify: (reason?: string) => void;
  /** Stop the watcher, cancel pending timers, and abort in-flight requests. */
  stop: () => void;
  /** Wait for any seeded or scheduled transition work to settle (primarily for tests). */
  whenIdle: () => Promise<void>;
};

export function createFoldFirstModelReindexWatcher(deps: FoldFirstModelWatcherDeps = {}): FoldFirstModelWatcher {
  const checkUsable = deps.hasUsableChatModel ?? hasUsableChatModel;
  const logger = deps.logger ?? defaultLog;
  const reindexProjects = deps.reindexProjects ?? (({ signal }) => reindexManagedFoldProjects({ signal, logger }));
  const waitForBootDiscovery = deps.waitForBootDiscovery ?? waitForProviderDiscoveryInFlight;
  const hasDiscoverableProviders = deps.hasDiscoverableProviders ?? hasConfiguredDiscoverableProviders;
  const debounceMs = Math.max(0, deps.debounceMs ?? FOLD_FIRST_MODEL_DEBOUNCE_MS);

  /**
   * Startup baseline:
   * - `null`: unknown (not yet seeded, or boot discovery timed out while
   *   discoverable chat providers are configured and we are awaiting it in the
   *   background). While `null`, no `notify()` ever fires a reindex, whatever
   *   the reason. Only the boot seed / background boot settle transitions out
   *   of `null`.
   * - `false`: confirmed no usable chat model; armed for the first connect.
   * - `true`: latched permanently for the life of this process (seen at boot,
   *   settled from slow boot discovery, or after Trigger 1 fired once). Never
   *   drops back to `false`, so temporary outages, `auth_expired` reconnects,
   *   or transient empty catalogs can never re-arm a whole-instance reindex.
   */
  let knownUsable: boolean | null = null;
  let hadDiscoverableAtBoot = true;
  let stopped = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingReason: string | undefined;
  const abortController = new AbortController();
  let queue: Promise<void> = Promise.resolve();

  // Read mutable watcher state through getters so checks after an `await` read
  // live state without TypeScript carrying pre-await narrowing across it.
  const isStopped = (): boolean => stopped;
  const isLatched = (): boolean => knownUsable === true;
  const isBaselineSettled = (): boolean => knownUsable !== null;

  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(async () => {
      if (isStopped()) {
        return;
      }
      await task();
    });
  };

  const raceWithAbort = async <T>(promise: Promise<T>): Promise<{ aborted: true } | { aborted: false; value: T }> => {
    const signal = abortController.signal;
    if (signal.aborted) {
      return { aborted: true };
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<{ aborted: true }>((resolve) => {
      onAbort = () => resolve({ aborted: true });
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([promise.then((value) => ({ aborted: false as const, value })), aborted]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const fireAndLatch = async (reason?: string): Promise<void> => {
    // Latch immediately before running the reindex so no concurrent or later
    // event can ever fire Trigger 1 a second time.
    knownUsable = true;
    try {
      await reindexProjects({ signal: abortController.signal, reason });
    } catch (err) {
      if (!isAbortError(err, abortController.signal)) {
        logger.warn?.(`[fold-first-model-reindex] reindex pass failed: ${errorMessage(err)}`);
      }
    }
  };

  const settleBaselineAfterDiscovery = async (usable: boolean, reason: string): Promise<void> => {
    if (isStopped() || isBaselineSettled()) {
      return;
    }
    if (usable) {
      if (!hadDiscoverableAtBoot) {
        // Truly model-less install at boot (the initial `hasUsableChatModel()`
        // check was false AND zero discoverable chat providers were configured
        // at boot) whose user connected during the boot window: fire once and
        // latch.
        await fireAndLatch(reason);
      } else {
        // Already had a discoverable chat provider configured at boot: latch
        // with zero reindexes.
        knownUsable = true;
      }
      return;
    }
    knownUsable = false;
  };

  /**
   * When boot discovery outlives the 5 s seed budget, keep awaiting it in the
   * background (off `queue`, abortable on `stop()`) so that even a silent
   * completion (`changed === false`, which emits no `"discovery"` event)
   * settles `knownUsable` to `true` (latched, no fire unless model-less at
   * boot) or `false` (armed).
   */
  const awaitBootDiscoveryInBackground = (): void => {
    void (async () => {
      try {
        const waited = await raceWithAbort(waitForBootDiscovery(BOOT_DISCOVERY_BACKGROUND_WAIT_MS).catch(() => true));
        if (waited.aborted || isStopped() || isBaselineSettled()) {
          return;
        }
      } catch {
        // Fall through to settle from current availability.
      }
      enqueue(async () => {
        if (isStopped() || isBaselineSettled()) {
          return;
        }
        try {
          const usable = await checkUsable();
          await settleBaselineAfterDiscovery(usable, "boot-discovery-settle");
        } catch (err) {
          logger.warn?.(`[fold-first-model-reindex] post-discovery model check failed: ${errorMessage(err)}`);
        }
      });
    })();
  };

  const evaluateTransition = async (reason?: string): Promise<void> => {
    // A connect counts only once the baseline is known (`false`); while `null`
    // (boot settle pending) or `true` (latched), never fire a reindex.
    if (isStopped() || isLatched() || !isBaselineSettled()) {
      return;
    }
    let nowUsable: boolean;
    try {
      nowUsable = await checkUsable();
    } catch (err) {
      logger.warn?.(`[fold-first-model-reindex] could not check chat model availability: ${errorMessage(err)}`);
      return;
    }
    if (isStopped() || isLatched() || !isBaselineSettled()) {
      return;
    }
    if (nowUsable) {
      await fireAndLatch(reason);
    }
  };

  return {
    start() {
      // Snapshot synchronously before any await so a user adding a discoverable
      // provider during the boot window cannot mask a model-less fresh install.
      hadDiscoverableAtBoot = hasDiscoverableProviders();
      enqueue(async () => {
        // Check usability immediately using the watcher's own filter before
        // waiting on boot discovery: an install with working accounts at boot
        // (e.g. curated providers, cooldowns, or unreachable routers) latches
        // at once and never enters a `null` discovery window.
        try {
          const usableAtBoot = await checkUsable();
          if (isStopped() || isBaselineSettled()) {
            return;
          }
          if (usableAtBoot) {
            knownUsable = true;
            return;
          }
        } catch (err) {
          logger.warn?.(`[fold-first-model-reindex] initial model check failed: ${errorMessage(err)}`);
          return;
        }

        let discoverySettled = true;
        try {
          const waited = await raceWithAbort(waitForBootDiscovery(BOOT_DISCOVERY_SEED_WAIT_MS));
          if (waited.aborted) {
            return;
          }
          discoverySettled = waited.value;
        } catch {
          discoverySettled = true;
        }
        if (isStopped() || isBaselineSettled()) {
          return;
        }
        try {
          const usable = await checkUsable();
          if (isStopped() || isBaselineSettled()) {
            return;
          }
          if (usable) {
            await settleBaselineAfterDiscovery(true, "boot-seed");
          } else if (!discoverySettled && hasDiscoverableProviders()) {
            // Boot discovery timed out while discoverable chat providers are
            // configured: keep baseline unknown (`null`) and await the in-flight
            // discovery in the background so it settles even on a silent finish.
            knownUsable = null;
            awaitBootDiscoveryInBackground();
          } else {
            knownUsable = false;
          }
        } catch (err) {
          logger.warn?.(`[fold-first-model-reindex] initial model check failed: ${errorMessage(err)}`);
        }
      });
    },
    notify(reason?: string) {
      if (isStopped() || isLatched()) {
        return;
      }
      pendingReason = reason ?? pendingReason;
      if (debounceMs === 0) {
        const nextReason = pendingReason;
        pendingReason = undefined;
        enqueue(() => evaluateTransition(nextReason));
        return;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        const nextReason = pendingReason;
        pendingReason = undefined;
        enqueue(() => evaluateTransition(nextReason));
      }, debounceMs);
      debounceTimer.unref?.();
    },
    stop() {
      stopped = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      abortController.abort(new Error("fold first-model reindex watcher stopped"));
    },
    async whenIdle() {
      await queue;
    },
  };
}

type ActiveWatcherState = {
  watcher: FoldFirstModelWatcher | null;
};

const activeWatcherState = resolveGlobalSingleton<ActiveWatcherState>(
  Symbol.for("player-one.knowledge.fold-first-model-reindex.watcher"),
  () => ({ watcher: null }),
);

/**
 * Start the gateway's one first-model Fold reindex watcher. Replaces any prior
 * watcher on SIGUSR1 reload and returns a stop function for gateway shutdown.
 */
export function startFoldFirstModelReindexWatcher(deps: FoldFirstModelWatcherDeps = {}): () => void {
  activeWatcherState.watcher?.stop();
  const watcher = createFoldFirstModelReindexWatcher(deps);
  activeWatcherState.watcher = watcher;
  watcher.start();
  return () => {
    watcher.stop();
    if (activeWatcherState.watcher === watcher) {
      activeWatcherState.watcher = null;
    }
  };
}

/**
 * Tell the active watcher that provider/model availability may have changed.
 * Safe no-op when the watcher is not running (e.g. during early boot or tests).
 */
export function notifyFoldFirstModelWatcher(reason?: string): void {
  activeWatcherState.watcher?.notify(reason);
}

/** Test helper: stop and clear any active process-wide watcher. */
export function resetFoldFirstModelWatcherForTests(): void {
  activeWatcherState.watcher?.stop();
  activeWatcherState.watcher = null;
}
