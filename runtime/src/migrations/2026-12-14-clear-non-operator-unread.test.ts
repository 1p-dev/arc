import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "../sidebar/operator-participation-backfill.js";
import {
  CLEAR_NON_OPERATOR_UNREAD_ID,
  createClearNonOperatorUnreadMigration,
  migration,
} from "./2026-12-14-clear-non-operator-unread.js";
import { PLAYER_ONE_MIGRATIONS, playerOneMigrationMarkerKey, runPlayerOneMigrations } from "./index.js";

const log = { info: () => {}, warn: () => {} };

type SeedRow = {
  sessionKey: string;
  unreadAgentCount: number;
  isArchived?: number;
  depth?: number;
  leadKey?: string | null;
  chatKind?: string;
  inOperatorLast?: boolean;
};

function createSeededDb(rows: readonly SeedRow[], withBackfillDone: boolean): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  const insertSession = db.prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, unread, unreadAgentCount, isArchived, depth, leadKey, chatKind, createdAt, updatedAt)
     VALUES (?, ?, 'main', ?, ?, ?, ?, ?, ?, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
  );
  const insertParticipation = db.prepare(
    `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
     VALUES ('owner-1', ?, '2026-12-14T00:00:00.000Z', 'default', 'main')`,
  );
  for (const [idx, row] of rows.entries()) {
    insertSession.run(
      row.sessionKey,
      `sid-${idx}`,
      row.unreadAgentCount > 0 ? 1 : 0,
      row.unreadAgentCount,
      row.isArchived ?? 0,
      row.depth ?? 0,
      row.leadKey ?? null,
      row.chatKind ?? "chat",
    );
    if (row.inOperatorLast) {
      insertParticipation.run(row.sessionKey);
    }
  }
  if (withBackfillDone) {
    db.prepare("INSERT OR REPLACE INTO player_one_meta (key, value) VALUES (?, ?)").run(
      OPERATOR_BACKFILL_DONE_META_KEY,
      "2026-12-13T17:34:29.074Z",
    );
  }
  return db;
}

function unreadCounts(db: DatabaseSync): Record<string, number> {
  return Object.fromEntries(
    (
      db.prepare("SELECT sessionKey, unreadAgentCount FROM session_index ORDER BY sessionKey").all() as Array<{
        sessionKey: string;
        unreadAgentCount: number;
      }>
    ).map((row) => [row.sessionKey, row.unreadAgentCount]),
  );
}

describe(CLEAR_NON_OPERATOR_UNREAD_ID, () => {
  it("is registered with the required id and kind", () => {
    expect(migration.id).toBe(CLEAR_NON_OPERATOR_UNREAD_ID);
    expect(migration.kind).toBe("boot-once");
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(CLEAR_NON_OPERATOR_UNREAD_ID);
  });

  it("defers without writing a marker or clearing rows until sidebar_operator_backfill_v1 is stamped", () => {
    const db = createSeededDb(
      [
        { sessionKey: "agent:main:aa:not-backfilled-yet", unreadAgentCount: 3, inOperatorLast: false },
        { sessionKey: "agent:arc-coder:acp:worker-1", unreadAgentCount: 9, inOperatorLast: false },
      ],
      false,
    );
    const results = runPlayerOneMigrations({ db, migrations: [createClearNonOperatorUnreadMigration()], log });
    expect(results).toHaveLength(1);
    expect(results[0]?.outcome).toBe("deferred");
    expect(unreadCounts(db)).toEqual({
      "agent:arc-coder:acp:worker-1": 9,
      "agent:main:aa:not-backfilled-yet": 3,
    });
    const marker = db
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(CLEAR_NON_OPERATOR_UNREAD_ID));
    expect(marker).toBeUndefined();
    db.close();
  });

  it("clears non-operator and worker unread rows while preserving operator chats, and is idempotent", () => {
    const db = createSeededDb(
      [
        { sessionKey: "agent:main:aa:op-active", unreadAgentCount: 3, inOperatorLast: true },
        { sessionKey: "agent:main:aa:op-archived", unreadAgentCount: 2, isArchived: 1, inOperatorLast: true },
        { sessionKey: "agent:main:aa:non-op-chat", unreadAgentCount: 5, inOperatorLast: false },
        { sessionKey: "agent:main:aa:non-op-archived", unreadAgentCount: 4, isArchived: 1, inOperatorLast: false },
        { sessionKey: "agent:arc-coder:acp:worker-1", unreadAgentCount: 7, chatKind: "chat", inOperatorLast: true },
        {
          sessionKey: "agent:main:subagent:helper-1",
          unreadAgentCount: 8,
          depth: 1,
          leadKey: "agent:main:aa:op-active",
          chatKind: "helper",
        },
        { sessionKey: "agent:main:subagent:detached", unreadAgentCount: 6, depth: 0, chatKind: "chat" },
        { sessionKey: "agent:main:cron:nightly:run:1", unreadAgentCount: 1, chatKind: "scheduled" },
        { sessionKey: "agent:passthrough:ext:client-1", unreadAgentCount: 2, chatKind: "api" },
        { sessionKey: "agent:main:a2a:peer-1", unreadAgentCount: 3, chatKind: "chat" },
      ],
      true,
    );
    const step = createClearNonOperatorUnreadMigration();
    expect(step.verify({ db, log })).toBe(false);

    const first = runPlayerOneMigrations({ db, migrations: [step], log });
    expect(first[0]).toMatchObject({ outcome: "ran", verified: true });

    expect(unreadCounts(db)).toEqual({
      "agent:arc-coder:acp:worker-1": 0,
      "agent:main:a2a:peer-1": 0,
      "agent:main:aa:non-op-archived": 0,
      "agent:main:aa:non-op-chat": 0,
      "agent:main:aa:op-active": 3,
      "agent:main:aa:op-archived": 2,
      "agent:main:cron:nightly:run:1": 0,
      "agent:main:subagent:detached": 0,
      "agent:main:subagent:helper-1": 0,
      "agent:passthrough:ext:client-1": 0,
    });
    expect(step.verify({ db, log })).toBe(true);

    // Direct re-run is idempotent, and a second boot is already-marked.
    const snapshot = unreadCounts(db);
    step.run({ db, log });
    expect(unreadCounts(db)).toEqual(snapshot);
    const second = runPlayerOneMigrations({ db, migrations: [step], log });
    expect(second[0]?.outcome).toBe("already-marked");
    db.close();
  });

  it("adopts immediately on a fresh DB with no unread rows even without the backfill marker, and handles a bare DB", () => {
    const fresh = createSeededDb([], false);
    const results = runPlayerOneMigrations({ db: fresh, migrations: [createClearNonOperatorUnreadMigration()], log });
    expect(results[0]).toMatchObject({ outcome: "adopted", verified: true });
    fresh.close();

    const bare = new DatabaseSync(":memory:");
    const step = createClearNonOperatorUnreadMigration();
    expect(step.verify({ db: bare, log })).toBe(true);
    expect(() => step.run({ db: bare, log })).not.toThrow();
    bare.close();
  });
});
