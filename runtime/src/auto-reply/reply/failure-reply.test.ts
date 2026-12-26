import { describe, expect, it } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { createModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { REMOVED_ACCOUNT_ERROR_CODE } from "../../agents/routing/removed-account-refusal.js";
import { CONTEXT_RECOVERY_PRESERVED_NOTICE } from "../../canon/displacement.js";
import { CONTACT_FAILURE_TEXT, failureReplyText, withContactReplies } from "./failure-reply.js";

const failure = (fallbackConfigured: boolean) =>
  createModelFallbackFailureError({
    message: "all models failed",
    attempts: [{ provider: "anthropic", model: "claude-test", error: "limit", reason: "rate_limit", dispatched: true }],
    requestedRef: "anthropic/claude-test",
    fallbackConfigured,
    ruleId: "telegram",
  });

describe("what a chat reads when its run failed", () => {
  it("names the rule to the owner, and says when it lists a single model", () => {
    expect(failureReplyText(failure(false), "raw", false)).toContain(
      'This chat follows your routing rule "telegram", which lists only this model.',
    );
    expect(failureReplyText(failure(true), "raw", false)).toContain('This chat follows your routing rule "telegram".');
  });

  it("tells the owner of a chat too long for its model what to do", () => {
    expect(failureReplyText(new Error("raw"), "prompt is too long: 250000 tokens", false)).toBe(
      CONTEXT_RECOVERY_PRESERVED_NOTICE,
    );
  });

  it("gives the owner a removed account's reason as it is, and a contact none of it", () => {
    const reason = 'Rule "work" starts with an account that was removed. Edit rule work in Routing.';
    const stopped = new FailoverError(reason, { reason: "no_usable_account", code: REMOVED_ACCOUNT_ERROR_CODE });
    expect(failureReplyText(stopped, reason, false)).toBe(reason);
    expect(failureReplyText(stopped, reason, true)).toBe(CONTACT_FAILURE_TEXT);
  });

  it("tells an outside contact the same sentence, whatever failed", () => {
    for (const error of [
      failure(false),
      new Error("credit balance is too low"),
      new Error("prompt is too long: 250000 tokens"),
      new Error("boom"),
    ]) {
      expect(failureReplyText(error, error.message, true)).toBe(CONTACT_FAILURE_TEXT);
    }
  });

  it("tells a contact who may run /compact that the chat is too long, and nothing more of any other failure", () => {
    expect(failureReplyText(new Error("raw"), "prompt is too long: 250000 tokens", true, true)).toBe(
      CONTEXT_RECOVERY_PRESERVED_NOTICE,
    );
    expect(failureReplyText(failure(false), "raw", true, true)).toBe(CONTACT_FAILURE_TEXT);
  });
});

describe("a run's replies as an outside contact reads them", () => {
  const texts = (run: { payloads: Array<{ text?: string }> }) => run.payloads.map((payload) => payload.text);
  const errors = [
    { text: "one", isError: true },
    { text: "two", isError: true },
  ];

  it("say one sentence, once, when the run has no answer", () => {
    expect(texts(withContactReplies({ payloads: errors }, false))).toEqual([CONTACT_FAILURE_TEXT]);
    const partial = { payloads: [{ text: "first part" }, ...errors] };
    expect(texts(withContactReplies(partial, false, "too long"))).toEqual(["first part", "too long"]);
  });

  it("are the answer alone when the run has one", () => {
    expect(texts(withContactReplies({ payloads: [{ text: "the answer" }, ...errors] }, true))).toEqual(["the answer"]);
  });

  it("say the sentence when only a thought stands beside the error", () => {
    const run = { payloads: [{ text: "thinking", isReasoning: true }, ...errors] };
    expect(texts(withContactReplies(run, true))).toEqual(["thinking", CONTACT_FAILURE_TEXT]);
  });

  it("are left as they are when nothing failed", () => {
    const run = { payloads: [{ text: "all well" }] };
    expect(withContactReplies(run, true)).toBe(run);
  });
});
