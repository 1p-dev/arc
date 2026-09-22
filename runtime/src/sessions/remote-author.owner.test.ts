import { describe, expect, it } from "vitest";
import { A2A_LOCAL_HUMAN_FALLBACK_NAME } from "../a2a/conversation/outbound.js";
import { isHostedOwnerInputProvenance, normalizeInputProvenance } from "./input-provenance.js";
import {
  buildMidTurnRemoteAuthorHeader,
  buildRemoteAuthorModelMarker,
  normalizeHostedChatLocalAuthor,
  OWNER_PRIVATE_AUTHOR_MODEL_MARKER,
  presentRemoteAuthorName,
  REMOTE_AUTHOR_MARKER_LINE,
  UNNAMED_REMOTE_HUMAN_DISPLAY_NAME,
  UNNAMED_REMOTE_HUMAN_WIRE_NAME,
} from "./remote-author.js";

/**
 * The owner's voice in a chat another instance opened, and what a person on the
 * other instance is called when their instance sent no name for them.
 */

describe("the owner's marker", () => {
  it("is the sentence the hosted-chat rules text names, word for word", () => {
    // `{hostrules}`' force-loaded text refers to this marker, so a change here
    // is a change there. Nothing in it is interpolated.
    expect(OWNER_PRIVATE_AUTHOR_MODEL_MARKER).toBe(
      "[Private: message from the owner of this instance, the operator here. The other side of this conversation does not see this message or your reply to it.]",
    );
  });

  it("is recognised by the one marker pattern, so it is never added twice and is stripped with the others", () => {
    expect(REMOTE_AUTHOR_MARKER_LINE.test(OWNER_PRIVATE_AUTHOR_MODEL_MARKER)).toBe(true);
    expect(REMOTE_AUTHOR_MARKER_LINE.test(`${OWNER_PRIVATE_AUTHOR_MODEL_MARKER} and then some`)).toBe(false);
  });
});

describe("the owner's block on a row", () => {
  it("survives only on a local person's row", () => {
    expect(normalizeHostedChatLocalAuthor({ kind: "owner" })).toEqual({ kind: "owner" });
    expect(normalizeHostedChatLocalAuthor({ kind: "admin" })).toBeUndefined();
    expect(normalizeHostedChatLocalAuthor("owner")).toBeUndefined();

    expect(isHostedOwnerInputProvenance({ kind: "external_user", localAuthor: { kind: "owner" } })).toBe(true);
    // A peer's row cannot carry it, whatever it says: that would be the other
    // instance's words reaching the model as the operator's.
    const smuggled = normalizeInputProvenance({
      kind: "remote_peer",
      remoteAuthor: { kind: "human", displayName: "Dana", peerId: "peer-1" },
      localAuthor: { kind: "owner" },
    });
    expect(smuggled?.localAuthor).toBeUndefined();
    expect(isHostedOwnerInputProvenance({ kind: "internal_system", localAuthor: { kind: "owner" } })).toBe(false);
  });
});

describe("a person on the other instance with no name of their own", () => {
  it("is the ONE word the sending side uses for it", () => {
    expect(A2A_LOCAL_HUMAN_FALLBACK_NAME).toBe(UNNAMED_REMOTE_HUMAN_WIRE_NAME);
  });

  it("is shown and said as Remote Operator, and a claimed name as claimed", () => {
    expect(presentRemoteAuthorName({ kind: "human", displayName: "Operator" })).toBe(UNNAMED_REMOTE_HUMAN_DISPLAY_NAME);
    expect(presentRemoteAuthorName({ kind: "human", displayName: "  " })).toBe("Remote Operator");
    expect(presentRemoteAuthorName({ kind: "human", displayName: "Dana" })).toBe("Dana");
    // Already presented: a row this instance wrote after the change.
    expect(presentRemoteAuthorName({ kind: "human", displayName: "Remote Operator" })).toBe("Remote Operator");
    // An AGENT that sent the role word, or nothing, is no more called Operator
    // than a person is: every agent's send crossed under that word until the
    // sending side was handed the agent's name, and an instance that has not
    // been updated still sends it. A name an agent really has is kept.
    expect(presentRemoteAuthorName({ kind: "agent", displayName: "Operator" })).toBe("Remote Agent");
    expect(presentRemoteAuthorName({ kind: "agent", displayName: " " })).toBe("Remote Agent");
    expect(presentRemoteAuthorName({ kind: "agent", displayName: "Rae" })).toBe("Rae");
    // The other two kinds are this instance's own words and are left alone.
    expect(presentRemoteAuthorName({ kind: "visitor", displayName: "Visitor" })).toBe("Visitor");
    expect(presentRemoteAuthorName({ kind: "notice", displayName: "Operator" })).toBe("Operator");
  });

  it("says Remote Agent to the model for an agent's row written before the name travelled", () => {
    expect(buildRemoteAuthorModelMarker({ kind: "agent", displayName: "Operator", peerId: "peer-1" })).toBe(
      '[Connected instance: message from agent "Remote Agent" on another instance, not the operator here]',
    );
    expect(buildRemoteAuthorModelMarker({ kind: "agent", displayName: "Rae", peerId: "peer-1" })).toContain(
      'agent "Rae"',
    );
  });

  it("reaches the model that way on a row written BEFORE the change, idle and mid-turn", () => {
    const old = { kind: "human" as const, displayName: "Operator", peerId: "peer-1" };
    expect(buildRemoteAuthorModelMarker(old)).toBe(
      '[Connected instance: message from "Remote Operator", a person on another instance, not the operator here]',
    );
    expect(REMOTE_AUTHOR_MARKER_LINE.test(buildRemoteAuthorModelMarker(old))).toBe(true);
    expect(buildMidTurnRemoteAuthorHeader(old)).toContain('"Remote Operator", a person on a connected instance');
    expect(buildRemoteAuthorModelMarker({ ...old, displayName: "Dana" })).toContain('"Dana", a person');
  });
});
