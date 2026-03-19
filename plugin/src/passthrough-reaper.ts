/**
 * Periodic reaper for passthrough agent sessions.
 *
 * Passthrough sessions are stateless single-turn relays (provider tests,
 * auto-title calls, etc.). They accumulate quickly and have no long-term
 * value, so we delete any older than RETENTION_MS on a fixed interval.
 *
 * Works directly on disk rather than via the subagent API so it can
 * bulk-delete without needing one RPC per session.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { getStateDir } from "./tools/debug-utils.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const RETENTION_MS = 12 * 60 * 60 * 1000; // 12 hours
const REAP_INTERVAL_MS = 60 * 60 * 1000; // run every hour

interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

function sessionsDir(): string {
  return path.join(getStateDir(), "agents", PASSTHROUGH_AGENT_ID, "sessions");
}

async function reap(log: Logger): Promise<void> {
  const dir = sessionsDir();
  const storePath = path.join(dir, "sessions.json");

  // ---- 1. Reap sessions.json entries ----
  let store: Record<string, any> = {};
  try {
    store = JSON.parse(await fs.readFile(storePath, "utf-8"));
  } catch {
    // No store yet -- nothing to reap.
    return;
  }

  const now = Date.now();
  const expiredKeys: string[] = [];

  for (const [key, entry] of Object.entries(store)) {
    const updatedAt =
      typeof entry?.updatedAt === "string"
        ? new Date(entry.updatedAt).getTime()
        : typeof entry?.createdAt === "string"
          ? new Date(entry.createdAt).getTime()
          : 0;
    if (updatedAt > 0 && now - updatedAt > RETENTION_MS) {
      expiredKeys.push(key);
    }
  }

  // Collect sessionIds before deleting entries so we can remove transcripts.
  const expiredSessionIds = new Set<string>();
  for (const key of expiredKeys) {
    const entry = store[key];
    if (typeof entry?.sessionId === "string") {
      expiredSessionIds.add(entry.sessionId);
    }
    delete store[key];
  }

  if (expiredKeys.length > 0) {
    await fs.writeFile(storePath, JSON.stringify(store, null, 2) + "\n", "utf-8");
  }

  // ---- 2. Delete orphan JSONL transcripts ----
  // A transcript is orphaned if its sessionId is not referenced by any
  // remaining entry in sessions.json.
  const liveSessionIds = new Set<string>();
  for (const entry of Object.values(store)) {
    if (typeof entry?.sessionId === "string") {
      liveSessionIds.add(entry.sessionId);
    }
  }

  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return;
  }

  let deletedTranscripts = 0;
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const sessionId = file.replace(/\.jsonl$/, "");
    if (liveSessionIds.has(sessionId)) continue;

    // Either explicitly expired or orphaned -- delete.
    try {
      await fs.unlink(path.join(dir, file));
      deletedTranscripts++;
    } catch {
      // Already gone or locked -- skip.
    }
  }

  if (expiredKeys.length > 0 || deletedTranscripts > 0) {
    log.info(
      `[passthrough-reaper] removed ${expiredKeys.length} expired entries, ` +
        `${deletedTranscripts} orphan transcripts`,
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
