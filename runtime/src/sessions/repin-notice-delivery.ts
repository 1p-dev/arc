/**
 * The one plain line a channel or API reply carries when its chat was repinned
 * (`reconcile-model-pin.ts`): "Switched from <old> to <new>: <reason>". A chat that only lost the account picked for it
 * (`agents/auth-profiles/session-override.ts`) gets the reason alone.
 *
 * `repinNotice` on the entry is never cleared here: the web UI reads it through
 * `chat.activity` and dismisses it itself. What a channel or API reply has
 * already shown is recorded apart, as `repinNoticeSentAt` (the notice's `at`),
 * and only after the reply carrying the line was sent. A failed send leaves the
 * notice pending for the next reply; the web UI is never deprived of it.
 *
 * A pin the pool's account list passed over for a turn (`pin-drop-notice.ts`) is carried the same way:
 * "Switched from <pinned> to <route> for this turn: <reason>", once per pinned model, route model and
 * reason, recorded as `poolFenceNoticeSentKey` after the send. When only the account changed, the reason alone is the line.
 */

import { ensureAuthProfileStore, getAuthStoreLoadError } from "../agents/auth-profiles/store.js";
import { isPlayerOneTrialProvider } from "../canon/player-one-plans.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type PoolFenceFallback, poolFenceFallbackOf } from "./pin-drop-notice.js";

const log = createSubsystemLogger("model-router");

type RepinNotice = NonNullable<SessionEntry["repinNotice"]>;

export type RepinNoticePayload = {
  text: string;
  /** Run once the reply carrying `text` was sent. Never run for a failed send. */
  onDelivered: () => Promise<void>;
};

export function formatRepinNoticeLine(notice: RepinNotice): string {
  const reason = trimReason(notice.reason);
  if (notice.accountOnly) {
    return `${reason}.`;
  }
  return `Switched from ${notice.oldModel} to ${notice.newModel}${reason ? `: ${reason}` : ""}.`;
}

function trimReason(reason: string): string {
  return reason.trim().replace(/[.\s]+$/u, "");
}

export function formatPoolFenceNoticeLine(fallback: PoolFenceFallback): string {
  const reason = trimReason(fallback.reason);
  if (reason && fallback.pinnedModel === fallback.fallbackModel) {
    return `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
  }
  return `Switched from ${fallback.pinnedModel} to ${fallback.fallbackModel} for this turn${reason ? `: ${reason}` : ""}.`;
}

/** What identifies one pool-fence notice: a change to any part shows it again. */
export function poolFenceNoticeKey(fallback: PoolFenceFallback): string {
  return JSON.stringify([fallback.pinnedModel, fallback.fallbackModel, fallback.reason]);
}

/** The pool-fence notice no channel or API reply has carried yet, if any. */
export function pendingPoolFenceNotice(entry: SessionEntry | undefined): PoolFenceFallback | undefined {
  const fallback = poolFenceFallbackOf(entry);
  return fallback && poolFenceNoticeKey(fallback) !== entry?.poolFenceNoticeSentKey ? fallback : undefined;
}

/** Returns `notice` unless its `newModel` belongs to a removed free trial (never mutates the stored entry). */
export function visibleRepinNotice(notice: RepinNotice | undefined): RepinNotice | undefined {
  const slash = notice?.newModel.indexOf("/") ?? -1;
  if (!notice || slash <= 0 || !isPlayerOneTrialProvider(notice.newModel.slice(0, slash))) {
    return notice;
  }
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    if (getAuthStoreLoadError()) {
      return notice;
    }
    return Object.values(store.profiles).some((cred) => isPlayerOneTrialProvider(cred.provider)) ? notice : undefined;
  } catch {
    return notice;
  }
}

/** The notice no channel or API reply has carried yet, if any. */
export function pendingRepinNotice(entry: SessionEntry | undefined): RepinNotice | undefined {
  const notice = visibleRepinNotice(entry?.repinNotice);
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

/** Records, for this session only, that the pool-fence notice with this key was shown. */
async function markPoolFenceNoticeSent(params: {
  entry: SessionEntry;
  storePath?: string;
  sessionKey?: string;
  key: string;
}): Promise<void> {
  params.entry.poolFenceNoticeSentKey = params.key;
  if (!params.storePath || !params.sessionKey) {
    return;
  }
  try {
    const { updateSessionStoreEntry } = await import("../config/sessions/store.js");
    await updateSessionStoreEntry({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      update: async (current) =>
        current.poolFenceNoticeSentKey === params.key ? null : { poolFenceNoticeSentKey: params.key },
    });
  } catch (err) {
    log.warn(
      `pool fence notice mark for chat ${params.sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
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
  const fenced = pendingPoolFenceNotice(entry);
  if (!entry || (!notice && !fenced)) {
    return undefined;
  }
  const lines = [
    ...(notice ? [formatRepinNoticeLine(notice)] : []),
    ...(fenced ? [formatPoolFenceNoticeLine(fenced)] : []),
  ];
  return {
    text: lines.join("\n"),
    onDelivered: async () => {
      if (notice) {
        await markRepinNoticeSent({ entry, storePath: params.storePath, sessionKey: params.sessionKey, at: notice.at });
      }
      if (fenced) {
        await markPoolFenceNoticeSent({
          entry,
          storePath: params.storePath,
          sessionKey: params.sessionKey,
          key: poolFenceNoticeKey(fenced),
        });
      }
    },
  };
}
