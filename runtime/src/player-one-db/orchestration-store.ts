/**
 * The orchestration store: the runtime's one connection to
 * `<stateDir>/jobs/orchestration.db`, the gate that refuses a store a newer
 * build wrote, and the open sequence that runs the one migrator.
 *
 * ONE connection per process, kept on `globalThis` through
 * `resolveGlobalSingleton` and a `Symbol.for` key rather than in a module
 * `let`. The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and
 * compiles it with its own jiti instance, so outside a dist runtime every core
 * module the SDK re-exports is evaluated a second time in a registry of its
 * own (dev-skills/router-coding, 2026-08-16). A module-level slot would then
 * be one connection PER GRAPH, all writing the same file, which is the write
 * convoy of 2026-06-23 under another name: connections contending for the WAL
 * single-writer lock (`busy_timeout = 5000`), `[event-loop] blocked` warnings,
 * and a WAL that never truncated because a reader on one connection blocks the
 * checkpoint reset on another. One shared connection serializes writes on the
 * single event loop with no cross-connection lock contention, and makes
 * `wal_checkpoint(TRUNCATE)` reliable.
 *
 * The file stays where it is and its tables stay in it: ownership moved here
 * from the orchestration plugin, the data did not move (the migration
 * programme's database rule).
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "./database.js";
import {
  ensureOrchestrationSchema,
  markSyncBaselinesAuthoritative,
  resetInterruptedSemanticLints,
} from "./orchestration-schema.js";
import { resolveOrchestrationDbPath } from "./orchestration-store-path.js";
import { runSqliteWrite } from "./write-slot.js";

export { resolveOrchestrationDbPath } from "./orchestration-store-path.js";

/**
 * Cast unknown values to SQLInputValue for prepared statement params.
 * Coerces `undefined` to `null` because node:sqlite rejects `undefined`
 * with "Provided value cannot be bound to SQLite parameter N" -- it only
 * accepts string / number / bigint / null / Buffer. Live hit on
 * `recordTaskSession` (task_sessions.message), which broke every
 * `task_claim` / `task_complete` / `task_link_session` until coerced.
 */
export function sqlParams(...values: unknown[]): SQLInputValue[] {
  return values.map((v) => (v === undefined ? null : v)) as SQLInputValue[];
}

type OrchestrationStoreState = {
  connection: { conn: DatabaseSync; path: string } | null;
  /** Test-only route for the store; production never sets it. */
  pathOverride: string | null;
};

const STATE_KEY = Symbol.for("player-one.orchestration-store.state");
const state = resolveGlobalSingleton<OrchestrationStoreState>(STATE_KEY, () => ({
  connection: null,
  pathOverride: null,
}));

function orchestrationDbPath(): string {
  return state.pathOverride ?? resolveOrchestrationDbPath();
}

function closeCurrentConnection(): void {
  if (state.connection) {
    try {
      state.connection.conn.close();
    } catch {
      /* ignore */
    }
    state.connection = null;
  }
}

/**
 * Test-only: route the store to a specific path (or ":memory:") and drop any
 * cached connection. Safe to call repeatedly. Production code never calls it.
 *
 * Closes AND clears the shared slot: the slot persists across tests within a
 * vitest fork, so failing to clear it here would hand the next test the
 * previous test's (now closed) connection. The per-test lifecycle is
 * `setOrchestrationDbPathForTests(...)` in beforeEach and
 * `closeOrchestrationDb()` + `setOrchestrationDbPathForTests(null)` in
 * afterEach; both reset the slot so each test gets a fresh store.
 *
 * Under vitest it also routes 1p.db beside the store (`<path>.1p.db`, or
 * memory for a memory store), because the code the plugin lane exercises
 * writes to both files in one flow and must see one lifecycle.
 */
export function setOrchestrationDbPathForTests(path: string | null): void {
  closeCurrentConnection();
  state.pathOverride = path;
  if (process.env.VITEST) {
    const playerOneDbPath = path === null || path === ":memory:" ? path : `${path}.1p.db`;
    setPlayerOneDbPathForTests(playerOneDbPath);
  }
}

