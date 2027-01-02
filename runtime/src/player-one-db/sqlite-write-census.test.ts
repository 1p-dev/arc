import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The census of every synchronous SQLite write in the runtime, and the guard
 * that keeps it true.
 *
 * ── WHY ──────────────────────────────────────────────────────────────────
 * Every writable SQLite connection in this tree but one opens with a non-zero
 * `PRAGMA busy_timeout`. That pragma is not a hint: it is a sleep-retry loop
 * inside the C call, on the thread that runs the event loop. A synchronous
 * write on such a connection stops the whole process -- no timers, no I/O
 * callbacks, no readiness probe -- for as long as another writer holds the
 * file's WAL lock, up to the whole timeout, and then may throw anyway.
 *
 * Four lanes found four instances of this one at a time (`sessions.db`
 * upserts, the session index, `assignInitialSessionProject`, the domain-event
 * outbox), each from a shakedown that happened to name it. This file exists so
 * the fifth is found by reading rather than by a tenant's stopped gateway.
 *
 * ── WHAT IT GUARDS ───────────────────────────────────────────────────────
 * 1. A new SQLite CONNECTION cannot appear without declaring its file, its
 *    busy timeout and its contention class.
 * 2. A connection's busy timeout cannot change without this file changing.
 * 3. A new module cannot start WRITING to SQLite without an entry saying
 *    which store it writes and whether it goes through the write slot.
 * 4. A module recorded as routed through the slot cannot quietly stop.
 *
 * ── WHAT IT DOES NOT GUARD, HONESTLY ─────────────────────────────────────
 * It works per MODULE, not per statement. A module already recorded as
 * `slot` can gain a synchronous write inside itself and still pass; what it
 * cannot do is appear from nowhere, or drop the slot altogether. Statement-
 * level routing is checked where it matters by the `*.contended.test.ts`
 * suites, which measure the event loop against a real cross-process lock
 * holder rather than reading the source.
 *
 * The same shape, and the same "the list can only shrink" discipline, as
 * `migrations/marker-writers.test.ts`.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

/**
 * A LIVE root must be there. If `src` ever moved, a scan that quietly found
 * nothing would leave every assertion below vacuous, so a missing root throws
 * rather than reading as a clean tree.
 */
const SCAN_ROOTS = ["src", "extensions"];

const SKIP_PATTERNS = [
  /\.test\.tsx?$/,
  /\.test-helpers\.tsx?$/,
  /\.test-utils\.tsx?$/,
  /\.test-harness\.tsx?$/,
  /\.suite\.tsx?$/,
  /\.e2e\.tsx?$/,
  /\.d\.ts$/,
  /[\\/](?:__tests__|tests|test-utils)[\\/]/,
];

/**
 * A SQLite connection being opened, in either spelling the tree uses:
 * `new sqlite.DatabaseSync(file)` and `new (requireNodeSqlite().DatabaseSync)(file)`.
 * The second is why a plain `new DatabaseSync(` grep undercounts, and why the
 * 0.3.193 record's list of nine stores has a member missing.
 */
