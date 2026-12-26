// `backup.export.estimate`: what the Backup tab says before the button is
// pressed ("Download size about 4.2 GB in 9 parts"), and the summary the start
// hands to the prepared set.
//
// Counts come from the packers' own candidate lists within the scope. Bytes
// and parts come from packing: the export's own list of entities
// (`resolveExportEntities`) is packed by the export's own packers into a
// writer that cuts parts by the real writer's rules but writes nothing
// (`SizingPartWriter`), and sizes every entry at its uncompressed size with
// the zip, part and encryption overheads on top. It must never be below the
// backup, because it is what chooses between a whole prepared set and the
// rolling window. Two earlier estimates erred small on a live instance: one
// assumed compression, and both walked the census once, while the packers
// carry some trees twice (an agent's workspace through both the agent and its
// Workspace, a Memory Space inside its Workspace) and the walk never saw a
// Workspace outside the config home. Packing is what the backup does, so there
// is nothing left to drift.
//
// Packing for an estimate reads only what a packer needs to know what it would
// write: folders are walked and files sized, not read; the `instance` packer
// sizes a database snapshot from its file and write-ahead log, and never opens
// the vault; the chat packer searches each transcript for its attachments,
// picking up where it left off when the transcript only grew, and writes no
// redacted copy. The same count of entries, per folder, lets a backup that
// would hold more entries than a restore reads be refused before a part is
// written, naming the folders that hold the most.
//
// It is still real work, so it is done once: callers asking for the same
// backup share one run (single flight), a finished one answers for
// `ESTIMATE_CACHE_MS` (the Backup tab asks on opening and on every tick of
// Include secrets, and the start reuses it), and a run whose callers have all
// gone (their connections closed, or their pages let it go,
// `releaseBackupSizing`) stops at its next item.
//
// And it never holds the gateway: every loop in it gives the event loop a
// turn once it has worked for `TURN_BUDGET_MS` (`shared/event-loop-turns.ts`),
// and the flows are listed once per run (`withFlowListing`). Listing them once
// per flow, and giving a turn only every 25 items, stopped mai's gateway for
// 2 s at a time while the Backup tab was open (2026-10-02).

import { relativeWithin } from "../canon/paths.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import type { FolderFileCounts } from "./entry-limit.js";
import { exportProjectGraphFor } from "./export-project-graph.js";
import {
  appendProjectAvatars,
  buildMasterManifest,
  entityPackContext,
  packContextFor,
  resolveExportEntities,
} from "./export.js";
import type {
  EntityTypeV7,
  ExportEstimateProgress,
  ExportEstimateReady,
  ExportEstimateRequest,
  ManifestSummaryV7,
  PreparedSetMode,
} from "./full-contracts.js";
import { buildManifestSummary } from "./manifest-summary.js";
import {
  SELECTION_KEY_BY_TYPE,
  type EntityType,
  type ExportFlags,
  type ManifestEntity,
  type Selection,
} from "./manifest.js";
import { withFlowListing } from "./pack-flows.js";
import { physicalRoots, resolveInstanceRoots } from "./pack-instance.js";
import { getPacker, hasPacker } from "./pack.js";
import { DEFAULT_PART_BYTES, planPreparedSet, type PreparedSetPlan } from "./prepared-set.js";
import { exportSelectionFor, filterGraphToExportedEntities, scopeEligibleIds, validateExportScope } from "./scope.js";
import { sizingMounts, withSizingMounts } from "./sizing-mounts.js";
import { SizingPartWriter } from "./sizing-writer.js";

/** What packing into the sizing writer measured. */
export interface SelectionMeasure {
  /** Uncompressed bytes the backup would carry: what a restore writes back (`restoredBytes`). */
  bytes: number;
  /** Archive bytes of every part, overheads and encryption included. */
  archiveBytes: number;
  /** Parts the writer would cut. */
  partCount: number;
  /** The largest part's archive bytes. */
  largestPartBytes: number;
  /** Entries the parts would hold, each part's header included: what a restore's bound counts. */
  entries: number;
  /** Files per folder, under their paths in the instance's roots where they have one. */
  files: FolderFileCounts;
  /** Network mounts the backup reads but this did not measure (sizing-mounts.ts); absent when none. */
  notMeasured?: string[];
}

