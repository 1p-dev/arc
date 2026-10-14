/**
 * The card an OPEN publication serves, which is a second builder and not a flag
 * on the paired one.
 *
 * WHY IT MAY SAY MORE THAN THE PAIRED CARD. `transport/card.ts` is deliberately
 * blank -- one fixed skill, a fixed sentence, the caller's own id echoed back --
 * because its URL is `/__a2a__/agent/<hostAgentId>`, which is guessable, so a
 * card that varied per agent would be the enumeration oracle section 01 closed.
 * This card's URL contains a 256-bit token. Possession of it is already the
 * operator's deliberate disclosure, so the card carries the display name, the
 * description and the skills the operator WROTE FOR THE PEOPLE THEY ARE SHARING
 * WITH -- the same authored-for-the-share profile the human share card uses, and
 * never the private agent id or anything read live off the agent's own config.
 *
 * AN UNKNOWN TOKEN GETS THE NEUTRAL CARD, byte for byte the same as a known one
 * would get if the operator had written nothing. The endpoint must not be an
 * oracle for which tokens exist, which is the same property the share route
 * already holds and the same reason `{nas}` probed five made-up tokens against
 * it and got identical bytes each time.
 *
 * WHAT IS NOT HERE, AND EACH FOR A REASON.
 *   - No build version: `version` is the protocol surface's, because a build
 *     stamp is the most useful thing a stranger learns about a machine they are
 *     deciding whether to attack (`docs/access.md`).
 *   - No Player One conversation extension. It is not required of an open caller and
 *     nothing reads it from one, and advertising an extension an implementer
 *     might then implement would be a Player One-specific requirement arriving by
 *     the back door.
 *   - `pushNotifications` unset, so the four configuration operations refuse,
 *     which is what A2A section 3.3.4 requires and what keeps this endpoint out
 *     of the SSRF and amplification role the specification warns webhooks put a
 *     server in.
 *   - No security scheme and no security requirement, which is how a card is
 *     understood to say "no authentication". That is an OpenAPI convention
 *     rather than an A2A statement, and the honest note is in the design.
 *
 * THE CARD CONTAINS THE CREDENTIAL, unavoidably: `supportedInterfaces[0].url`
 * IS the endpoint, and the endpoint is the token. An implementer who registers
 * this card with a public registry has published the credential, and the
 * developer page says so in one sentence. That is the fact the token's own
 * handling is built around, and it is the reason this module takes the endpoint
 * URL as a parameter rather than deriving it: the caller decides what is safe
 * to put in it.
 */

import type { AgentCard, AgentSkill } from "@a2a-js/sdk";
import { A2A_NEUTRAL_SHARE_NAME } from "../profile/share-profile.js";

/** The protocol version this endpoint speaks, as the paired card declares it. */
export const A2A_OPEN_CARD_PROTOCOL_VERSION = "1.0";
export const A2A_OPEN_CARD_PROTOCOL_BINDING = "JSONRPC";
export const A2A_OPEN_CARD_SURFACE_VERSION = "1.0.0";

/** What a message may be made of. Text until a later section gives this files. */
export const A2A_OPEN_CARD_INPUT_MODES = ["text/plain"] as const;
export const A2A_OPEN_CARD_OUTPUT_MODES = ["text/plain"] as const;

/** The sentence an operator who wrote none gets, and an unknown token gets. */
export const A2A_OPEN_CARD_NEUTRAL_DESCRIPTION = "An agent you can talk to.";

/**
 * The skill every open card carries when the operator listed none.
 *
 * A2A 1.0 section 5.7 makes `skills` a required array and requires a required
 * array to hold at least one element, so an empty list is an invalid card a
 * strict client may refuse. This is the floor, not a description of the agent.
 */
export const A2A_OPEN_CARD_DEFAULT_SKILL: AgentSkill = {
  id: "conversation",
  name: "Conversation",
  description: "Send a message and receive this agent's reply on the same task.",
  tags: ["conversation"],
  examples: [],
  inputModes: [...A2A_OPEN_CARD_INPUT_MODES],
  outputModes: [...A2A_OPEN_CARD_OUTPUT_MODES],
  securityRequirements: [],
};

export type A2aOpenCardProfile = {
  /** The name the operator authored FOR THE SHARE. */
  displayName?: string;
  /** The description they authored for the same people. */
  description?: string;
};

export type A2aOpenCardParams = {
  /** The endpoint this request arrived at. It contains the token. */
  endpointUrl: string;
  /**
   * The operator's authored profile, or absent for an unknown token.
   *
   * Absent and "present but empty" produce the SAME bytes, which is what keeps
   * the endpoint from answering "this token is real" through the card.
   */
  profile?: A2aOpenCardProfile;
};

/** Trimmed, or undefined when there is nothing an operator actually wrote. */
function authored(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function buildA2aOpenCard(params: A2aOpenCardParams): AgentCard {
  return {
    name: authored(params.profile?.displayName) ?? A2A_NEUTRAL_SHARE_NAME,
    description: authored(params.profile?.description) ?? A2A_OPEN_CARD_NEUTRAL_DESCRIPTION,
    supportedInterfaces: [
      {
        url: params.endpointUrl,
        protocolBinding: A2A_OPEN_CARD_PROTOCOL_BINDING,
        // EMPTY, AND THE DESIGN ASKED FOR ABSENT. Section 8.3.2 has a client
        // echo the declared value and omit the field when the interface sets
        // none, so the design says this should be absent rather than `""`. The
        // pinned SDK's own type makes `tenant` a required `string`, so absent
        // does not typecheck and there is no way to express "no tenant" through
        // it. Empty is what the paired card sends, so the two agree; the
        // divergence from the specification is the SDK's and is recorded here
        // rather than papered over with a cast.
        tenant: "",
        protocolVersion: A2A_OPEN_CARD_PROTOCOL_VERSION,
      },
    ],
    provider: undefined,
    version: A2A_OPEN_CARD_SURFACE_VERSION,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [],
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: [...A2A_OPEN_CARD_INPUT_MODES],
    defaultOutputModes: [...A2A_OPEN_CARD_OUTPUT_MODES],
    // A fresh copy per call, so a caller that mutates what it was handed cannot
    // change the next caller's card.
    skills: [{ ...A2A_OPEN_CARD_DEFAULT_SKILL, tags: [...A2A_OPEN_CARD_DEFAULT_SKILL.tags] }],
    signatures: [],
  };
}
