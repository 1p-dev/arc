/**
 * What a turn had said, and what its messaging tools had sent, when its model changed.
 *
 * A model switch ends the attempt (`model-switch-seam.ts`) and the turn goes on in a run of its own, whose reply would
 * hold only what that run says. A channel that gets answers when they are finished is sent the reply alone, so the text
 * is kept here, by the run id the whole turn shares, and joins the last run's reply. The caller then drops what it had
 * already sent in blocks, as for a turn on one model.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

type Sends = Pick<
  EmbeddedRunAttemptResult,
  "didSendViaMessagingTool" | "messagingToolSentTexts" | "messagingToolSentMediaUrls" | "messagingToolSentTargets"
>;
type LastAssistant = Pick<EmbeddedRunAttemptResult, "lastAssistant">;
type Said = Sends & { texts: string[]; lastAssistantAt?: number };

/** Far more turns than one gateway has between two models at once: a turn that fails there leaves its record. */
const MAX_TURNS = 128;

const turns = resolveGlobalSingleton(
  Symbol.for("player-one.agents.said-before-switch.v1"),
  () => new Map<string, Said>(),
);

/** Keep what the turn has said so far, as its model changes. `attempt` carries the earlier sends (`withEarlierSends`). */
export function noteSaidBeforeSwitch(
  runId: string,
  attempt: Sends & LastAssistant & { assistantTexts: string[] },
): void {
  const texts = [...textsBeforeSwitch(runId), ...attempt.assistantTexts];
  turns.delete(runId);
  turns.set(runId, {
    texts,
    lastAssistantAt: attempt.lastAssistant?.timestamp,
    didSendViaMessagingTool: attempt.didSendViaMessagingTool,
    messagingToolSentTexts: attempt.messagingToolSentTexts,
    messagingToolSentMediaUrls: attempt.messagingToolSentMediaUrls,
    messagingToolSentTargets: attempt.messagingToolSentTargets,
  });
  const oldest = turns.size > MAX_TURNS ? turns.keys().next().value : undefined;
  if (oldest !== undefined) {
    turns.delete(oldest);
  }
}

/** The turn's texts from before its model changed, oldest first. */
export function textsBeforeSwitch(runId: string): readonly string[] {
  return turns.get(runId)?.texts ?? [];
}

/**
 * Whether an attempt's last assistant message is still the one from before the change: a run stopped before its model
 * said anything reads that one from the session, and its text is already among `textsBeforeSwitch`.
 */
export function lastSpokeBeforeSwitch(runId: string, attempt: LastAssistant): boolean {
  const at = turns.get(runId)?.lastAssistantAt;
  return at !== undefined && attempt.lastAssistant?.timestamp === at;
}

/** An attempt with what the turn's messaging tools had sent before its model changed. */
export function withEarlierSends<T extends Sends>(runId: string, attempt: T): T {
  const said = turns.get(runId);
  return said
    ? {
        ...attempt,
        didSendViaMessagingTool: said.didSendViaMessagingTool || attempt.didSendViaMessagingTool,
        messagingToolSentTexts: [...said.messagingToolSentTexts, ...attempt.messagingToolSentTexts],
        messagingToolSentMediaUrls: [...said.messagingToolSentMediaUrls, ...attempt.messagingToolSentMediaUrls],
        messagingToolSentTargets: [...said.messagingToolSentTargets, ...attempt.messagingToolSentTargets],
      }
    : attempt;
}

/** The turn is over, or a new one starts: a scheduled job's turns share one run id. */
export function forgetSaidBeforeSwitch(runId: string): void {
  turns.delete(runId);
}