/** How the prepared set would hold an archive of a given size, whose largest part is given: lane 3's `planPreparedSet`, adapted. */
export type PreparedSetPlanner = (
  archiveBytes: number,
  options?: { largestPartBytes?: number },
) => Promise<{
  mode: PreparedSetMode;
  fits: boolean;
  freeBytes: number;
}>;

function selectedTypes(selection: Selection): Set<EntityType> {
  const types = new Set<EntityType>();
  for (const [type, key] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<[EntityType, keyof Selection]>) {
    const value = selection[key];
    if (value === "all" || (Array.isArray(value) && value.length > 0)) {
      types.add(type);
    }
  }
  return types;
}

/** Entities per selected type within the scope. */
export async function countSelection(
  scope: ExportEstimateRequest["scope"],
  selection: Selection,
  signal?: AbortSignal,
): Promise<Partial<Record<EntityTypeV7, number>>> {
  validateExportScope(scope, selection);
  const graph = await exportProjectGraphFor(scope, selection);
  const eligible = scopeEligibleIds(scope, selection, graph);
  const projectIds = graph.projects.map((project) => project.sourceId);
  const counts: Partial<Record<EntityTypeV7, number>> = {};
  for (const type of selectedTypes(selection)) {
    await yieldTurnIfDue(signal);
    const value = selection[SELECTION_KEY_BY_TYPE[type]];
    if (Array.isArray(value)) {
      counts[type] = value.length;
      continue;
    }
    counts[type] = hasPacker(type) ? await getPacker(type).count({ projectIds, eligible: eligible?.[type] }) : 0;
  }
  return counts;
}

/**
 * The path a file is named by when a backup holds too many: relative to the
 * instance root it lives under (`workspaces/app/node_modules`), or as it is
 * when it lives outside them.
 */
function instanceFolderPath(): (absPath: string) => string | null {
  const dirs = physicalRoots(resolveInstanceRoots()).map((root) => root.dir);
  return (absPath) => {
    for (const dir of dirs) {
      const rel = relativeWithin(dir, absPath, { realpath: false });
      if (rel) {
        return rel.split("\\").join("/");
      }
    }
    return absPath.split("\\").join("/").replace(/^\/+/, "");
  };
}

/**
 * Packs what a backup of `request` would carry into a writer that only
 * counts, the way the export packs it: the same entities in the same order,
 * the Projects' avatars, then the master manifest. An entity whose packer
 * fails here counts what it appended before failing, as it would in the
 * backup, which skips it or fails there.
 */
export async function measureSelection(
  request: Pick<ExportEstimateRequest, "scope" | "flags"> & { selection: Selection },
  partBytes: number = DEFAULT_PART_BYTES,
  signal?: AbortSignal,
  progress?: SizingProgress,
): Promise<SelectionMeasure> {
  // Network mounts other than the instance's own are named, not walked (sizing-mounts.ts).
  const mounts = sizingMounts(physicalRoots(resolveInstanceRoots()).map((root) => root.dir));
  const measure = await withSizingMounts(
    mounts,
    async () => await measureEntities(request, partBytes, signal, progress),
  );
  return mounts.notMeasured.size > 0 ? { ...measure, notMeasured: [...mounts.notMeasured] } : measure;
}

