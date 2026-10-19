/**
 * The chat catalogue (`session_index` in 1p.db) rebuilt from the session store,
 * on the gateway, a page at a time.
 *
 * Before this the Admin "Reindex sessions" button fetched every session into
 * the browser with an unbounded `sessions.list {}` and sent the whole array
 * back in one `session_index.reindex` request, which upserted it in one
 * synchronous pass. Now the gateway walks `sessions.list` pages itself
 * (`SESSIONS_LIST_MAX_LIMIT` rows, resumed by cursor), upserts each page, and
 * yields between pages. The walk reads no transcript: the catalogue takes only
 * stored fields, so the usage fallback is off and no title or preview is read.
 *
 * One rebuild runs at a time. A second request while one runs joins it, and the
 * handler answers with progress rather than holding the request past the
 * client's timeout (`session_index.reindex` in `server-methods/session-index.ts`).
 */
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import { sessionIndexBulkUpsert, type SessionIndexBulkEntry } from "../chat-catalog/session-index.js";
import type { PlayerOneConfig } from "../config/config.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import {
  backfillChatKinds,
  resetLineageBackfill,
  resolveLineageBackfillStorePaths,
  runLineageBackfill,
} from "../sessions/session-lineage-backfill.js";
import { listSessionsPageCooperatively } from "./session-utils.js";
import type { GatewaySessionRow } from "./session-utils.types.js";
import { SESSIONS_LIST_MAX_LIMIT } from "./sessions-list-paging.js";

const log = createSubsystemLogger("gateway/session-index-rebuild");

export type SessionIndexRebuildProgress = {
  /** Pages of the session store read so far. */
  pages: number;
  /** Sessions read from the store. */
  scanned: number;
  /** Catalogue rows written: `created + updated`. */
  processed: number;
  created: number;
  updated: number;
  /** Sessions with no key or sessionId, which the catalogue cannot hold. */
  skipped: number;
};

/**
 * The catalogue row a listed session seeds. Stored fields only: display and
 * derived titles are not saved titles, and the catalogue fills previews and
 * counts from its own hooks.
 */
export function sessionIndexEntryFromRow(row: GatewaySessionRow): SessionIndexBulkEntry | null {
  const sessionKey = normalizeSessionKey(row.key);
  const sessionId = row.sessionId?.trim() ?? "";
  if (!sessionKey || !sessionId) {
    return null;
  }
  return {
    sessionKey,
    sessionId,
    title: row.title || undefined,
    titleSource: row.titleSource ?? undefined,
    kind: row.kind,
    model: row.model || undefined,
    updatedAt: typeof row.updatedAt === "number" ? new Date(row.updatedAt).toISOString() : undefined,
  };
}

/** Walk the session store a page at a time and upsert each page. */
export async function rebuildSessionIndexFromStore(params: {
  cfg: PlayerOneConfig;
  onProgress?: (progress: SessionIndexRebuildProgress) => void;
}): Promise<SessionIndexRebuildProgress> {
  const progress: SessionIndexRebuildProgress = {
    pages: 0,
    scanned: 0,
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0,
  };
  let cursor: string | undefined;
  do {
    const page = await listSessionsPageCooperatively({
      cfg: params.cfg,
      opts: { limit: SESSIONS_LIST_MAX_LIMIT, cursor },
      includeTranscriptUsageFallback: false,
    });
    const entries: SessionIndexBulkEntry[] = [];
    for (const row of page.sessions) {
      const entry = sessionIndexEntryFromRow(row);
      if (entry) {
        entries.push(entry);
      } else {
        progress.skipped += 1;
      }
    }
    const written = sessionIndexBulkUpsert(entries);
    progress.pages += 1;
    progress.scanned += page.count;
    progress.processed += written.processed;
    progress.created += written.created;
    progress.updated += written.updated;
    params.onProgress?.({ ...progress });
    cursor = page.nextCursor;
    await setImmediatePromise();
  } while (cursor);

  // A rebuild carries no lineage, and a recreated row defaults to depth 0,
  // which reads as a lead chat: every helper the tenant has would reappear in
  // the sidebar's default view. Re-arm the bounded sweep to refill from the
  // spawnedBy chain, which is the authority, and reclassify now so the sidebar
  // is right when the rebuild finishes. Chunked inside, so it yields too.
  resetLineageBackfill();
  await backfillChatKinds();
  void runLineageBackfill({ storePaths: resolveLineageBackfillStorePaths(params.cfg) }).catch((err: unknown) => {
    log.warn(`evt=session-index-rebuild-lineage-failed error=${JSON.stringify(String(err))}`);
  });
  return progress;
}

export type SessionIndexRebuildJob = {
  done: Promise<SessionIndexRebuildProgress>;
  progress: () => SessionIndexRebuildProgress;
};

let running: SessionIndexRebuildJob | null = null;

/**
 * Start a rebuild, or join the one already running. The job announces its own
 * end (the `session_index` domain event the sidebar refreshes on), so a request
 * that stopped waiting still sees the result land.
 */
export function startSessionIndexRebuild(cfg: PlayerOneConfig): {
  job: SessionIndexRebuildJob;
  alreadyRunning: boolean;
} {
  if (running) {
    return { job: running, alreadyRunning: true };
  }
  let latest: SessionIndexRebuildProgress = { pages: 0, scanned: 0, processed: 0, created: 0, updated: 0, skipped: 0 };
  const startedAt = Date.now();
  const done = rebuildSessionIndexFromStore({
    cfg,
    onProgress: (progress) => {
      latest = progress;
    },
  }).then(
    (result) => {
      log.info(
        `evt=session-index-rebuild-done pages=${result.pages} scanned=${result.scanned} created=${result.created} updated=${result.updated} skipped=${result.skipped} ms=${Date.now() - startedAt}`,
      );
      emitSessionIndexUpdated("*", { action: "reindex", ...result });
      return result;
    },
    (err: unknown) => {
      log.warn(
        `evt=session-index-rebuild-failed pages=${latest.pages} scanned=${latest.scanned} error=${JSON.stringify(err instanceof Error ? err.message : String(err))}`,
      );
      throw err;
    },
  );
  const job: SessionIndexRebuildJob = { done, progress: () => ({ ...latest }) };
  running = job;
  void done
    .catch(() => {
      // Logged above; the requester that is still waiting sees the rejection.
    })
    .finally(() => {
      if (running === job) {
        running = null;
      }
    });
  return { job, alreadyRunning: false };
}
