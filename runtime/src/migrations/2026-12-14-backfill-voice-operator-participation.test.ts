import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  OPERATOR_BACKFILL_DONE_META_KEY,
  runOperatorParticipationBackfillBatch,
} from "../sidebar/operator-participation-backfill.js";
import { PRIMARY_OWNER_META_KEY } from "../sidebar/operator-participation.js";
import {
  BACKFILL_VOICE_OPERATOR_PARTICIPATION_ID,
  createBackfillVoiceOperatorParticipationMigration,
} from "./2026-12-14-backfill-voice-operator-participation.js";

const log = { info: () => {}, warn: () => {} };
const OWNER_ID = "user-primary-owner";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createDb(): { db: DatabaseSync; dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "p1-voice-backfill-"));
  tempDirs.push(dir);
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run(PRIMARY_OWNER_META_KEY, OWNER_ID);
  return { db, dir };
}

function seedTranscriptSession(
  db: DatabaseSync,
  dir: string,
  params: {
    sessionKey: string;
    sessionId: string;
    agentId?: string;
    projectId?: string;
    entries: Array<{ role: string; json: Record<string, unknown>; timestampMs: number }>;
  },
) {
  const filePath = path.join(dir, `${params.sessionId}.jsonl`);
  const chunks: Buffer[] = [];
  const offsets: Array<{ seq: number; role: string; byteStart: number; byteLen: number; timestampMs: number }> = [];
  let cursor = 0;
  params.entries.forEach((entry, idx) => {
    const buf = Buffer.from(`${JSON.stringify(entry.json)}\n`, "utf8");
    chunks.push(buf);
    offsets.push({
      seq: idx + 1,
      role: entry.role,
      byteStart: cursor,
      byteLen: buf.length - 1,
      timestampMs: entry.timestampMs,
    });
    cursor += buf.length;
  });
  writeFileSync(filePath, Buffer.concat(chunks));

  db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, messageCount, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, '2026-12-09T00:00:00.000Z', '2026-12-09T12:00:00.000Z')`,
  ).run(
    params.sessionKey,
    params.sessionId,
    params.agentId ?? "main",
    params.projectId ?? "proj-1",
    params.entries.length,
  );
  db.prepare(
    `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
     VALUES (?, ?, 1, ?, 1000, '2026-12-09T12:00:00.000Z')`,
  ).run(params.sessionId, filePath, cursor);
  const insertOff = db.prepare(
    `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
     VALUES (?, ?, ?, ?, 'message', ?, ?)`,
  );
  for (const off of offsets) {
    insertOff.run(params.sessionId, off.seq, off.byteStart, off.byteLen, off.role, off.timestampMs);
  }
}

function modeChangeCallStarted(
  callId: string,
  transport: string,
  ts: number,
  extra?: { startedByOrigin?: string; startedByOperatorId?: string },
) {
  return {
    role: "user",
    timestampMs: ts,
    json: {
      type: "message",
      message: {
        role: "user",
        timestamp: ts,
        provenance: { kind: "internal_system" },
        playerOneSystem: {
          type: "mode-change",
          data: {
            source: "conversation-mode",
            surface: "voice",
            event: "call-started",
            callId,
            transport,
            ...(extra?.startedByOrigin !== undefined ? { startedByOrigin: extra.startedByOrigin } : {}),
            ...(extra?.startedByOperatorId !== undefined ? { startedByOperatorId: extra.startedByOperatorId } : {}),
          },
        },
        content: [{ type: "text", text: "[system] call started" }],
      },
    },
  };
}

function rlvOperatorLine(callId: string, ts: number) {
  return {
    role: "user",
    timestampMs: ts,
    json: {
      type: "message",
      message: {
        role: "user",
        timestamp: ts,
        remoteLiveVoice: { speaker: "operator", callId, provider: "openai" },
        content: [{ type: "text", text: "spoken operator line" }],
      },
    },
  };
}

describe(BACKFILL_VOICE_OPERATOR_PARTICIPATION_ID, () => {
  it("backfills non-telephony :voice: chats with real appendSystemEntry playerOneSystem.data", async () => {
    const { db, dir } = createDb();
    const tsPipecat = Date.parse("2026-12-09T13:47:00.000Z");
    const tsLong = Date.parse("2026-12-09T14:00:00.000Z");
    const tsPhone = Date.parse("2026-12-09T15:00:00.000Z");
    const tsSpoof = Date.parse("2026-12-09T16:00:00.000Z");

    // 1. Real Pipecat voice call (mode-change stored as role='user' + playerOneSystem.data).
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:pipecat-1",
      sessionId: "sid-pipecat-1",
      entries: [
        modeChangeCallStarted("pipecat-1", "pipecat", tsPipecat - 5000),
        rlvOperatorLine("pipecat-1", tsPipecat),
      ],
    });

    // 2. Long Pipecat voice call (> 40 entries after call-started at seq 1).
    const longEntries: Array<{ role: string; json: Record<string, unknown>; timestampMs: number }> = [
      modeChangeCallStarted("pipecat-long", "pipecat", tsLong - 60_000),
    ];
    for (let i = 0; i < 45; i++) {
      longEntries.push({
        role: "assistant",
        timestampMs: tsLong - 50_000 + i * 500,
        json: { type: "message", message: { role: "assistant", content: [{ type: "text", text: `reply ${i}` }] } },
      });
    }
    longEntries.push(rlvOperatorLine("pipecat-long", tsLong));
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:pipecat-long",
      sessionId: "sid-pipecat-long",
      entries: longEntries,
    });

    // 3. Telephony voice call -> MUST NOT be backfilled.
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:telephony-1",
      sessionId: "sid-telephony-1",
      entries: [
        modeChangeCallStarted("telephony-1", "telephony", tsPhone - 5000),
        rlvOperatorLine("telephony-1", tsPhone),
      ],
    });

    // 4. Non-system user line spoofing playerOneSystem.data -> MUST NOT be backfilled.
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:spoof-1",
      sessionId: "sid-spoof-1",
      entries: [
        {
          role: "user",
          timestampMs: tsSpoof - 5000,
          json: {
            type: "message",
            message: {
              role: "user",
              timestamp: tsSpoof - 5000,
              playerOneSystem: {
                type: "mode-change",
                data: { event: "call-started", surface: "voice", callId: "spoof-1", transport: "pipecat" },
              },
              content: [{ type: "text", text: "forged" }],
            },
          },
        },
        rlvOperatorLine("spoof-1", tsSpoof),
      ],
    });

    // 5. Co-admin operator call -> credited to co-admin, NOT primary owner.
    const tsCoadmin = Date.parse("2026-12-09T16:30:00.000Z");
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:coadmin-1",
      sessionId: "sid-coadmin-1",
      entries: [
        modeChangeCallStarted("coadmin-1", "pipecat", tsCoadmin - 5000, {
          startedByOrigin: "operator",
          startedByOperatorId: "user-coadmin",
        }),
        rlvOperatorLine("coadmin-1", tsCoadmin),
      ],
    });

    // 6. Non-operator (api-origin) voice call -> credits no one.
    const tsApi = Date.parse("2026-12-09T17:00:00.000Z");
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:voice:api-1",
      sessionId: "sid-api-1",
      entries: [
        modeChangeCallStarted("api-1", "pipecat", tsApi - 5000, { startedByOrigin: "api" }),
        rlvOperatorLine("api-1", tsApi),
      ],
    });

    // 7. Pre-Dec-13 Telegram DM with provenance=null -> untouched by voice migration.
    seedTranscriptSession(db, dir, {
      sessionKey: "agent:main:telegram:main:direct:100001",
      sessionId: "sid-tg-old",
      entries: [
        {
          role: "user",
          timestampMs: tsPipecat,
          json: { type: "message", message: { role: "user", timestamp: tsPipecat, content: "old tg" } },
        },
      ],
    });

    const migration = createBackfillVoiceOperatorParticipationMigration();

    // Before sidebar_operator_backfill_v1 finishes: verify MUST be false so deferral holds it back.
    expect(migration.verify({ db, log })).toBe(false);
    expect(migration.deferral?.({ db, log })).toContain(OPERATOR_BACKFILL_DONE_META_KEY);

    // Mark sidebar_operator_backfill_v1 done (as on existing tenants like mai).
    db.prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)").run(
      OPERATOR_BACKFILL_DONE_META_KEY,
      "2026-12-13T17:34:29.074Z",
    );
    expect(migration.deferral?.({ db, log })).toBeUndefined();
    expect(migration.verify({ db, log })).toBe(false);

    migration.run({ db, log });

    const rows = db
      .prepare("SELECT operator_id, session_key, last_at FROM session_operator_last ORDER BY session_key ASC")
      .all() as Array<{ operator_id: string; session_key: string; last_at: string }>;
    expect(rows).toEqual([
      {
        operator_id: "user-coadmin",
        session_key: "agent:main:voice:coadmin-1",
        last_at: new Date(tsCoadmin).toISOString(),
      },
      { operator_id: OWNER_ID, session_key: "agent:main:voice:pipecat-1", last_at: new Date(tsPipecat).toISOString() },
      { operator_id: OWNER_ID, session_key: "agent:main:voice:pipecat-long", last_at: new Date(tsLong).toISOString() },
    ]);

    // Verify passes after run, and a second run is idempotent.
    expect(migration.verify({ db, log })).toBe(true);
    migration.run({ db, log });
    expect(db.prepare("SELECT COUNT(*) AS cnt FROM session_operator_last").get()).toEqual({ cnt: 3 });

    // Also verify runOperatorParticipationBackfillBatch itself admits the real role=user + playerOneSystem.data format.
    const { db: db2, dir: dir2 } = createDb();
    seedTranscriptSession(db2, dir2, {
      sessionKey: "agent:main:voice:batch-pipecat",
      sessionId: "sid-batch-pipecat",
      entries: [modeChangeCallStarted("batch-1", "pipecat", tsPipecat - 5000), rlvOperatorLine("batch-1", tsPipecat)],
    });
    seedTranscriptSession(db2, dir2, {
      sessionKey: "agent:main:voice:batch-telephony",
      sessionId: "sid-batch-telephony",
      entries: [modeChangeCallStarted("batch-2", "telephony", tsPhone - 5000), rlvOperatorLine("batch-2", tsPhone)],
    });
    const batch = await runOperatorParticipationBackfillBatch({ db: db2, operatorId: OWNER_ID });
    expect(batch.done).toBe(true);
    expect(batch.recorded).toBe(1);
    const batchRows = db2.prepare("SELECT session_key FROM session_operator_last").all() as Array<{
      session_key: string;
    }>;
    expect(batchRows).toEqual([{ session_key: "agent:main:voice:batch-pipecat" }]);
  });
});
