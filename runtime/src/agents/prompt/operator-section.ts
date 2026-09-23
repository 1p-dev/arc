/**
 * What every agent's prompt says about the operator, from their card.
 *
 * WHO SEES WHAT (the design agreed on 2026-09-23 that retires USER.md, and
 * the coordinator's ruling of 2026-09-24 on the zone):
 *   - a non-sandboxed agent in the operator's own chats gets the card's notes
 *     for agents, under `About the operator`, where USER.md used to sit, and
 *     one line naming the zone to give the operator local times in: the
 *     card's, else the browser's, marked as a hint, never the server's. Its
 *     per-turn time line is printed in that zone too;
 *   - a sandboxed agent, and any agent in a chat somebody on another instance
 *     started, gets the operator's name only: no notes, no zone line, and a
 *     per-turn time line in UTC as before. Where the operator is would tell a
 *     customer-facing agent, and whoever is typing to it, where they live.
 *
 * `withholdsOperatorFacts` is the one rule for which turns are the second
 * kind; the prompt builder and every per-turn time line read it.
 *
 * Both are read through `infra/operator-card-facts.ts` and
 * `infra/operator-time-zone.ts`, which the gateway primes at boot, so a
 * process that never did renders nothing here and opens no store. Nothing is
 * rendered for an empty card, so an instance with no notes and no name pays
 * no tokens for it.
 */

import { resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import { readOperatorCardFacts } from "../../infra/operator-card-facts.js";
import { resolveOperatorTimeZone } from "../../infra/operator-time-zone.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { renderPromptFileBlock } from "./file-blocks.js";

/**
 * Does this turn get the operator's name only? True for a sandboxed agent and
 * for a chat somebody on another instance started (`resolveA2aHostedTurn`,
 * which answers "hosted" when its store will not read). The agent is the one
 * given, else the session key's.
 */
export function withholdsOperatorFacts(params: { agentId?: string; sessionKey?: string }): boolean {
  const sessionKey = params.sessionKey?.trim() || undefined;
  const agentId = params.agentId?.trim() || (sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  return Boolean((agentId && isAgentJailed(agentId)) || (sessionKey && resolveA2aHostedTurn(sessionKey)));
}

/**
 * The zone a turn's per-turn time line is printed in: the operator's for a
 * turn that may know it, else undefined, which prints UTC.
 */
export function operatorTimeZoneForTurn(params: { agentId?: string; sessionKey?: string }): string | undefined {
  return withholdsOperatorFacts(params) ? undefined : resolveOperatorTimeZone()?.timeZone;
}

/** The heading the card's notes sit under in a non-sandboxed agent's prompt. */
export const OPERATOR_NOTES_BLOCK_LABEL = "About the operator";

/** The heading of the name-only block. */
export const OPERATOR_NAME_BLOCK_LABEL = "Operator";

export type OperatorPromptScope = "notes" | "name-only";

/** The operator's block for this turn, as a prompt file block, or "". */
export function buildOperatorPromptBlock(scope: OperatorPromptScope): string {
  const facts = readOperatorCardFacts();
  const name = facts?.name;
  if (scope === "name-only") {
    return name ? renderPromptFileBlock(OPERATOR_NAME_BLOCK_LABEL, `The operator of this instance is ${name}.`) : "";
  }
  const notes = facts?.agentNotes?.trim();
  if (!notes) {
    return name
      ? renderPromptFileBlock(
          OPERATOR_NOTES_BLOCK_LABEL,
          `The operator is ${name}. Keep what they tell you about themselves with \`operator_notes\`.`,
        )
      : "";
  }
  const lead = `${name ? `The operator is ${name}. ` : ""}These notes about them are on their contact card and shared by every agent here; keep them current with \`operator_notes\`.`;
  return renderPromptFileBlock(OPERATOR_NOTES_BLOCK_LABEL, `${lead}\n\n${notes}`);
}

/** The base prompt's time zone line, or "" when the operator's zone is not known. */
export function buildOperatorTimeZoneLine(): string {
  const zone = resolveOperatorTimeZone();
  if (!zone) {
    return "";
  }
  return zone.source === "card"
    ? `Please use local times for the operator: ${zone.timeZone}`
    : `Please use local times for the operator: ${zone.timeZone} (their browser's zone, a hint not yet confirmed on their card)`;
}
