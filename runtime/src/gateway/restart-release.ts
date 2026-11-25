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
 * position rule kill and steer use); this module proves the target is paused,
 * that the pause is not the operator's alone, writes the journal entry (who
 * released whom, and why) and wakes the target with a typed system entry only
 * the runtime can write, which the model is told to treat as the release.
 */

import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../agents/session-input/types.js";
import { appendJournalEntry, defaultJournalServiceDeps } from "../journal/service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { markReleased, readPause } from "./restart-pause-store.js";

const log = createSubsystemLogger("restart-release");

/** The system entry type that wakes a released session (`sessions/system-entry.ts`). */
export const RESTART_RELEASED_ENTRY_TYPE = "gateway-restart-released";
/** The reason is cut to this: the journal's event note holds 300 characters, with the names around it. */
export const MAX_RELEASE_REASON_CHARS = 120;

export type ReleaseDeps = {
  now: () => number;
  /** The session's label to name it by, or its key. */
  labelOf: (sessionKey: string) => string;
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
  | { status: "not_paused" | "operator_only" | "invalid" | "error"; error: string };

export function defaultReleaseDeps(): ReleaseDeps {
  return {
    now: () => Date.now(),
    // The journal's own name for a session ("<division>:<role>" or its label), else its key.
    labelOf: (sessionKey) => defaultJournalServiceDeps().identify(sessionKey)?.who ?? sessionKey,
    writeJournal: async (params) => {
      const written = await appendJournalEntry(params);
      return written.ok ? { ok: true } : { ok: false, message: written.message };
    },
    deliver: deliverSystemSessionInput,
  };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** What the woken session reads: the runtime's own words, naming who released it and why. */
function releasedText(params: { by: string; reason: string; restartCount: number }): string {
  return (
    `${params.by}, which is above you in your team, released you from the restart-loop pause: ${params.reason}. ` +
    `The gateway had restarted ${params.restartCount} times while you were recovering the same interrupted response. ` +
    "Before acting, review the conversation and verify the state of any files, tool calls, or external actions that may " +
    "have been interrupted or completed, and avoid repeating completed actions. If the gateway restarts repeatedly again, " +
    "you will be paused again, and then only the operator can release you."
  );
}

export async function releaseRestartPause(
  params: { controllerSessionKey: string; targetSessionKey: string; reason: string },
  deps: ReleaseDeps = defaultReleaseDeps(),
): Promise<ReleaseResult> {
  const reason = clip(params.reason, MAX_RELEASE_REASON_CHARS);
  if (!reason) {
    return { status: "invalid", error: "Say why you release it: the reason goes on the journal and to the session." };
  }
  if (params.controllerSessionKey === params.targetSessionKey) {
    return { status: "invalid", error: "A session cannot release itself." };
  }
  const pause = readPause(params.targetSessionKey);
  if (!pause || pause.releasedAt !== undefined) {
    return {
      status: "not_paused",
      error: "That session is not paused by the restart-loop safeguard (or it was released already).",
    };
  }
  if (pause.operatorOnly) {
    return {
      status: "operator_only",
      error:
        "That session was released once already and looped again within a day: only the operator can release it now, by sending a message in its own chat.",
    };
  }
  const now = deps.now();
  const by = deps.labelOf(params.controllerSessionKey);
  const label = deps.labelOf(params.targetSessionKey);
  const journaled = await deps.writeJournal({
    sessionKey: params.controllerSessionKey,
    idemKey: `restart-release:${params.targetSessionKey}:${pause.rootRunId}`,
    raw: {
      kind: "event",
      scale: "step",
      urgency: "notable",
      status: "completed",
      taskId: `restart-release-${pause.rootRunId}`,
      headline: clip(`Released ${label} from the restart pause`, 60),
      note: clip(
        `Released ${label} from the restart-loop pause (after ${pause.restartCount} restarts): ${reason}`,
        300,
      ),
    },
  });
  if (!journaled.ok) {
    return { status: "error", error: "The release could not be written to the journal, so nothing was released." };
  }
  const text = releasedText({ by, reason, restartCount: pause.restartCount });
  try {
    await deps.deliver({
      sessionKey: params.targetSessionKey,
      idempotencyKey: `${pause.rootRunId}:gateway-restart-released:${pause.pausedAt}`,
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
  } catch (error) {
    log.warn(`restart release of ${params.targetSessionKey} was journaled but not delivered`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "error", error: "The release was journaled but the session could not be woken: try again." };
  }
  markReleased({ sessionKey: params.targetSessionKey, releasedBy: params.controllerSessionKey, now });
  return { status: "released", label, text: `released ${label}.` };
}
