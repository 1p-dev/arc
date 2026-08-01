import { describe, expect, it, vi } from "vitest";

import {
  ensureOnboardingKickoff,
  ONBOARDING_KICKOFF_TEXT,
  ONBOARDING_SESSION_KEY,
  resolveOnboardingKickoffDecision,
  type OnboardingTranscriptEntry,
} from "../../plugin/src/rpc/onboarding-kickoff.js";

function entry(
  id: string,
  parentId: string | null,
  options: Partial<Omit<OnboardingTranscriptEntry, "id" | "parentId">> = {},
): OnboardingTranscriptEntry {
  return {
    id,
    parentId,
    role: null,
    systemType: null,
    hasVisibleAssistantText: false,
    ...options,
  };
}

function decide(entries: OnboardingTranscriptEntry[]) {
  return resolveOnboardingKickoffDecision({
    entries,
    sessionId: "session-1",
    transcriptRevision: "empty-1",
  });
}

describe("onboarding kickoff recovery", () => {
  it("starts a new or legacy onboarding transcript with a stable identity", () => {
    expect(decide([])).toEqual({
      action: "deliver",
      attempt: 1,
      idempotencyKey: "onboarding-kickoff:session-1:start:empty-1",
      reason: "initial",
    });
    expect(decide([entry("legacy-error", null, { systemType: "auth" })])).toMatchObject({
      action: "deliver",
      idempotencyKey: "onboarding-kickoff:session-1:start:legacy-error",
      reason: "initial",
    });
  });

  it("waits while the typed kickoff is pending", () => {
    expect(
      decide([entry("kickoff", null, { systemType: "onboarding-kickoff", role: "user" })]),
    ).toEqual({ action: "skip", reason: "pending" });
  });

  it("retries after a terminal provider failure but not after a visible reply", () => {
    const kickoff = entry("kickoff", null, {
      systemType: "onboarding-kickoff",
      role: "user",
    });
    const failure = entry("failure", "kickoff", { systemType: "auth", role: "user" });
    expect(decide([kickoff, failure])).toEqual({
      action: "deliver",
      attempt: 2,
      idempotencyKey: "onboarding-kickoff:session-1:retry:failure",
      reason: "retry",
    });

    const assistant = entry("assistant", "failure", {
      role: "assistant",
      hasVisibleAssistantText: true,
    });
    expect(decide([kickoff, failure, assistant])).toEqual({
      action: "skip",
      reason: "responded",
    });
  });

  it("uses only the current parent chain when deciding whether onboarding replied", () => {
    const kickoff = entry("kickoff", null, {
      systemType: "onboarding-kickoff",
      role: "user",
    });
    const abandonedReply = entry("old-reply", "kickoff", {
      role: "assistant",
      hasVisibleAssistantText: true,
    });
    const currentFailure = entry("current-failure", "kickoff", {
      systemType: "run-incomplete",
      role: "user",
    });

    expect(decide([kickoff, abandonedReply, currentFailure])).toMatchObject({
      action: "deliver",
      idempotencyKey: "onboarding-kickoff:session-1:retry:current-failure",
    });
  });

  it("delivers the exact tool-capable typed system turn through the durable queue", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const }));
    const result = await ensureOnboardingKickoff(
      { runtime: { sessionInput: { deliver } } } as any,
      {
        ensureSession: async () => ({
          agentId: "main",
          sessionId: "session-1",
          filePath: "transcript.jsonl",
          created: false,
        }),
        inspectTranscript: async () => ({
          action: "deliver",
          attempt: 2,
          idempotencyKey: "onboarding-kickoff:session-1:retry:failure",
          reason: "retry",
        }),
      },
    );

    expect(result).toEqual({ ensured: true, status: "queued" });
    expect(deliver).toHaveBeenCalledWith({
      sessionKey: ONBOARDING_SESSION_KEY,
      idempotencyKey: "onboarding-kickoff:session-1:retry:failure",
      input: {
        kind: "system",
        type: "onboarding-kickoff",
        text: ONBOARDING_KICKOFF_TEXT,
        severity: "info",
        rollupKey: "onboarding:kickoff",
        modelContextLimit: 1,
        data: { source: "onboarding", event: "kickoff", attempt: 2 },
      },
      steerMode: "defer",
    });
  });
});
