export const REPORT_PRUNE_SEED_SQL = `INSERT INTO session_locator_state
  (sessionKey, reportState, reportCursorBytes, reportFileDev, reportFileIno,
   reportSkipLine, reportUpdatedAt, reportAttempts, reportLastError,
   reportPruneSessionId, reportPruneThroughRowId)
SELECT ?, 'pruning', 0, NULL, NULL, 0, ?, 0, NULL, ?, COALESCE(MAX(rowid), 0)
  FROM compaction_reports
 WHERE sessionKey = ?
ON CONFLICT(sessionKey) DO UPDATE SET
  reportState = 'pruning',
  reportCursorBytes = 0,
  reportFileDev = NULL,
  reportFileIno = NULL,
  reportSkipLine = 0,
  reportUpdatedAt = excluded.reportUpdatedAt,
  reportAttempts = 0,
  reportLastError = NULL,
  reportPruneSessionId = excluded.reportPruneSessionId,
  reportPruneThroughRowId = excluded.reportPruneThroughRowId`;
