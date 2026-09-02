import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../easy-db/database.js";

export type AudioTranscriptCheckpointKey = {
  deliveryId: string;
  attachmentIndex: number;
  sourceFingerprint: string;
  segmentIndex: number;
};

export type CompletedAudioSegment = {
  transcript: string;
  startMs: number;
  endMs: number;
};

export interface AudioTranscriptCheckpointStore {
  beginAttachment(params: {
    deliveryId: string;
    attachmentIndex: number;
    sourceFingerprint: string;
  }): void;
  getCompletedSegment(key: AudioTranscriptCheckpointKey): CompletedAudioSegment | undefined;
  saveCompletedSegment(
    key: AudioTranscriptCheckpointKey & {
      startMs: number;
      endMs: number;
      transcript: string;
    },
  ): void;
  deleteDelivery(deliveryId: string): void;
}

type CheckpointRow = {
  transcript: string;
  start_ms: number;
  end_ms: number;
};

export class SqliteAudioTranscriptCheckpointStore implements AudioTranscriptCheckpointStore {
  constructor(private readonly db: DatabaseSync = getEasyDb()) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS media_audio_transcript_checkpoints (
        delivery_id       TEXT NOT NULL,
        attachment_index  INTEGER NOT NULL,
        source_fingerprint TEXT NOT NULL,
        segment_index     INTEGER NOT NULL,
        start_ms          INTEGER NOT NULL,
        end_ms            INTEGER NOT NULL,
        transcript        TEXT NOT NULL,
        updated_at        INTEGER NOT NULL,
        PRIMARY KEY (delivery_id, attachment_index, source_fingerprint, segment_index)
      );
      CREATE INDEX IF NOT EXISTS idx_media_audio_transcript_checkpoints_delivery
        ON media_audio_transcript_checkpoints(delivery_id);
    `);
  }

  beginAttachment(params: {
    deliveryId: string;
    attachmentIndex: number;
    sourceFingerprint: string;
  }): void {
    this.db
      .prepare(
        `DELETE FROM media_audio_transcript_checkpoints
          WHERE delivery_id = ?
            AND attachment_index = ?
            AND source_fingerprint <> ?`,
      )
      .run(params.deliveryId, params.attachmentIndex, params.sourceFingerprint);
  }

  getCompletedSegment(key: AudioTranscriptCheckpointKey): CompletedAudioSegment | undefined {
    const row = this.db
      .prepare(
        `SELECT transcript, start_ms, end_ms
           FROM media_audio_transcript_checkpoints
          WHERE delivery_id = ?
            AND attachment_index = ?
            AND source_fingerprint = ?
            AND segment_index = ?`,
      )
      .get(key.deliveryId, key.attachmentIndex, key.sourceFingerprint, key.segmentIndex) as
      | CheckpointRow
      | undefined;
    if (!row) {
      return undefined;
    }
    return {
      transcript: row.transcript,
      startMs: row.start_ms,
      endMs: row.end_ms,
    };
  }

  saveCompletedSegment(
    key: AudioTranscriptCheckpointKey & {
      startMs: number;
      endMs: number;
      transcript: string;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO media_audio_transcript_checkpoints (
           delivery_id, attachment_index, source_fingerprint, segment_index,
           start_ms, end_ms, transcript, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id, attachment_index, source_fingerprint, segment_index) DO UPDATE SET
           start_ms = excluded.start_ms,
           end_ms = excluded.end_ms,
           transcript = excluded.transcript,
           updated_at = excluded.updated_at`,
      )
      .run(
        key.deliveryId,
        key.attachmentIndex,
        key.sourceFingerprint,
        key.segmentIndex,
        key.startMs,
        key.endMs,
        key.transcript,
        Date.now(),
      );
  }

  deleteDelivery(deliveryId: string): void {
    this.db
      .prepare("DELETE FROM media_audio_transcript_checkpoints WHERE delivery_id = ?")
      .run(deliveryId);
  }
}

let defaultStore: SqliteAudioTranscriptCheckpointStore | undefined;

export function getAudioTranscriptCheckpointStore(): AudioTranscriptCheckpointStore {
  defaultStore ??= new SqliteAudioTranscriptCheckpointStore();
  return defaultStore;
}
