import type { SessionTitleSource } from "../config/sessions/types.js";
import { getChatCatalogDb } from "./store.js";

export type CachedSessionTitle = {
  title: string | null;
  titleSource: SessionTitleSource | null;
};

export type CachedSessionTitleRow = CachedSessionTitle & {
  sessionKey: string;
};

export type SessionTitleCacheWrite = CachedSessionTitle & {
  sessionKey: string;
  sessionId: string;
  agentId: string;
};

export type SessionTitleReconcileState = {
  state: string | null;
  cursor: number;
  attempts: number;
  lastError: string | null;
};

type SessionIndexUpdatedPublisher = (sessionKey: string, payload?: Record<string, unknown>) => void;

const SESSION_INDEX_UPDATED_PUBLISHER = Symbol.for("easy.session-index.updated.publisher");

let titleCacheWriteOverrideForTest: ((input: SessionTitleCacheWrite) => void) | null = null;

function validTitleSource(value: unknown): SessionTitleSource | null {
  return value === "user" || value === "auto" || value === "derived" || value === "system"
    ? value
    : null;
}

/** Test-only failure injection for authority rollback coverage. */
export function setSessionTitleCacheWriteOverrideForTest(
  override: ((input: SessionTitleCacheWrite) => void) | null,
): void {
  titleCacheWriteOverrideForTest = override;
}

/**
 * Mirror one authoritative title into the disposable catalogue cache. Existing
 * catalogue activity time is deliberately preserved; a newly-created cache row
 * receives its own creation time.
 */
export function writeSessionTitleCache(input: SessionTitleCacheWrite): void {
  if (titleCacheWriteOverrideForTest) {
    titleCacheWriteOverrideForTest(input);
    return;
  }
  const now = new Date().toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, titleSource, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sessionKey) DO UPDATE SET
         title = excluded.title,
         titleSource = excluded.titleSource,
         pinLabel = CASE
           WHEN session_index.isPinned = 1 THEN excluded.title
           ELSE session_index.pinLabel END`,
    )
    .run(
      input.sessionKey,
      input.sessionId,
      input.agentId,
      input.title,
      input.titleSource,
      now,
      now,
    );
}

/** Read a pristine mirror-only seed before its sessions.db row exists. */
export function readSessionTitleCache(sessionKey: string): CachedSessionTitle | null {
  const row = getChatCatalogDb()
    .prepare(`SELECT title, titleSource FROM session_index WHERE sessionKey = ?`)
    .get(sessionKey) as { title: string | null; titleSource: unknown } | undefined;
  if (!row || !row.title?.trim()) {
    return null;
  }
  return { title: row.title, titleSource: validTitleSource(row.titleSource) };
}

/** One SQL-only page for the marker-gated legacy copy. */
export function listLegacySessionTitleCache(agentId: string): CachedSessionTitleRow[] {
  const rows = getChatCatalogDb()
    .prepare(
      `SELECT sessionKey, title, titleSource
         FROM session_index
        WHERE agentId = ? AND title IS NOT NULL AND TRIM(title) <> ''`,
    )
    .all(agentId) as Array<{
    sessionKey: string;
    title: string | null;
    titleSource: unknown;
  }>;
  return rows.map((row) => ({
    sessionKey: row.sessionKey,
    title: row.title,
    titleSource: validTitleSource(row.titleSource),
  }));
}

/**
 * Reconcile one existing cache row from authority without creating an orphan or
 * changing catalogue recency.
 */
export function reconcileExistingSessionTitleCache(
  sessionKey: string,
  title: CachedSessionTitle,
): boolean {
  const result = getChatCatalogDb()
    .prepare(
      `UPDATE session_index
          SET title = ?,
              titleSource = ?,
              pinLabel = CASE WHEN isPinned = 1 THEN ? ELSE pinLabel END
        WHERE sessionKey = ?`,
    )
    .run(title.title, title.titleSource, title.title, sessionKey);
  return Number(result.changes ?? 0) > 0;
}

function titleReconcileStateKey(agentId: string): string {
  return `__title_mirror__:${agentId}`;
}

export function readSessionTitleReconcileState(agentId: string): SessionTitleReconcileState {
  const row = getChatCatalogDb()
    .prepare(
      `SELECT state, cursorSeq, attempts, lastError
         FROM session_locator_state WHERE sessionKey = ?`,
    )
    .get(titleReconcileStateKey(agentId)) as
    | {
        state: string | null;
        cursorSeq: number | null;
        attempts: number | null;
        lastError: string | null;
      }
    | undefined;
  return {
    state: row?.state ?? null,
    cursor: Math.max(0, Number(row?.cursorSeq ?? 0)),
    attempts: Math.max(0, Number(row?.attempts ?? 0)),
    lastError: row?.lastError ?? null,
  };
}

export function writeSessionTitleReconcileState(params: {
  agentId: string;
  state: "running" | "ready" | "failed";
  cursor: number;
  attempts: number;
  lastError?: string | null;
}): void {
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_locator_state
         (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sessionKey) DO UPDATE SET
         state = excluded.state,
         cursorSeq = excluded.cursorSeq,
         updatedAt = excluded.updatedAt,
         attempts = excluded.attempts,
         lastError = excluded.lastError`,
    )
    .run(
      titleReconcileStateKey(params.agentId),
      params.state,
      Math.max(0, Math.floor(params.cursor)),
      new Date().toISOString(),
      Math.max(0, Math.floor(params.attempts)),
      params.lastError ?? null,
    );
}

/** Publish through the plugin-owned domain-event bridge when the plugin is loaded. */
export function publishSessionIndexUpdated(
  sessionKey: string,
  payload?: Record<string, unknown>,
): void {
  try {
    const publisher = (globalThis as Record<PropertyKey, unknown>)[SESSION_INDEX_UPDATED_PUBLISHER];
    if (typeof publisher === "function") {
      (publisher as SessionIndexUpdatedPublisher)(sessionKey, payload);
    }
  } catch {
    // A UI refresh hint must never turn a committed title write into a failure.
  }
}
