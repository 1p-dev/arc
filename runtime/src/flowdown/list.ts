/**
 * Flow enumeration helper.
 *
 * Walks every registered workspace's `flows/<name>/FLOW.md`, parses
 * each file and reports declared trigger blocks without registering them.
 * Used by:
 *   - the `flowdown.listFlows` runtime method (the Library tab UI)
 *   - the `list_flows` agent tool
 *   - every trigger lookup (`getAllFlowTriggerSubscriptions`): the 30 s cron
 *     scan and each inbound channel message, twice
 *
 * Edits and deletes must show on the very next call, so there is no TTL.
 * What is kept between calls is only what the disk itself says is unchanged:
 * a folder's listing while its mtime holds, and a FLOW.md's parse while its
 * inode, size, mtime and ctime hold. A call therefore stats each `flows/`
 * folder and each FLOW.md, and reads and parses only what moved. Trigger rows
 * carry fire state from the database, so they are kept only until the flow
 * tables are next written (`flowStateStamp`).
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { workspaceList } from "../workspaces/manager.js";
import { parseFlow } from "./lib/parser.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape } from "./lib/types.js";
import { buildFlowTriggerSubscriptions, type FlowTriggerSubscription } from "./store/trigger-registry.js";

// ---------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------

export interface FlowTriggerSummary {
  subscriptionId: string;
  type: string; // cron | poller | event | webhook | manual | ...
  state: "active" | "draft" | "disabled";
  declaration: Record<string, unknown>;
  registeredAt: number;
  lastFiredAt?: number;
  lastRunId?: string;
  lastError?: string;
  fireCount: number;
  /** For cron subs only: next scheduled fire as ms-since-epoch. */
  nextFireAt: number | null;
}

export interface FlowStepSummary {
  name: string;
  runFlows: string[];
  runSkills: string[];
  runJobs: string[];
  hasWait: boolean;
  hasAskOperator: boolean;
}

export interface FlowSummary {
  name: string;
  description: string;
  /** v6 shape declared in the FLOW.md `## Shape` section (default state-machine). */
  shape: FlowShape;
  path: string;
  workspaceId: string;
  workspaceName: string;
  stepCount: number;
  steps: FlowStepSummary[];
  triggers: FlowTriggerSubscription[];
  /** Declared in file but NOT matched to a live subscription. */
  unregisteredTriggerCount: number;
  /** mtime of the FLOW.md file in epoch ms. Drives the Library "latest first" sort. */
  modifiedAt: number;
  parseError?: string;
}

// ---------------------------------------------------------------------------
// Disk walk, kept between calls
// ---------------------------------------------------------------------------

/**
 * A change this close to the moment it was read may share its mtime with a
 * later change (coarse mtimes on some filesystems, two writes in one tick), so
 * a listing or parse read that soon after its mtime is read again next call.
 * The same rule as git's "racily clean" index entries.
 */
const RACY_WINDOW_MS = 2_000;

type CachedFolder = {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  hasFlowFile: boolean;
  subfolders: string[];
};

type ParsedFlow = ReturnType<typeof parseFlow>;

type CachedFlowFile = {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  parsed?: ParsedFlow;
  parseError?: string;
  /** The trigger rows last built from this parse, and the database state they were built at. */
  triggers?: { stamp: string; workspaceId: string; rows: FlowTriggerSubscription[] };
};

type FlowsTreeCache = {
  folders: Map<string, CachedFolder>;
  files: Map<string, CachedFlowFile>;
};

/** Keyed by the `flows/` folder's path, so a workspace that moves starts afresh. */
const flowsTreeCache = new Map<string, FlowsTreeCache>();

/** Disk work done by `listFlows`, for tests and probes that hold it to what changed. */
export const flowListingCounters = { folderReads: 0, fileParses: 0, triggerBuilds: 0 };

/** Forget every kept listing and parse (tests). */
export function resetFlowListingCacheForTests(): void {
  flowsTreeCache.clear();
  flowListingCounters.folderReads = 0;
  flowListingCounters.fileParses = 0;
  flowListingCounters.triggerBuilds = 0;
  flowStateWatch = null;
}

// ---------------------------------------------------------------------------
// Trigger rows, kept while the flow tables are unwritten
// ---------------------------------------------------------------------------

