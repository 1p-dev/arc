import { describe, expect, it } from "vitest";
import { normalizeTeamChatRecord, normalizeTeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_VERSION,
  readPlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { isRemoteHumanAuthor, toTeamChatRemoteAuthor } from "./authorship.js";

/**
 * Turning a peer's claim about who spoke into something the UI may render.
 *
 * The case that BITES is `a peer cannot name its own peer id`. The id is what
 * scopes a display name to the connection that vouched for it, so a peer that
 * could supply it could present itself under another connection's identity and
 * borrow whatever trust an operator has attached to that one. It is not a field
 * of the envelope at all, which is stronger than validating it.
 *
 * The pins beside it: an unreadable envelope degrades to an honest remote agent
 * rather than an invented person, and the author kind changes presentation and
 * nothing else.
 */

const PEER = "peer-acme";

function envelopeWith(author: unknown, version = A2A_PLAYER_ONE_WIRE_VERSION) {
  return readPlayerOneWireEnvelope({ [A2A_PLAYER_ONE_METADATA_KEY]: { v: version, author } });
}

describe("remote authorship", () => {
  // THE ONE THAT BITES.
  it("a peer cannot name its own peer id", () => {
    // Even when the peer puts one in its envelope, the block is built from the
    // authenticated request's id and the envelope's is never read.
    const envelope = readPlayerOneWireEnvelope({
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "human", displayName: "Dana", peerId: "peer-somebody-else" },
      },
    });
    expect(toTeamChatRemoteAuthor({ envelope, peerId: PEER, publishedAgentName: "Rae" })).toEqual({
      kind: "human",
      displayName: "Dana",
      peerId: PEER,
    });
  });

  it("degrades to an honest remote agent, never to a person and never to the operator", () => {
    for (const envelope of [
      envelopeWith(undefined),
      envelopeWith({ kind: "human" }),
      envelopeWith({ kind: "operator", displayName: "Dana" }),
      envelopeWith({ kind: "human", displayName: "Dana" }, A2A_PLAYER_ONE_WIRE_VERSION + 1),
    ]) {
      expect(toTeamChatRemoteAuthor({ envelope, peerId: PEER, publishedAgentName: "Rae" })).toEqual({
        kind: "agent",
        displayName: "Rae",
        peerId: PEER,
      });
    }
  });

  it("carries a locally resolved avatar and never a remote one", () => {
    // The input is a LOCAL reference; nothing here reads a URL off the wire.
    const envelope = envelopeWith({ kind: "human", displayName: "Dana" });
    expect(
      toTeamChatRemoteAuthor({ envelope, peerId: PEER, publishedAgentName: "Rae", avatarRef: "peer-acme/dana" })
        .avatarRef,
    ).toBe("peer-acme/dana");
    expect(toTeamChatRemoteAuthor({ envelope, peerId: PEER, publishedAgentName: "Rae" }).avatarRef).toBeUndefined();
  });

  it("survives the record's own normaliser, which is what a reload reads", () => {
    const remoteAuthor = toTeamChatRemoteAuthor({
      envelope: envelopeWith({ kind: "human", displayName: "Dana" }),
      peerId: PEER,
      publishedAgentName: "Rae",
    });
    const record = normalizeTeamChatRecord({
      threadId: "t1",
      fromAgentId: "acme-researcher",
      fromSessionKey: "agent:acme-researcher:main",
      toAgentId: "wanda",
      deliveryMode: "wake",
      direction: "incoming",
      remoteAuthor,
    });
    expect(record?.remoteAuthor).toEqual(remoteAuthor);
    // The local ids stay local: a peer's spelling never enters our namespace.
    expect(record?.fromAgentId).toBe("acme-researcher");
  });

  it("refuses half an attribution rather than rendering it", () => {
    for (const value of [
      undefined,
      {},
      { kind: "human", displayName: "Dana" },
      { kind: "human", peerId: PEER },
      { kind: "ghost", displayName: "Dana", peerId: PEER },
      { kind: "human", displayName: "   ", peerId: PEER },
    ]) {
      expect(normalizeTeamChatRemoteAuthor(value)).toBeUndefined();
    }
  });

  it("uses the author kind for presentation and nothing else", () => {
    const human = toTeamChatRemoteAuthor({
      envelope: envelopeWith({ kind: "human", displayName: "Dana" }),
      peerId: PEER,
      publishedAgentName: "Rae",
    });
    const agent = toTeamChatRemoteAuthor({
      envelope: envelopeWith({ kind: "agent", displayName: "Rae" }),
      peerId: PEER,
      publishedAgentName: "Rae",
    });
    expect(isRemoteHumanAuthor(human)).toBe(true);
    expect(isRemoteHumanAuthor(agent)).toBe(false);
    expect(isRemoteHumanAuthor(undefined)).toBe(false);
  });

  it("writes a person whose instance sent the role for want of a name as Remote Operator, and a claimed name as claimed", () => {
    // The row is what the page and the model both read, so it is said once,
    // here. "Operator" beside the other person's words, in a product whose own
    // person is the operator, was "confusion as to who wrote what".
    const unnamed = toTeamChatRemoteAuthor({
      envelope: envelopeWith({ kind: "human", displayName: "Operator" }),
      peerId: PEER,
      publishedAgentName: "Researcher",
    });
    expect(unnamed).toMatchObject({ kind: "human", displayName: "Remote Operator", peerId: PEER });

    const named = toTeamChatRemoteAuthor({
      envelope: envelopeWith({ kind: "human", displayName: "Dana" }),
      peerId: PEER,
      publishedAgentName: "Researcher",
    });
    expect(named.displayName).toBe("Dana");
  });
});
