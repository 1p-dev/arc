/**
 * The rules on who lifts a session's halt, read from what the caller already has. Nothing here reads the session store:
 * the harness session manager asks these rules too, and the store's gateway side loads that manager.
 */
import type { SessionEntry } from "../config/sessions/types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import type { TeamChatRecord } from "../sessions/team-chat.js";

/**
 * Who lifts a halt: the sender of an input, or the job resume that revives a
 * cancelled worker (`jobs/lifecycle/resume.ts`), which sends the worker no
 * message: it writes it a notice that starts no turn.
 */
export type HaltLiftSender = { operator: true } | { sessionKey: string } | { jobResume: true };

/**
 * Does an input from `from` lift the session's halt? The operator's own
 * message does. A session's message does when that session is the halted
 * session's own manager and is not itself halted: a halted manager woken by a
 * callback is still halted, and its notice told it to do nothing more (arc
 * lane F review, re-check 2). A timer, a callback, the stopper above or anyone
 * else leaves the halt in place, as the stop notice says.
 *
 * A job resume lifts the halt of each worker it revives: a hard
 * `worker_cancel` halts the worker it stops, and the resume reverses that
 * cancellation, whoever asks for it.
 */
export function liftsHalt(params: {
  entry?: Partial<Pick<SessionEntry, "haltedAt" | "reportsTo" | "spawnedBy" | "parentSessionKey">> | null;
  from?: HaltLiftSender;
  senderHalted: boolean;
}): boolean {
  const { entry, from } = params;
  if (typeof entry?.haltedAt !== "number" || !from) {
    return false;
  }
  if ("operator" in from || "jobResume" in from) {
    return true;
  }
  if (params.senderHalted) {
    return false;
  }
  const manager = leadKeyOf(entry);
  return manager !== null && manager === from.sessionKey;
}

/**
 * The session whose message an input is, from what the input carries: a
 * teammate message's record, else an input provenance that names another
 * local session (a manager's `oc_subagents` steer or send, `agent_step`, a
 * spawn's first message). A turn with neither, a timer or a callback, has no
 * sender session.
 */
export function resolveTurnSenderSession(input?: {
  teamChat?: { record?: Partial<Pick<TeamChatRecord, "direction" | "fromSessionKey">> };
  inputProvenance?: Pick<InputProvenance, "kind" | "sourceSessionKey">;
}): string | undefined {
  const record = input?.teamChat?.record;
  if (record?.direction === "incoming" && record.fromSessionKey?.trim()) {
    return record.fromSessionKey.trim();
  }
  const provenance = input?.inputProvenance;
  return provenance?.kind === "inter_session" ? provenance.sourceSessionKey?.trim() || undefined : undefined;
}