async function measureEntities(
  request: Pick<ExportEstimateRequest, "scope" | "flags"> & { selection: Selection },
  partBytes: number,
  signal: AbortSignal | undefined,
  progress: SizingProgress | undefined,
): Promise<SelectionMeasure> {
  const options = { selection: request.selection, scope: request.scope, flags: request.flags };
  const plan = await resolveExportEntities({ ...options, ...(signal ? { signal } : {}) });
  if (progress) {
    progress.entitiesTotal = plan.resolved.length;
  }
  const writer = new SizingPartWriter({
    partBytesThreshold: partBytes,
    folderPathOf: instanceFolderPath(),
    ...(signal ? { signal } : {}),
  });
  if (progress) {
    progress.writer = writer;
  }
  const ctx = packContextFor(writer, request.flags, plan.selectedProjectIds);
  const entities: ManifestEntity[] = [];
  const skipped: Array<{ type: string; id: string; reason: string }> = [];
  for (const item of plan.resolved) {
    try {
      const entity = await getPacker(item.type).pack(item.id, entityPackContext(ctx, plan, item));
      entities.push({
        ...entity,
        logicalKey: entity.logicalKey ?? entity.id,
        addedBy: item.addedBy,
        ...(item.dependencyReason ? { dependencyReason: item.dependencyReason } : {}),
      });
    } catch (err) {
      signal?.throwIfAborted();
      skipped.push({ type: item.type, id: item.id, reason: err instanceof Error ? err.message : String(err) });
    }
    if (progress) {
      progress.entitiesDone += 1;
    }
    await yieldTurnIfDue(signal);
  }
  signal?.throwIfAborted();
  const graph = filterGraphToExportedEntities(plan.selectedProjectGraph, entities, plan.selectedProjectIds);
  const projects = await appendProjectAvatars(writer, graph);
  await writer.ensureOpen();
  const master = await buildMasterManifest({
    exportId: "0".repeat(22),
    partCount: writer.openPartNumber,
    platformVersion: getPlayerOneBuildInfo().commit,
    actor: "estimate",
    options,
    projects,
    graph,
    entities,
    skipped,
    restoredBytes: writer.appendedBytes,
    encrypted: true,
  });
  await writer.append("manifest.json", JSON.stringify(master, null, 2));
  const bytes = writer.appendedBytes;
  const parts = await writer.sizeParts();
  return {
    bytes,
    archiveBytes: parts.archiveBytes,
    partCount: parts.partCount,
    largestPartBytes: parts.largestPartBytes,
    entries: writer.entryCount,
    files: writer.folderCounts,
  };
}

/** What one sizing measured, shared by every caller of the same backup. */
export interface MeasuredBackup {
  counts: Partial<Record<EntityTypeV7, number>>;
  measure: SelectionMeasure;
}

/** How long a finished sizing answers the same backup again. */
export const ESTIMATE_CACHE_MS = 60_000;

/** How far a sizing has got: what `backup.export.estimate` reports while it runs. */
export interface SizingProgress {
  entitiesDone: number;
  /** 0 until the backup's items are listed. */
  entitiesTotal: number;
  /** The writer being sized into, once there is one: its files and bytes so far. */
  writer: SizingPartWriter | null;
}

interface Flight {
  promise: Promise<MeasuredBackup>;
  controller: AbortController;
  progress: SizingProgress;
  /** Its place in the queue (`SIZING_PRIORITY`): a start's run first, then an administrator's estimate, then any other. */
  priority: number;
  /** Callers awaiting the answer (a start, a test). */
  waiters: number;
  /** Connections that asked and are still open (the Backup tab, polling), each with who asked over it: the run goes on for them. */
  sockets: Map<object, { owner: unknown; dispose: () => void }>;
  /** Asked by something with no connection to watch, which never goes away: the run goes on to the end. */
  pinned: boolean;
  settled: boolean;
}

const flights = new Map<string, Flight>();
const finished = new Map<string, { at: number; value: MeasuredBackup }>();
/** Sizings that failed, kept as briefly as answers are, so a page asking again does not start one again and again. */
const failed = new Map<string, { at: number; error: unknown }>();
/**
 * Sizings stopped at the time limit (a read that never returned): failed
 * until someone asks again on purpose (`retry`), never retried by a page that
 * is only polling, however long ago. At most `STUCK_KEPT`, the oldest dropped.
 */
const stuck = new Map<string, { error: unknown }>();
const STUCK_KEPT = 32;
let runsStarted = 0;

/** Sizings started since the process began (tests: two callers, one run). */
export function estimateRunsStarted(): number {
  return runsStarted;
}

/** Tests: forget every finished sizing. */
export function clearEstimateCacheForTests(): void {
  finished.clear();
  failed.clear();
  stuck.clear();
}