/** Root directory for orchestration-managed data (the store, backups, scratchpads). */
export function orchestrationDataDir(): string {
  return dirname(orchestrationDbPath());
}

/** Root directory for Flowdown per-run scratchpad files. */
export function flowScratchpadDir(): string {
  return join(orchestrationDataDir(), "flowdown-scratchpads");
}

/**
 * The orchestration store's format version, as this build understands it.
 *
 * Distinct from the per-migration markers already in `meta`. Those record that
 * one migration ran; none of them says what the store as a whole IS, so an
 * older build reading a store a newer one wrote finds every marker it knows
 * absent and treats the store as merely old. It then runs its own migrations
 * and one-time backfills against a shape it does not know.
 *
 * That is not theoretical here. `sync_baselines` became the record and
 * `sync_operations` a disposable log in #467; a build from before that reads a
 * store from after it, finds no `sync_baselines_backfill_v1` marker, and
 * re-baselines live pairs. The operation is one-way and there is no rescue.
 *
 * Bump this whenever a change would make the store unreadable, or
 * misinterpreted, by the build before it.
 */
export const ORCHESTRATION_STORE_VERSION = 1;

const STORE_VERSION_KEY = "store_version";

/**
 * What `meta.store_version` holds, as three separate facts.
 *
 * `unreadable` is its own state and not a flavour of "older", which is the
 * lesson #560 paid for on the runtime stores: `Number(JSON.parse(value))` is
 * NaN for a corrupt value, `NaN < N` and `NaN > N` are both false, so a corrupt
 * version silently takes the same branch as a version this build wrote. A gate
 * that let NaN through would open exactly the store it least understands.
 */
type RecordedStoreVersion =
  | { state: "absent" }
  | { state: "readable"; version: number; recorded: string }
  | { state: "unreadable"; recorded: string };

function readRecordedStoreVersion(db: DatabaseSync): RecordedStoreVersion {
  // `meta` is absent on a store this build is about to create. That is not a
  // fault and must not read as one.
  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() as
    | { name: string }
    | undefined;
  if (!hasMeta) {
    return { state: "absent" };
  }

  // `value` is typed `unknown` on purpose: the cast is a claim about a table any
  // other writer of this key may have written, and SQLite stores whatever it was
  // given, so the column can answer with a number. `String()` below is the
  // defence that keeps this gate reading a string.
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(STORE_VERSION_KEY) as
    | { value: unknown }
    | undefined;
  if (row === undefined || row.value === null) {
    return { state: "absent" };
  }

  const recorded = textFromUnknown(row.value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(recorded);
  } catch {
    return { state: "unreadable", recorded };
  }
  // A bare number is accepted as well as the stamped object, so a value written
  // by any other writer of this key still gates rather than being rejected as
  // corrupt.
  const version =
    typeof parsed === "number"
      ? parsed
      : parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { version?: unknown }).version
        : undefined;
  return typeof version === "number" && Number.isFinite(version)
    ? { state: "readable", version, recorded }
    : { state: "unreadable", recorded };
}

/**
 * A store this build must not open, and why.
 *
 * Thrown rather than emitted-and-opened, which is where this departs from the
 * runtime stores in #560. There, an unknown schema is a read the operator
 * should know about; here, opening is itself the damage -- the backfills below
 * would rewrite live rows before anyone read a notice. Refusing costs an
 * outage. Opening costs the pairs, one way.
 */
export class OrchestrationStoreVersionError extends Error {
  readonly recorded: string | null;
  readonly expected: number;
  /** False when the recorded value could not be parsed as a version at all. */
  readonly readable: boolean;
  readonly path: string;

  constructor(params: { recorded: string | null; expected: number; readable: boolean; path: string }) {
    super(
      params.readable
        ? `The orchestration store at ${params.path} records version ${params.recorded}, ` +
            `and this build understands version ${params.expected}. It was written by a newer ` +
            `build and has not been opened or modified. Deploy that build, or restore a store ` +
            `written at version ${params.expected} or below.`
        : `The orchestration store at ${params.path} records an unreadable version ` +
            `(${JSON.stringify(params.recorded)}), and this build understands version ` +
            `${params.expected}. It has not been opened or modified. The value is not a version ` +
            `this build can compare, so whether the store is newer or corrupt is unknown.`,
    );
    this.name = "OrchestrationStoreVersionError";
    this.recorded = params.recorded;
    this.expected = params.expected;
    this.readable = params.readable;
    this.path = params.path;
  }
}