/**
 * A flow's trigger rows come from its parse AND from two tables: its latest
 * accepted build (`flow_builds`) and each row's runtime state, fire history
 * included (`flow_trigger_state`). Building them costs a realpath, a few
 * hashes and several queries per row, which was most of a listing's cost once
 * the parses were kept. So they are kept too, until either table is written.
 *
 * Every write to them, by any code on the shared connection, bumps a counter
 * through temporary triggers (they live only on this connection and never
 * touch the store file); a commit by another connection moves SQLite's
 * `data_version`. The stamp is both. Any doubt (no database, a reopened
 * connection, a failed query) gives no stamp, and the rows are built fresh.
 */
const FLOW_STATE_TABLES = ["flow_builds", "flow_trigger_state"] as const;

let flowStateWatch: { db: DatabaseSync; read: () => string | null } | null = null;

/**
 * Which connection the stamp belongs to. A reopened connection starts its
 * write counter and `data_version` afresh, so without this its first stamp
 * would match the last connection's and old rows would pass for current.
 * Never reset: it only ever has to differ from every earlier connection's.
 */
let flowStateEpoch = 0;

function watchFlowState(db: DatabaseSync): { db: DatabaseSync; read: () => string | null } {
  db.exec(
    "CREATE TEMP TABLE IF NOT EXISTS flow_listing_writes (n INTEGER NOT NULL);" +
      "INSERT INTO temp.flow_listing_writes (n) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM temp.flow_listing_writes);",
  );
  for (const table of FLOW_STATE_TABLES) {
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(
        `CREATE TEMP TRIGGER IF NOT EXISTS flow_listing_${table}_${op.toLowerCase()} AFTER ${op} ON ${table} ` +
          "BEGIN UPDATE flow_listing_writes SET n = n + 1; END;",
      );
    }
  }
  const writes = db.prepare("SELECT n FROM temp.flow_listing_writes");
  const version = db.prepare("PRAGMA data_version");
  const epoch = ++flowStateEpoch;
  return {
    db,
    read: () => {
      const n = (writes.get() as { n?: unknown } | undefined)?.n;
      const v = (version.get() as { data_version?: unknown } | undefined)?.data_version;
      // A reading that is not two numbers vouches for nothing.
      return typeof n === "number" && typeof v === "number" ? `${epoch}:${n}:${v}` : null;
    },
  };
}

/** The flow tables' write stamp, or null when it cannot be read (rows are then built fresh). */
function flowStateStamp(): string | null {
  try {
    const db = getOrchestrationDb();
    if (flowStateWatch?.db !== db) {
      flowStateWatch = watchFlowState(db);
    }
    return flowStateWatch.read();
  } catch {
    flowStateWatch = null;
    return null;
  }
}

function isRacy(readAt: number, mtimeMs: number): boolean {
  return readAt - mtimeMs < RACY_WINDOW_MS;
}

const SKIPPED_FLOW_SUBDIRS = new Set(["scripts", "node_modules"]);

/**
 * The FLOW.md files under `flowsDir`, in the order a fresh walk would give.
 * A folder is listed again only when its inode or mtime moved (an entry was
 * added, removed or renamed in it); otherwise its last listing stands.
 * Yields to the event loop when a turn budget elapses so a cold walk over a
 * large workspace never stalls the gateway.
 */
