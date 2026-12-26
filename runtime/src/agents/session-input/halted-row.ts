import type { SessionEntry } from "../../config/sessions/types.js";
import { liftsHalt, resolveTurnSenderSession } from "../../gateway/session-halt-rules.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * What a halted session does with a queued row: `drop` one queued before its halt, `hold` a teammate's message whose
 * sender cannot lift the halt, and `run` anything else (its lead's message, a timer, a callback), as for a session that
 * is not halted. `isHalted` reads whether the sender is itself halted; the caller brings it, since the session manager
 * asks this rule and must not load the gateway's session code.
 */
export function haltedRowRule(
  item: Pick<QueuedSessionInput, "createdAt" | "payload">,
  entry: SessionEntry | undefined,
  isHalted: (sessionKey: string) => boolean,
): "drop" | "hold" | "run" {
  const haltedAt = entry?.haltedAt;
  if (!entry || typeof haltedAt !== "number") {
    return "run";
  }
  if (item.createdAt < haltedAt) {
    return "drop";
  }
  const input = item.payload.input;
  // A teammate's own message only. The operator's lifts the halt at its door (`chat.send`), and a timer, a callback or
  // the runtime's own entry is the session's.
  if (input?.kind !== "user") {
    return "run";
  }
  const provenance = input.inputProvenance;
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "teammate") {
    return "run";
  }
  // Its lead's message resumes it, and runs.
  const from = resolveTurnSenderSession(input);
  return from && liftsHalt({ entry, from: { sessionKey: from }, senderHalted: isHalted(from) }) ? "run" : "hold";
}
