import type { DatabaseSync } from "node:sqlite";
import { currentRecipeName } from "./recipes/renames.js";
import type { CardRecord, CardState } from "./types.js";

/**
 * The `ui_instances` table (seam S2): one row per card shown in a chat.
 *
 * A CACHE AND A LOCK, never the truth. The transcript holds the `ui_show` tool
 * call (its arguments and its result) and the user entry that answered it; a
 * row here can always be rebuilt from those (`rebuild.ts`), and is marked
 * stale when the transcript is rewritten (`watch.ts`). What the row adds is
 * the two-phase answer lock: `open -> pending` is one conditional UPDATE, so
 * of two presses on one card exactly one wins and the other is refused.
 *
 * The DDL has one owner, this module. The boot-time migration
 * (`migrations/2026-10-07-ui-instances.ts`) and the store's own open both run
 * it; `CREATE ... IF NOT EXISTS` makes the second a no-op. The open runs on
 * every boot, so an index added here reaches a database that already has the
 * table, with no schema version to raise.
 *
 * Fail-open like the sibling stores (`agents/providers/store.ts`): a store that
 * cannot be opened reads as empty and refuses writes with a named error. A
 * card that cannot be stored is a tool error the agent sees, never a crash.
 */

export const UI_INSTANCES_TABLE = "ui_instances";

/**
 * How long a press accepted at a door counts as in flight with no row to show
 * for it. A pending answer older than this is treated as dropped and its lock
 * given back (`accept.ts`); a rebuild stops keeping any in-flight press older
 * than this (`replaceSession`).
 */
export const PENDING_PRESS_TTL_MS = 2 * 60 * 1000;

/**
 * Every column, in table order. `verify` of the migration reads this list, and
 * a column added to the DDL without being added here fails that verification
 * on every boot, which is the point.
 *
 * A table created before recipes may still carry `template_json` (DECISIONS 60
 * and 76) until it is dropped by hand (private-repo/1p/plans/ui-cards/).
 * Nothing here names it: every write names its columns and every read picks
 * its fields, so the store works on a table with it and on one without.
 */
export const UI_INSTANCES_COLUMNS = [
  "ui_id",
  "version",
  "catalogue",
  "session_key",
  "project_id",
  "title",
  "summary",
  "spec_json",
  "data_json",
  "recipe_json",
  "final_actions_json",
  "wait",
  "round",
  "revision",
  "state",
  "allowed_senders_json",
  "chat_pending",
  "owner_agent_id",
  "notes",
  "created_at",
  "updated_at",
  "answered_entry_id",
  // Lock bookkeeping, not part of the record the UI reads.
  "transcript_path",
  "press_key",
  "pending_since",
  "stale",
] as const;

export const UI_INSTANCES_DDL = `
  CREATE TABLE IF NOT EXISTS ${UI_INSTANCES_TABLE} (
    ui_id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    catalogue TEXT NOT NULL,
    session_key TEXT NOT NULL,
    project_id TEXT,
    title TEXT NOT NULL,
    summary TEXT,
    spec_json TEXT NOT NULL,
    data_json TEXT NOT NULL,
    recipe_json TEXT,
    final_actions_json TEXT NOT NULL,
    wait INTEGER NOT NULL DEFAULT 0,
    round INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK (state IN ('open', 'pending', 'answered', 'closed')),
    allowed_senders_json TEXT,
    chat_pending INTEGER NOT NULL DEFAULT 0,
    owner_agent_id TEXT,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    answered_entry_id TEXT,
    transcript_path TEXT,
    press_key TEXT,
    pending_since TEXT,
    stale INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_ui_instances_session
    ON ${UI_INSTANCES_TABLE}(session_key, created_at);
  CREATE INDEX IF NOT EXISTS idx_ui_instances_pending
    ON ${UI_INSTANCES_TABLE}(transcript_path)
    WHERE state = 'pending';
  -- Asked for each user message of a model call's history (\`hasPressKey\`).
  CREATE INDEX IF NOT EXISTS idx_ui_instances_press_key
    ON ${UI_INSTANCES_TABLE}(press_key)
    WHERE press_key IS NOT NULL;
  -- Asked on every transcript append (\`inFlightByTranscript\`).
  CREATE INDEX IF NOT EXISTS idx_ui_instances_in_flight
    ON ${UI_INSTANCES_TABLE}(transcript_path)
    WHERE pending_since IS NOT NULL;
`;

