import { loadSessionEntry } from "../../gateway/session-utils.js";
import { appendSystemEntryInSessionLane, type AppendSystemEntryParams } from "../../gateway/system-entry.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { steerSystemEntryIntoActiveRun } from "../steering.js";

/**
 * Tell a chat something without waking it: a typed system entry that joins
 * the running turn when there is one and is recorded with no turn when there
 * is not (private-repo/1p/plans/panels/ B13).
 *
 * The two halves already existed; nothing combined them:
 *
 * - a run is active: `steerSystemEntryIntoActiveRun` puts the entry into the
 *   run at its next steering boundary, so the agent sees it in this turn
 *   rather than the next. Appending directly instead would open a second
 *   writer on a transcript pi is writing and can fork its parent chain
 *   (`gateway/system-entry.ts`).
 * - nothing runs: `appendSystemEntryInSessionLane` records it passively, in
 *   the session's lane so it cannot interleave with a turn starting.
 *
 * A steer the run refuses, or loses because the run ended before draining it,
 * falls back to the passive append, once. Use `deliverSystemSessionInput`
 * instead when the entry should START a turn; this never does.
 */

export type PassiveEntryOutcome = "steered" | "appended" | "skipped";

export type PassiveEntryDeps = {
  steer?: typeof steerSystemEntryIntoActiveRun;
  append?: typeof appendSystemEntryInSessionLane;
  resolveSessionId?: (sessionKey: string) => { sessionId: string | null; canonicalKey: string };
};

/** What became of an entry: a running turn read it, its append succeeded, or it is not in the chat. */
export type PassiveEntryResult = "read" | "written" | "failed";

export type PassiveEntryStamp = {
  /**
   * Where the entry's words come from, when not from this installation (a share notice: `remote`). The steer check
   * reads it, so an outside entry never joins an inside turn and is appended instead.
   */
  messageOrigin?: MessageOrigin;
  /** A share member's own mark (`sharing/member-input.ts`): the one outside entry that joins any open turn. */
  shareMember?: true;
  /** Runs in the session's lane right after an append, before anything queued behind it. */
  afterWrite?: () => Promise<void>;
  /** Called once, when it is known. */
  onSettled?: (result: PassiveEntryResult) => void;
};

/** A steer that refuses at once, so the entry is appended without its caller waiting behind a running turn. */
export const refuseSteer: typeof steerSystemEntryIntoActiveRun = (_sessionId, _input, opts) => {
  opts?.onRejected?.("not_offered");
  return false;
};

function defaultResolveSessionId(sessionKey: string): { sessionId: string | null; canonicalKey: string } {
  try {
    const { entry, canonicalKey } = loadSessionEntry(sessionKey);
    return { sessionId: entry?.sessionId ?? null, canonicalKey: canonicalKey ?? sessionKey };
  } catch {
    return { sessionId: null, canonicalKey: sessionKey };
  }
}

export async function deliverPassiveSystemEntry(
  params: AppendSystemEntryParams & { idempotencyKey: string },
  deps: PassiveEntryDeps = {},
  stamp: PassiveEntryStamp = {},
): Promise<PassiveEntryOutcome> {
  const steer = deps.steer ?? steerSystemEntryIntoActiveRun;
  const append = deps.append ?? appendSystemEntryInSessionLane;
  const { sessionId, canonicalKey } = (deps.resolveSessionId ?? defaultResolveSessionId)(params.sessionKey);
  if (!sessionId) {
    stamp.onSettled?.("failed");
    return "skipped";
  }
  const write = async () => {
    let written = false;
    try {
      const result = await (stamp.afterWrite
        ? append(params, { afterTranscriptWrite: stamp.afterWrite })
        : append(params));
      written = result.ok;
      return result;
    } finally {
      stamp.onSettled?.(written ? "written" : "failed");
    }
  };
  let fellBack = false;
  const fallBack = () => {
    if (fellBack) {
      return;
    }
    fellBack = true;
    void write().catch(() => undefined);
  };
  const steered = steer(
    sessionId,
    {
      type: params.type,
      text: params.text,
      ...(params.severity ? { severity: params.severity } : {}),
      // The fold and the model-context window travel with a steered entry as
      // they do with an appended one: a lifecycle card (a share request's
      // asked, approved, refused) keeps one row and one model copy either way.
      ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
      ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
      ...(params.data ? { data: params.data } : {}),
      idempotencyKey: params.idempotencyKey,
    },
    {
      sessionKey: canonicalKey,
      onLost: fallBack,
      onRejected: fallBack,
      ...(stamp.messageOrigin ? { messageOrigin: stamp.messageOrigin } : {}),
      ...(stamp.shareMember ? { shareMember: true as const } : {}),
      ...(stamp.onSettled ? { onDrained: () => stamp.onSettled?.("read") } : {}),
    },
  );
  if (steered) {
    return "steered";
  }
  if (fellBack) {
    // Refused synchronously: the fallback has already appended it.
    return "appended";
  }
  fellBack = true;
  const result = await write();
  return result.ok ? "appended" : "skipped";
}

/**
 * `deliverPassiveSystemEntry` for a caller that reports whether the entry is
 * in the transcript: it answers "recorded" only once the write has succeeded,
 * and throws with the write's own error when it has not.
 *
 * The plain helper answers "appended" for a write it only started when the
 * steer is refused at once, which is every idle session, so a session with no
 * transcript on disk read as told. `worker_cancel` and the job resume say in
 * their results whether the worker was told, and both come through here.
 */
export async function recordPassiveSystemEntry(
  params: AppendSystemEntryParams & { idempotencyKey: string },
  deps: PassiveEntryDeps = {},
): Promise<"steered" | "recorded"> {
  const append = deps.append ?? appendSystemEntryInSessionLane;
  let written: ReturnType<typeof appendSystemEntryInSessionLane> | undefined;
  const outcome = await deliverPassiveSystemEntry(params, {
    ...deps,
    append: (entry) => (written = append(entry)),
  });
  if (outcome === "steered") {
    return "steered";
  }
  if (!written) {
    throw new Error("the session was not found");
  }
  const result = await written;
  if (!result.ok) {
    throw new Error(result.error ?? "the entry could not be written");
  }
  return "recorded";
}