type SizingRequest = Pick<ExportEstimateRequest, "scope" | "flags"> & { selection: Selection };

/**
 * A request reduced to what the sizing reads, in one spelling: the known
 * flags as booleans, the scope's own fields, the selection's known keys in a
 * fixed order with their ids sorted. A caller cannot force a fresh sizing by
 * reordering or adding properties. A selection naming a key nobody knows is
 * refused here, as the export would refuse it.
 */
export function normaliseSizingRequest(request: SizingRequest): SizingRequest {
  const known = new Set<string>(Object.values(SELECTION_KEY_BY_TYPE));
  const unknown = Object.keys(request.selection).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new Error(`backup: unknown selection key '${unknown[0]}'`);
  }
  const selection: Selection = {};
  for (const key of [...known].toSorted() as Array<keyof Selection>) {
    const value = request.selection[key];
    if (value === "all") {
      (selection as Record<string, unknown>)[key] = "all";
    } else if (Array.isArray(value)) {
      (selection as Record<string, unknown>)[key] = [...new Set(value.map(String))].toSorted();
    }
  }
  const scope: ExportEstimateRequest["scope"] =
    request.scope.kind === "project"
      ? { kind: "project", projectId: String(request.scope.projectId) }
      : request.scope.kind === "projects"
        ? { kind: "projects", projectIds: [...new Set(request.scope.projectIds.map(String))].toSorted() }
        : { kind: request.scope.kind };
  const flags = request.flags as Partial<Record<keyof ExportFlags, unknown>>;
  return {
    scope,
    selection,
    flags: {
      includeDependencies: flags.includeDependencies === true,
      includeWorkspaceFiles: flags.includeWorkspaceFiles === true,
      includeSecrets: flags.includeSecrets === true, // secret-scan-ok: a flag name, not a credential
      includeAgentSkills: flags.includeAgentSkills === true,
      skipOnError: flags.skipOnError === true,
    },
  };
}

function sizingKey(request: SizingRequest, partBytes: number): string {
  return JSON.stringify([request.scope, request.selection, request.flags, partBytes]);
}

// One sizing at a time on this instance. A run waits for the slot in a
// queue of at most `MAX_QUEUED_SIZINGS` (a start is never turned away), a run
// a backup start waits for goes ahead of runs that only answer estimates, and
// a run that holds the slot past `SIZING_TIME_LIMIT_MS` (a read that never
// returns, on a network mount say) is failed and gives the slot up.

/** Runs that may wait for the slot at once; one more is refused, busy. */
export const MAX_QUEUED_SIZINGS = 3;
/** The longest a run may hold the slot. */
export const SIZING_TIME_LIMIT_MS = 10 * 60_000;

let maxQueued = MAX_QUEUED_SIZINGS;
let timeLimitMs = SIZING_TIME_LIMIT_MS;

/** Tests: the queue's length and the time limit (null restores the defaults). */
export function setSizingLimitsForTests(limits: { queued?: number | null; timeLimitMs?: number | null }): void {
  if (limits.queued !== undefined) {
    maxQueued = limits.queued ?? MAX_QUEUED_SIZINGS;
  }
  if (limits.timeLimitMs !== undefined) {
    timeLimitMs = limits.timeLimitMs ?? SIZING_TIME_LIMIT_MS;
  }
}

/**
 * Places in the sizing queue: a backup start's run goes first, then an
 * estimate an administrator asked for, then any other estimate. Only the last
 * is ever refused for a full queue, so callers without `operator.admin` cannot
 * keep the operator's Backup tab waiting.
 */
export const SIZING_PRIORITY = { estimate: 0, adminEstimate: 1, start: 2 } as const;

/** Player One is already measuring as many backups as it queues: try again shortly. */
export class SizingBusyError extends Error {
  constructor() {
    super("Arc is already measuring other backups. Try again in a minute.");
    this.name = "SizingBusyError";
  }
}

let slotHeld = false;
const slotQueue: Array<{ flight: Flight; wake: () => void }> = [];

