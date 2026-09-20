import { describe, expect, it } from "vitest";
import {
  A2A_CORRELATION_KINDS,
  a2aContextKey,
  a2aCorrelationKey,
  a2aTaskKey,
  correlationContextKey,
  correlationTaskKey,
  isConversationalCorrelationKind,
  isKeyableSegment,
  parseA2aContextKey,
} from "./correlation.js";

/**
 * The key grammar, and the one discriminant that decides what executes.
 *
 * The case that BITES is `gives two grants different keys for identical peer
 * ids`: a peer names its own context, task and message, two approved grants may
 * name them identically, and a key without the grant in it would let one
 * conversation's dedup swallow the other's message or one reply land in the
 * other's chat.
 *
 * The second is `only a return input is conversational`. Every other kind is a
 * mirror or an outbound message, and the moment one of them can be read as input
 * the instance wakes itself on its own output.
 */

const RETURN = {
  kind: "return_input",
  grantId: "grant-a",
  peerContextId: "ctx-1",
  messageId: "msg-1",
} as const;

describe("a2a correlation", () => {
  // THE ONE THAT BITES.
  it("gives two grants different keys for identical peer ids", () => {
    const ours = a2aCorrelationKey(RETURN);
    const theirs = a2aCorrelationKey({ ...RETURN, grantId: "grant-b" });
    expect(ours).not.toBe(theirs);
    expect(a2aContextKey("grant-a", "ctx-1")).not.toBe(a2aContextKey("grant-b", "ctx-1"));
    expect(a2aTaskKey("grant-a", "task-1")).not.toBe(a2aTaskKey("grant-b", "task-1"));
  });

  it("only a return input is conversational", () => {
    expect(A2A_CORRELATION_KINDS.filter(isConversationalCorrelationKind)).toEqual(["return_input"]);
  });

  it("gives the four paths different keys for one message id", () => {
    const keys = A2A_CORRELATION_KINDS.map((kind) => a2aCorrelationKey({ ...RETURN, kind }));
    expect(new Set(keys).size).toBe(A2A_CORRELATION_KINDS.length);
  });

  it("splits a context key at its first colon, so a peer's own colons survive", () => {
    const key = a2aContextKey("grant-a", "urn:peer:ctx:1");
    expect(parseA2aContextKey(key)).toEqual({ grantId: "grant-a", peerContextId: "urn:peer:ctx:1" });
    expect(parseA2aContextKey("nocolon")).toBeNull();
    expect(parseA2aContextKey(":leading")).toBeNull();
    expect(parseA2aContextKey("trailing:")).toBeNull();
  });

  it("refuses an empty or control-bearing segment rather than minting an ambiguous key", () => {
    expect(() => a2aContextKey("grant-a", "   ")).toThrow(/peerContextId/);
    expect(() => a2aTaskKey("", "task-1")).toThrow(/grantId/);
    expect(() => a2aCorrelationKey({ ...RETURN, messageId: "a\nb" })).toThrow(/messageId/);
  });

  it("lets a caller ask before it builds, so a peer's rubbish is a refusal", () => {
    expect(isKeyableSegment("ctx-1")).toBe(true);
    expect(isKeyableSegment("")).toBe(false);
    expect(isKeyableSegment("   ")).toBe(false);
    expect(isKeyableSegment("a\u0000b")).toBe(false);
    expect(isKeyableSegment(undefined)).toBe(false);
  });

  it("answers which rows a correlation belongs to", () => {
    expect(correlationContextKey(RETURN)).toBe(a2aContextKey("grant-a", "ctx-1"));
    expect(correlationTaskKey(RETURN)).toBeNull();
    expect(correlationTaskKey({ ...RETURN, peerTaskId: "task-1" })).toBe(a2aTaskKey("grant-a", "task-1"));
  });

  /**
   * Two peer-chosen segments joined on a colon make one key for two pairs.
   *
   * Not across a grant -- the grant is ours and has no colon in it -- but a
   * peer colliding with itself across two of its own conversations, and where
   * those share a local chat the second message is deduplicated away as a
   * retry of the first and never reaches the agent.
   */
  it("keeps two of one peer's conversations apart when its own ids meet at a colon", () => {
    const left = a2aCorrelationKey({ ...RETURN, peerContextId: "a", messageId: "b:c" });
    const right = a2aCorrelationKey({ ...RETURN, peerContextId: "a:b", messageId: "c" });
    expect(left).not.toBe(right);
    // And the ordinary case is still readable in a log.
    expect(a2aCorrelationKey(RETURN)).toBe("a2a:return_input:grant-a:ctx-1:msg-1");
  });
});
