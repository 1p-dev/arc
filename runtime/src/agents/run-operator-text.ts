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
 */

import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";

const heldTexts = resolveGlobalSingleton(Symbol.for("player-one.runOperatorTexts"), () => ({
  byRunId: new Map<string, string>(),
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

/** Hold a run's operator text for as long as the run lasts; the returned function lets it go. */
export function holdRunOperatorText(runId: string | undefined, text: string | undefined): () => void {
  const id = runId?.trim();
  if (!id || !text) {
    return () => {};
  }
  heldTexts.set(id, text);
  return () => {
    if (heldTexts.get(id) === text) {
      heldTexts.delete(id);
    }
  };
}

/** The operator's words that started this run, or undefined when it has none (or is not held here). */
export function readRunOperatorText(runId: string | undefined): string | undefined {
  const id = runId?.trim();
  return id ? heldTexts.get(id) : undefined;
}