/**
 * Hands the slot to the next run, still held, so no run arriving meanwhile
 * can take it first: the first a start waits for, else the first in the
 * queue. With nobody waiting, the slot is free.
 */
function passSlotOn(): void {
  let first = 0;
  for (let at = 1; at < slotQueue.length; at += 1) {
    if (slotQueue[at].flight.priority > slotQueue[first].flight.priority) {
      first = at;
    }
  }
  const [next] = slotQueue.splice(first, 1);
  if (next) {
    next.wake();
  } else {
    slotHeld = false;
  }
}

/** Waits for the instance's one sizing slot; returns how to give it up (once). */
async function takeSizingSlot(flight: Flight): Promise<() => void> {
  const signal = flight.controller.signal;
  signal.throwIfAborted();
  if (slotHeld) {
    // Woken by `passSlotOn`, which hands the slot over held.
    await new Promise<void>((resolve, reject) => {
      const entry = {
        flight,
        wake: (): void => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        const at = slotQueue.indexOf(entry);
        if (at >= 0) {
          slotQueue.splice(at, 1);
        }
        reject(signal.reason);
      };
      slotQueue.push(entry);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  } else {
    slotHeld = true;
  }
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      passSlotOn();
    }
  };
  // Stopped as it was handed the slot: it passes the slot straight on.
  if (signal.aborted) {
    release();
    signal.throwIfAborted();
  }
  return release;
}

/** `promise`, or a rejection as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Stops a run nobody is waiting for or watching any more. */
function releaseIfUnwanted(flight: Flight): void {
  if (!flight.settled && flight.waiters === 0 && flight.sockets.size === 0 && !flight.pinned) {
    flight.controller.abort(new Error("backup: the estimate was cancelled: nobody is waiting for it"));
  }
}

function forgetExpired(now: number): void {
  for (const map of [finished, failed]) {
    for (const [key, entry] of map) {
      if (now - entry.at >= ESTIMATE_CACHE_MS) {
        map.delete(key);
      }
    }
  }
}

/**
 * The run for `key`: the one under way, or a new one that waits for the
 * instance's one sizing slot. A new run past a full queue is refused
 * (`SizingBusyError`), unless a backup start waits for it (`priority`).
 */
function flightFor(
  key: string,
  request: SizingRequest,
  partBytes: number,
  priority: number = SIZING_PRIORITY.estimate,
): Flight {
  const running = flights.get(key);
  // A run being stopped (everyone left) is not joined: this caller starts afresh.
  if (running && !running.controller.signal.aborted) {
    running.priority = Math.max(running.priority, priority);
    return running;
  }
  // Only an estimate for a caller without `operator.admin` is ever turned away.
  if (priority === SIZING_PRIORITY.estimate && slotHeld && slotQueue.length >= maxQueued) {
    throw new SizingBusyError();
  }
  const controller = new AbortController();
  const progress: SizingProgress = { entitiesDone: 0, entitiesTotal: 0, writer: null };
  runsStarted += 1;
  let timedOut = false;
  const flight = {
    controller,
    progress,
    priority,
    waiters: 0,
    sockets: new Map<object, { owner: unknown; dispose: () => void }>(),
    pinned: false,
    settled: false,
  } as Omit<Flight, "promise"> as Flight;
  flight.promise = (async (): Promise<MeasuredBackup> => {
    const release = await takeSizingSlot(flight);
    // A read that never returns cannot keep the slot: past the limit the run
    // is failed, stopped and gives the slot up, whatever it is waiting for.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(
          `backup: measuring this backup took longer than ${Math.round(timeLimitMs / 1000)} seconds, so it was stopped. Ask again to measure it once more.`,
        );
        timedOut = true;
        controller.abort(error);
        release();
        reject(error);
      }, timeLimitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        // One listing of the flows serves the whole run (`withFlowListing`).
        withFlowListing(async (): Promise<MeasuredBackup> => {
          const counts = await countSelection(request.scope, request.selection, controller.signal);
          const measure = await measureSelection(request, partBytes, controller.signal, progress);
          return { counts, measure };
        }),
        limit,
      ]);
    } finally {
      clearTimeout(timer);
      release();
    }
  })();
  const promise = flight.promise;
  flights.set(key, flight);
  promise.then(
    (value) => {
      finished.set(key, { at: Date.now(), value });
      failed.delete(key);
      stuck.delete(key);
    },
    (error: unknown) => {
      // A run stopped because nobody wanted it is not a failure. One stopped
      // at the time limit is, and stays one until someone asks again on
      // purpose: polling would only start the stuck read again.
      if (timedOut) {
        stuck.delete(key);
        stuck.set(key, { error });
        for (const old of stuck.keys()) {
          if (stuck.size <= STUCK_KEPT) {
            break;
          }
          stuck.delete(old);
        }
      } else if (!controller.signal.aborted) {
        failed.set(key, { at: Date.now(), error });
      }
    },
  );
  void promise
    .finally(() => {
      flight.settled = true;
      for (const { dispose } of flight.sockets.values()) {
        dispose();
      }
      flight.sockets.clear();
      for (const [owner, run] of runOfOwner) {
        if (run === flight) {
          runOfOwner.delete(owner);
        }
      }
      if (flights.get(key) === flight) {
        flights.delete(key);
      }
    })
    .catch(() => undefined);
  return flight;
}

