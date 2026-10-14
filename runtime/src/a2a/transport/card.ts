/**
 * The agent card this instance serves at a share URL, and the decision about
 * what is in it.
 *
 * WHAT AN UNPAIRED CALLER LEARNS, AND WHY IT IS THIS LITTLE.
 *
 * 01 found and closed an existence oracle on the pairing route: a 409 for an
 * agent this instance does not publish told a stranger, one probe per name,
 * exactly which agents exist here. The fix was a decoy -- an unpublished id
 * answers with the same status, the same four fields and the same shape as a
 * published one, and nothing is recorded behind it. The share URL is the SAME
 * probe through a different door: `GET /__a2a__/agent/<id>` is one request per
 * guess, and a card that carried a name, a description or an avatar for a real
 * publication and nothing for a guess would hand back everything 01 removed.
 *
 * So this card is a PROTOCOL card, not a profile. It carries what a client has
 * to know to speak to the endpoint -- the interface URL, the binding, the
 * protocol version, the capabilities actually implemented and the versioned
 * Player One extension -- and nothing that varies with whether the id names anything.
 * `name` is the id the CALLER asked for, echoed exactly as 01's decoy echoes
 * `hostAgentId`; `description` is one fixed sentence. The card therefore needs
 * no store read at all, which is also what makes it free of a timing tell.
 *
 * THE DISPLAY NAME IS NOT MISSING, IT HAS AN OWNER. A peer learns what a shared
 * agent is called from 01's pairing STATUS reply, once a person has approved
 * (`A2aPairingStatusReply.displayName`), and the importer stores it on the
 * publication row. A second channel for one fact would be two owners, and this
 * one would be the unauthenticated one.
 *
 * ADVERTISE ONLY WHAT IS BUILT. `streaming` is true and is implemented.
 * `pushNotifications` is true because a paired host sends one: an importer that
 * puts an address on its send is told when a reply is ready after the stream
 * has ended (`late-reply-watch.ts`). The OPEN card (`open/card.ts`) says false,
 * because a visitor has no approved origin to be called back at.
 * `extendedAgentCard` is absent because there is no second card. An advertised
 * capability that is not built is a promise a peer will act on.
 *
 * `skills` HOLDS EXACTLY ONE ENTRY, AND IT IS THE SAME ENTRY FOR EVERY ID. It
 * used to be empty, which A2A 1.0 §5.7 forbids: a required array is non-empty,
 * so `skills: []` is an invalid card and a strict client is entitled to refuse
 * it. The fix cannot be a real skill list -- that is precisely the per-agent
 * fact the paragraphs above keep off this surface, and one card per publication
 * is the enumeration oracle 01 closed, rebuilt. So the entry describes the
 * ENDPOINT rather than the agent: every Player One publication offers the same one
 * thing over A2A, which is a conversation, and it says so in bytes that do not
 * vary with the id. A caller learns what it may send; it learns nothing about
 * what is behind the door.
 */

import type { AgentCard, AgentSkill } from "@a2a-js/sdk";
import { A2A_PLAYER_ONE_CARD_EXTENSION_URI, A2A_PLAYER_ONE_WIRE_VERSION } from "../wire/envelope.js";

/**
 * The A2A protocol version this endpoint speaks.
 *
 * The SDK's own `A2A_PROTOCOL_VERSION`, restated as a literal here ONLY because
 * this module must stay free of an SDK value import (see the file's note about
 * needing no store read and no SDK graph); `card.test.ts` compares it against
 * the SDK's constant, so the two cannot drift silently.
 */
export const A2A_CARD_PROTOCOL_VERSION = "1.0";

/** The binding this endpoint serves. JSON-RPC over POST, SSE for streaming. */
export const A2A_CARD_PROTOCOL_BINDING = "JSONRPC";

/**
 * The card's `version`, and it is the PROTOCOL SURFACE's version, not the
 * build's. `docs/access.md` keeps an instance's internals off an
 * unauthenticated surface, and a build stamp is the single most useful thing a
 * stranger can learn about a machine they are deciding whether to attack.
 */
export const A2A_CARD_SURFACE_VERSION = `1.${A2A_PLAYER_ONE_WIRE_VERSION}.0`;

/** One sentence, identical for every id, published or not. */
export const A2A_CARD_DESCRIPTION =
  "A Player One agent reached over A2A. Access is granted by human pairing; an unpaired caller is refused.";

/** What a message may be made of, in either direction. */
export const A2A_CARD_INPUT_MODES = ["text/plain"] as const;
export const A2A_CARD_OUTPUT_MODES = ["text/plain"] as const;

/**
 * The one skill every Player One publication advertises.
 *
 * A FIXED ENTRY, NOT A DESCRIPTION OF THE AGENT. `id`, `name`, `description`
 * and `tags` are constants of this module, so two ids produce identical bytes
 * and the card still needs no store read. `examples` is empty on purpose: an
 * example is the one field here that would tempt a future edit into saying what
 * a particular agent is for.
 *
 * The modes repeat the card's defaults rather than narrowing them, because a
 * skill that supported less than its own endpoint would be a second, quieter
 * answer to "what may I send".
 */
export const A2A_CARD_SKILL: AgentSkill = {
  id: "conversation",
  name: "Conversation",
  description:
    "Send a message and receive this agent's reply on the same task. What the agent is for, and what it can reach, is its operator's to disclose and is not published here.",
  tags: ["conversation"],
  examples: [],
  inputModes: [...A2A_CARD_INPUT_MODES],
  outputModes: [...A2A_CARD_OUTPUT_MODES],
  securityRequirements: [],
};

export type A2aAgentCardParams = {
  /** The share URL this request arrived at, which is also the RPC endpoint. */
  endpointUrl: string;
  /** The agent id the CALLER named. Echoed, never looked up. */
  requestedAgentId: string;
};

/**
 * Build the card.
 *
 * Every field is derived from the two parameters or from a constant above, so
 * two calls with the same arguments produce the same bytes whether or not the
 * id names a publication.
 */
export function buildA2aAgentCard(params: A2aAgentCardParams): AgentCard {
  return {
    name: params.requestedAgentId,
    description: A2A_CARD_DESCRIPTION,
    supportedInterfaces: [
      {
        url: params.endpointUrl,
        protocolBinding: A2A_CARD_PROTOCOL_BINDING,
        tenant: "",
        protocolVersion: A2A_CARD_PROTOCOL_VERSION,
      },
    ],
    provider: undefined,
    version: A2A_CARD_SURFACE_VERSION,
    capabilities: {
      streaming: true,
      pushNotifications: true,
      extensions: [
        {
          uri: A2A_PLAYER_ONE_CARD_EXTENSION_URI,
          description:
            "Player One's conversation envelope: message authorship, the peer's context echo and the causal-chain bound, under one versioned metadata key.",
          required: false,
          params: undefined,
        },
      ],
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: [...A2A_CARD_INPUT_MODES],
    defaultOutputModes: [...A2A_CARD_OUTPUT_MODES],
    // A fresh copy per call, so a caller that mutates what it was handed cannot
    // change the next caller's card -- which, on a surface whose whole promise
    // is "the same bytes for every id", would be the defect rather than a
    // tidiness point.
    skills: [{ ...A2A_CARD_SKILL, tags: [...A2A_CARD_SKILL.tags] }],
    signatures: [],
  };
}
