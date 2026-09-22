/**
 * "Is this chat a conversation on a public link?", asked where a turn starts.
 *
 * The tool allow-list and the force-loaded skills of a turn are decided when
 * the turn is built, off the durable queue, seconds or minutes after the HTTP
 * request that admitted the message. Nothing from that request is still in
 * hand, so the question is asked of the STORE, by the chat's session key: the
 * conversation row this chat hosts, and whether the grant behind it is the
 * reserved `@open` one.
 *
 * IT FAILS TOWARDS THE PUBLIC. A hosted conversation whose grant row cannot be
 * read is treated as open, because the narrower tool list is the safe answer to
 * "we do not know who this was". An ENDED conversation still answers: a turn
 * queued before a link was closed or rotated runs after it, and it is still a
 * stranger's turn.
 *
 * Which chat is hosted at all is `conversation/hosted-turn.ts`'s answer, and
 * the per-turn cost it keeps for every other chat on the instance is one string
 * split. Whose grant is behind the row is its answer too
 * (`resolveA2aHostedAdmission`), because the chat's crossing asks the same
 * question; this module adds only the publication's switch.
 */

import { resolveA2aHostedAdmission } from "../conversation/hosted-turn.js";
import { getA2aOpenPublication } from "./store.js";

export type A2aOpenTurn = {
  /** The publication's switch for the seven tools an open turn is denied. */
  restoreWithheldTools: boolean;
};

/** The skill that tells a jailed agent to call `suggestion_record`. */
export const A2A_OPEN_WITHHELD_SKILL = "sandbox-remember";

export function resolveA2aOpenTurn(sessionKey: string | null | undefined): A2aOpenTurn | null {
  // Whose grant is behind the chat is `hosted-turn.ts`'s one answer, which the
  // chat's crossing reads too.
  const admission = resolveA2aHostedAdmission(sessionKey);
  if (!admission || admission.kind === "connection") {
    return null;
  }
  if (admission.kind === "unknown") {
    // The store would not say whose chat this is: the narrow answer.
    return { restoreWithheldTools: false };
  }
  try {
    return {
      restoreWithheldTools: getA2aOpenPublication(admission.grant.publicationId)?.restoreWithheldTools === true,
    };
  } catch {
    // A store that will not read, on a chat shaped like a hosted conversation:
    // the narrow answer, never "not open".
    return { restoreWithheldTools: false };
  }
}

/**
 * The force-loaded skills of a turn on a public link.
 *
 * The other half of the tool decision, tied to the same fact so the two cannot
 * disagree: `sandbox-remember` tells the model that `suggestion_record` is the
 * one place it writes anything durable and to use it "aggressively". Leave it
 * loaded without the tool and every open turn carries a forceful instruction to
 * call something it does not have, and improvises in front of the public.
 */
export function a2aOpenTurnForceLoadedSkills(openTurn: A2aOpenTurn | null, forceLoaded: readonly string[]): string[] {
  return openTurn && !openTurn.restoreWithheldTools
    ? forceLoaded.filter((name) => name !== A2A_OPEN_WITHHELD_SKILL)
    : [...forceLoaded];
}
