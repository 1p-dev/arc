import http from "node:http";
import https from "node:https";
import { bootTime } from "../infra/boot-profiler.js";
import type { DomainEventSink } from "../infra/domain-events/types.js";
import { abortReasonError, getGate, gateWidthFromEnv, type GateRunOptions } from "../infra/request-gate.js";
import type { PluginLogger } from "../plugins/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  buildJobSearchDocuments,
  buildTaskSearchDocuments,
  buildWorkspaceFileSearchScope,
  forgetWorkspaceCrawl,
  type WorkspaceCrawlHint,
} from "./search-documents.js";

type SearchIndexerConfig = {
  url?: string;
  apiKey?: string;
};

export type SearchIndexerStatusResult = {
  configured: boolean;
  ok: boolean;
  url?: string;
  error?: string;
  version?: string;
  indexName?: string;
  documents?: {
    total: number;
    lastIndexedAt?: string;
    meiliNumberOfDocuments?: number;
    byType?: Record<string, number>;
  };
  runs?: {
    total: number;
    successful: number;
    failed: number;
    lastFinishedAt?: string;
    latest?: {
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
    } | null;
    recent?: Array<{
      id?: string;
      runType?: string;
      source?: string;
      status?: string;
      startedAt?: string;
      finishedAt?: string;
      processedCount?: number;
      upsertedCount?: number;
      deletedCount?: number;
      errorCount?: number;
      errorText?: string;
    }>;
  };
  /**
   * How the last probe went, when it did not bring back a fresh reading.
   *
   * `timeout` is the probe's OWN outcome and is never evidence about the
   * indexer: a gateway whose event loop is saturated times out on a sidecar
   * that is answering the same URL in a few hundred milliseconds.
   */
  probe?: "timeout" | "error";
  /** The probe's message, kept off `error` so a stale reading is not a red one. */
  probeError?: string;
  /** Set when everything above is the last reading the indexer gave, not a new one. */
  stale?: boolean;
  /** When that reading was taken. */
  lastOkAt?: string;
  /** How old it was when this answer was made. */
  ageMs?: number;
};

export type SearchIndexerReindexResult = {
  ok: boolean;
  runId?: string;
  indexed?: number;
  deleted?: number;
  accepted?: boolean;
  alreadyRunning?: boolean;
  skipped?: boolean;
  error?: string;
};

export type SearchQueryParams = {
  q: string;
  type?: string;
  filter?: string;
  projectId?: string;
  limit?: number;
  offset?: number;
  sort?: string[];
  /**
   * Project membership, pushed into the indexer's WHERE clause so ranking and
   * limiting happen inside the authorised set. Without it a project-scoped search
   * can only trim a globally ranked page, which drops every authorised hit that
   * ranked below the cutoff (issue #258).
   */
  membership?: SearchMembership;
  /**
   * Authorised workspace ids for an unprojected search (`projectScope === undefined`):
   * constrains `workspace_file` documents inside SQL ranking while leaving other
   * document types untouched. An empty array excludes every `workspace_file` hit.
   */
  workspaceIds?: string[];
  /**
   * The query's vector on the model chat meaning search is bound to: the indexer
   * answers `vectorHits` beside the keyword hits, inside the same filter
   * (`search/chat-meaning/`). It goes over POST only.
   */
  vector?: { model: string; values: number[]; limit: number };
};

/** Id sets defining what one project can see, mirroring `filterSearchHitsForProject`. */
export type SearchMembership = {
  sessions?: string[];
  workspaces?: string[];
  jobs?: string[];
  agents?: string[];
};

export type SearchQueryResult = {
  hits: Array<Record<string, unknown>>;
  /**
   * Meaning hits, when the query carried a vector (`SearchQueryParams.vector`):
   * the chat units nearest it, found inside the same filter as `hits`, each with
   * `vector_score` (cosine, -1 to 1), best first.
   */
  vectorHits?: Array<Record<string, unknown>>;
  query: string;
  processingTimeMs: number;
  estimatedTotalHits?: number;
  offset?: number;
  limit?: number;
  partial?: boolean;
};

type PendingSessionReindex = {
  agentId?: string;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
};

/** Non-negative integer from the environment, falling back when unset or junk. */
function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Generation counter for indexer-side rebuilds, anchored on globalThis because
 * Player One evaluates this plugin in more than one context per process: the sink
 * caching fingerprints and the code triggering a full reindex are not
 * guaranteed to share a module scope. Same pattern as the orchestration DB
 * slot in db.ts.
 */
function fullReindexGeneration(): number {
  const slot = globalThis as unknown as { __g1_searchFullReindexGeneration?: number };
  return slot.__g1_searchFullReindexGeneration ?? 0;
}

function bumpFullReindexGeneration(): void {
  const slot = globalThis as unknown as { __g1_searchFullReindexGeneration?: number };
  slot.__g1_searchFullReindexGeneration = fullReindexGeneration() + 1;
}

type PendingWorkspaceReindex = {
  dirty: boolean;
  /**
   * The paths the workspace watcher named since the last flush, or null once
   * any event that did not name all of its paths arrived (a sync, a tool
   * write, a truncated watcher batch, a workspace update). Null makes the
   * crawl re-stat every kept file; the paths let it re-stat only those.
   */
  changedPaths: Set<string> | null;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
};