/**
 * Refuse a store this build cannot safely read, before anything touches it.
 *
 * Deliberately runs before the pragmas as well as before the schema: setting
 * `journal_mode` rewrites the journal of a store that is not already in WAL,
 * and a refusal that says "not modified" has to be true of the file, not only
 * of its tables.
 *
 * One-way by operator rule: there is no downgrade path here and none is wanted.
 * A store from the future is refused, never rewritten backwards.
 */
function assertStoreVersionSupported(db: DatabaseSync, path: string): void {
  const recorded = readRecordedStoreVersion(db);
  if (recorded.state === "absent") {
    return;
  }
  if (recorded.state === "readable" && recorded.version <= ORCHESTRATION_STORE_VERSION) {
    return;
  }
  throw new OrchestrationStoreVersionError({
    recorded: recorded.recorded,
    expected: ORCHESTRATION_STORE_VERSION,
    readable: recorded.state === "readable",
    path,
  });
}

/**
 * Record what wrote this store, once the gate has allowed it.
 *
 * The version is what gates; the build identity beside it is what an operator
 * reads when they need to know which artefact last had this file. Written on
 * every open so a store that changes hands says so.
 */
function stampStoreVersion(db: DatabaseSync): void {
  const build = getPlayerOneBuildInfo();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    STORE_VERSION_KEY,
    JSON.stringify({
      version: ORCHESTRATION_STORE_VERSION,
      build: build.version,
      commit: build.commit,
      stampedAt: new Date().toISOString(),
    }),
  );
}

/**
 * Return the already-open orchestration DB handle for the current path, or null
 * if this process has not opened it yet. Lets best-effort hot-path hooks avoid
 * opening a brand-new database file during isolated tests that never touch the
 * orchestration store.
 */
export function peekOrchestrationDb(): DatabaseSync | null {
  const existing = state.connection;
  return existing && existing.path === orchestrationDbPath() ? existing.conn : null;
}

