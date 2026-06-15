/**
 * Periodic reaper for passthrough agent sessions.
 *
 * Passthrough sessions are stateless single-turn relays (provider tests,
 * auto-title calls, Fold passthrough, etc.). They have no long-term value, so we
 * HARD-delete any older than RETENTION_MS on a fixed interval -- all three
 * representations: the gateway store row, the JSONL transcript, AND the
 * session_index row -- so nothing lingers in the UI, search, or on disk.
 *
 * ─── SAFETY: THIS REAPER IS SCOPED TO THE `passthrough` AGENT ONLY ───────────
 * It can never touch a real conversation. Every delete is bound to
 * agent_id = 'passthrough':
 *   - Store rows: `SessionStore.delete(<passthrough storePath>, keys)` issues
 *     `DELETE FROM sessions WHERE agent_id = ? AND session_key = ?` with the
 *     agent derived from the passthrough storePath -- doubly scoped by agent AND
 *     explicit key. No bare `WHERE updated_at < ?`, no whole-store delete.
 *   - JSONL: only files inside `<state>/agents/passthrough/sessions` are read or
 *     unlinked. No cross-agent directory is ever enumerated.
 *   - session_index: every hard delete is scoped `... AND agentId = 'passthrough'`.
 * The keys passed to every delete originate solely from a scan of the passthrough
 * store, so even the inputs cannot reference another agent.
 *
 * Works through the gateway's SQLite store via the SDK `SessionStore` provider
 * (the migration moved sessions.json into the shared DB), not a raw file read.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";
import { getStateDir } from "./tools/debug-utils.js";
import { sessionIndexHardDelete, sessionIndexReconcileHard } from "./session-index.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const RETENTION_MS = 72 * 60 * 60 * 1000; // 72 hours
const REAP_INTERVAL_MS = 60 * 60 * 1000; // run every hour

interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

function sessionsDir(): string {
  return path.join(getStateDir(), "agents", PASSTHROUGH_AGENT_ID, "sessions");
}

/** Coerce an entry timestamp (epoch ms number or ISO string) to epoch ms; 0 if unknown. */
function toEpochMs(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string") {
    const t = Date.parse(raw);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

async function reap(log: Logger): Promise<void> {
  const dir = sessionsDir();
  // Logical store path for the passthrough agent. `SessionStore` derives
  // agent_id = 'passthrough' from this path and reads the shared SQLite DB; the
  // file itself no longer exists (the migration renamed sessions.json), so a
  // direct file read would (and used to) reap nothing.
  const storePath = path.join(dir, "sessions.json");
  const now = Date.now();
  const cutoff = now - RETENTION_MS;

  // ---- 1. Scan passthrough entries; classify expired vs live ----
  const expiredKeys: string[] = [];
  const liveKeys = new Set<string>();
  const liveSessionIds = new Set<string>();
  try {
    SessionStore.forEach(storePath, (row) => {
      const entry = row.entry as { updatedAt?: unknown; createdAt?: unknown; sessionId?: unknown };
      const updatedAt = toEpochMs(entry?.updatedAt ?? entry?.createdAt);
      const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId : undefined;
      if (updatedAt > 0 && updatedAt < cutoff) {
        expiredKeys.push(row.sessionKey);
      } else {
        // Not expired (or no usable timestamp -> keep, fail-safe). Its transcript
        // and index row must survive this sweep.
        liveKeys.add(row.sessionKey);
        if (sessionId) liveSessionIds.add(sessionId);
      }
    });
  } catch (err) {
    // No store yet, or the DB is briefly unavailable -- nothing to reap safely.
    log.warn(`[passthrough-reaper] scan failed: ${err}`);
    return;
  }

  // ---- 2. HARD-delete expired store rows (agent_id='passthrough' AND key) ----
  let removedRows = 0;
  if (expiredKeys.length > 0) {
    try {
      removedRows = await SessionStore.delete(storePath, expiredKeys);
    } catch (err) {
      log.warn(`[passthrough-reaper] store delete failed: ${err}`);
    }

    // ---- 3. HARD-delete the matching session_index rows (agentId scoped) ----
    for (const key of expiredKeys) {
      try {
        sessionIndexHardDelete(key, PASSTHROUGH_AGENT_ID);
      } catch {
        // index row may not exist -- ignore
      }
    }
  }

  // ---- 4. Delete JSONL transcripts in the passthrough sessions dir ----
  // A transcript is removed if no surviving live entry references its sessionId
  // (i.e. it was just expired, or is an orphan). Scoped to the passthrough dir
  // ONLY; `.jsonl.deleted.<ts>` archives are left alone (they don't end in .jsonl).
  let deletedTranscripts = 0;
  let files: string[] = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    files = [];
  }
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const sessionId = file.replace(/\.jsonl$/, "");
    if (liveSessionIds.has(sessionId)) continue;
    try {
      await fs.unlink(path.join(dir, file));
      deletedTranscripts++;
    } catch {
      // already gone or locked -- skip
    }
  }

  // ---- 5. Hard-reconcile lingering passthrough index rows ----
  // Purge any passthrough session_index rows (including old soft-deleted
  // tombstones from the previous reaper) with no live store entry, that are
  // older than the retention cutoff. The cutoff gate protects a just-created
  // session whose row this hourly sweep has not yet observed as live. Always
  // scoped to agentId = 'passthrough'.
  let reconciled = 0;
  try {
    reconciled = sessionIndexReconcileHard(PASSTHROUGH_AGENT_ID, liveKeys, cutoff);
  } catch (err) {
    log.warn(`[passthrough-reaper] reconcile failed: ${err}`);
  }

  if (removedRows > 0 || deletedTranscripts > 0 || reconciled > 0) {
    log.info(
      `[passthrough-reaper] hard-removed ${removedRows} expired entries, ` +
        `${deletedTranscripts} transcripts, ${reconciled} orphan index rows`,
    );
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let intervalHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic passthrough session reaper.
 * Safe to call multiple times -- only one interval runs.
 */
export function startPassthroughReaper(log: Logger): void {
  if (intervalHandle) return;
  if ((globalThis as any).__reaperStarted) return;
  (globalThis as any).__reaperStarted = true;

  log.info(
    `[passthrough-reaper] starting (retention ${RETENTION_MS / 3600000}h, ` +
      `interval ${REAP_INTERVAL_MS / 60000}m)`,
  );

  // Run once immediately.
  reap(log).catch((err) => log.warn(`[passthrough-reaper] initial reap failed: ${err}`));

  intervalHandle = setInterval(() => {
    reap(log).catch((err) => log.warn(`[passthrough-reaper] reap failed: ${err}`));
  }, REAP_INTERVAL_MS);

  if (intervalHandle && typeof intervalHandle === "object" && "unref" in intervalHandle) {
    intervalHandle.unref();
  }
}
