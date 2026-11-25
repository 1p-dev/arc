/**
 * Releasing a session the restart-loop safeguard paused (A-1125-32). The
 * safeguard stays: after three consecutive recovery restarts a session pauses
 * (`active-runs.ts`). Frank's rule (25 Nov 2026 15:14, "Lead or Mai can release
 * it"): its lead, or Mai (the operator's chat) passing on his word, releases it,
 * every release is on the journal, and a session that loops again within a day
 * of a release is his to release alone.
 *
 * The model cannot be the judge of who may release it: a message that says
 * "continue" reads the same from the lead as from anyone, which is why the
 * operator had to type in the paused session's own chat. So the runtime decides.
 * The caller's place above the target is proved by `subagent-control.ts` (the
 * position rule kill and steer use); this module proves the target is paused
 * and still waiting, that the pause is not the operator's alone, writes the
 * journal entry (who released whom, and why) and wakes the target with a typed
 * system entry the model is told to treat as the release.
 */

import { createHash } from "node:crypto";
import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../agents/session-input/types.js";
import { appendJournalEntry, defaultJournalServiceDeps } from "../journal/service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withoutControlOrInvisibleCharacters } from "../shared/text/control-characters.js";
import { clearRelease, markReleased, RELEASE_LOOP_WINDOW_MS, readPause } from "./restart-pause-store.js";
import { isSessionHalted } from "./session-lifecycle-state.js";

const log = createSubsystemLogger("restart-release");

/** The system entry type that wakes a released session (`sessions/system-entry.ts`). */
export const RESTART_RELEASED_ENTRY_TYPE = "gateway-restart-released";
/** The reason is cut to this: the journal's event note holds 300 characters, with the names around it. */
export const MAX_RELEASE_REASON_CHARS = 120;
/** A session's name in the notice and the journal is cut to this. */
const MAX_NAME_CHARS = 60;
/** A release whose session has not run again after this long is retried: its wake was lost. */
export const RETRY_AFTER_MS = 2 * 60 * 1000;

export type ReleaseDeps = {
  now: () => number;
  /** The session's label to name it by, or its key. */
  labelOf: (sessionKey: string) => string;
  /** Whether its manager halted the session: a halt is not lifted by a release. */
  isHalted: (sessionKey: string) => boolean;
  /** Writes one journal entry as `sessionKey`; not ok when the journal refuses it. */
  writeJournal: (params: {
    sessionKey: string;
    raw: Record<string, unknown>;
    idemKey: string | null;
  }) => Promise<{ ok: boolean; message?: string }>;
  deliver: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
};

export type ReleaseResult =
  | { status: "released"; label: string; text: string }
  | { status: "not_paused" | "operator_only" | "halted" | "invalid" | "error"; error: string };

export function defaultReleaseDeps(): ReleaseDeps {
  return {
    now: () => Date.now(),
    // The journal's own name for a session ("<division>:<role>" or its label), else its key.
    labelOf: (sessionKey) => defaultJournalServiceDeps().identify(sessionKey)?.who ?? sessionKey,
    isHalted: isSessionHalted,
    writeJournal: async (params) => {
      const written = await appendJournalEntry(params);
      return written.ok ? { ok: true } : { ok: false, message: written.message };
    },
    deliver: deliverSystemSessionInput,
  };
}