/** The connection a caller asked over, as the gateway hands it to a handler: its socket, which says when it closes. */
type WatchedSocket = {
  readyState?: number;
  once: (event: "close", listener: () => void) => unknown;
  off?: (event: "close", listener: () => void) => unknown;
};

/**
 * The run each caller keeps going: one per person (`owner`, the signed-in
 * user), or per connection when the caller is no one in particular. Asking
 * for another backup lets the last one go, over any of that person's
 * connections, so several open pages cannot hold more than one place in the
 * queue.
 */
const runOfOwner = new Map<unknown, Flight>();

function socketOf(client: unknown): WatchedSocket | null {
  const socket = (client as { socket?: unknown } | null | undefined)?.socket as Partial<WatchedSocket> | undefined;
  return socket && typeof socket.once === "function" ? (socket as WatchedSocket) : null;
}

/** Stops watching `flight` over every connection of `owner`, and stops the run if nobody else wants it. */
function letGo(flight: Flight, owner: unknown): void {
  for (const [socket, watcher] of flight.sockets) {
    if (watcher.owner === owner) {
      watcher.dispose();
      flight.sockets.delete(socket);
    }
  }
  releaseIfUnwanted(flight);
}

/**
 * Keeps a run going while `client`'s connection is open, or to its end when
 * there is no connection to watch. `owner` is who asked (null: whoever is on
 * this connection).
 */
function watch(flight: Flight, client: unknown, owner: string | null): void {
  const socket = socketOf(client);
  if (!socket) {
    flight.pinned = true;
    return;
  }
  const who: unknown = owner ?? socket;
  const previous = runOfOwner.get(who);
  if (previous && previous !== flight) {
    letGo(previous, who);
  }
  runOfOwner.set(who, flight);
  if (flight.sockets.has(socket)) {
    return;
  }
  if (typeof socket.readyState === "number" && socket.readyState >= 2) {
    releaseIfUnwanted(flight);
    return;
  }
  const onClose = (): void => {
    flight.sockets.delete(socket);
    releaseIfUnwanted(flight);
  };
  socket.once("close", onClose);
  flight.sockets.set(socket, { owner: who, dispose: () => socket.off?.("close", onClose) });
}

/**
 * Sizes a backup once for every caller asking for the same one, and waits for
 * the answer: a finished sizing younger than `ESTIMATE_CACHE_MS` answers at
 * once (unless `fresh`, which only a run already under way may answer), a
 * running one is joined, and otherwise one starts, once no other sizing holds
 * the instance's one slot. A caller whose `signal` aborts (its backup deleted)
 * stops waiting; a run nobody waits for or watches any more stops at its next
 * entry and nothing is kept.
 */
