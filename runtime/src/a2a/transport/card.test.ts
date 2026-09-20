/**
 * The card, and the two things it must never vary with.
 *
 * THE CASE THAT BITES is `the same bytes whatever id is asked for`: a card that
 * carried a name, a description or a skill list for a real publication and
 * something else for a guess is the existence oracle 01 closed on the pairing
 * route, arriving through the share URL instead.
 */

import { describe, expect, it } from "vitest";
import { A2A_CARD_PROTOCOL_VERSION, A2A_CARD_SURFACE_VERSION, buildA2aAgentCard } from "./card.js";
import { loadA2aSdk } from "./sdk-load.js";
import { A2A_EASY_CARD_EXTENSION_URI } from "../wire/envelope.js";

const endpointFor = (id: string): string => `https://host.example/__a2a__/agent/${id}`;
const ENDPOINT = endpointFor("general");

describe("the agent card", () => {
  it("differs between two ids only by the id the caller asked for", () => {
    // The endpoint URL carries the id because the CALLER put it there; every
    // other byte has to be identical, or one request per guess enumerates the
    // instance's agents.
    const card = (id: string): string =>
      JSON.stringify(buildA2aAgentCard({ endpointUrl: endpointFor(id), requestedAgentId: id })).split(id).join("<id>");
    expect(card("general")).toBe(card("finance-bot"));
    expect(card("general")).toBe(card("a-name-nobody-has-published"));
  });

  it("speaks the protocol version the SDK does", async () => {
    const sdk = await loadA2aSdk();
    void sdk;
    const { A2A_PROTOCOL_VERSION } = await import("@a2a-js/sdk");
    expect(A2A_CARD_PROTOCOL_VERSION).toBe(A2A_PROTOCOL_VERSION);
  });

  it("advertises only what is built", () => {
    const card = buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" });
    expect(card.capabilities?.streaming).toBe(true);
    expect(card.capabilities?.pushNotifications).toBe(false);
    expect(card.capabilities?.extendedAgentCard ?? false).toBe(false);
    expect(card.capabilities?.extensions?.map((extension) => extension.uri)).toEqual([A2A_EASY_CARD_EXTENSION_URI]);
    expect(card.skills).toEqual([]);
    expect(card.securitySchemes).toEqual({});
  });

  it("carries the protocol surface's version, never the build's", () => {
    const card = buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" });
    expect(card.version).toBe(A2A_CARD_SURFACE_VERSION);
    expect(card.provider).toBeUndefined();
  });

  it("survives the SDK's own serialisation, which is how a peer will read it", async () => {
    const sdk = await loadA2aSdk();
    const card = buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" });
    const restored = sdk.AgentCard.fromJSON(sdk.AgentCard.toJSON(card));
    expect(restored.supportedInterfaces[0]?.url).toBe(ENDPOINT);
    expect(restored.supportedInterfaces[0]?.protocolBinding).toBe("JSONRPC");
    expect(restored.capabilities?.extensions?.[0]?.uri).toBe(A2A_EASY_CARD_EXTENSION_URI);
  });
});