/** One line of plain text, no control, bidi or invisible character, cut to `max`. */
function plain(text: string, max: number): string {
  const flat = withoutControlOrInvisibleCharacters(text.replace(/\s+/g, " ")).trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * What the woken session reads. It names itself as Arc's notice, so an embedded agent (which sees no tag) and a coding
 * harness (which does) read the same; it quotes the reason as the releaser's words rather than as an instruction, since
 * a releaser is a session and its words are not the runtime's.
 */
function releasedText(params: { by: string; reason: string; restartCount: number }): string {
  return (
    "This is a gateway-restart-released notice from Arc's runtime. " +
    `${JSON.stringify(params.by)}, a session above you in your team (your lead or the operator's chat), released you from ` +
    `the restart-loop pause, giving this reason: ${JSON.stringify(params.reason)}. ` +
    `The gateway had restarted ${params.restartCount} times while you were recovering the same interrupted response. ` +
    "Before acting, review the conversation and verify the state of any files, tool calls, or external actions that may " +
    "have been interrupted or completed, and avoid repeating completed actions. If the gateway restarts repeatedly again, " +
    "you will be paused again, and then only the operator can release you."
  );
}

/** A journal task id that stays short whatever the run id is: the journal refuses one past 128 characters. */
function journalTaskId(rootRunId: string): string {
  return `restart-release-${createHash("sha256").update(rootRunId).digest("hex").slice(0, 16)}`;
}

export async function releaseRestartPause(
  params: { controllerSessionKey: string; targetSessionKey: string; reason: string },
  deps: ReleaseDeps = defaultReleaseDeps(),
): Promise<ReleaseResult> {
  const reason = plain(params.reason, MAX_RELEASE_REASON_CHARS);
  if (!reason) {
    return { status: "invalid", error: "Say why you release it: the reason goes on the journal and to the session." };
  }
  if (params.controllerSessionKey === params.targetSessionKey) {
    return { status: "invalid", error: "A session cannot release itself." };
  }
  const now = deps.now();
  const pause = readPause(params.targetSessionKey);
  // Paused and still waiting: not run since by the operator, no older than the day after which boot recovery would not
  // resume it either, and not released, or released a while ago and the wake never came (`RETRY_AFTER_MS`).
  const releasedAt = pause?.releasedAt;
  const stuckRelease = releasedAt !== undefined && now - releasedAt >= RETRY_AFTER_MS;
  if (
    !pause ||
    (releasedAt !== undefined && !stuckRelease) ||
    pause.resumedAt !== undefined ||
    now - pause.pausedAt > RELEASE_LOOP_WINDOW_MS
  ) {
    return {
      status: "not_paused",
      error:
        "That session is not waiting on the restart-loop safeguard (it was released, the operator has written in its chat since, or the pause is more than a day old).",
    };
  }
  if (pause.operatorOnly) {
    return {
      status: "operator_only",
      error:
        "That session was released once already and looped again within a day: only the operator can release it now, by sending a message in its own chat.",
    };
  }
  if (deps.isHalted(params.targetSessionKey)) {
    return {
      status: "halted",
      error: "That session was halted by its manager: a release does not lift a halt. Resume it first.",
    };
  }
  const by = plain(deps.labelOf(params.controllerSessionKey), MAX_NAME_CHARS);
  const label = plain(deps.labelOf(params.targetSessionKey), MAX_NAME_CHARS);
  // Claimed before the first await: a second caller finds the pause taken, so two leads cannot both release it. Taken
  // back below when the release does not go through.
  markReleased({ sessionKey: params.targetSessionKey, releasedBy: params.controllerSessionKey, now });
  const journaled = await deps.writeJournal({
    sessionKey: params.controllerSessionKey,
    idemKey: `restart-release:${params.targetSessionKey}:${pause.rootRunId}`,
    raw: {
      kind: "event",
      scale: "step",
      urgency: "notable",
      status: "completed",
      taskId: journalTaskId(pause.rootRunId),
      headline: plain(`Released ${label} from the restart pause`, 60),
      note: plain(
        `Released ${label} from the restart-loop pause (after ${pause.restartCount} restarts): ${reason}`,
        300,
      ),
    },
  });
  if (!journaled.ok) {
    clearRelease(params.targetSessionKey, releasedAt);
    return { status: "error", error: "The release could not be written to the journal, so nothing was released." };
  }
  const text = releasedText({ by, reason, restartCount: pause.restartCount });
  try {
    const delivered = await deps.deliver({
      sessionKey: params.targetSessionKey,
      // One key per attempt: a retry after a wake that was lost or dropped is a new delivery, not the old receipt.
      idempotencyKey: `${pause.rootRunId}:gateway-restart-released:${pause.pausedAt}:${now}`,
      consumeOnClaim: true,
      input: {
        kind: "system",
        type: RESTART_RELEASED_ENTRY_TYPE,
        severity: "info",
        text,
        rollupKey: RESTART_RELEASED_ENTRY_TYPE,
        data: {
          releasedBy: params.controllerSessionKey,
          rootRunId: pause.rootRunId,
          restartCount: pause.restartCount,
          releasedAt: now,
        },
      },
    });
    if (delivered.status === "dropped") {
      clearRelease(params.targetSessionKey, releasedAt);
      return { status: "error", error: "The release was journaled but the queue dropped the wake: try again." };
    }
  } catch (error) {
    clearRelease(params.targetSessionKey, releasedAt);
    log.warn(`restart release of ${params.targetSessionKey} was journaled but not delivered`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "error", error: "The release was journaled but the session could not be woken: try again." };
  }
  return { status: "released", label, text: `released ${label}.` };
}
