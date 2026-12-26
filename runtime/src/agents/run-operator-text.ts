/**
 * The operator's own words that started a run, held for the run so a tool can
 * check an agent's claim that it was told to choose a model
 * (`agents/agent-model-choice.ts`, canon/agent-model-choice.ts).
 *
 * Only a run Player One RECORDS as started by the operator's own message holds
 * its words, on a positive test, never a deny-list: an owner's turn
 * (`senderIsOwner`), started by a message (`trigger` "user", so never a
 * scheduled job's run, a heartbeat or the boot file), whose message is
 * either the operator's own in the dashboard (no provenance: typed there) or
 * a harness's with `mcp.owner` (`remote_peer` on delegated owner authority).
 * Another agent's words, a system entry, a channel's message (whose prompt can
 * carry a thread's history or a stranger's words), and a harness without
 * `mcp.owner` hold nothing, and the choice falls back to the card.
 *
 * A scheduled job's run holds the job's own words when the operator wrote the
 * job (`cron/written-by.ts`), held by the cron runner for that run.
 */

import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";

/** The operator's words a run holds, and where they are, in the words an answer names them by. */
export type RunOperatorWords = { text: string; where: string };

/** Where the words that started a run are, by source. */
export const RUN_OPERATOR_WORDS_WHERE = {
  message: "the operator's message in this turn",
  job: (name: string) => `the operator's scheduled job "${name}" this turn runs`,
} as const;

const heldTexts = resolveGlobalSingleton(Symbol.for("player-one.runOperatorTexts"), () => ({
  byRunId: new Map<string, RunOperatorWords>(),
})).byRunId;

/** Pure. The run's prompt when Player One records the operator as having written it, else undefined. */
export function operatorTextOfRun(run: {
  prompt?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  trigger?: string;
  messageChannel?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
}): string | undefined {
  if (run.senderIsOwner !== true || run.trigger !== "user") {
    return undefined;
  }
  if (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0) {
    return undefined;
  }
  const kind = run.inputProvenance?.kind;
  const typedInDashboard = kind === undefined && run.messageChannel === INTERNAL_MESSAGE_CHANNEL;
  const ownersHarness = kind === "remote_peer" && run.ownerAuthoritySource === "delegated";
  if (!typedInDashboard && !ownersHarness) {
    return undefined;
  }
  const text = run.prompt?.trim();
  return text ? text : undefined;
}

/** Hold a run's operator words for as long as the run lasts; the returned function lets them go. */
export function holdRunOperatorText(
  runId: string | undefined,
  text: string | undefined,
  where: string = RUN_OPERATOR_WORDS_WHERE.message,
): () => void {
  const id = runId?.trim();
  if (!id || !text) {
    return () => {};
  }
  const held = { text, where };
  heldTexts.set(id, held);
  return () => {
    if (heldTexts.get(id) === held) {
      heldTexts.delete(id);
    }
  };
}

/** The operator's words that started this run and where they are, or undefined when it has none (or none is held here). */
export function readRunOperatorText(runId: string | undefined): RunOperatorWords | undefined {
  const id = runId?.trim();
  return id ? heldTexts.get(id) : undefined;
}

const typedTexts = resolveGlobalSingleton(Symbol.for("player-one.runOperatorTypedTexts"), () => ({
  byRunId: new Map<string, string>(),
})).byRunId;

/**
 * Hold, for as long as the run lasts, the message the operator typed on the dashboard to start it. The `agent` door
 * records it from the connection it came in on (`operatorTypedText`), never from what a caller says of itself.
 */
export function holdRunOperatorTypedText(runId: string | undefined, text: string | undefined): () => void {
  const id = runId?.trim();
  if (!id || !text) {
    return () => {};
  }
  typedTexts.set(id, text);
  return () => void typedTexts.delete(id);
}

/** The message the operator typed on the dashboard to start this run, or undefined when it was started any other way. */
export function readRunOperatorTypedText(runId: string | undefined): string | undefined {
  const id = runId?.trim();
  return id ? typedTexts.get(id) : undefined;
}