/** Past this many named paths in one debounce window, the next crawl sweeps instead. */
const MAX_PENDING_CHANGED_PATHS = 512;

/**
 * The paths a `workspace.files.updated` event names completely, or null.
 *
 * Only the workspace watcher's events are taken at their word: it reports
 * paths relative to the workspace root, and says so when it cut the list
 * (`pathsTruncated`). Other publishers' `path` fields mean different things
 * (a job folder, a link, a move's source), so their events count as naming
 * nothing.
 */
export function watcherChangedPaths(event: { type: string; payload?: Record<string, unknown> }): string[] | null {
  const payload = event.payload;
  if (event.type !== "workspace.files.updated" || payload?.origin !== "watcher" || payload.pathsTruncated === true) {
    return null;
  }
  const named: unknown[] = Array.isArray(payload.paths) ? payload.paths : [payload.path];
  const paths = named.filter((value): value is string => typeof value === "string" && value.length > 0);
  return paths.length > 0 && paths.length === named.length ? paths : null;
}

export function createSearchIndexerSink(logger?: PluginLogger): DomainEventSink | null {
  const config = resolveConfig();
  if (!config.url) {
    logger?.info?.("[events] search indexer sink disabled (SEARCH_INDEXER_URL not set)");
    return null;
  }

  // Debounce session reindexing: collect session keys and flush after 10s idle
  const SESSION_DEBOUNCE_MS = 10_000;
  const pendingSessions = new Map<string, PendingSessionReindex>();

  function maybeDeletePendingSession(sessionKey: string): void {
    const state = pendingSessions.get(sessionKey);
    if (!state) {
      return;
    }
    if (state.dirty || state.timer || state.inFlight) {
      return;
    }
    pendingSessions.delete(sessionKey);
  }

  function armSessionTimer(sessionKey: string): void {
    const state = pendingSessions.get(sessionKey);
    if (!state || state.inFlight) {
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      const current = pendingSessions.get(sessionKey);
      if (!current) {
        return;
      }
      current.timer = undefined;
      void flushSessionReindex(sessionKey);
    }, SESSION_DEBOUNCE_MS);
  }

  async function flushSessionReindex(sessionKey: string): Promise<void> {
    const state = pendingSessions.get(sessionKey);
    if (!state) {
      return;
    }
    if (state.inFlight || !state.dirty) {
      maybeDeletePendingSession(sessionKey);
      return;
    }

    state.dirty = false;
    const agentId = state.agentId;
    logger?.info?.(`[events] search-indexer: flushing session reindex for ${sessionKey}`);
    const run = reindexScope(config, { scope: "session", sessionKey, agentId })
      .catch((err) => {
        logger?.warn?.(
          `[events] search indexer session reindex failed for ${sessionKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        const current = pendingSessions.get(sessionKey);
        if (!current || current.inFlight !== run) {
          return;
        }
        current.inFlight = undefined;
        if (current.dirty) {
          armSessionTimer(sessionKey);
          return;
        }
        maybeDeletePendingSession(sessionKey);
      });
    state.inFlight = run;
    await run;
  }

  function scheduleSessionReindex(sessionKey: string, agentId?: string): void {
    const state = pendingSessions.get(sessionKey) ?? { dirty: false };
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.dirty = true;
    state.agentId = agentId ?? state.agentId;
    pendingSessions.set(sessionKey, state);
    if (state.inFlight) {
      return;
    }
    armSessionTimer(sessionKey);
  }

  async function removeSessionFromSearch(sessionKey: string): Promise<void> {
    const state = pendingSessions.get(sessionKey);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state) {
      state.dirty = false;
    }

    // Let an already-started ingest finish before clearing the scope, so its
    // late response cannot put the trashed chat back. A restore that arrives
    // while we wait marks the same state dirty and is reingested afterwards.
    if (state?.inFlight) {
      await state.inFlight;
    }
    await replaceScope(config, `session:${sessionKey}`, []);
    maybeDeletePendingSession(sessionKey);
  }

  // Debounce workspace file reindexing (10s) -- prevents constant re-indexing of
  // large workspaces. Configurable because a test driving the real flush path
  // otherwise has to fake the clock, and a shared fake clock lets one test's
  // sink fire inside another's.
  const WORKSPACE_DEBOUNCE_MS = readPositiveIntEnv("SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS", 10_000);
  // Cap concurrent workspace doc crawls/builds so a post-restart burst of
  // workspace.files.updated events (6+ workspaces firing together after boot)
  // does not stack 6 simultaneous crawl+document heaps on top of startup RSS.
  const WORKSPACE_REINDEX_CONCURRENCY = readPositiveIntEnv("SEARCH_INDEXER_WORKSPACE_CONCURRENCY", 2);
  const pendingWorkspaces = new Map<string, PendingWorkspaceReindex>();
  const readyWorkspaceQueue: string[] = [];
  const queuedWorkspaceIds = new Set<string>();
  let activeWorkspaceReindexes = 0;

  // What the indexer holds for each workspace scope, as far as this process has
  // shipped it and the indexer has acknowledged: the whole-scope fingerprint (the
  // cheap "nothing changed" check), the workspace-level fingerprint (name, slug,
  // description reach every document body, so a change there re-ships the whole
  // scope), and the per-file fingerprints a later crawl is diffed against to find
  // exactly which files moved (#535). Bounded by the number of workspaces and the
  // crawl cap: at most 5,000 entries of a path plus a short "size:mtime" string
  // per workspace, under 1 MB for a capped workspace and a few MB for a tenant
  // with many large ones. Cleared when a scope is deleted or when a full reindex
  // invalidates what the indexer holds. Lost on restart by design: the first
  // flush after boot is a whole-scope replace, which is one of the three ways a
  // drifted scope is re-asserted (see flushWorkspaceReindex).
  type ShippedWorkspaceScope = {
    fingerprint: string;
    metaFingerprint: string;
    files: Map<string, string>;
  };
  const shippedScopes = new Map<string, ShippedWorkspaceScope>();
  // A scope-count disagreement is warned once per workspace per process; the
  // timing line records every re-assert, so a persistent disagreement stays
  // visible without becoming a line per flush.
  const driftWarned = new Set<string>();
  let shippedGeneration = fullReindexGeneration();

  function forgetShippedScopesAfterFullReindex(): void {
    const current = fullReindexGeneration();
    if (current === shippedGeneration) {
      return;
    }
    // A full reindex rebuilds the indexer's side from scratch, so what we last
    // shipped is no longer evidence of what it holds.
    shippedGeneration = current;
    shippedScopes.clear();
    driftWarned.clear();
  }

  function maybeDeletePendingWorkspace(workspaceId: string): void {
    const state = pendingWorkspaces.get(workspaceId);
    if (!state) {
      return;
    }
    if (state.dirty || state.timer || state.inFlight || queuedWorkspaceIds.has(workspaceId)) {
      return;
    }
    pendingWorkspaces.delete(workspaceId);
  }

  function drainWorkspaceQueue(): void {
    while (activeWorkspaceReindexes < WORKSPACE_REINDEX_CONCURRENCY && readyWorkspaceQueue.length > 0) {
      const nextId = readyWorkspaceQueue.shift()!;
      queuedWorkspaceIds.delete(nextId);
      const state = pendingWorkspaces.get(nextId);
      if (!state || state.inFlight || !state.dirty) {
        maybeDeletePendingWorkspace(nextId);
        continue;
      }
      void flushWorkspaceReindex(nextId);
    }
  }

  function enqueueWorkspaceFlush(workspaceId: string): void {
    if (queuedWorkspaceIds.has(workspaceId)) {
      return;
    }
    queuedWorkspaceIds.add(workspaceId);
    readyWorkspaceQueue.push(workspaceId);
    drainWorkspaceQueue();
  }

  function armWorkspaceTimer(workspaceId: string): void {
    const state = pendingWorkspaces.get(workspaceId);
    if (!state || state.inFlight || queuedWorkspaceIds.has(workspaceId)) {
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      const current = pendingWorkspaces.get(workspaceId);
      if (!current) {
        return;
      }
      current.timer = undefined;
      enqueueWorkspaceFlush(workspaceId);
    }, WORKSPACE_DEBOUNCE_MS);
  }

  async function flushWorkspaceReindex(workspaceId: string): Promise<void> {
    const state = pendingWorkspaces.get(workspaceId);
    if (!state) {
      return;
    }
    if (state.inFlight || !state.dirty) {
      maybeDeletePendingWorkspace(workspaceId);
      return;
    }

    state.dirty = false;
    activeWorkspaceReindexes += 1;
    const hint: WorkspaceCrawlHint = state.changedPaths ? { changedPaths: [...state.changedPaths] } : {};
    state.changedPaths = new Set();
    forgetShippedScopesAfterFullReindex();
    // Timed in halves deliberately. The crawl runs on EVERY event, including the
    // ones the fingerprint then skips, so it is the floor no scope-level change
    // can remove. Build-and-ship is the half the per-file patch shrinks (#535):
    // it now scales with what changed, not with the workspace. The line keeps
    // the prefix the before-picture was measured with and appends what went on
    // the wire and what the indexer did with it.
    const crawlStartedAt = Date.now();
    const run = bootTime(`search:ws-docs:${workspaceId}`, () => buildWorkspaceFileSearchScope(workspaceId, hint))
      .then(async (scope) => {
        const crawlMs = Date.now() - crawlStartedAt;
        const scopeKey = `workspace_files:${workspaceId}`;
        const shipped = shippedScopes.get(workspaceId);
        // The crawl is what produced the fingerprint, so it has already run.
        // What is skipped here is the expensive half: building documents,
        // serialising them, posting them, and the indexer's own compare and
        // write. A scheduled sync emits workspace.files.updated once a minute
        // whether or not it moved a file, which is how an idle tenant came to
        // rebuild 1,513 documents for zero upserts, 1,440 times a day.
        if (shipped?.fingerprint === scope.fingerprint) {
          logger?.info?.(
            `[events] search-indexer: workspace ${workspaceId} unchanged (${scope.fileCount} files); skipped rebuild (crawl ${crawlMs}ms)`,
          );
          return;
        }
        logger?.info?.(`[events] search-indexer: rebuilding workspace ${workspaceId} (${scope.fileCount} files)`);

        // Whole-scope replace whenever this process cannot vouch for what the
        // indexer holds: nothing shipped yet (boot, or a full-reindex generation
        // bump cleared it), or a workspace-level field changed and every document
        // body moved with it. Otherwise post exactly the files that moved, with
        // the vanished ones as explicit deletes -- /ingest/replace cannot take a
        // partial payload because absence is its deletion signal; /ingest/patch
        // is the verb where absence means nothing.
        const whole = !shipped || shipped.metaFingerprint !== scope.metaFingerprint;
        const buildStartedAt = Date.now();
        const upserts = whole ? scope.documents() : scope.documentsFor(changedPaths(shipped.files, scope.files));
        const deletes = whole ? [] : vanishedPaths(shipped.files, scope.files).map(scope.documentId);
        const buildMs = Date.now() - buildStartedAt;
        const shipStartedAt = Date.now();
        const outcome = whole
          ? await replaceScope(config, scopeKey, upserts)
          : await patchScope(config, scopeKey, upserts, deletes);
        const shipMs = Date.now() - shipStartedAt;
        logger?.info?.(
          `[events] search-indexer: rebuilt workspace ${workspaceId} (${scope.fileCount} files) ` +
            `crawl ${crawlMs}ms build ${buildMs}ms ship ${shipMs}ms ` +
            `upserts ${upserts.length} deletes ${deletes.length} bytes ${outcome.bytes} mode ${whole ? "full" : "patch"} ` +
            `(indexer upserted ${outcome.indexed ?? "?"} deleted ${outcome.deleted ?? "?"})`,
        );

        // Drift check. A patch cannot vouch for the rows it did not carry, so the
        // indexer reports how many it holds for the scope afterwards and we compare
        // that with the crawl. A disagreement means the indexer's copy has drifted
        // (a lost row, a race with its own reconcile) and the scope is re-asserted
        // whole NOW rather than waiting for the indexer's hourly reconcile to heal
        // it. Not applied when the crawl hit its cap: the set is then a prefix of
        // the tree, and two crawlers agreeing on the prefix is a coincidence of
        // traversal order, not a contract (#544).
        if (
          !whole &&
          !scope.capped &&
          typeof outcome.scopeCount === "number" &&
          outcome.scopeCount !== scope.fileCount
        ) {
          if (!driftWarned.has(workspaceId)) {
            driftWarned.add(workspaceId);
            logger?.warn?.(
              `[events] search-indexer: workspace ${workspaceId} scope count drift: indexer holds ${outcome.scopeCount} documents, ` +
                `crawl found ${scope.fileCount}; re-asserting the whole scope now (warned once per workspace per process; ` +
                `each re-assert is on the "re-asserted workspace" line)`,
            );
          }
          const reassertStartedAt = Date.now();
          const all = scope.documents();
          const reasserted = await replaceScope(config, scopeKey, all);
          logger?.info?.(
            `[events] search-indexer: re-asserted workspace ${workspaceId} (${scope.fileCount} files) ` +
              `ship ${Date.now() - reassertStartedAt}ms bytes ${reasserted.bytes} mode full (drift) ` +
              `(indexer upserted ${reasserted.indexed ?? "?"} deleted ${reasserted.deleted ?? "?"})`,
          );
        }

        // Recorded only after the post lands. A failed post must re-send next
        // pass rather than skip on the strength of what it meant to ship.
        shippedScopes.set(workspaceId, {
          fingerprint: scope.fingerprint,
          metaFingerprint: scope.metaFingerprint,
          files: scope.files,
        });
      })
      .catch((err) => {
        logger?.warn?.(
          `[events] search indexer workspace reindex failed for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        activeWorkspaceReindexes = Math.max(0, activeWorkspaceReindexes - 1);
        const current = pendingWorkspaces.get(workspaceId);
        if (current && current.inFlight === run) {
          current.inFlight = undefined;
          if (current.dirty) {
            armWorkspaceTimer(workspaceId);
          } else {
            maybeDeletePendingWorkspace(workspaceId);
          }
        }
        drainWorkspaceQueue();
      });
    state.inFlight = run;
    await run;
  }

  function scheduleWorkspaceReindex(workspaceId: string, namedPaths: string[] | null): void {
    const state = pendingWorkspaces.get(workspaceId) ?? { dirty: false, changedPaths: new Set<string>() };
    if (state.timer) {
      clearTimeout(state.timer);
    }
    if (!namedPaths) {
      state.changedPaths = null;
    } else if (state.changedPaths) {
      for (const changed of namedPaths) {
        state.changedPaths.add(changed);
      }
      // Watcher batches that keep arriving inside the debounce would grow this
      // without end; past a few hundred paths a sweep is the cheaper crawl anyway.
      if (state.changedPaths.size > MAX_PENDING_CHANGED_PATHS) {
        state.changedPaths = null;
      }
    }
    state.dirty = true;
    pendingWorkspaces.set(workspaceId, state);
    if (state.inFlight || queuedWorkspaceIds.has(workspaceId)) {
      return;
    }
    armWorkspaceTimer(workspaceId);
  }

  // Debounce skills/agents reindexing (60s debounce)
  const SCOPE_DEBOUNCE_MS = 60_000;
  const pendingScopes = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleScopeReindex(scope: "agents" | "skills"): void {
    const existing = pendingScopes.get(scope);
    if (existing) {
      clearTimeout(existing);
    }
    pendingScopes.set(
      scope,
      setTimeout(() => {
        pendingScopes.delete(scope);
        logger?.info?.(`[events] search-indexer: flushing scope reindex for ${scope}`);
        reindexScope(config, { scope }).catch((err) => {
          logger?.warn?.(
            `[events] search indexer ${scope} reindex failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, SCOPE_DEBOUNCE_MS),
    );
  }

  return {
    name: "search-indexer",
    mode: "background",
    handle: async (event) => {
      switch (event.type) {
        case "job.updated":
          await replaceScope(config, `job:${event.entityId}`, await buildJobSearchDocuments(event.entityId));
          return;
        case "job.deleted":
          await replaceScope(config, `job:${event.entityId}`, []);
          await replaceScope(config, `job_tasks:${event.entityId}`, []);
          return;
        case "tasks.updated":
          await replaceScope(config, `job_tasks:${event.entityId}`, await buildTaskSearchDocuments(event.entityId));
          return;
        case "workspace.updated":
        case "workspace.files.updated":
          // A Fold attach or detach changes no file: no keyword re-crawl for it.
          if (event.payload?.action === "fold_binding") {
            return;
          }
          scheduleWorkspaceReindex(event.entityId, watcherChangedPaths(event));
          return;
        case "workspace.deleted":
          forgetWorkspaceCrawl(event.entityId);
          await replaceScope(config, `workspace_files:${event.entityId}`, []);
          // A workspace id can be reused by a restore; without this the
          // recreated scope would match its old fingerprint and never ship.
          shippedScopes.delete(event.entityId);
          driftWarned.delete(event.entityId);
          return;
        case "session_index.updated": {
          const sessionKey = event.entityId;
          const agentId = typeof event.payload?.agentId === "string" ? event.payload.agentId : undefined;
          const action = typeof event.payload?.action === "string" ? event.payload.action : undefined;
          // Archiving and a chat's picture change the sidebar only. The transcript
          // remains searchable, so do not spend a search-indexer request reingesting it.
          if (action === "archive" || action === "unarchive" || action === "archive_bulk" || action === "picture") {
            return;
          }
          if ((action === "trash_bulk" || action === "restore_bulk") && Array.isArray(event.payload?.sessionKeys)) {
            const sessionKeys = [
              ...new Set(
                event.payload.sessionKeys
                  .filter((key): key is string => typeof key === "string")
                  .map((key) => key.trim())
                  .filter(Boolean),
              ),
            ];
            if (action === "trash_bulk") {
              const searchDeleteSessionKeys = Array.isArray(event.payload?.searchDeleteSessionKeys)
                ? [
                    ...new Set(
                      event.payload.searchDeleteSessionKeys
                        .filter((key): key is string => typeof key === "string")
                        .map((key) => key.trim())
                        .filter(Boolean),
                    ),
                  ]
                : sessionKeys;
              const searchReindexSessionKeys = Array.isArray(event.payload?.searchReindexSessionKeys)
                ? [
                    ...new Set(
                      event.payload.searchReindexSessionKeys
                        .filter((key): key is string => typeof key === "string")
                        .map((key) => key.trim())
                        .filter(Boolean),
                    ),
                  ]
                : [];
              for (const key of searchDeleteSessionKeys) {
                await removeSessionFromSearch(key);
              }
              for (const key of searchReindexSessionKeys) {
                scheduleSessionReindex(key);
              }
            } else {
              for (const key of sessionKeys) {
                scheduleSessionReindex(key);
              }
            }
            return;
          }
          if (sessionKey && sessionKey !== "*") {
            if (action === "delete" || action === "trash" || action === "purge") {
              await removeSessionFromSearch(sessionKey);
            } else {
              scheduleSessionReindex(sessionKey, agentId);
            }
          }
          return;
        }
        case "skills.updated":
          scheduleScopeReindex("skills");
          return;
        case "agents.updated":
          scheduleScopeReindex("agents");
          return;
        default:
          return;
      }
    },
  };
}

/** Paths whose per-file fingerprint is new or different from what was shipped. */
function changedPaths(shipped: Map<string, string>, current: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [relativePath, fingerprint] of current) {
    if (shipped.get(relativePath) !== fingerprint) {
      out.push(relativePath);
    }
  }
  return out;
}

/** Paths that were shipped and are no longer in the crawl. */
function vanishedPaths(shipped: Map<string, string>, current: Map<string, string>): string[] {
  const out: string[] = [];
  for (const relativePath of shipped.keys()) {
    if (!current.has(relativePath)) {
      out.push(relativePath);
    }
  }
  return out;
}

function resolveConfig(): SearchIndexerConfig {
  return {
    url: process.env.SEARCH_INDEXER_URL?.trim() || undefined,
    apiKey: process.env.SEARCH_INDEXER_API_KEY?.trim() || undefined,
  };
}

async function reindexScope(
  config: SearchIndexerConfig,
  body: { scope: string; sessionKey?: string; agentId?: string },
): Promise<void> {
  if (!config.url) {
    return;
  }
  const endpoint = new URL("/ingest/reindex-scope", config.url);
  await requestJson(endpoint, body, config.apiKey, "POST", WRITE_REQUEST_TIMEOUT_MS);
}

/** What an ingest post did, plus what it cost on the wire. */
type IngestOutcome = {
  indexed?: number;
  deleted?: number;
  /** Rows the indexer holds for the scope after applying; patch only. */
  scopeCount?: number;
  /** Serialised request body, for the timing line. */
  bytes: number;
};

type IngestResponse = { ok?: boolean; indexed?: number; deleted?: number; scopeCount?: number };

async function postIngest(config: SearchIndexerConfig, pathname: string, body: unknown): Promise<IngestOutcome> {
  if (!config.url) {
    return { bytes: 0 };
  }
  const endpoint = new URL(pathname, config.url);
  const payload = JSON.stringify(body);
  const response = await requestSerialized<IngestResponse>(
    endpoint,
    payload,
    config.apiKey,
    "POST",
    WRITE_REQUEST_TIMEOUT_MS,
  );
  return {
    indexed: typeof response?.indexed === "number" ? response.indexed : undefined,
    deleted: typeof response?.deleted === "number" ? response.deleted : undefined,
    scopeCount: typeof response?.scopeCount === "number" ? response.scopeCount : undefined,
    bytes: Buffer.byteLength(payload),
  };
}

/** Re-assert a whole scope: the indexer upserts what changed and deletes what is absent. */
async function replaceScope(
  config: SearchIndexerConfig,
  scopeKey: string,
  documents: unknown[],
): Promise<IngestOutcome> {
  return await postIngest(config, "/ingest/replace", { scopeKey, documents });
}

/**
 * Apply a partial change to a scope: upsert these, delete those, touch nothing
 * else (#535). An indexer older than the verb answers 404; there is deliberately
 * no fallback to a whole-scope replace -- components deploy together and a mixed
 * instance is a deploy to fix, not a state to support -- but the error says what
 * covers the gap, because the indexer's own hourly reconcile re-crawls every
 * workspace from disk and keeps the index current until it is updated.
 */
async function patchScope(
  config: SearchIndexerConfig,
  scopeKey: string,
  upserts: unknown[],
  deletes: string[],
): Promise<IngestOutcome> {
  try {
    return await postIngest(config, "/ingest/patch", { scopeKey, upserts, deletes });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("search_indexer_http_404")) {
      throw new Error(
        "indexer does not support /ingest/patch (older image); its hourly reconcile keeps this workspace current until it is updated, and this pass will be retried",
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The last reading the indexer actually gave, one per process.
 *
 * A probe that times out is a fact about the probe, not about the sidecar. In
 * the 0.3.244 shakedown (abnormality 16) `search.index.status` answered
 * `ok:false, search_indexer_timeout: GET /admin/status did not respond within
 * 10000ms` while an in-pod fetch of that same URL answered HTTP 200 in
 * 223-728 ms, so every reader -- the admin page, the header count, the
 * `search_index_status` tool -- showed a dead index that was healthy
 * throughout. Same family as the /health readiness read of 0.3.230: a timeout
 * says nothing about the resource, so it is reported as its own outcome and
 * never as the resource's state.
 *
 * One good reading is kept here and replayed, marked `stale` with its age,
 * when a probe times out inside LAST_GOOD_STATUS_MAX_AGE_MS. Past that the
 * silence is long enough to be an outage and the answer goes back to
 * `ok:false`. On globalThis because Player One evaluates this module in more than
 * one context per process -- the same reason the generation counter above is.
 */
export const LAST_GOOD_STATUS_MAX_AGE_MS = 10 * 60_000;

type LastGoodStatus = { reading: SearchIndexerStatusResult; at: number };

function lastGoodStatusSlot(): { value: LastGoodStatus | null } {
  return resolveGlobalSingleton<{ value: LastGoodStatus | null }>(
    Symbol.for("player-one.search.last-good-status"),
    () => ({
      value: null,
    }),
  );
}

/** The slot outlives `vi.resetModules()`, so a suite has to be able to empty it. */
export function clearLastGoodSearchIndexerStatusForTests(): void {
  lastGoodStatusSlot().value = null;
}

export async function getSearchIndexerStatus(options?: { signal?: AbortSignal }): Promise<SearchIndexerStatusResult> {
  const config = resolveConfig();
  if (!config.url) {
    return {
      configured: false,
      ok: false,
      error: "SEARCH_INDEXER_URL not set",
    };
  }

  try {
    const endpoint = new URL("/admin/status", config.url);
    const payload = await requestJson<SearchIndexerStatusResult>(
      endpoint,
      undefined,
      config.apiKey,
      "GET",
      READ_REQUEST_TIMEOUT_MS,
      options?.signal,
    );
    const reading: SearchIndexerStatusResult = {
      configured: true,
      ok: payload?.ok === true,
      url: config.url,
      version: payload?.version,
      indexName: payload?.indexName,
      documents: payload?.documents,
      runs: payload?.runs,
    };
    // A fresh answer is authoritative either way: a good one becomes the reading
    // a later timeout may replay, and a bad one empties the slot so that timeout
    // cannot replay an ok reading the indexer has since retracted.
    lastGoodStatusSlot().value = reading.ok ? { reading, at: Date.now() } : null;
    return reading;
  } catch (error) {
    if (options?.signal?.aborted) {
      return { configured: true, ok: false, url: config.url, error: "aborted", probe: "error" };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith("search_indexer_timeout:")) {
      // A refusal, a reset, a bad address: the indexer itself answered, so it is
      // the evidence, and whatever we were holding stops being current.
      lastGoodStatusSlot().value = null;
      return { configured: true, ok: false, url: config.url, error: message, probe: "error" };
    }
    const lastGood = lastGoodStatusSlot().value;
    const ageMs = lastGood ? Math.max(0, Date.now() - lastGood.at) : Number.POSITIVE_INFINITY;
    if (!lastGood || ageMs > LAST_GOOD_STATUS_MAX_AGE_MS) {
      // Nothing recent enough to stand in: an indexer that has been silent this
      // long IS the finding, and it is reported as a timeout rather than as an
      // answer we never got.
      return { configured: true, ok: false, url: config.url, error: message, probe: "timeout" };
    }
    return {
      ...lastGood.reading,
      url: config.url,
      probe: "timeout",
      probeError: message,
      stale: true,
      lastOkAt: new Date(lastGood.at).toISOString(),
      ageMs,
    };
  }
}

export async function triggerSearchIndexerFullReindex(): Promise<SearchIndexerReindexResult> {
  const config = resolveConfig();
  if (!config.url) {
    return {
      ok: false,
      error: "SEARCH_INDEXER_URL not set",
    };
  }

  // Anything cached about what the indexer already holds stops being evidence
  // the moment it rebuilds from scratch.
  bumpFullReindexGeneration();

  const endpoint = new URL("/admin/reindex/full", config.url);
  const payload = await requestJson<{
    ok?: boolean;
    runId?: string;
    indexed?: number;
    deleted?: number;
    accepted?: boolean;
    alreadyRunning?: boolean;
    skipped?: boolean;
    error?: string;
  }>(endpoint, {}, config.apiKey, "POST", FULL_REINDEX_REQUEST_TIMEOUT_MS);

  return {
    ok: payload?.ok === true,
    runId: payload?.runId,
    indexed: payload?.indexed,
    deleted: payload?.deleted,
    accepted: payload?.accepted === true,
    alreadyRunning: payload?.alreadyRunning === true,
    skipped: payload?.skipped === true,
    error: payload?.error,
  };
}

/** Gate options for querySearchIndex: timeoutMs (post-admission deadline), admitWithinMs (queue-wait bound), and acceptPartial (opt in to first-pass hits when pass 2 timed out). */
export type SearchIndexGateOptions = GateRunOptions & { acceptPartial?: boolean };

export async function querySearchIndex(
  params: SearchQueryParams,
  opts?: SearchIndexGateOptions,
): Promise<SearchQueryResult> {
  const config = resolveConfig();
  if (!config.url) {
    return { hits: [], query: params.q, processingTimeMs: 0 };
  }

  const endpoint = new URL("/search", config.url);
  endpoint.searchParams.set("q", params.q);
  if (params.type) {
    endpoint.searchParams.set("type", params.type);
  }
  if (params.filter) {
    endpoint.searchParams.set("filter", params.filter);
  }
  if (typeof params.limit === "number") {
    endpoint.searchParams.set("limit", String(params.limit));
  }
  if (typeof params.offset === "number") {
    endpoint.searchParams.set("offset", String(params.offset));
  }
  if (params.sort?.length) {
    endpoint.searchParams.set("sort", params.sort.join(","));
  }

  // Membership id sets outgrow a query string -- a 549-session project serialises to
  // tens of KB, past the request-header budget -- so a scoped search goes over POST
  // with the same parameters in the body.
  const membership = params.membership;
  const workspaceIds = params.workspaceIds;
  const postBody =
    membership === undefined && workspaceIds === undefined && params.vector === undefined
      ? undefined
      : {
          q: params.q,
          ...(params.type ? { type: params.type } : {}),
          ...(params.filter ? { filter: params.filter } : {}),
          ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
          ...(typeof params.offset === "number" ? { offset: params.offset } : {}),
          ...(params.sort?.length ? { sort: params.sort } : {}),
          ...(membership ? { membership } : {}),
          ...(workspaceIds !== undefined ? { workspaceIds } : {}),
          ...(params.vector ? { vector: params.vector } : {}),
        };

  // FTS queries are CPU-bound SQL (0.4-1.8s each on a 200m-CPU container);
  // more than ~2 in flight contend past any sane deadline. One process-wide
  // gate covers every read path (context_search, files-search, UI RPC).
  // SEARCH_INDEXER_CONCURRENCY overrides; 0 = unbounded.
  const gate = getGate("search-indexer-read", gateWidthFromEnv("SEARCH_INDEXER_CONCURRENCY", 2));
  // Keep the transport backstop above the caller's deadline, so a caller who
  // asks for MORE time than the 10s default actually gets it (and the gate's
  // named timeout error, not a generic transport error, reports the expiry).
  const transportMs = Math.max(READ_REQUEST_TIMEOUT_MS, (opts?.timeoutMs ?? 0) + 1_000);
  const payload = await gate.run(opts ?? {}, async (signal) => {
    if (postBody) {
      try {
        return await requestJson<SearchQueryResult>(endpoint, postBody, config.apiKey, "POST", transportMs, signal);
      } catch (error) {
        // An indexer older than the membership contract has no POST /search. Degrading
        // to the unscoped GET keeps search working through a staggered deploy: callers
        // still post-filter, so the result is today's behaviour, never a leak.
        if (!(error instanceof Error) || !error.message.startsWith("search_indexer_http_404")) {
          throw error;
        }
      }
    }
    return await requestJson<SearchQueryResult>(endpoint, undefined, config.apiKey, "GET", transportMs, signal);
  });
  if (payload?.partial === true && !opts?.acceptPartial) {
    throw new Error('search_indexer_http_504:{"ok":false,"error":"search_timeout"}');
  }
  return {
    hits: Array.isArray(payload?.hits) ? payload.hits : [],
    ...(Array.isArray(payload?.vectorHits) ? { vectorHits: payload.vectorHits } : {}),
    query: payload?.query ?? params.q,
    processingTimeMs: typeof payload?.processingTimeMs === "number" ? payload.processingTimeMs : 0,
    estimatedTotalHits: typeof payload?.estimatedTotalHits === "number" ? payload.estimatedTotalHits : undefined,
    offset: typeof payload?.offset === "number" ? payload.offset : undefined,
    limit: typeof payload?.limit === "number" ? payload.limit : undefined,
    ...(payload?.partial === true ? { partial: true } : {}),
  };
}

/**
 * One JSON call to the indexer behind its API key, for the routes that are not
 * search or ingest: meaning search's `/vectors/*` (`search/chat-meaning/`).
 * Null when no indexer is configured.
 */
export async function postSearchIndexer<T>(
  pathname: string,
  body: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<T | null> {
  const config = resolveConfig();
  if (!config.url) {
    return null;
  }
  return await requestJson<T>(
    new URL(pathname, config.url),
    body,
    config.apiKey,
    "POST",
    opts.timeoutMs ?? WRITE_REQUEST_TIMEOUT_MS,
  );
}

function readTimeoutMs(envName: string, fallbackMs: number): number {
  const raw = process.env[envName];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : fallbackMs;
}

const READ_REQUEST_TIMEOUT_MS = readTimeoutMs("SEARCH_INDEXER_READ_TIMEOUT_MS", 10_000);
const WRITE_REQUEST_TIMEOUT_MS = readTimeoutMs("SEARCH_INDEXER_WRITE_TIMEOUT_MS", 60_000);
const FULL_REINDEX_REQUEST_TIMEOUT_MS = readTimeoutMs("SEARCH_INDEXER_FULL_REINDEX_TIMEOUT_MS", 180_000);

async function requestJson<T>(
  url: URL,
  body: unknown,
  apiKey?: string,
  method: "GET" | "POST" = "POST",
  timeoutMs = READ_REQUEST_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  return await requestSerialized<T>(
    url,
    body === undefined ? "" : JSON.stringify(body),
    apiKey,
    method,
    timeoutMs,
    signal,
  );
}

/** The transport: a body already serialised, so a caller can know what it sent without stringifying twice. */
async function requestSerialized<T>(
  url: URL,
  payload: string,
  apiKey?: string,
  method: "GET" | "POST" = "POST",
  timeoutMs = READ_REQUEST_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const client = url.protocol === "https:" ? https : http;

  if (signal?.aborted) {
    throw abortReasonError(signal);
  }

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        req.destroy();
        reject(new Error(`search_indexer_timeout: ${method} ${url.pathname} did not respond within ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(method === "POST"
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          const status = res.statusCode ?? 500;
          if (status >= 200 && status < 300) {
            const text = Buffer.concat(chunks).toString("utf8").trim();
            resolve((text ? JSON.parse(text) : {}) as T);
            return;
          }
          reject(new Error(`search_indexer_http_${status}:${Buffer.concat(chunks).toString("utf8")}`));
        });
      },
    );

    // Caller-supplied abort (the gate's post-admission deadline): close the
    // socket NOW instead of waiting for the transport timeout above, so an
    // abandoned query stops occupying the indexer.
    if (signal) {
      onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        req.destroy();
        reject(abortReasonError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    });
    if (method === "POST" && payload) {
      req.write(payload);
    }
    req.end();
  });
}
