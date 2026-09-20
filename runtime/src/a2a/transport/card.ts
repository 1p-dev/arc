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
 * Easy extension -- and nothing that varies with whether the id names anything.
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
 * `pushNotifications` is false because nothing here sends one, and
 * `extendedAgentCard` is absent because there is no second card. An advertised
 * capability that is not built is a promise a peer will act on.
 *
 * `skills` IS EMPTY, deliberately. A skill list describes what an agent can do,
 * which is exactly the per-agent fact the paragraph above keeps off this
 * surface.
 */

import type { AgentCard } from "@a2a-js/sdk";
import { A2A_EASY_CARD_EXTENSION_URI, A2A_EASY_WIRE_VERSION } from "../wire/envelope.js";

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
export const A2A_CARD_SURFACE_VERSION = `1.${A2A_EASY_WIRE_VERSION}.0`;

/** One sentence, identical for every id, published or not. */
export const A2A_CARD_DESCRIPTION =
  "An Easy agent reached over A2A. Access is granted by human pairing; an unpaired caller is refused.";

/** What a message may be made of, in either direction. */
export const A2A_CARD_INPUT_MODES = ["text/plain"] as const;
export const A2A_CARD_OUTPUT_MODES = ["text/plain"] as const;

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
      pushNotifications: false,
      extensions: [
        {
          uri: A2A_EASY_CARD_EXTENSION_URI,
          description:
            "Easy's conversation envelope: message authorship, the peer's context echo and the causal-chain bound, under one versioned metadata key.",
          required: false,
          params: undefined,
        },
      ],
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: [...A2A_CARD_INPUT_MODES],
    defaultOutputModes: [...A2A_CARD_OUTPUT_MODES],
    skills: [],
    signatures: [],
  };
}
