// Email's inbound `To` is our own mailbox, so core's shared
// `OriginatingTo ?? To` threading fallback would bind the agent's tool context
// to ourselves. This adapter is the only reason the channel declares
// `threading`, so pin both what it changes and what it deliberately leaves
// alone: the fallback also supplies `currentThreadTs` and `hasRepliedRef`, and
// core's plugin branch returns exactly what the adapter hands back.

import { describe, expect, it } from "vitest";
import { emailChannelPlugin } from "../src/channel.js";

describe("email threading tool context", () => {
  const buildToolContext = emailChannelPlugin.threading?.buildToolContext;

  function build(context: Record<string, unknown>, hasRepliedRef?: { value: boolean }) {
    expect(buildToolContext).toBeTypeOf("function");
    return buildToolContext!({
      // The adapter reads only `context`; cfg/accountId round out the contract.
      cfg: {} as never,
      accountId: "sales",
      context,
      hasRepliedRef,
    });
  }

  it("binds the conversation to the correspondent, not our own mailbox", () => {
    // Core passes `To` already resolved as `OriginatingTo ?? To`, which for
    // email is the account address the mail was delivered to.
    const result = build({
      Channel: "email",
      From: "alice@example.com",
      To: "us@example.com",
      ChatType: "direct",
      CurrentMessageId: "<msg-1@example.com>",
    });

    expect(result?.currentChannelId).toBe("alice@example.com");
    expect(result?.currentChannelId).not.toBe("us@example.com");
  });

  it("binds a downgraded mail's conversation to its own unverified conversation", () => {
    const result = build({
      Channel: "email",
      From: "owner@example.com",
      To: "us@example.com",
      NativeChannelId: "unverified:owner@example.com",
    });
    expect(result?.currentChannelId).toBe("unverified:owner@example.com");
  });

  it("keeps subaddressing so the reply reaches the address that wrote", () => {
    // Session keys may normalise `+tag` away; a reply target must not.
    const result = build({ From: "user+probe@example.com", To: "us@example.com" });
    expect(result?.currentChannelId).toBe("user+probe@example.com");
  });

  it("passes hasRepliedRef straight back so reply threading keeps working", () => {
    const hasRepliedRef = { value: false };
    const result = build({ From: "alice@example.com", To: "us@example.com" }, hasRepliedRef);
    expect(result?.hasRepliedRef).toBe(hasRepliedRef);
  });

  it("leaves the binding unset rather than falling back to our own mailbox", () => {
    // `email.from.address || ""` can be empty on malformed mail. Unset means
    // "no current conversation", which every consumer treats as a safe skip.
    for (const from of ["", "   ", undefined]) {
      const result = build({ From: from, To: "us@example.com" });
      expect(result?.currentChannelId).toBeUndefined();
    }
  });

  it("declares no other threading surface, so core's defaults are untouched", () => {
    // Any of these would move replyToMode, explicit reply tags or auto-threading
    // for email. The adapter exists only to fix the conversation binding.
    // Widened on purpose: the adapter type declares buildToolContext only, and the
    // point of the row is that nothing else is declared.
    const threading = emailChannelPlugin.threading as Record<string, unknown> | undefined;
    expect(threading?.resolveReplyToMode).toBeUndefined();
    expect(threading?.allowExplicitReplyTagsWhenOff).toBeUndefined();
    expect(threading?.allowTagsWhenOff).toBeUndefined();
    expect(threading?.resolveAutoThreadId).toBeUndefined();
    expect(threading?.resolveReplyTransport).toBeUndefined();
    expect(threading?.resolveFocusedBinding).toBeUndefined();
  });
});