export function ensureUiInstancesTable(db: DatabaseSync): void {
  db.exec(UI_INSTANCES_DDL);
}

/** Does the table exist with every column this module reads? Answered from the schema, never a marker. */
export function uiInstancesTableMatches(db: DatabaseSync): boolean {
  const rows = db.prepare(`PRAGMA table_info(${UI_INSTANCES_TABLE})`).all() as Array<{ name: string }>;
  if (rows.length === 0) {
    return false;
  }
  const present = new Set(rows.map((row) => row.name));
  return UI_INSTANCES_COLUMNS.every((column) => present.has(column));
}

type Row = {
  ui_id: string;
  version: string;
  catalogue: string;
  session_key: string;
  project_id: string | null;
  title: string;
  summary: string | null;
  spec_json: string;
  data_json: string;
  recipe_json: string | null;
  final_actions_json: string;
  wait: number;
  round: number;
  revision: number;
  state: CardState;
  allowed_senders_json: string | null;
  chat_pending: number;
  owner_agent_id: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  answered_entry_id: string | null;
  transcript_path: string | null;
  press_key: string | null;
  pending_since: string | null;
  stale: number;
};

/** The lock's bookkeeping beside a record, for the watcher and the reconciler. */
export type CardLockInfo = {
  transcriptPath: string | null;
  pressKey: string | null;
  pendingSince: string | null;
  stale: boolean;
};

export type CardTransitionPatch = Partial<
  Pick<CardRecord, "round" | "revision" | "data" | "spec" | "answeredEntryId" | "title" | "summary">
> &
  Partial<Pick<CardLockInfo, "transcriptPath" | "pressKey" | "pendingSince">> & {
    /** Only move when the row's revision is this one; a stale press loses. */
    expectRevision?: number;
  };