async function walkFlowFiles(
  flowsDir: string,
  previous: FlowsTreeCache | undefined,
  next: FlowsTreeCache,
): Promise<string[]> {
  const out: string[] = [];
  async function visit(dir: string): Promise<void> {
    await yieldTurnIfDue();
    let stat: nodeFs.Stats | undefined;
    try {
      // Most workspaces have no flows/ folder: answering that without a thrown
      // error is most of what a pass over them costs.
      stat = nodeFs.statSync(dir, { throwIfNoEntry: false });
    } catch {
      return;
    }
    if (!stat?.isDirectory()) {
      return;
    }
    let folder = previous?.folders.get(dir);
    if (
      !folder ||
      folder.ino !== stat.ino ||
      folder.mtimeMs !== stat.mtimeMs ||
      folder.ctimeMs !== stat.ctimeMs ||
      isRacy(folder.readAt, folder.mtimeMs)
    ) {
      let entries: nodeFs.Dirent[];
      try {
        entries = nodeFs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      flowListingCounters.folderReads++;
      folder = {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        readAt: Date.now(),
        hasFlowFile: false,
        subfolders: [],
      };
      for (const e of entries) {
        if (e.isFile() && e.name === "FLOW.md") {
          folder.hasFlowFile = true;
        } else if (e.isDirectory() && !e.name.startsWith(".") && !SKIPPED_FLOW_SUBDIRS.has(e.name)) {
          folder.subfolders.push(e.name);
        }
      }
    }
    next.folders.set(dir, folder);
    if (folder.hasFlowFile) {
      out.push(nodePath.join(dir, "FLOW.md"));
    }
    for (const name of folder.subfolders) {
      await visit(nodePath.join(dir, name));
    }
  }
  await visit(flowsDir);
  return out;
}

/**
 * One FLOW.md, stat'ed every call and read and parsed only when its inode,
 * size, mtime or ctime moved. A failed stat gives mtime 0 and a fresh read, as
 * before: those flows sort to the bottom.
 */
function readFlowFile(
  flowPath: string,
  previous: FlowsTreeCache | undefined,
  next: FlowsTreeCache,
): { modifiedAt: number; parsed?: ParsedFlow; parseError?: string; entry?: CachedFlowFile } {
  let stat: nodeFs.Stats | undefined;
  try {
    stat = nodeFs.statSync(flowPath);
  } catch {
    // ignore -- modifiedAt stays 0 and the file is read below
  }
  const kept = stat ? previous?.files.get(flowPath) : undefined;
  if (
    stat &&
    kept &&
    kept.ino === stat.ino &&
    kept.size === stat.size &&
    kept.mtimeMs === stat.mtimeMs &&
    kept.ctimeMs === stat.ctimeMs &&
    !isRacy(kept.readAt, kept.mtimeMs)
  ) {
    next.files.set(flowPath, kept);
    return { modifiedAt: kept.mtimeMs, parsed: kept.parsed, parseError: kept.parseError, entry: kept };
  }
  const readAt = Date.now();
  let parsed: ParsedFlow | undefined;
  let parseError: string | undefined;
  try {
    flowListingCounters.fileParses++;
    parsed = parseFlow(nodeFs.readFileSync(flowPath, "utf-8"), nodePath.basename(flowPath));
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }
  let entry: CachedFlowFile | undefined;
  if (stat) {
    entry = {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      readAt,
      parsed,
      parseError,
    };
    next.files.set(flowPath, entry);
  }
  return { modifiedAt: stat?.mtimeMs ?? 0, parsed, parseError, entry };
}

// ---------------------------------------------------------------------------
// Enumeration
// ---------------------------------------------------------------------------

export async function listFlows(
  params: {
    workspaceId?: string;
    /** Internal lifecycle path: include tombstoned declarations so an explicit
     * re-registration can revive them. Operator-facing lists leave this false. */
    includeUnregisteredTriggers?: boolean;
  } = {},
): Promise<FlowSummary[]> {
  const workspaces = await workspaceList();
  const out: FlowSummary[] = [];
  const seenFlowsDirs = new Set<string>();
  // Read before any row is built: a write during this call leaves the rows
  // built after it tagged with this older stamp, so the next call rebuilds them.
  const stamp = flowStateStamp();

  for (const ws of workspaces) {
    // On an instance with hundreds of Workspaces even the stats add up, so
    // the walk gives the event loop its turns.
    await yieldTurnIfDue();
    if (!ws.localPath) {
      continue;
    }
    if (params.workspaceId && ws.id !== params.workspaceId) {
      continue;
    }

    const flowsDir = nodePath.join(ws.localPath, "flows");
    seenFlowsDirs.add(flowsDir);
    const previous = flowsTreeCache.get(flowsDir);
    const next: FlowsTreeCache = { folders: new Map(), files: new Map() };
    const flowPaths = await walkFlowFiles(flowsDir, previous, next);
    if (next.folders.size === 0) {
      flowsTreeCache.delete(flowsDir);
      continue;
    }

    const wsName = (ws as { name?: string }).name || ws.id;

    for (const flowPath of flowPaths) {
      await yieldTurnIfDue();
      const { modifiedAt, parsed, parseError, entry } = readFlowFile(flowPath, previous, next);

      try {
        if (parseError !== undefined || !parsed) {
          throw new Error(parseError ?? "unreadable");
        }
        if (!parsed.name) {
          continue;
        }

        let rows =
          stamp !== null && entry?.triggers?.stamp === stamp && entry.triggers.workspaceId === ws.id
            ? entry.triggers.rows
            : undefined;
        if (!rows) {
          flowListingCounters.triggerBuilds++;
          rows = buildFlowTriggerSubscriptions({
            workspaceId: ws.id,
            flowName: parsed.name,
            flowPath,
            triggerText: parsed.trigger ?? "",
            declarations: parsed.triggers,
            modifiedAt,
          });
          if (entry && stamp !== null) {
            entry.triggers = { stamp, workspaceId: ws.id, rows };
          }
        }
        // The rows are kept between calls and carry the parse's declarations by
        // reference, so each call hands out its own copy: a caller that edits a
        // row must not edit what is kept.
        const triggerCandidates = structuredClone(rows);
        const registeredTriggers = triggerCandidates.filter((trigger) => trigger.state !== "unregistered");
        const triggers = params.includeUnregisteredTriggers ? triggerCandidates : registeredTriggers;

        out.push({
          name: parsed.name,
          description: parsed.description ?? "",
          shape: parsed.shape ?? DEFAULT_FLOW_SHAPE,
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: parsed.steps.length,
          steps: parsed.steps.map((s) => ({
            name: s.name,
            runFlows: s.keywords.RUN_FLOW.map((k) => k.target ?? "").filter(Boolean),
            runSkills: s.keywords.RUN_SKILL.map((k) => k.target ?? "").filter(Boolean),
            runJobs: s.keywords.RUN_JOB.map((k) => (k.text ?? "").replace(/^\*?\*?RUN\s+JOB:?\s*/i, "").trim()).filter(
              Boolean,
            ),
            hasWait: s.keywords.WAIT.length > 0,
            hasAskOperator: s.keywords.ASK_OPERATOR.length > 0,
          })),
          triggers,
          unregisteredTriggerCount: triggerCandidates.length - registeredTriggers.length,
          modifiedAt,
        });
      } catch (err) {
        out.push({
          name: nodePath.basename(nodePath.dirname(flowPath)) || "(unnamed)",
          description: "",
          shape: DEFAULT_FLOW_SHAPE,
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: 0,
          steps: [],
          triggers: [],
          unregisteredTriggerCount: 0,
          modifiedAt,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
    }
    flowsTreeCache.set(flowsDir, next);
  }

  // A full listing names every live workspace: what it did not visit belongs
  // to a workspace that is gone or has moved.
  if (!params.workspaceId) {
    for (const flowsDir of flowsTreeCache.keys()) {
      if (!seenFlowsDirs.has(flowsDir)) {
        flowsTreeCache.delete(flowsDir);
      }
    }
  }

  // Sort: most-recently-modified first. Workspace + name are tiebreakers
  // for the (rare) case of identical mtimes so the order stays stable.
  out.sort((a, b) => {
    if (a.modifiedAt !== b.modifiedAt) {
      return b.modifiedAt - a.modifiedAt;
    }
    if (a.workspaceName !== b.workspaceName) {
      return a.workspaceName.localeCompare(b.workspaceName);
    }
    return a.name.localeCompare(b.name);
  });

  return out;
}

/**
 * Every trigger subscription across the flows a workspace can see.
 *
 * Moved here from `plugin/src/flowTriggerRuntime.ts` by chunk 18. It is a
 * flat-map over `listFlows` and needs nothing else that file has, so it was the
 * single edge holding `vault-reference-sources.ts` in the plugin. It lives
 * beside the function it wraps; `flowTriggerRuntime.ts` re-exports it so its own
 * call sites and the eight other plugin importers are unchanged.
 */
export async function getAllFlowTriggerSubscriptions(
  params: { workspaceId?: string } = {},
): Promise<FlowTriggerSubscription[]> {
  const flows = await listFlows({ workspaceId: params.workspaceId });
  return flows.flatMap((flow) => flow.triggers);
}