export async function measureBackup(
  asked: SizingRequest,
  partBytes: number,
  options: { signal?: AbortSignal; fresh?: boolean; priority?: boolean } = {},
): Promise<MeasuredBackup> {
  const request = normaliseSizingRequest(asked);
  const key = sizingKey(request, partBytes);
  forgetExpired(Date.now());
  const cached = options.fresh ? undefined : finished.get(key);
  if (cached) {
    return cached.value;
  }
  const flight = flightFor(
    key,
    request,
    partBytes,
    options.priority === true ? SIZING_PRIORITY.start : SIZING_PRIORITY.estimate,
  );
  flight.waiters += 1;
  try {
    return await untilAborted(flight.promise, options.signal);
  } finally {
    flight.waiters -= 1;
    releaseIfUnwanted(flight);
  }
}

/** What a look at a sizing found: its answer, or how far it has got. */
export type SizingLook =
  | { state: "ready"; value: MeasuredBackup }
  | { state: "measuring"; progress: ExportEstimateProgress };

/**
 * Looks at a backup's sizing without waiting for it: the answer when there is
 * one, else how far the run has got, starting it if none is running. The run
 * goes on while `client`'s connection stays open (a page polling for it), and
 * stops once it closes and nothing else wants it. A failed run's error is
 * thrown, here and to the next look for a minute.
 */
export function lookAtBackupSizing(
  asked: SizingRequest,
  partBytes: number,
  client: unknown,
  caller: { owner?: string | null; admin?: boolean; retry?: boolean } = {},
): SizingLook {
  const request = normaliseSizingRequest(asked);
  validateExportScope(request.scope, request.selection);
  const key = sizingKey(request, partBytes);
  forgetExpired(Date.now());
  const cached = finished.get(key);
  if (cached) {
    return { state: "ready", value: cached.value };
  }
  if (caller.retry === true && !flights.has(key)) {
    // Asked again on purpose: whatever failed before is tried once more.
    stuck.delete(key);
    failed.delete(key);
  }
  const failure = stuck.get(key) ?? failed.get(key);
  if (failure && !flights.has(key)) {
    throw failure.error;
  }
  const flight = flightFor(
    key,
    request,
    partBytes,
    caller.admin === true ? SIZING_PRIORITY.adminEstimate : SIZING_PRIORITY.estimate,
  );
  watch(flight, client, caller.owner ?? null);
  const writer = flight.progress.writer;
  return {
    state: "measuring",
    progress: {
      entitiesDone: flight.progress.entitiesDone,
      entitiesTotal: flight.progress.entitiesTotal,
      files: writer?.entryCount ?? 0,
      bytes: writer?.appendedBytes ?? 0,
    },
  };
}

/**
 * Lets a sizing go for the connection `client` asked over: the page that asked
 * has closed or moved on, though its connection stays open (the app keeps one
 * connection for every page). The run stops at once when nobody else is
 * waiting for it or watching it, another page of the same person included,
 * and keeps nothing. False when no run of that backup is going.
 */
export function releaseBackupSizing(
  asked: SizingRequest,
  partBytes: number,
  client: unknown,
  caller: { owner?: string | null } = {},
): boolean {
  const flight = flights.get(sizingKey(normaliseSizingRequest(asked), partBytes));
  const socket = socketOf(client);
  if (!flight || flight.settled || !socket) {
    return false;
  }
  const watcher = flight.sockets.get(socket);
  if (watcher) {
    watcher.dispose();
    flight.sockets.delete(socket);
  }
  const who: unknown = caller.owner ?? socket;
  const stillWatched = [...flight.sockets.values()].some((other) => other.owner === who);
  if (runOfOwner.get(who) === flight && !stillWatched) {
    runOfOwner.delete(who);
  }
  releaseIfUnwanted(flight);
  return true;
}

/**
 * How far a running sizing of this backup has got, without starting one or
 * joining it: what a start's export reports while it is `preparing`. Null
 * when no sizing of it is running.
 */
export function sizingProgressOf(asked: SizingRequest, partBytes: number): ExportEstimateProgress | null {
  const flight = flights.get(sizingKey(normaliseSizingRequest(asked), partBytes));
  if (!flight) {
    return null;
  }
  const writer = flight.progress.writer;
  return {
    entitiesDone: flight.progress.entitiesDone,
    entitiesTotal: flight.progress.entitiesTotal,
    files: writer?.entryCount ?? 0,
    bytes: writer?.appendedBytes ?? 0,
  };
}