export type UiInstancesStore = {
  create(record: CardRecord, lock?: Partial<CardLockInfo>): CardRecord;
  get(uiId: string): CardRecord | null;
  lockInfo(uiId: string): CardLockInfo | null;
  listBySession(sessionKey: string): CardRecord[];
  /**
   * Move a card from one state to another in ONE statement, so two presses
   * racing for `open -> pending` cannot both win. Returns the row after the
   * move, or null when the row was not in `from` (or not at `expectRevision`).
   */
  transition(
    uiId: string,
    from: CardState | readonly CardState[],
    to: CardState,
    patch?: CardTransitionPatch,
  ): CardRecord | null;
  /** The pending presses on one transcript, for the append watcher. */
  pendingByTranscript(transcriptPath: string): Array<{ uiId: string; pressKey: string; pendingSince: string }>;
  /**
   * The other presses in flight on one transcript: a dismiss or a reopen the
   * door has applied whose row has not landed yet (`pending_since` set on a
   * closed or open row). The append watcher settles them when it does.
   */
  inFlightByTranscript(transcriptPath: string): Array<{ uiId: string; pressKey: string }>;
  /** The row carrying this press landed: the press is no longer in flight. Bookkeeping only, so no change is published. */
  settleInFlight(uiId: string, pressKey: string): boolean;
  /**
   * Does this card's press still wait in its chat's queue? Such a press is on its way however long the reply before it
   * takes, so the time limit on a press (`PENDING_PRESS_TTL_MS`) does not apply to it.
   */
  pressWaitsInQueue(uiId: string): boolean;
  /** Every pending press, for the stale-pending sweep. */
  listPending(): Array<{ uiId: string; pressKey: string | null; pendingSince: string | null }>;
  /** Was this client message id a press this store accepted? For the marker neutraliser. */
  hasPressKey(pressKey: string): boolean;
  /** Mark a transcript's rows for rebuild on next read. Returns how many. */
  markStaleByTranscript(transcriptPath: string): number;
  markStaleBySession(sessionKey: string): number;
  /**
   * Replace a session's rows with a rebuilt set, in one transaction. A row
   * with a press in flight (accepted at a door, its row not landed, younger
   * than the TTL or waiting in the chat's queue) is kept as it is, lock and all, while the rebuilt record
   * still shows the card as it was before that press: the transcript has not
   * caught up, and replacing the row would drop the answer lock.
   */
  replaceSession(sessionKey: string, records: readonly CardRecord[]): void;
  /** Whether any row of this session is stale, so a reader knows to rebuild. */
  sessionIsStale(sessionKey: string): boolean;
  deleteBySession(sessionKey: string): number;
};

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null || text === undefined) {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * The recipe a stored card came from (`{ name }`, and `filled` for a card filled from one, DECISIONS 68), from its
 * own column: only the name is kept, the card being its stored components (DECISIONS 60). The old `template_json`
 * is never read (DECISIONS 76): migration `2026-10-09-ui-cards-recipes` copied every name it held into `recipe_json`.
 * A recipe's old name is read as its new one (DECISIONS 75): migration `2026-10-10-ui-cards-recipe-shapes` renamed
 * the rows it found, and a row the previous image writes in a rollback still reaches the chat under the name the
 * recipe has now.
 */
function recipeOf(row: Row): CardRecord["recipe"] | null {
  const stored = parseJson<unknown>(row.recipe_json, null);
  const name = stored && typeof stored === "object" ? (stored as { name?: unknown }).name : undefined;
  if (typeof name !== "string" || !name.trim()) {
    return null;
  }
  const current = currentRecipeName(name);
  return (stored as { filled?: unknown }).filled === true ? { name: current, filled: true } : { name: current };
}

function rowToRecord(row: Row): CardRecord {
  const recipe = recipeOf(row);
  const summary = row.summary;
  return {
    version: row.version,
    catalogue: row.catalogue,
    uiId: row.ui_id,
    sessionKey: row.session_key,
    projectId: row.project_id,
    title: row.title,
    ...(summary !== null ? { summary } : {}),
    spec: parseJson(row.spec_json, { components: [] }),
    data: parseJson(row.data_json, {}),
    ...(recipe ? { recipe } : {}),
    finalActions: parseJson<string[]>(row.final_actions_json, []),
    wait: row.wait === 1,
    round: row.round,
    revision: row.revision,
    state: row.state,
    allowedSenders: parseJson<string[] | null>(row.allowed_senders_json, null),
    chatPending: row.chat_pending === 1,
    ownerAgentId: row.owner_agent_id,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    answeredEntryId: row.answered_entry_id,
  };
}

function rowToLock(row: Row): CardLockInfo {
  return {
    transcriptPath: row.transcript_path,
    pressKey: row.press_key,
    pendingSince: row.pending_since,
    stale: row.stale === 1,
  };
}

const STATES: ReadonlySet<CardState> = new Set<CardState>(["open", "pending", "answered", "closed"]);

/**
 * Does the rebuilt record show the card as it was before the in-flight press
 * on this row? A final answer (`pending`) and a dismiss (`closed`) were made
 * on the open card at the same numbers; a reopen (`open`) on the answered
 * card one round and one revision earlier. Anything else means the press
 * landed or the history moved under it, and the transcript wins.
 */
function rebuiltBeforePress(held: Row, rebuilt: CardRecord): boolean {
  if (held.state === "pending" || held.state === "closed") {
    return rebuilt.state === "open" && rebuilt.round === held.round && rebuilt.revision === held.revision;
  }
  if (held.state === "open") {
    return rebuilt.state === "answered" && rebuilt.round === held.round - 1 && rebuilt.revision === held.revision - 1;
  }
  return false;
}

export function createUiInstancesStore(params: {
  db: DatabaseSync;
  now: () => number;
  /**
   * Called with the row after every move `transition` makes, which is every
   * change of state, round, revision or data a card goes through (the
   * install turns it into `ui.cards.changed`). Not called for a refused move,
   * for `create` (the tool call itself reaches the chat) or for a rebuild. A
   * listener that throws never undoes the move.
   */
  onChange?: (card: CardRecord) => void;
  /** Whether the chat's queue holds a message under this key. Without it no press counts as waiting there. */
  isQueued?: (sessionKey: string, pressKey: string) => boolean;
}): UiInstancesStore {
  const { db, now } = params;
  ensureUiInstancesTable(db);

  const insert = db.prepare(
    `INSERT INTO ${UI_INSTANCES_TABLE} (
       ui_id, version, catalogue, session_key, project_id, title, summary, spec_json, data_json,
       recipe_json, final_actions_json, wait, round, revision, state, allowed_senders_json,
       chat_pending, owner_agent_id, notes, created_at, updated_at, answered_entry_id,
       transcript_path, press_key, pending_since, stale
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?
     )`,
  );
  const selectOne = db.prepare(`SELECT * FROM ${UI_INSTANCES_TABLE} WHERE ui_id = ?`);
  const selectSession = db.prepare(
    `SELECT * FROM ${UI_INSTANCES_TABLE} WHERE session_key = ? ORDER BY created_at ASC, ui_id ASC`,
  );
  const selectPendingByPath = db.prepare(
    `SELECT ui_id, press_key, pending_since FROM ${UI_INSTANCES_TABLE}
      WHERE state = 'pending' AND transcript_path = ? AND press_key IS NOT NULL`,
  );
  const selectPending = db.prepare(
    `SELECT ui_id, press_key, pending_since FROM ${UI_INSTANCES_TABLE} WHERE state = 'pending'`,
  );
  const selectInFlightByPath = db.prepare(
    `SELECT ui_id, press_key FROM ${UI_INSTANCES_TABLE}
      WHERE state IN ('open', 'closed') AND transcript_path = ? AND press_key IS NOT NULL AND pending_since IS NOT NULL`,
  );
  const settleInFlightRow = db.prepare(
    `UPDATE ${UI_INSTANCES_TABLE} SET pending_since = NULL
      WHERE ui_id = ? AND press_key = ? AND state IN ('open', 'closed') AND pending_since IS NOT NULL`,
  );
  const selectPressKey = db.prepare(`SELECT 1 AS present FROM ${UI_INSTANCES_TABLE} WHERE press_key = ? LIMIT 1`);
  const staleByPath = db.prepare(`UPDATE ${UI_INSTANCES_TABLE} SET stale = 1 WHERE transcript_path = ?`);
  const staleBySession = db.prepare(`UPDATE ${UI_INSTANCES_TABLE} SET stale = 1 WHERE session_key = ?`);
  const anyStale = db.prepare(
    `SELECT 1 AS present FROM ${UI_INSTANCES_TABLE} WHERE session_key = ? AND stale = 1 LIMIT 1`,
  );
  const deleteSession = db.prepare(`DELETE FROM ${UI_INSTANCES_TABLE} WHERE session_key = ?`);

  const insertRecord = (record: CardRecord, lock: Partial<CardLockInfo> = {}): void => {
    insert.run(
      record.uiId,
      record.version,
      record.catalogue,
      record.sessionKey,
      record.projectId,
      record.title,
      record.summary ?? null,
      JSON.stringify(record.spec),
      JSON.stringify(record.data),
      record.recipe
        ? JSON.stringify(
            record.recipe.filled ? { name: record.recipe.name, filled: true } : { name: record.recipe.name },
          )
        : null,
      JSON.stringify(record.finalActions),
      record.wait ? 1 : 0,
      record.round,
      record.revision,
      record.state,
      record.allowedSenders ? JSON.stringify(record.allowedSenders) : null,
      record.chatPending ? 1 : 0,
      record.ownerAgentId,
      record.notes,
      record.createdAt,
      record.updatedAt,
      record.answeredEntryId,
      lock.transcriptPath ?? null,
      lock.pressKey ?? null,
      lock.pendingSince ?? null,
      lock.stale ? 1 : 0,
    );
  };

  const get = (uiId: string): CardRecord | null => {
    const row = selectOne.get(uiId) as Row | undefined;
    return row ? rowToRecord(row) : null;
  };

  const waitsInQueue = (row: Pick<Row, "session_key" | "press_key"> | undefined): boolean => {
    if (!row?.press_key || !params.isQueued) {
      return false;
    }
    try {
      return params.isQueued(row.session_key, row.press_key);
    } catch {
      return false;
    }
  };

  return {
    create(record, lock) {
      insertRecord(record, lock);
      return get(record.uiId) as CardRecord;
    },
    get,
    lockInfo(uiId) {
      const row = selectOne.get(uiId) as Row | undefined;
      return row ? rowToLock(row) : null;
    },
    listBySession(sessionKey) {
      return (selectSession.all(sessionKey) as Row[]).map(rowToRecord);
    },
    transition(uiId, from, to, patch = {}) {
      const fromStates = (Array.isArray(from) ? from : [from]) as CardState[];
      for (const state of [...fromStates, to]) {
        if (!STATES.has(state)) {
          throw new Error(`ui_instances: unknown state ${String(state)}`);
        }
      }
      const sets: string[] = ["state = ?", "updated_at = ?"];
      const values: unknown[] = [to, new Date(now()).toISOString()];
      const columnFor: Record<string, (value: unknown) => [string, unknown]> = {
        round: (v) => ["round", v],
        revision: (v) => ["revision", v],
        data: (v) => ["data_json", JSON.stringify(v)],
        spec: (v) => ["spec_json", JSON.stringify(v)],
        answeredEntryId: (v) => ["answered_entry_id", v],
        title: (v) => ["title", v],
        summary: (v) => ["summary", v ?? null],
        transcriptPath: (v) => ["transcript_path", v],
        pressKey: (v) => ["press_key", v],
        pendingSince: (v) => ["pending_since", v],
      };
      for (const [key, value] of Object.entries(patch)) {
        if (key === "expectRevision" || value === undefined) {
          continue;
        }
        const map = columnFor[key];
        if (!map) {
          throw new Error(`ui_instances: cannot patch ${key}`);
        }
        const [column, bound] = map(value);
        sets.push(`${column} = ?`);
        values.push(bound);
      }
      const placeholders = fromStates.map(() => "?").join(", ");
      values.push(uiId, ...fromStates);
      let where = `ui_id = ? AND state IN (${placeholders})`;
      if (patch.expectRevision !== undefined) {
        where += " AND revision = ?";
        values.push(patch.expectRevision);
      }
      const result = db
        .prepare(`UPDATE ${UI_INSTANCES_TABLE} SET ${sets.join(", ")} WHERE ${where}`)
        .run(...(values as never[]));
      if (Number(result.changes) !== 1) {
        return null;
      }
      const moved = get(uiId);
      if (moved && params.onChange) {
        try {
          params.onChange(moved);
        } catch {
          // The move is made; a listener's failure is its own.
        }
      }
      return moved;
    },
    pendingByTranscript(transcriptPath) {
      return (
        selectPendingByPath.all(transcriptPath) as Array<{ ui_id: string; press_key: string; pending_since: string }>
      ).map((row) => ({ uiId: row.ui_id, pressKey: row.press_key, pendingSince: row.pending_since }));
    },
    inFlightByTranscript(transcriptPath) {
      return (selectInFlightByPath.all(transcriptPath) as Array<{ ui_id: string; press_key: string }>).map((row) => ({
        uiId: row.ui_id,
        pressKey: row.press_key,
      }));
    },
    settleInFlight(uiId, pressKey) {
      return Number(settleInFlightRow.run(uiId, pressKey).changes) === 1;
    },
    pressWaitsInQueue(uiId) {
      return waitsInQueue(selectOne.get(uiId) as Row | undefined);
    },
    listPending() {
      return (
        selectPending.all() as Array<{ ui_id: string; press_key: string | null; pending_since: string | null }>
      ).map((row) => ({ uiId: row.ui_id, pressKey: row.press_key, pendingSince: row.pending_since }));
    },
    hasPressKey(pressKey) {
      return Boolean(selectPressKey.get(pressKey));
    },
    markStaleByTranscript(transcriptPath) {
      return Number(staleByPath.run(transcriptPath).changes);
    },
    markStaleBySession(sessionKey) {
      return Number(staleBySession.run(sessionKey).changes);
    },
    sessionIsStale(sessionKey) {
      return Boolean(anyStale.get(sessionKey));
    },
    replaceSession(sessionKey, records) {
      db.exec("BEGIN IMMEDIATE");
      try {
        // Keep the transcript path the rows already carried: a rebuilt row has
        // no press in flight, but the watcher still needs the path to mark it
        // stale on the next rewrite.
        const previousPath = (
          db
            .prepare(
              `SELECT transcript_path FROM ${UI_INSTANCES_TABLE} WHERE session_key = ? AND transcript_path IS NOT NULL LIMIT 1`,
            )
            .get(sessionKey) as { transcript_path: string } | undefined
        )?.transcript_path;
        // The presses in flight on this session's rows, read before they go.
        const at = now();
        const inFlight = new Map<string, Row>();
        for (const row of selectSession.all(sessionKey) as Row[]) {
          const since = row.pending_since ? Date.parse(row.pending_since) : Number.NaN;
          if (row.press_key && Number.isFinite(since) && (at - since < PENDING_PRESS_TTL_MS || waitsInQueue(row))) {
            inFlight.set(row.ui_id, row);
          }
        }
        deleteSession.run(sessionKey);
        for (const record of records) {
          const held = inFlight.get(record.uiId);
          if (held && rebuiltBeforePress(held, record)) {
            insertRecord(rowToRecord(held), { ...rowToLock(held), stale: false });
          } else {
            insertRecord(record, { transcriptPath: previousPath ?? null });
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    deleteBySession(sessionKey) {
      return Number(deleteSession.run(sessionKey).changes);
    },
  };
}