const CONNECTION_OPEN = /\bnew\s+(?:[\w$.]+\.)?DatabaseSync\s*\(|\bnew\s*\(\s*[^;{}]{0,120}?DatabaseSync\s*\)\s*\(/;

/** A statement that takes the write lock. */
const WRITE_STATEMENT =
  /\b(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|REPLACE\s+INTO|UPDATE\s+[A-Za-z_][\w.]*\s+SET|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE|BEGIN\s+(?:IMMEDIATE|DEFERRED|EXCLUSIVE)|PRAGMA\s+wal_checkpoint)\b/i;

/** Transaction control, which takes or holds the same lock. */
const TRANSACTION_CONTROL = /\.exec\(\s*[`"'](?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** A module reaching the asynchronous write slot rather than the pragma. */
const WRITE_SLOT_CALL = /run(?:PlayerOneDb|Orchestration|SessionsDb|Routing|Sqlite|JournalDb)Write/;

/**
 * Contention class: can a process OTHER than the gateway hold this file's WAL
 * writer lock? Only then can the pragma actually fire, because each of these
 * files has exactly one writable connection inside the runtime process and a
 * single thread cannot contend with itself.
 *
 * - `cross-process-observed` -- traced in this lane with a `node:sqlite`
 *   interposer loaded into the CLI with `--require`: another process really
 *   opens the file read-write and executes write statements.
 * - `cross-process-by-design` -- a non-gateway writer exists in the tree but
 *   was not observed running here: the operator probe
 *   `scripts/probes/debug/wipe-session-index.sh`, which runs
 *   `sqlite3 "$DB" "DELETE FROM session_index;"` on `orchestration.db`.
 * - `gateway-only` -- no non-gateway opener found anywhere in this repository.
 *   The pragma is still set and still a blocking wait, but nothing here can
 *   make it fire. Absence of a writer in the tree is NOT proof there is none:
 *   an operator at a shell, a backup tool, or two runtime processes overlapping
 *   on one volume during a rolling restart are all invisible to this scan, and
 *   the last of those is the leading unexplained candidate for the tenant
 *   blocks the 0.3.193-195 lanes measured. This class means "nothing in the
 *   repository", not "nothing".
 */
type Contention = "cross-process-observed" | "cross-process-by-design" | "gateway-only" | "none";

type ConnectionEntry = {
  /** The file it opens, as the census names it. */
  file: string;
  /** The `busy_timeout` the open sets, or null when it sets none. */
  busyTimeoutMs: number | null;
  writable: boolean;
  contention: Contention;
  note: string;
};

/**
 * Every `DatabaseSync` construction in the tree. Keyed by the module that
 * makes it; a module that opens two connections lists them in order.
 */
const SQLITE_CONNECTIONS: Record<string, ConnectionEntry[]> = {
  "agents/auth-profiles/auth-store-transaction-lock.ts": [
    {
      file: "<auth profile>.lock",
      busyTimeoutMs: 0,
      writable: true,
      contention: "cross-process-observed",
      note: "The prior art, and the only connection already doing the right thing: busy_timeout 0 plus an asynchronous poll, because 'DatabaseSync busy waits block the runtime event loop'. The write slot is this lesson applied to the ordinary application stores.",
    },
  ],
  "agents/auth-profiles/onboard-status.ts": [
    {
      file: "providers.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly. A reader takes no write lock in WAL mode.",
    },
  ],
  "agents/providers/store.ts": [
    {
      file: "providers.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "cross-process-observed",
      note: "Traced: EVERY `1p` CLI invocation opens this file read-write (models, agents, cron, projects, skills, trash, workspaces, onboarding, vault, sessions). On a fresh store it also writes the schema. Its own writers are per-request operator actions, not a hot path, so they are listed rather than converted.",
    },
    {
      file: "a full restore's staged copy of providers.db",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "`keepTargetProviderMetaKey` reads the live row read-only, then opens the restore's staged snapshot, which no process has open, to put this install's Player One AI plan marker on it, then closes both.",
    },
  ],
  "journal/database.ts": [
    {
      file: "journal.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "The arc journal's own file (private-repo/1p/plans/arc/). Only the gateway opens it; no CLI command or other process does. Every write goes through runJournalDbWrite, the write slot, so the pragma's busy wait is never paid on the event loop by its own writers.",
    },
  ],
  "agents/routing/store.ts": [
    {
      file: "routing.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "cross-process-observed",
      note: "Traced: `1p models list` opens this read-write and runs INSERT INTO routing_settings. The per-request writes and the periodic maintenance pass (which ends in wal_checkpoint(TRUNCATE)) go through the slot.",
    },
  ],
  "agents/team-chat/thread-store.ts": [
    {
      file: "team-chat.db",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "Sets journal_mode but NO busy_timeout, so a contended write throws at once instead of blocking. A different defect from this class -- a dropped team-chat thread row rather than a stopped loop -- and not this lane's.",
    },
  ],
  "backup/fresh-check.ts": [
    {
      file: "phone-lines.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "The full restore's fresh check reading a database the restore replaces whole, straight from the state dir (`readStateDatabase`): `PRAGMA query_only = ON` before any read, closed at once. A reader takes no write lock in WAL mode.",
    },
    {
      file: "team-chat.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "The fresh check's read of the team chat threads, through the same `readStateDatabase`: query_only, closed at once.",
    },
    {
      file: "routing.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "The fresh check's read of the operator's model routing, through the same `readStateDatabase`: query_only, closed at once.",
    },
    {
      file: "providers.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "The fresh check's read of the provider connections an operator made, through the same `readStateDatabase`: query_only, closed at once.",
    },
  ],
  "backup/instance-databases.ts": [
    {
      file: "<private snapshot copy>",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "The backup's `instance` packer redacting or reading a database COPY that `createSqliteSnapshot` made for this export alone, never a live store: no other process or connection knows the file, so nothing can hold its lock. Rows are read and redacted a page at a time with a yield between pages.",
    },
    {
      file: "<private snapshot copy>",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly: the row dumps and the table listing read the same private copy.",
    },
  ],
  "backup/restore-hold.ts": [
    {
      file: "<private in-memory scratch>",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "`asStoredIntegers` makes a scratch in-memory database (`:memory:`) to let SQLite itself say how an INTEGER column stores a staged row's values, then closes it. No file, so no other connection or process can see it, let alone hold its lock.",
    },
  ],
  "catalog/cleanup-legacy-model-keys.ts": [
    {
      file: "routing.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly.",
    },
  ],
  "config/sessions/sessions-db.ts": [
    {
      file: "sessions.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "Converted by the 0.3.194 lane at its one chokepoint (`persistResolvedSessionEntry` through `runSessionsDbWrite`); `dbDeleteKeys` stays on the pragma because it opens a DEFERRED transaction, outside the retry contract. The only non-gateway toucher in the repository is `scripts/probes/debug/grab-session.sh`, and it reads with `sqlite3 -readonly`.",
    },
    {
      file: "sessions.db",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly inspection probe.",
    },
  ],
  "config/sessions/store-sqlite-readonly.ts": [
    {
      file: "sessions.db",
      busyTimeoutMs: 200,
      writable: false,
      contention: "none",
      note: "readOnly, no write lock, busy_timeout 200: cold status and summary reads against sessions.db (PR #551/#556).",
    },
  ],
  "player-one-db/database.ts": [
    {
      file: "1p.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "The 0.3.193 lane converted the session index here; this lane converted the per-turn external-user stamp. Both are right -- an off-loop wait costs nothing and removes a five-second stall if a holder ever appears -- but the class is honest: no non-gateway opener of this file exists in the repository. The 0.3.193 attribution of the tenant's blocks to `session_index.setProject` was superseded by the 0.3.195 lane, which traced them to `orchestration.db` instead.",
    },
  ],
  "player-one-db/orchestration-store.ts": [
    {
      file: "orchestration.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "cross-process-by-design",
      note: "The 0.3.195 lane converted the domain-event outbox. The search-indexer sidecar opens this file read-write (SEARCH_INDEXER_PLUGIN_DB_PATH) but only reads, so it is not a writer-lock holder; the writer found in the tree is the operator probe scripts/probes/debug/wipe-session-index.sh.",
    },
  ],
  "player-one-db/sqlite-snapshot.ts": [
    {
      file: "<any live store> (source)",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly, with the constructor's own `timeout` rather than the pragma, inside a worker thread: `node:sqlite`'s `backup()` copies the store (the vault's snapshot, and every database a full backup carries). Moved here from `vault/backup.ts`.",
    },
    {
      file: "<private snapshot copy>",
      busyTimeoutMs: null,
      writable: false,
      contention: "none",
      note: "readOnly verification of the copy (`quick_check`, `user_version`), in the same worker.",
    },
    {
      file: "<private snapshot copy>",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "`compactSqliteFile`: rollback-journal mode and `VACUUM` on a copy no other connection knows, in a worker thread.",
    },
  ],
  "gateway/usage-db/database.ts": [
    {
      file: "usage.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "`recordUsageEvent` is the fattest per-turn transaction in the census -- BEGIN IMMEDIATE plus two statements on every model call -- but no non-gateway opener of this file exists in the tree, and one connection cannot contend with itself. Left synchronous deliberately; if a second opener ever appears, this entry is where it is noticed.",
    },
  ],
  "infra/resource-store.ts": [
    {
      file: "resource-monitor/history.db",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "No busy_timeout: a contended write throws at once. Fail-open by design (a dropped sample, a warning), so it cannot block the loop.",
    },
  ],
  "vault/store.ts": [
    {
      file: "vault.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "`write-slot.ts` names 'an player-one-vault wrapper opening the same file' as a holder. It is not one: `services/vault/cmd/player-one-vault` is a Go binary that reaches the broker over a unix socket (SO_PEERCRED), and the whole Go tree imports no SQLite driver. So the gateway is the only process on this file. Three writes still fire per secret-using tool call (`getUseBinding` and `listUseBindings` write while settling expiry, `touchUseBinding`, `appendAudit`), two of them hidden inside methods that read -- 112 write sites and a synchronous `#audit` with about forty callers -- but on this evidence the pragma cannot fire, so converting them buys nothing measurable.",
    },
  ],
  "voice/telephony/line-store.ts": [
    {
      file: "phone-lines.db",
      busyTimeoutMs: 5_000,
      writable: true,
      contention: "gateway-only",
      note: "`stampCallTurn` runs on every inbound voice turn, but no non-gateway opener of this file exists in the tree.",
    },
    {
      file: "a full restore's staged copy of phone-lines.db",
      busyTimeoutMs: null,
      writable: true,
      contention: "gateway-only",
      note: "`holdPhoneLinesInStagedStore` opens the restore's staged snapshot, which no process has open, to hold its lines, then closes it.",
    },
  ],
};

type WriteRoute = "slot" | "sync";
type WriteModuleEntry = { store: string; route: WriteRoute; note?: string };

/**
 * Every module in the tree that executes a SQLite write, the store it writes,
 * and whether it reaches the asynchronous write slot.
 *
 * `route: "sync"` is not an accusation. Most of these are boot-time schema
 * work, operator-rare admin writes, or writes on a `gateway-only` store where
 * the pragma cannot fire. What the entry buys is that the decision was TAKEN:
 * a new writer on a cross-process store has to be added here, and adding it is
 * the moment to ask whether it belongs on the loop.
 *
 * The list can only shrink. A module that stops writing fails this test too,
 * so a deletion has to remove its line rather than leave the census describing
 * a world that has moved on.
 */
const SQLITE_WRITE_MODULES: Record<string, WriteModuleEntry> = {
  // ---- not a SQLite write (9) ----
  // The scan is deliberately wider than it is precise: it is better for a
  // guard to catch prose and be told why than to miss a statement. Each of
  // these says what the pattern actually matched.
  "agents/steering-armed.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "prose: an `oxlint-disable` comment saying that both loops `delete from the collection they walk`, which reads as `DELETE FROM`. The second of that exact shape, after `flowdown/runtime/provider-vault.ts`. The module is the armed-steer queue: it holds entries in a Map on a process singleton, imports the diagnostic logger, `resolveGlobalSingleton`, the backoff policy, the periodic-task seam and the run-steerability signal and nothing that touches a store, opens no connection, reaches no store and executes no statement, so there is nothing to route through the write slot.",
  },
  "cli/update-cli/update-command.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "prose: `Update channel set to ...` reads as `UPDATE <table> SET`.",
  },
  "player-one-db/write-slot.ts": {
    store: "not-sqlite",
    route: "slot",
    note: "the slot itself. Its docstring quotes `BEGIN IMMEDIATE` while explaining the retry contract; it executes no statement of its own.",
  },
  "extensions/feishu/src/docx-batch-insert.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "the Feishu document API's batch insert, not SQL.",
  },
  "extensions/feishu/src/docx.ts": { store: "not-sqlite", route: "sync", note: "the Feishu document API, not SQL." },
  "flowdown/runtime/provider-vault.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "prose: a comment about calls that `delete from the map being walked`.",
  },
  "migrations/types.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "the migration contract's docstring, which quotes `BEGIN IMMEDIATE` to say a migration must not open one.",
  },
  "sessions/session-project-change.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "calls the session-index writers (through the asynchronous one since the 0.3.193 lane) but issues no statement itself; the SQL is in a comment.",
  },
  "trash/report-prune.ts": {
    store: "not-sqlite",
    route: "sync",
    note: "exports `REPORT_PRUNE_SEED_SQL`, an INSERT used to seed fixtures. A constant, never executed by this module.",
  },

  // ---- auth-lock (1) ----
  "agents/auth-profiles/auth-store-transaction-lock.ts": { store: "auth-lock", route: "sync" },

  "backup/instance-databases.ts": {
    store: "private snapshot copy",
    route: "sync",
    note: "redacts a database COPY a full backup made for itself (`UPDATE` in a `BEGIN`/`COMMIT` per page of rows, then `VACUUM` in a worker), never a live store: no other connection knows the file, so no lock can be contended and the slot has nothing to protect.",
  },

  "backup/restore-hold.ts": {
    store: "private in-memory scratch",
    route: "sync",
    note: "`CREATE TABLE` and `INSERT` on its own `:memory:` database, to read staged values the way an INTEGER column stores them before a full restore holds them. No store is written, so the slot has nothing to protect.",
  },

  // ---- 1p.db+orchestration.db (2) ----
  "chat-catalog/session-index.ts": { store: "1p.db+orchestration.db", route: "slot" },
  "trash/chat-trash.ts": { store: "1p.db+orchestration.db", route: "sync" },

  // ---- 1p.db (102) ----
  "agents/routing/pool-fence-seen.ts": {
    store: "1p.db",
    route: "sync",
    note: "last-known pool-fence marker (`player_one_meta` key `routing.poolFenceSeen`, T-1207/T-1204): writes one row only when the install's fenced state or reason changes, called from pools-store, reconcile, project-store writers, and gateway startup (never on the hot turn path).",
  },
  "agents/session-input/store.ts": { store: "1p.db", route: "sync" },
  "apps/rail-store.ts": {
    store: "1p.db",
    route: "sync",
    note: "pins or unpins a project together with its `apps.rail` entry (`setProjectPinnedWithRail`): one `BEGIN IMMEDIATE` transaction wrapping `writeProjectPinnedInTx` (`projects/store.ts`) and `updateUiPrefs` (`ui-prefs/store.ts`) on `1p.db` (gateway-only); operator- and agent-paced, never on a hot turn path.",
  },
  "chat-catalog/store.ts": { store: "1p.db", route: "slot" },
  "chat-catalog/title-cache.ts": { store: "1p.db", route: "sync" },
  "connections/store.ts": { store: "1p.db", route: "sync" },
  "context-sources/store.ts": { store: "1p.db", route: "sync" },
  // The A2A stores, all seven of which route every statement through the slot.
  // They were writing to 1p.db without an entry here since section 01 landed,
  // which is what this guard exists to catch: a module cannot start writing to a
  // cross-process store without the decision being taken. Taken now, and the
  // answer is the one the guard wants -- a peer's request must never stop the
  // event loop waiting on another writer's WAL lock.
  "a2a/conversation/contact-cleanup.ts": {
    store: "1p.db+orchestration.db",
    route: "sync",
    note: "runs once when a chat is deleted for good (sessions.delete removing the runtime row), never on a message's path: marks that chat's conversations deleted and point-deletes an untouched automatic contact.",
  },
  "a2a/invites/store.ts": { store: "1p.db", route: "slot" },
  "a2a/store/contexts.ts": { store: "1p.db", route: "slot" },
  "a2a/store/file-transfers.ts": { store: "1p.db", route: "slot" },
  "a2a/store/grants.ts": { store: "1p.db", route: "slot" },
  "a2a/store/nonces.ts": { store: "1p.db", route: "slot" },
  "a2a/store/pairing-requests.ts": { store: "1p.db", route: "slot" },
  "a2a/store/peers.ts": { store: "1p.db", route: "slot" },
  "a2a/store/publications.ts": { store: "1p.db", route: "slot" },
  "a2a/store/tasks.ts": { store: "1p.db", route: "slot" },
  // The open publication row and the per-conversation turn count. Every write
  // is on an operator action or an ACCEPTED turn: a refused caller reaches no
  // statement at all, which is deliberate and pinned, because a write per
  // refusal on a public endpoint is a denial-of-service surface and a timing
  // distinguisher that tells a stranger their token is real.
  "a2a/open/store.ts": { store: "1p.db", route: "slot" },
  // The fold of public links and chat invites into the share store (schema
  // 58): the one-time drop of the retired tables, run by the migration runner
  // inside its own transaction, the first time and again after a rollback,
  // before any handler exists; and the two revoke statements, run through the
  // slot by the grant and context stores and inside that transaction by the
  // drop.
  "a2a/open/fold-drop.ts": {
    store: "1p.db",
    route: "sync",
    note: "boot-time only: inside the migration runner's transaction, the first time and again after a rollback (the migration's undone), it drops the three retired tables and revokes the @open grants their rows name, before any handler or run exists.",
  },
  "a2a/store/revoke-statements.ts": {
    store: "1p.db",
    route: "sync",
    note: "two statements on a connection the caller holds: grants.ts and contexts.ts run them through the write slot, and the fold's drop inside the migration runner's transaction.",
  },
  // The sharing store (private-repo/1p/plans/shared-documents/): every write on the slot, a
  // multi-row change in one BEGIN IMMEDIATE, as the A2A stores do.
  "sharing/store.ts": { store: "1p.db", route: "slot" },
  "sharing/store-documents.ts": { store: "1p.db", route: "slot" },
  "sharing/store-requests.ts": { store: "1p.db", route: "slot" },
  "sharing/store-roster.ts": { store: "1p.db", route: "slot" },
  "sharing/operator-join.ts": {
    store: "1p.db",
    route: "sync",
    note: "the operator's own join of a share (one `player_one_meta` row per share): its statements run only inside a transaction its callers hold through the slot, when a join is asked for, its one turn is taken or the share is over. It opens none itself.",
  },
  "sharing/readonly/store.ts": { store: "1p.db", route: "slot" },
  "sharing/sends.ts": { store: "1p.db", route: "slot" },
  "sharing/files/budget-store.ts": { store: "1p.db", route: "slot" },
  "sharing/files/wake-cards.ts": { store: "1p.db", route: "slot" },
  "sharing/kept-messages.ts": {
    store: "1p.db",
    route: "slot",
    note: "a share member's words, and a share's own lines, until they are in the chat (share_messages_kept): one insert when they arrive, one delete once they are written, and deletes when a member goes, the share ends or a start finds them too old. Each is one statement through the slot, paced by members' messages and the share's changes.",
  },
  "instance-transfer/store.ts": { store: "1p.db", route: "slot" },
  "player-one-db/database.ts": { store: "1p.db", route: "slot" },
  "player-one-db/schema.ts": { store: "1p.db", route: "sync" },
  "player-one-db/share-schema.ts": { store: "1p.db", route: "sync" },
  "player-one-db/share-kinds-schema.ts": { store: "1p.db", route: "sync" },
  "player-one-db/share-readonly-schema.ts": { store: "1p.db", route: "sync" },
  "player-one-db/project-parents-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for project parents: adds projects.parent_id with its index and creates project_knowledge_settings, and rebuilds once, in one BEGIN IMMEDIATE, a settings table whose search_mode CHECK allows only named, from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/agent-profiles-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for agent profiles: creates agent_profiles and its index (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/agent-harness-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for harness agents: creates agent_harness (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/agent-mcp-servers-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for a harness agent's own MCP servers: creates agent_mcp_servers (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/teams-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for teams: creates teams, team_members and the members' agent index (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/locks-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for locks: creates locks and its two indexes (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "locks/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "the installation's locks (locks): every write is one BEGIN IMMEDIATE, or one statement, through the slot, when a session claims, waits for or releases a lock, the operator breaks one, a time-out falls due, an owed wake is accepted, or ended rows past their week are pruned. Agent-paced; nothing on a turn writes but the lock tool itself.",
  },
  "player-one-db/machines-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for machines: creates machines and its node index (IF NOT EXISTS), and rebuilds once, in one BEGIN IMMEDIATE, a table made before paired computers or before a user could begin with a digit, from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "machines/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "the list of machines work can run on (machines): every write is one BEGIN IMMEDIATE through the slot, when an agent or the operator adds a server or a paired computer, records what it found on a machine, or removes one. Agent-paced; nothing on a turn writes but the machines tool itself.",
  },
  "player-one-db/seat-keys-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for seat keys: creates seat_keys and its two indexes (IF NOT EXISTS) and adds its harness column when it is missing, once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "seat-keys/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "seat keys (seat_keys): every write is one statement through the slot, when the gateway makes a harness session's endpoint key, a key ends (its session ended or was halted, its gateway is gone, the operator revoked it, it lapsed, or it is an older build's machine seat key, retired) or an older build's vault item is removed. Session- and operator-paced; a model call only reads it.",
  },
  "player-one-db/memory-accounts-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for memory accounts: creates memory_accounts and its index (IF NOT EXISTS), once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "player-one-db/memory-copies-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for memory copies: creates memory_copies (IF NOT EXISTS) and adds its later columns, once from migratePlayerOneDb when 1p.db opens, before any handler or run exists.",
  },
  "memory-providers/copy-store.ts": {
    store: "1p.db",
    route: "slot",
    note: "copies of a Memory Space to a memory provider (memory_copies): one upsert through the slot when a copy starts, when its space at the provider is made, every 25 files and when it ends, and once after boot an update that clears the chat a cut-off copy was reported to. Operator-paced; nothing on a turn writes.",
  },
  "player-one-db/memory-spaces-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "schema step for the one registry of memory spaces: creates memory_spaces and its two indexes (IF NOT EXISTS), and moves any memory still connected on a Fold source's config into it with its links in one BEGIN IMMEDIATE, from migratePlayerOneDb when 1p.db opens, before any handler or run exists. After the first open it finds nothing to move.",
  },
  "memory-space-registry/store.ts": {
    store: "1p.db",
    route: "sync",
    note: "the one registry of memory spaces (memory_spaces): one statement when a Memory Space is registered or deleted, a memory is connected from an account, migrated on a card or disconnected, or the instance makes a space's Fold index. Operator- and agent-paced; search and the save route only read.",
  },
  "memory-space-registry/level.ts": {
    store: "1p.db",
    route: "sync",
    note: "the registry brought level with the instance's own Memory Spaces: one BEGIN IMMEDIATE recording missing rows and rewriting links that still name a space by its slug, at boot, after a backup import, and for one space as it is registered. Idempotent; a level with nothing to do writes nothing but INSERT OR IGNORE.",
  },
  "memory-space-registry/restore.ts": {
    store: "1p.db",
    route: "sync",
    note: "a full restore's boot step admitting the registry's dumped rows: for a row it leaves out whose id names nothing here, it deletes the project links, every-project link and knowledge settings the import wrote for it, inside insertRowDump's own BEGIN IMMEDIATE (backup/boot-restore.ts), before any handler or run exists.",
  },
  "memory-providers/accounts/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "memory accounts (memory_accounts): every write is one statement, or a read and one statement, through the slot, when the operator adds a Fold Community server or Fold, answers its last step, switches its place or removes it. Operator-paced; nothing on a turn writes.",
  },
  "teams/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "teams and their members (teams, team_members): every write is one BEGIN IMMEDIATE, or one statement, through the slot, when the operator or an agent changes a team, an agent is deleted, or the boot sweep removes the memberships of agents no longer registered. Operator- and agent-paced; nothing on a turn writes.",
  },
  "engram/store.ts": { store: "1p.db", route: "sync" },
  "engram/state-revision.ts": {
    store: "1p.db",
    route: "sync",
    note: "TEMP table and TEMP triggers on the coordinator's connection: the temp schema is private to the connection, so installing it takes no lock on the shared file, and the counter row is written inside the Engram write that fires it.",
  },
  "gateway/api-keys-store.ts": { store: "1p.db", route: "sync" },
  "gateway/chat-history-index.ts": { store: "1p.db", route: "sync" },
  "gateway/compaction-reports-store.ts": { store: "1p.db", route: "sync" },
  "gateway/inherited-operator-pool-proof.ts": {
    store: "1p.db",
    route: "sync",
    note: "per-chat, per-pool notification dedupe claims (`player_one_meta` keys `pool-kept:*` and `pool-moved:*`): one `INSERT OR IGNORE` written at most once per chat, pool, outcome, and surface after a chat or inbox notice is delivered on `1p.db` (gateway-only).",
  },
  "gateway/limit-resets/attempts.ts": { store: "1p.db", route: "slot" },
  "gateway/usage-db/schema.ts": { store: "1p.db", route: "sync" },
  "media-understanding/audio-transcript-checkpoints.ts": { store: "1p.db", route: "sync" },
  "migrations/index.ts": { store: "1p.db", route: "sync" },
  "migrations/2026-10-09-ui-cards-recipes.ts": {
    store: "1p.db",
    route: "sync",
    note: "boot-once: drops the five template tables and copies each card's recipe name into ui_instances.recipe_json, inside the migration runner's own transaction, before any handler or run exists.",
  },
  "migrations/2026-10-20-catalogue-last-text-markers.ts": {
    store: "1p.db",
    route: "sync",
    note: "boot-once: rewrites session_index.lastText for the rows whose preview holds a card answer marker, inside the migration runner's own transaction, before any handler or run exists.",
  },
  "migrations/2026-12-14-backfill-voice-operator-participation.ts": {
    store: "1p.db",
    route: "sync",
    note: "boot-once: backfills session_operator_last for confirmed non-telephony :voice: chats missed by sidebar_operator_backfill_v1, inside the migration runner's own transaction, before any handler or run exists (T-1214).",
  },
  "migrations/2026-12-14-clear-non-operator-unread.ts": {
    store: "1p.db",
    route: "sync",
    note: "boot-once: clears stale unread/unreadAgentCount on non-operator and worker session_index rows after sidebar_operator_backfill_v1, inside the migration runner's own transaction, before any handler or run exists (T-1214).",
  },
  "ui-cards/channels/deliveries.ts": {
    store: "1p.db",
    route: "sync",
    note: "the card deliveries to channels (ui_card_deliveries): one small row write per projected card or settle, on the gateway's 1p.db connection; operator-paced, a handful per answered card.",
  },
  "ui-cards/card-edits-store.ts": {
    store: "1p.db",
    route: "sync",
    note: "what the person types into an open card (ui_card_edits): one row upsert per save, about two seconds after typing stops and at most thirty a minute a card, and one per agent read, on the gateway's 1p.db connection; the table's CREATE IF NOT EXISTS once per connection. Operator-paced.",
  },
  "ui-cards/store.ts": {
    store: "1p.db",
    route: "sync",
    note: "the card store (ui_instances): one row write per ui_show, ui_update, press, reopen or rebuild, on the gateway's 1p.db connection; operator- and agent-paced, not a hot loop.",
  },
  "agents/agent-profiles/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "which profile each agent has (agent_profiles): a chosen profile is one upsert through the slot when an agent is created or its tool group changed, a newly registered agent's guessed row is one upsert through the slot, and the boot fill's guessed rows are one BEGIN IMMEDIATE through the slot, after provisioning, only when a row is missing, stale or orphaned. The deleted agent's DELETE is synchronous. Operator- and agent-paced; nothing on a turn writes.",
  },
  "agents/agent-harness/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "which harness each harness agent runs on (agent_harness): one upsert through the slot when a harness agent is made, or when a seeded one's missing row is put back at boot. A deleted agent's DELETE is synchronous. Operator- and agent-paced; nothing on a turn writes.",
  },
  "player-one-db/skill-note-writers-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "CREATE TABLE IF NOT EXISTS skill_note_writers, from the one migration owner at boot.",
  },
  "player-one-db/arc-divisions-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "CREATE TABLE IF NOT EXISTS arc_divisions, from the one migration owner at boot.",
  },
  "player-one-db/session-operator-last-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "CREATE TABLE IF NOT EXISTS session_operator_last, indexes and triggers, from the one migration owner at boot (T-1212).",
  },
  "player-one-db/session-last-reply-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "two nullable columns on session_index and the trigger that clears them, from the one migration owner at boot.",
  },
  "player-one-db/session-picture-schema.ts": {
    store: "1p.db",
    route: "sync",
    note: "two nullable columns on session_index and a partial index of the chats with an image, from the one migration owner at boot.",
  },
  "sidebar/chat-picture.ts": {
    store: "1p.db",
    route: "slot",
    note: "a chosen picture goes through runPlayerOneDbWrite; a replaced chat's picture is dropped by one synchronous statement by primary key, right before the import that writes the same row.",
  },
  "sidebar/last-reply-store.ts": {
    store: "1p.db",
    route: "slot",
    note: "the re-read after an edit goes through runPlayerOneDbWrite; the live write is one synchronous statement by primary key, beside the session_index write of the same message, so the line is stored before the event goes out.",
  },
  "sidebar/last-reply-fill.ts": {
    store: "1p.db",
    route: "slot",
    note: "one-time resumable background fill: batches of 25 rows through runPlayerOneDbWrite, with a pause after each.",
  },
  "sidebar/operator-participation.ts": {
    store: "1p.db",
    route: "slot",
    note: "per-operator last-written timestamp upsert (session_operator_last) goes through runPlayerOneDbWrite; one-time __owner__ adoption on first primary-admin connect is short and bounded (T-1212).",
  },
  "sidebar/operator-participation-backfill.ts": {
    store: "1p.db",
    route: "slot",
    note: "one-shot resumable background backfill commits bounded 50-row batches through runPlayerOneDbWrite off the event loop; initial boot seed is a single fast statement (T-1212).",
  },
  "sessions/arc-division-names.ts": {
    store: "1p.db",
    route: "sync",
    note: "stored display names for arc divisions (arc_divisions): one short upsert or delete per division_rename tool call, agent-paced and rare.",
  },
  "agents/memory/skill-note-writers.ts": {
    store: "1p.db",
    route: "sync",
    note: "which chat wrote a shared skill's NOTES.md (skill_note_writers): one short transaction per save_memory shared-scope skill note, which the agent makes by hand, a few a session at most. Stamps are read only by the restore's fresh check.",
  },
  "agents/harness-mcp-own-store.ts": {
    store: "1p.db",
    route: "slot",
    note: "a harness agent's own MCP servers (agent_mcp_servers): one upsert or one DELETE through the slot when the agent's mcp_servers tool adds or removes one, or when the operator approves its card. A deleted agent's DELETE is synchronous, as its harness row's is. Agent- and operator-paced; nothing on a turn's path writes.",
  },
  "agents/sandbox/suggestions/record.ts": {
    store: "1p.db",
    route: "slot",
    note: "one suggestion from suggestion_record: a BEGIN IMMEDIATE through the slot holding the per-chat and per-agent counts, at most one eviction from the biggest share with its per-agent counter upsert, and the insert. Visitor-paced, ten a chat.",
  },
  "agents/sandbox/suggestions/store.ts": {
    store: "1p.db",
    route: "slot",
    note: "what sandboxed agents record for their owner (sandbox_suggestions): the tool's capped insert and the owner's status marks go through the slot, one statement each; the table's CREATE IF NOT EXISTS once per connection, the deleted agent's DELETE and the migration's imported rows are synchronous. Visitor-paced, at most ten rows a chat and two hundred unreviewed an agent.",
  },
  "ui-cards/recipes/saved.ts": {
    store: "1p.db",
    route: "sync",
    note: "the recipes agents save per project (ui_recipes): one row upsert per ui_show that carries save, in one BEGIN IMMEDIATE with its cap count, on the gateway's 1p.db connection; the table's CREATE IF NOT EXISTS once per connection. Agent-paced, at most fifty rows a project.",
  },
  "migrations/2026-09-30-memory-space-workspace-gap-resume.ts": {
    store: "1p.db",
    route: "sync",
    note: "one boot-time UPDATE of engram_memory_settings inside the migration runner's own transaction, before any handler or run exists (#901).",
  },
  "projects/browser-profiles.ts": { store: "1p.db", route: "sync" },
  "projects/store.ts": { store: "1p.db", route: "sync" },
  "projects/ancestry.ts": {
    store: "1p.db",
    route: "sync",
    note: "the project tree's parent pointer: one UPDATE of projects.parent_id per created, moved, restored or imported project, inside the transaction projects/store.ts holds for the depth and cycle checks. Operator- and agent-paced.",
  },
  "projects/knowledge-settings.ts": {
    store: "1p.db",
    route: "sync",
    note: "the per-item pass-on and inherited-access settings (project_knowledge_settings): one row upsert or delete per Knowledge page change, the item's rows dropped when it is deleted, and restored rows inside the backup import's transaction. Operator- and agent-paced.",
  },
  "sessions/session-lineage-backfill.ts": {
    store: "1p.db",
    route: "sync",
    note: "the one-time lineage sweep: chunks of 200 index rows and the player_one_meta cursor, on a boot timer and after a reindex, never on a turn.",
  },
  "sessions/public-chat-marks.ts": {
    store: "1p.db",
    route: "slot",
    note: "the sticky public-chat marks (public_chat_marks, public_agent_marks; review of A3): the sweep after a registry outage writes a page of marks per BEGIN IMMEDIATE through the slot. Synchronous: the tables' CREATE IF NOT EXISTS once per connection, the hooks' one ON CONFLICT DO NOTHING insert per chat per process (remembered after it lands), and the boot migration's marks inside the runner's own transaction.",
  },
  "sessions/turn-stamping.ts": { store: "1p.db", route: "sync" },
  "trash/store.ts": { store: "1p.db", route: "sync" },
  "trash/never-run-chat.ts": {
    store: "1p.db",
    route: "sync",
    note: "deletes one never-run chat's catalogue and project rows (#166): once at the end of an ephemeral sessions.delete, or inside a Trash move's own transaction, as chat-trash.ts writes the same tables.",
  },
  "ui-prefs/store.ts": { store: "1p.db", route: "sync" },
  "updates/inbox-entries.ts": {
    store: "1p.db",
    route: "sync",
    note: "owner Inbox update and notice marks (`player_one_meta` keys `updates_inbox_announced_arc_version`, `updates_inbox_announced_models_revision`, and `updates_inbox_notice_delivered:<id>`): upserts one row at most once per newly announced self-hosted Arc version, model list revision, or eligible signed notice id; wired only as `onStatusUpdated`/`onNotices` on the gateway's updates coordinator (`gateway/server.impl.ts`) for gateway startup, the 30-minute `updates-check` maintenance job, and owner-only `updates.*` policy/check/apply actions (gateway process only, never on a turn path).",
  },

  // ---- history.db (1) ----
  "infra/resource-store.ts": { store: "history.db", route: "sync" },

  // ---- orchestration.db (53) ----
  "agents/agent-record/remove.ts": { store: "orchestration.db", route: "sync" },
  "agents/registry/create.ts": { store: "orchestration.db", route: "sync" },
  "agents/tags/store.ts": { store: "orchestration.db", route: "sync" },
  "agents/tools/dynamic/executor.ts": { store: "orchestration.db", route: "sync" },
  "backup/apply-entities.ts": { store: "orchestration.db", route: "sync" },
  "backup/apply-flows.ts": { store: "orchestration.db", route: "sync" },
  "backup/apply-knowledge.ts": { store: "orchestration.db", route: "sync" },
  "backup/audit.ts": { store: "orchestration.db", route: "sync" },
  "backup/boot-restore.ts": {
    store: "1p.db and orchestration.db",
    route: "sync",
    note: "The full restore's boot step: row dumps and its progress table, written through the stores' own connections before the gateway serves anything, only when a restore is pending.",
  },
  "backup/contact-list-kept-agent-cards.ts": { store: "orchestration.db", route: "sync" },
  "backup/import-run.ts": { store: "orchestration.db", route: "sync" },
  "backup/move/store.ts": { store: "orchestration.db", route: "sync" },
  "backup/prepared-set.ts": { store: "orchestration.db", route: "sync" },
  "backup/registry.ts": { store: "orchestration.db", route: "sync" },
  "backup/restore-reconcile.ts": { store: "orchestration.db", route: "sync" },
  "channels/flow-conversation-locks.ts": { store: "orchestration.db", route: "sync" },
  "channels/operator/card-lifting.ts": { store: "orchestration.db", route: "sync" },
  "channels/operator/conversation-state.ts": { store: "orchestration.db", route: "sync" },
  "channels/operator/registry.ts": { store: "orchestration.db", route: "sync" },
  "channels/operator/store.ts": { store: "orchestration.db", route: "sync" },
  "context-sources/service.ts": { store: "orchestration.db", route: "sync" },
  "dev-fake/index.ts": { store: "orchestration.db", route: "sync" },
  "player-one-db/orchestration-schema.ts": { store: "orchestration.db", route: "sync" },
  "player-one-db/orchestration-store.ts": { store: "orchestration.db", route: "slot" },
  "flowdown/builds/commit.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/builds/dispatch-permit-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/builds/maker-origin.ts": {
    store: "orchestration.db",
    route: "sync",
    note: "one-time boot migration (`applyFlowBuildsOwnerUpgrade`, T-1207) backfilling `flow_builds.makerOrigin = 'operator'` on pre-#208 NULL rows inside the migration runner before traffic starts; runs once on boot and never on the live event loop.",
  },
  "flowdown/builds/readiness-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/builds/registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/builds/semantic-lint-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/list.ts": {
    store: "orchestration.db",
    route: "sync",
    note: "temp schema only, never the store file: once per connection it creates the connection-private table `temp.flow_listing_writes` (one row) and AFTER INSERT/UPDATE/DELETE temp triggers on `flow_builds` and `flow_trigger_state` that bump it, so the flow listing knows when its kept trigger rows are stale (#719). The set-up is a few statements on the first listing after a connection opens; each trigger adds one temp-row update inside the flow-table write that fired it. Neither takes the store's write lock, so neither belongs on the write slot.",
  },
  "flowdown/compile-dispatch-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/ingress/subscriptions.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/ingress/webhook-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/runtime/contact-handle.ts": {
    store: "orchestration.db",
    route: "sync",
    note: "issues a contact's handle inside the caller's own write: the contact insert (which is on the slot for the ingress path) or the one lazy backfill of an older row.",
  },
  "flowdown/runtime/contact-trust.ts": {
    store: "orchestration.db",
    route: "sync",
    note: "the Trusted switch of a contact card (contact_trust): one upsert when the owner turns it on or points it at another chat, one DELETE when they turn it off, both from `contacts.trust.set`. Operator-paced, like the operator's contact CRUD in contacts.ts; a message's path only reads it.",
  },
  "flowdown/runtime/contacts.ts": {
    store: "orchestration.db",
    route: "slot",
    note: "the writes on a message's path go through the slot: `ensureChannelContact` (a remote party created on first contact at A2A ingress), `setContactAvatarRef` (their picture, written only when it changed and never over the operator's) and `touchContactLastSeen` (when a contact was last heard from, at most once a minute per contact, decided from the read the ingress already made); so does `mergeContacts` (the operator or an agent merging two contacts: one `BEGIN IMMEDIATE` transaction moving channels, uniting tags and notes, and turning the merged contact into a tombstone), because it is several statements that must land together; the operator and agent CRUD beside them stays synchronous, the operator's own picture (`setOperatorContactAvatarRef`, `clearOperatorContactAvatarRef`, reached from `contact-avatar.ts` and once from the operator card migration's synchronous `run`) included, as is the operator's card (`operator-card.ts` creates or promotes it through `createContact` / `updateContact`).",
  },
  "flowdown/runtime/pending-asks.ts": {
    store: "orchestration.db",
    route: "slot",
    note: "the one write on a timer goes through the slot: `clearRetainedAskEventsOfEndedRuns`, run by the dispatcher's sweep every ten seconds, which reads first and writes only when a kept outcome's run has ended; as a bare UPDATE it took the write lock on every sweep and stopped the loop under a cross-process holder (runtime-concurrency, 2026-10-16). The ask lifecycle writes beside it (create, settle, touch, retain, take) stay synchronous: one row each, paced by asks and their replies.",
  },
  "flowdown/runtime/run-waits.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/store/provider-registry.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/store/runs.ts": { store: "orchestration.db", route: "sync" },
  "flowdown/store/trigger-registry.ts": { store: "orchestration.db", route: "sync" },
  "gateway/player-one-registrations/runtime/runState.ts": { store: "orchestration.db", route: "sync" },
  "infra/db-maintenance/sync-operations-retention.ts": { store: "orchestration.db", route: "sync" },
  "infra/domain-events/store.ts": { store: "orchestration.db", route: "slot" },
  "infra/webhook-endpoints.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/activities.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/jobs.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/mailbox.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/runs.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/task-sessions.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/tasks.ts": { store: "orchestration.db", route: "sync" },
  "jobs/store/worker-ledger.ts": { store: "orchestration.db", route: "sync" },
  "knowledge/fold-heal.ts": { store: "orchestration.db", route: "sync" },
  "knowledge/fold-manager.ts": { store: "orchestration.db", route: "sync" },
  "knowledge/memory-systems.ts": { store: "orchestration.db", route: "sync" },
  "migrations/2026-08-29-engram-orphan-memory-settings.ts": { store: "orchestration.db", route: "sync" },
  "notifications/modes-store.ts": {
    store: "orchestration.db",
    route: "slot",
    note: "background mode-expiry timer writes (`expireDueContactModes`) run through `runOrchestrationWrite`; operator/agent mode CRUD and one-time seeding beside them stay synchronous like `flowdown/runtime/contacts.ts`.",
  },
  "update-gate/agent-updates.ts": { store: "orchestration.db", route: "sync" },
  "workspaces/form-providers.ts": { store: "orchestration.db", route: "sync" },
  "workspaces/manager.ts": { store: "orchestration.db", route: "sync" },
  "workspaces/sandbox.ts": { store: "orchestration.db", route: "sync" },
  "workspaces/sync-baselines.ts": { store: "orchestration.db", route: "sync" },
  "workspaces/sync.ts": { store: "orchestration.db", route: "sync" },

  // ---- phone-lines.db (1) ----
  "voice/telephony/line-store.ts": { store: "phone-lines.db", route: "sync" },

  // ---- providers.db (1) ----
  "agents/providers/store.ts": { store: "providers.db", route: "sync" },

  // ---- routing.db (5) ----
  "agents/routing/migration-redirects.ts": {
    store: "routing.db",
    route: "sync",
    note: "bounded migration redirect tables (`migrated_profiles`, `migrated_model_refs`): migration- and operator-paced writes in one `BEGIN IMMEDIATE` via `routing/store.ts`'s shared connection; hot-path lookups read an in-memory revision cache with zero SQLite statements.",
  },
  "agents/routing/pool-membership.ts": {
    store: "routing.db",
    route: "sync",
    note: "account pool membership (D-1207): the one-time seed and its marker, the Add dialog's target (`routing_settings`) and placing a new account in one pool (`account_pools`, the reconcile in one `BEGIN IMMEDIATE`), via `routing/store.ts`'s shared connection. Paced by account changes (startup, then a 250 ms coalesced run after an account write) and a gateway method; hot-path callers never reach it.",
  },
  "agents/routing/pools-store.ts": {
    store: "routing.db",
    route: "sync",
    note: "unified account pools (`account_pools`) and agent pool bindings (`agent_pools`): operator-paced CRUD and one-time additive Default Pool seeding via `routing/store.ts`'s shared connection; hot-path callers only read.",
  },
  "agents/routing/removed-accounts.ts": {
    store: "routing.db",
    route: "sync",
    note: "the record of accounts really removed (`removed_accounts`): one upsert transaction per removal, paced by the operator's or a sync's account deletes, via `routing/store.ts`'s shared connection; run-time readers hit an in-memory revision cache with zero SQLite statements.",
  },
  "agents/routing/store.ts": { store: "routing.db", route: "slot" },

  // ---- sessions.db (2) ----
  "config/sessions/sessions-db.ts": { store: "sessions.db", route: "slot" },
  "sessions/passthrough-reaper.ts": { store: "sessions.db", route: "sync" },

  // ---- team-chat.db (2) ----
  "agents/team-chat/thread-store.ts": { store: "team-chat.db", route: "sync" },
  "agents/team-chat/trusted-questions.ts": {
    store: "team-chat.db",
    route: "sync",
    note: "the questions the operator's chats asked a trusted contact (trusted_questions), on thread-store.ts's own connection, which only the gateway opens and which sets no busy_timeout, so a write never waits on the loop. One single-row statement when a question is asked, one when its answer claims it, and one to undo either when the delivery fails. Paced by those messages.",
  },

  // ---- journal.db (7) ----
  // The arc journal (private-repo/1p/plans/arc/): each entry and its file rows in one
  // BEGIN IMMEDIATE on the slot; the background prune one bounded batch (prune-batch.ts), then
  // one bounded incremental_vacuum step, per slot call.
  "journal/database.ts": { store: "journal.db", route: "slot" },
  "journal/prune-batch.ts": {
    store: "journal.db",
    route: "sync",
    note: "the prune's batch statement (one DELETE of at most 100 of the oldest entries past the cap, its file rows cascading), called only from inside journal/store.ts's pruneBatch, which runs it through runJournalDbWrite.",
  },
  "journal/open-waits.ts": {
    store: "journal.db",
    route: "sync",
    note: "the open-wait check's marks (journal_wait_checks: told and escalated times) and stale-wait flags (journal_stale_wait_flags), called only from gateway/open-wait-check.ts, gateway/stale-wait-sweep.ts, and agents/session-input/gateway.ts, which run each inside inWriteTransaction through runJournalDbWrite.",
  },
  "journal/project-backfill.ts": {
    store: "journal.db",
    route: "sync",
    note: "tags entries that carry no project with their writer's filing, one BEGIN IMMEDIATE per writer, once when journal/database.ts opens the file and finds any (one probe of the project index otherwise); only the gateway opens the file, so no other writer waits on it.",
  },
  "journal/store.ts": { store: "journal.db", route: "slot" },
  "journal/write-entry.ts": {
    store: "journal.db",
    route: "sync",
    note: "one entry's statements (its insert and file rows, a replay's idem_key hand-over) and the transaction around them, called only from inside journal/store.ts's append and appendRuntime, which run them through runJournalDbWrite.",
  },
  "player-one-db/journal-schema.ts": {
    store: "journal.db",
    route: "sync",
    note: "the journal database's schema: creates journal_entries, journal_files and their indexes (IF NOT EXISTS) and stamps user_version, once when journal/database.ts opens the file, on the first journal call.",
  },

  // ---- usage.db (1) ----
  "gateway/usage-db/store.ts": { store: "usage.db", route: "sync" },

  // ---- vault.db (1) ----
  "vault/store.ts": { store: "vault.db", route: "sync" },
};

