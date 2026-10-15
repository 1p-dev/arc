/**
 * The card, and the two things it must never vary with.
 *
 * THE CASE THAT BITES is `the same bytes whatever id is asked for`: a card that
 * carried a name, a description or a skill list for a real publication and
 * something else for a guess is the existence oracle 01 closed on the pairing
 * route, arriving through the share URL instead.
 */

import { describe, expect, it } from "vitest";
import { buildA2aOpenCard } from "../open/card.js";
import { A2A_PLAYER_ONE_CARD_EXTENSION_URI } from "../wire/envelope.js";
import { A2A_CARD_PROTOCOL_VERSION, A2A_CARD_SKILL, A2A_CARD_SURFACE_VERSION, buildA2aAgentCard } from "./card.js";
import { loadA2aSdk } from "./sdk-load.js";

const endpointFor = (id: string): string => `https://host.example/__a2a__/agent/${id}`;
const ENDPOINT = endpointFor("general");

describe("the agent card", () => {
  it("differs between two ids only by the id the caller asked for", () => {
    // The endpoint URL carries the id because the CALLER put it there; every
    // other byte has to be identical, or one request per guess enumerates the
    // instance's agents.
    const card = (id: string): string =>
      JSON.stringify(buildA2aAgentCard({ endpointUrl: endpointFor(id), requestedAgentId: id }))
        .split(id)
        .join("<id>");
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
    // Built: a paired host tells an importer when a late reply is ready
    // (`late-reply-watch.ts`). The open card is a different builder and says no.
    expect(card.capabilities?.pushNotifications).toBe(true);
    expect(buildA2aOpenCard({ endpointUrl: ENDPOINT }).capabilities?.pushNotifications).toBe(false);
    expect(card.capabilities?.extendedAgentCard ?? false).toBe(false);
    expect(card.capabilities?.extensions?.map((extension) => extension.uri)).toEqual([
      A2A_PLAYER_ONE_CARD_EXTENSION_URI,
    ]);
    expect(card.securitySchemes).toEqual({});
  });

  it("offers one skill, and it describes the endpoint rather than the agent", () => {
    // THE CASE THAT BITES the other way. `skills` must be non-empty to be a
    // valid card, and the temptation from here is to fill it with what the
    // agent can do -- which is the per-agent fact that makes one card per
    // publication an enumeration oracle. The bytes are a constant of the
    // module, so two ids cannot differ.
    const skills = (id: string) => buildA2aAgentCard({ endpointUrl: endpointFor(id), requestedAgentId: id }).skills;
    expect(skills("general")).toHaveLength(1);
    expect(JSON.stringify(skills("general"))).toBe(JSON.stringify(skills("a-name-nobody-has-published")));
    expect(skills("general")[0]?.id).toBe(A2A_CARD_SKILL.id);
    // Nothing in it names an agent, a project or this instance.
    expect(JSON.stringify(skills("general"))).not.toContain("general");
  });

  it("hands each caller its own arrays, so one caller cannot edit the next one's card", () => {
    const first = buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" });
    first.skills[0]?.tags.push("leaked");
    first.skills.push({ ...A2A_CARD_SKILL });
    const second = buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" });
    expect(second.skills).toHaveLength(1);
    expect(second.skills[0]?.tags).toEqual(A2A_CARD_SKILL.tags);
  });

  it("holds no empty array where A2A 1.0 section 5.7 requires one to be non-empty", async () => {
    // WHAT THIS CHECKS, AND WHAT IT CANNOT. `@a2a-js/sdk` 1.1.0 ships no JSON
    // schema and no `validateAgentCard`, so there is no published validator to
    // run the card through; what it does ship is the generated codec every peer
    // reads the card with. So this puts the card through THAT -- a peer cannot
    // see a field the codec drops -- and then asserts the one structural rule
    // the codec does not express: section 5.7's required arrays are non-empty.
    // `examples` is not among them, which is why it is absent below.
    const sdk = await loadA2aSdk();
    const restored = sdk.AgentCard.fromJSON(
      sdk.AgentCard.toJSON(buildA2aAgentCard({ endpointUrl: ENDPOINT, requestedAgentId: "general" })),
    );
    expect(restored.skills.length).toBeGreaterThan(0);
    expect(restored.defaultInputModes.length).toBeGreaterThan(0);
    expect(restored.defaultOutputModes.length).toBeGreaterThan(0);
    expect(restored.supportedInterfaces.length).toBeGreaterThan(0);
    for (const skill of restored.skills) {
      expect(skill.id.length).toBeGreaterThan(0);
      expect(skill.name.length).toBeGreaterThan(0);
      expect(skill.description.length).toBeGreaterThan(0);
      expect(skill.tags.length, `skill ${skill.id} has no tags`).toBeGreaterThan(0);
    }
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
    expect(restored.capabilities?.extensions?.[0]?.uri).toBe(A2A_PLAYER_ONE_CARD_EXTENSION_URI);
  });
});