/**
 * The estimate and the summary the export starts with, and the entries it
 * would write, every part's header included, counted per folder. The sizing is
 * shared (`measureBackup`); the plan against free space is made fresh each time.
 */
export async function estimateExport(
  request: ExportEstimateRequest,
  deps: { plan: PreparedSetPlanner; partBytes: number; signal?: AbortSignal; fresh?: boolean; priority?: boolean },
): Promise<{
  response: ExportEstimateReady;
  summary: ManifestSummaryV7;
  entries: { total: number; files: FolderFileCounts };
}> {
  const selection = exportSelectionFor(request.scope, request.selection);
  const measured = await measureBackup({ scope: request.scope, flags: request.flags, selection }, deps.partBytes, {
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.fresh ? { fresh: true } : {}),
    ...(deps.priority ? { priority: true } : {}),
  });
  return await planEstimate(request, measured, deps.plan);
}

/** An estimate's answer from a finished sizing: the plan against free space, made fresh each time. */
export async function planEstimate(
  request: ExportEstimateRequest,
  { counts, measure: measured }: MeasuredBackup,
  planner: PreparedSetPlanner,
): Promise<{
  response: ExportEstimateReady;
  summary: ManifestSummaryV7;
  entries: { total: number; files: FolderFileCounts };
}> {
  // Part of the backup was not measured: its size is unknown, so it is
  // planned as if it had no end, which only the rolling window can hold.
  const notMeasured = measured.notMeasured ?? [];
  const plan = await planner(notMeasured.length > 0 ? Number.MAX_SAFE_INTEGER : measured.archiveBytes, {
    largestPartBytes: measured.largestPartBytes,
  });
  const summary = await buildManifestSummary({
    counts,
    restoredBytes: measured.bytes,
    includesSecrets: request.flags.includeSecrets, // secret-scan-ok: a flag or field name, not a credential
    encrypted: false,
  });
  return {
    response: {
      state: "ready",
      counts,
      bytes: measured.bytes,
      archiveBytes: measured.archiveBytes,
      partCount: Math.max(1, measured.partCount),
      freeBytes: plan.freeBytes,
      mode: plan.mode,
      fits: plan.fits,
      ...(notMeasured.length > 0 ? { notMeasured } : {}),
    },
    summary,
    entries: { total: measured.entries, files: measured.files },
  };
}

/**
 * The prepared set's own rule (`planPreparedSet`, `prepared-set.ts`): the whole
 * set when it fits, else a rolling window of two parts, else no. The plan holds
 * the space it will need; `keep` takes a plan that fits, reservation and all,
 * and without it the reservation is released at once, because an estimate
 * holds nothing.
 */
export function preparedSetPlanner(
  keep?: (plan: Extract<PreparedSetPlan, { ok: true }>) => void,
  plannerOptions: { allowRollingWindow?: boolean } = {},
): PreparedSetPlanner {
  return async (archiveBytes, options = {}) => {
    // A rolling window holds two parts on disk, and a part holding one file
    // larger than the part size is that file's size.
    const plan = await planPreparedSet({
      archiveBytes,
      partBytes: Math.max(DEFAULT_PART_BYTES, Math.ceil(options.largestPartBytes ?? 0)),
      ...(plannerOptions.allowRollingWindow === false ? { allowRollingWindow: false } : {}),
    });
    if (plan.ok) {
      if (keep) {
        keep(plan);
      } else {
        plan.reservation.release();
      }
      return { mode: plan.mode, fits: true, freeBytes: plan.freeBytes ?? 0 };
    }
    // What was tried last: the rolling window when the whole set could not fit (unless rolling window is disabled).
    return {
      mode:
        plannerOptions.allowRollingWindow === false
          ? "wholeSet"
          : plan.neededBytes < archiveBytes
            ? "rollingWindow"
            : "wholeSet",
      fits: false,
      freeBytes: plan.freeBytes ?? 0,
    };
  };
}
