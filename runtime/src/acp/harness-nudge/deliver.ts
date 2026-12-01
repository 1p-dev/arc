/**
 * The door a memory nudge takes into a coding harness's running turn (memory-nudge step C): the harness's own steer,
 * through the ACP manager (`AcpSessionManager.steerTurn`), which steers it in and has the turn write its chat row in
 * place. The row is a typed system notice (`system-notice`, source `harness-nudge`), drawn as Arc's strip in the chat
 * (the Arc lead, 30 Nov 2026: the harness read it, so a person reading its chat sees what steered it), never as a
 * message of the operator's or its lead's.
 *
 * Unlike `harness-steer.ts`, it asks nothing of a sender (its turn origin, the "Let my agents use it" switch): there is
 * no sender. What it carries is the rule table's fixed text (`rules.ts`), the counts it names aside, and it only ever
 * joins a turn already running, so it reaches nothing a turn of Arc's did not already reach.
 */

import { loadConfig } from "../../config/config.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { getAcpSessionManager } from "../control-plane/manager.js";
import type { AcpSteerOutcome } from "../runtime/types.js";
import type { HarnessNudge } from "./engine.js";

/** The source a nudge's chat row carries: the chat draws it as a notice strip (`ui/.../thread/cards.tsx`). */
export const HARNESS_NUDGE_SOURCE = "harness-nudge";

/** The chat row of a nudge the turn took. */
export function harnessNudgeRow(nudge: Pick<HarnessNudge, "rule" | "chatText">, now?: number) {
  return buildSystemEntryMessage({
    type: "system-notice",
    text: nudge.chatText,
    data: { source: HARNESS_NUDGE_SOURCE, rule: nudge.rule },
    ...(now !== undefined ? { now } : {}),
  });
}

export async function deliverHarnessNudge(nudge: HarnessNudge): Promise<AcpSteerOutcome> {
  return await getAcpSessionManager().steerTurn({
    cfg: loadConfig(),
    sessionKey: nudge.sessionKey,
    text: nudge.harnessText,
    row: harnessNudgeRow(nudge) as unknown as Record<string, unknown>,
  });
}
