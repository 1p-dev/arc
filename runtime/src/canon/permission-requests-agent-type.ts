/**
 * The words of a `tools` permission request that changes an agent's type
 * (`profile`): the card's question and what the asking agent is told. The
 * vocabulary is `agent-types.ts`; the request itself is
 * `permission-requests.ts`.
 */

import { AGENT_TYPE_NOUNS, type ChangeableAgentType } from "./agent-types.js";

type Parties = { requester: string; target: string; self: boolean };

/** "Nova asks to make Helper a coding agent", or "Nova asks to become a coding agent". */
export function describeAgentTypeRequest(parties: Parties, profile: ChangeableAgentType): string {
  const noun = AGENT_TYPE_NOUNS[profile];
  return parties.self
    ? `${parties.requester} asks to become ${noun}`
    : `${parties.requester} asks to make ${parties.target} ${noun}`;
}

/** What the asking agent is told once the operator answered, or nobody did. */
export function describeAgentTypeRequestOutcome(
  parties: Parties,
  profile: ChangeableAgentType,
  status: "approved" | "denied" | "expired",
): string {
  const noun = AGENT_TYPE_NOUNS[profile];
  const who = parties.self ? "you" : parties.target;
  switch (status) {
    case "approved":
      return `The operator approved your request: ${who} ${parties.self ? "are" : "is"} now ${noun}, from the next message. Continue the task.`;
    case "denied":
      return `The operator said no to making ${who} ${noun}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to make ${who} ${noun} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}
