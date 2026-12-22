/**
 * The one plain line a channel or API reply carries when its chat was repinned
 * (`reconcile-model-pin.ts`): "Switched from <old> to <new>: <reason>".
 *
 * `repinNotice` on the entry is never cleared here: the web UI reads it through
 * `chat.activity` and dismisses it itself. What a channel or API reply has
 * already shown is recorded apart, as `repinNoticeSentAt` (the notice's `at`),
 * and only after the reply carrying the line was sent. A failed send leaves the
 * notice pending for the next reply; the web UI is never deprived of it.
 */

import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("model-router");

type RepinNotice = NonNullable<SessionEntry["repinNotice"]>;

export type RepinNoticePayload = {
  text: string;
  /** Run once the reply carrying `text` was sent. Never run for a failed send. */
  onDelivered: () => Promise<void>;
};

export function formatRepinNoticeLine(notice: RepinNotice): string {
  const reason = notice.reason.trim().replace(/[.\s]+$/u, "");
  return `Switched from ${notice.oldModel} to ${notice.newModel}${reason ? `: ${reason}` : ""}.`;
}

/** The notice no channel or API reply has carried yet, if any. */
export function pendingRepinNotice(entry: SessionEntry | undefined): RepinNotice | undefined {
  const notice = entry?.repinNotice;
  if (!notice || !Number.isFinite(notice.at)) {
    return undefined;
  }
  return notice.at > (entry?.repinNoticeSentAt ?? 0) ? notice : undefined;
}

/** Records, for this session only, that the notice with this `at` was shown. */
async function markRepinNoticeSent(params: {
  entry: SessionEntry;
  storePath?: string;
  sessionKey?: string;
  at: number;
}): Promise<void> {
  params.entry.repinNoticeSentAt = Math.max(params.entry.repinNoticeSentAt ?? 0, params.at);
  if (!params.storePath || !params.sessionKey) {
    return;
  }
  try {
    const { updateSessionStoreEntry } = await import("../config/sessions/store.js");
    await updateSessionStoreEntry({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      update: async (current) =>
        (current.repinNoticeSentAt ?? 0) >= params.at ? null : { repinNoticeSentAt: params.at },
    });
  } catch (err) {
    log.warn(
      `repin notice mark for chat ${params.sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The payload to put ahead of a reply, or undefined when nothing is pending. */
export function buildRepinNoticePayload(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
}): RepinNoticePayload | undefined {
  const entry = params.entry;
  const notice = pendingRepinNotice(entry);
  if (!entry || !notice) {
    return undefined;
  }
  return {
    text: formatRepinNoticeLine(notice),
    onDelivered: () =>
      markRepinNoticeSent({ entry, storePath: params.storePath, sessionKey: params.sessionKey, at: notice.at }),
  };
}