/**
 * `<module>::<syncExportName>` -> why a synchronous export survives with no
 * caller left beside its `...Async` twin. Every entry is a live trap for the
 * next person who doubles that module, so each has to earn its place, and the
 * list is meant to shrink.
 *
 * It has already shrunk once. This lane converted `setSessionRoute` and
 * `deleteSessionRoutingRows` by adding twins, listed them here, and then
 * folded each pair into one asynchronous export instead -- twelve `await`s in
 * `router.test.ts` -- because "declared trap" is a worse answer than "no
 * trap". Prefer the fold. Declare only what belongs to another chunk.
 */
const SYNC_TWIN_WITHOUT_CALLER: Record<string, string> = {
  "chat-catalog/session-index.ts::sessionIndexSetProjectIds":
    "The 0.3.193 lane's pair, not this one's: `sessionIndexSetProjectId` (singular) still calls it inside the module. Listed rather than changed -- another chunk's surface is not this lane's to fold.",
};

function listScannedFiles(): string[] {
  const stdout = execFileSync("git", ["-C", repoRoot, "ls-files", "--", ...SCAN_ROOTS], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return stdout
    .split(/\r?\n/u)
    .filter(Boolean)
    .filter((relativePath) => relativePath.endsWith(".ts") || relativePath.endsWith(".tsx"))
    .filter((relativePath) => !SKIP_PATTERNS.some((pattern) => pattern.test(relativePath)));
}

/** `src/a/b.ts` -> `a/b.ts`; `extensions/x/src/y.ts` is left as it is. */
function censusKey(relativePath: string): string {
  return relativePath.startsWith("src/") ? relativePath.slice("src/".length) : relativePath;
}

type ScannedFile = { key: string; source: string };

let scannedCache: ScannedFile[] | null = null;
function scannedFiles(): ScannedFile[] {
  if (!scannedCache) {
    scannedCache = listScannedFiles().map((relativePath) => ({
      key: censusKey(relativePath),
      source: fs.readFileSync(path.join(repoRoot, relativePath), "utf8"),
    }));
  }
  return scannedCache;
}

describe("the SQLite write census", () => {
  it("scans a live tree", () => {
    // Without this every assertion below passes on an empty scan.
    const files = scannedFiles();
    expect(files.length).toBeGreaterThan(1_000);
    expect(files.some((file) => file.key === "player-one-db/write-slot.ts")).toBe(true);
  });

  it("knows every SQLite connection the runtime opens", () => {
    const found = scannedFiles()
      .filter((file) => CONNECTION_OPEN.test(file.source))
      .map((file) => file.key)
      .toSorted();
    const declared = Object.keys(SQLITE_CONNECTIONS).toSorted();
    // A new connection must declare its file, its busy timeout and whether a
    // process other than the gateway can hold its write lock. An entry with no
    // connection left must go: the census cannot describe a world that moved.
    expect(found).toEqual(declared);
  });

  it("pins the busy timeout each connection actually sets", () => {
    for (const [module, connections] of Object.entries(SQLITE_CONNECTIONS)) {
      const file = scannedFiles().find((candidate) => candidate.key === module);
      expect(file, `${module} is declared but not in the tree`).toBeDefined();
      const source = file?.source ?? "";
      const timeouts = [...source.matchAll(/PRAGMA\s+busy_timeout\s*=\s*\$?\{?\s*([\w_]+)/gi)].map((match) => match[1]);
      const declared = connections
        .map((connection) => connection.busyTimeoutMs)
        .filter((value): value is number => value !== null);
      if (declared.length === 0) {
        // A connection declared as setting no timeout must not quietly gain
        // one: that would put it into the blocking class unannounced.
        expect(timeouts, `${module} sets a busy_timeout the census does not record`).toEqual([]);
        continue;
      }
      // The value is written either literally or through a named constant; in
      // both cases the number must be findable in this module.
      for (const value of declared) {
        const literal = new RegExp(`busy_timeout\\s*=\\s*${value}\\b`, "i").test(source);
        const viaConstant = timeouts.some((name) => {
          if (/^\d+$/.test(name)) {
            return Number(name) === value;
          }
          const assignment = new RegExp(`${name}\\s*(?::\\s*number\\s*)?=\\s*([\\d_]+)`).exec(source);
          return assignment ? Number(assignment[1].replaceAll("_", "")) === value : false;
        });
        expect(literal || viaConstant, `${module} does not set busy_timeout = ${value}; the census is stale`).toBe(
          true,
        );
      }
    }
  });

  it("knows every module that writes to SQLite", () => {
    const found = scannedFiles()
      .filter((file) => WRITE_STATEMENT.test(file.source) || TRANSACTION_CONTROL.test(file.source))
      .map((file) => file.key)
      .toSorted();
    const declared = Object.keys(SQLITE_WRITE_MODULES).toSorted();
    // This is the one that bites. A module that starts writing to a store
    // fails here until someone records WHICH store and whether the write
    // belongs on the event loop.
    expect(found).toEqual(declared);
  });

  it("makes every 'not a SQLite write' claim say what the pattern matched", () => {
    // The cheapest way to defeat this guard is to dismiss a real writer as a
    // false positive. An entry that claims the scan misfired has to say how.
    const dismissed = Object.entries(SQLITE_WRITE_MODULES).filter(([, entry]) => entry.store === "not-sqlite");
    expect(dismissed.length).toBeGreaterThan(0);
    for (const [module, entry] of dismissed) {
      expect((entry.note ?? "").length, `${module}: say what the pattern actually matched`).toBeGreaterThan(20);
    }
  });

  it("holds every module recorded as routed through the write slot to it", () => {
    for (const [module, entry] of Object.entries(SQLITE_WRITE_MODULES)) {
      if (entry.route !== "slot") {
        continue;
      }
      const file = scannedFiles().find((candidate) => candidate.key === module);
      expect(
        file && WRITE_SLOT_CALL.test(file.source),
        `${module} is recorded as routed through the write slot but no longer reaches it`,
      ).toBe(true);
    }
  });

  it("records a contention class for every writable connection", () => {
    for (const [module, connections] of Object.entries(SQLITE_CONNECTIONS)) {
      for (const connection of connections) {
        if (!connection.writable) {
          expect(connection.contention, `${module}: a read-only connection takes no write lock`).toBe("none");
          continue;
        }
        expect(connection.contention, `${module}: a writable connection needs a contention class`).not.toBe("none");
        expect(connection.note.length, `${module}: say what the evidence is`).toBeGreaterThan(40);
      }
    }
  });

  it("does not leave a synchronous twin with no caller: that is a moved seam", () => {
    // The lesson of this lane's own red gate, made mechanical.
    //
    // Converting a write by ADDING an `...Async` export and pointing the
    // callers at it moves the seam every existing double of the module names.
    // `agent.test.ts` doubles `chat-catalog/store.js` with a bare factory and
    // `chat.directive-tags.test.ts` spreads the original: both name
    // `recordExternalUserActivity`, both stopped intercepting the moment the
    // handlers imported a twin, and four tests reported "Number of calls: 0"
    // while the real write went straight past them.
    //
    // A twin is right only where a caller genuinely cannot `await`. Where the
    // synchronous export has no production caller left, the twin buys nothing
    // and costs a seam -- so it has to be declared here, with the reason it is
    // still exported, rather than sitting quietly as a trap for the next
    // person who writes a double.
    const files = scannedFiles();
    const undeclared: string[] = [];
    for (const module of Object.keys(SQLITE_WRITE_MODULES)) {
      const owner = files.find((file) => file.key === module);
      if (!owner) {
        continue;
      }
      const twins = [...owner.source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)Async\b/g)].map(
        (match) => match[1],
      );
      for (const syncName of twins) {
        if (!new RegExp(`export\\s+(?:async\\s+)?function\\s+${syncName}\\b`).test(owner.source)) {
          continue; // an `...Async` with no synchronous sibling: no seam to move.
        }
        // A caller in ANOTHER production module, deliberately. The twin
        // delegating to its own sibling is not a caller -- that is the shape
        // the pair has by construction, and counting it would make this
        // assertion vacuous for exactly the pairs it exists to find.
        const calledElsewhere = files.some(
          (file) =>
            file.key !== module &&
            new RegExp(`\\b${syncName}\\s*\\(`).test(file.source.replaceAll(`${syncName}Async`, "")),
        );
        if (!calledElsewhere && !SYNC_TWIN_WITHOUT_CALLER[`${module}::${syncName}`]) {
          undeclared.push(`${module}::${syncName}`);
        }
      }
    }
    expect(
      undeclared,
      "a synchronous export with no caller left, beside an `...Async` twin the callers moved to: declare it with the reason it survives, or fold the pair into one function",
    ).toEqual([]);
  });

  it("makes every cross-process claim cite what was observed", () => {
    // The class of a store decides whether its pragma can fire at all, so it
    // is the load-bearing judgement in this file. `observed` must name the
    // trace; every cross-process store must record its tolerance.
    const crossProcess = Object.entries(SQLITE_CONNECTIONS).flatMap(([module, connections]) =>
      connections
        .filter(
          (connection) =>
            connection.contention === "cross-process-observed" || connection.contention === "cross-process-by-design",
        )
        .map((connection) => ({ module, connection })),
    );
    expect(crossProcess.length).toBeGreaterThan(2);
    for (const { module, connection } of crossProcess) {
      expect(connection.busyTimeoutMs, `${module}: a cross-process store must record its tolerance`).not.toBeNull();
      if (connection.contention === "cross-process-observed") {
        expect(
          /Traced|already doing the right thing/.test(connection.note),
          `${module}: 'observed' means someone watched it happen -- name what was traced`,
        ).toBe(true);
      }
    }
  });
});
