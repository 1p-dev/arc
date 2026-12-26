/**
 * Origin and scheduled-job stamping for waking harness notices (`acp-progress`):
 * the held notice, the empty-turn notices, the permission-refused notice, and the spawn/restart relay.
 *
 * Uses the same provenance rule as session-end notices (`sessionEndNoticeTurn`):
 * the more outside of the harness's own record/run and the receiving session's
 * immutable ceiling, failing closed (no origin) when either side is outside,
 * unrecorded, or unreadable, and carrying the scheduled jobs both sides descend
 * from. Never sets `"operator"` by hand.
 */

import { sessionEndNoticeTurn } from "../agents/turn-origin.js";
import { turnProvenanceStamp } from "../sessions/message-origin.js";

export function harnessNoticeStamp(params: {
  childSessionKey: string;
  targetSessionKey: string;
  runId?: string;
}): ReturnType<typeof turnProvenanceStamp> {
  const childSessionKey = params.childSessionKey.trim();
  const targetSessionKey = params.targetSessionKey.trim();
  if (!childSessionKey || !targetSessionKey) {
    return {};
  }
  const runId = params.runId?.trim();
  return turnProvenanceStamp(
    sessionEndNoticeTurn({
      childSessionKey,
      leadSessionKey: targetSessionKey,
      ...(runId ? { runId } : {}),
    }),
  );
}