export function getOrchestrationDb(): DatabaseSync {
  const p = orchestrationDbPath();

  // Return the shared connection only if it is open at the path we want now.
  // A path change means a test switched stores; close the old one and open
  // the new. In production the path never changes, so this is a single open
  // shared by everything in the process.
  const existing = state.connection;
  if (existing && existing.path === p) {
    return existing.conn;
  }
  closeCurrentConnection();

  const dir = dirname(p);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const { DatabaseSync } = requireNodeSqlite();
  const conn = new DatabaseSync(p);

  // Before the pragmas and before the schema: a store written by a build newer
  // than this one is refused, not migrated. Everything below this line writes
  // to the file, and the migrator's repairs rewrite live rows.
  // The connection is closed on refusal so the caller's failure does not also
  // leak a handle to a file we just promised not to touch.
  try {
    assertStoreVersionSupported(conn, p);
  } catch (error) {
    try {
      conn.close();
    } catch {
      /* the refusal is the thing to report */
    }
    throw error;
  }

  // WAL + busy_timeout + synchronous=NORMAL. WAL allows overlapping readers
  // and a single serialized writer; busy_timeout makes a writer wait instead
  // of failing with SQLITE_BUSY. synchronous=NORMAL is the safe-and-faster
  // default for WAL (FULL is overkill; it doubles fsync cost without a
  // survivability gain for this workload). With one connection per process
  // the historical write convoy is gone, but the pragmas stay: WAL is still
  // required, and busy_timeout remains the floor for every writer that cannot
  // reach `runOrchestrationWrite` -- another process CAN hold this file (the
  // container preflight, a CLI invocation).
  //
  // It is not, however, "cheap insurance", which is what this comment used to
  // claim. The pragma's wait is a sleep-retry loop on the event-loop thread:
  // measured, a contended `BEGIN IMMEDIATE` here spends the full five seconds
  // and blocks the loop for 4856 ms of them before throwing anyway. That is
  // abnormality N3 of the 0.3.193 shakedown. Any write here that can be reached
  // from an async caller goes through `runOrchestrationWrite`
  // (`player-one-db/write-slot.ts` carries the mechanism and the measurements)
  // rather than waiting inside the pragma.
  //
  // The wrapper was removed once, on 2026-09-06, as caller-less: the reading
  // was that the 193 and 194 shakedowns' evidence named `1p.db` and
  // `sessions.db` and no orchestration write was reached from an `async`
  // caller. The second half of that was wrong, and 0.3.195's shakedown is what
  // it cost. `infra/domain-events/store.ts`'s `appendDomainEvent` IS such a
  // caller, and it is on the write path of EVERY mutation in the product: the
  // `sqlite-store` sink is the first INLINE sink on the domain-event bus, so
  // this INSERT runs synchronously on the stack of whichever handler emitted
  // the event. In the 0.3.195 capture all eight `session_index.setProject`
  // responses -- under load and on a quiet box alike -- are followed on the
  // very next line by an `[event-loop] blocked` warning of comparable size.
  try {
    conn.exec("PRAGMA journal_mode = WAL");
    conn.exec(`PRAGMA busy_timeout = ${ORCHESTRATION_BUSY_TIMEOUT_MS}`);
    conn.exec("PRAGMA synchronous = NORMAL");
  } catch (err) {
    // Pragmas are advisory. If any fail (read-only filesystem, unsupported
    // build), log and continue with defaults; never block runtime boot.
    console.warn(`[orchestration-store] failed to set SQLite pragmas: ${(err as Error).message}`);
  }

  ensureOrchestrationSchema(conn);
  // After the schema, which creates `meta`, and before the open-time repairs,
  // so a store that fails partway through them is still marked as this build's.
  stampStoreVersion(conn);
  resetInterruptedSemanticLints(conn);
  markSyncBaselinesAuthoritative(conn);

  state.connection = { conn, path: p };
  return conn;
}

/**
 * The connection's `busy_timeout`, and so the default budget an asynchronous
 * writer waits before it gives up: the tolerance for contention is the same
 * either way, only the blocking differs.
 */
export const ORCHESTRATION_BUSY_TIMEOUT_MS = 5_000;

/**
 * Run a write against the orchestration store without parking the event loop
 * on a competing writer's lock.
 *
 * Use this from any `async` caller. `run` is retried after a busy failure, so
 * it must take the write lock as its first act -- `BEGIN IMMEDIATE`, or a
 * single statement -- and must not have written anything by the time it can
 * fail busy. Synchronous callers keep the pragma's blocking wait; the two
 * agree on when they give up.
 */
export function runOrchestrationWrite<T>(run: () => T, opts?: { budgetMs?: number }): Promise<T> {
  return runSqliteWrite({
    db: getOrchestrationDb(),
    busyTimeoutMs: ORCHESTRATION_BUSY_TIMEOUT_MS,
    budgetMs: opts?.budgetMs,
    run,
  });
}

export function closeOrchestrationDb(): void {
  closeCurrentConnection();
  if (process.env.VITEST) {
    closePlayerOneDb();
  }
}

/**
 * Reset the WAL file to ~0 bytes via `PRAGMA wal_checkpoint(TRUNCATE)`.
 *
 * Passive auto-checkpoints (wal_autocheckpoint, default 1000 pages) flush WAL
 * frames back into the main DB but never shrink the WAL FILE -- it stays at its
 * high-water mark. TRUNCATE checkpoints all frames AND truncates the file. With
 * the single shared connection (no other connection holds a read lock) this
 * reliably resets the WAL instead of being blocked -- the exact reason the WAL
 * grew to 105 MB under the old multi-connection setup. Best-effort: never throw
 * (a transient lock or read-only FS must not crash the maintenance pass).
 */
export function checkpointOrchestrationWal(): void {
  try {
    getOrchestrationDb().exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (err) {
    console.warn(`[orchestration-store] wal_checkpoint(TRUNCATE) failed: ${(err as Error).message}`);
  }
}
