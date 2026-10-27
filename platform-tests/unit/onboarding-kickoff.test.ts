import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ensureOnboardingKickoff,
  ONBOARDING_KICKOFF_TEXT,
  ONBOARDING_OPENING_LINE,
  ONBOARDING_SESSION_KEY,
  resolveOnboardingKickoffDecision,
  type OnboardingTranscriptEntry,
} from "../../runtime/src/platform/onboarding-kickoff.js";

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
      {
        deliver: deliver as any,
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

describe("the onboarding opening line (operator ruling, 2026-10-16)", () => {
  it("is the operator's wording, punctuated as given", () => {
    expect(ONBOARDING_OPENING_LINE).toBe("Hey, I've got no name right now. What would you like to call me?");
  });

  it("is the playbook's whole first message, sent after the silent preflight and before the language question", () => {
    const bootstrap = readFileSync(join(__dirname, "../../ops/deploy/templates/BOOTSTRAP.md"), "utf-8");
    const stage1 = bootstrap.split("## Stage 1: basic questions")[1]?.split("## Save what you learned")[0] ?? "";
    const preflight = stage1.indexOf("silently load what this flow needs");
    const opening = stage1.indexOf(`> "${ONBOARDING_OPENING_LINE}"`);
    const naming = stage1.indexOf("1. **Your name** (the question you just opened with)");
    const language = stage1.indexOf("2. **Language.**");

    expect(preflight).toBeGreaterThan(-1);
    expect(opening).toBeGreaterThan(preflight);
    expect(naming).toBeGreaterThan(opening);
    expect(language).toBeGreaterThan(naming);
    expect(stage1).toContain("exactly this and nothing else");
    // The answer renames the agent through the same writer the rename always
    // used, and the name lands on the agent's contact card, its one home.
    expect(stage1.slice(naming, language)).toContain(
      "`site_admin` `update_agent` on `main`: set `name` to the new name and `identity.emoji` to a matching emoji",
    );
    expect(stage1.slice(naming, language)).not.toContain("identity.name");
    // The old greeting, which named the agent Player One, is gone.
    expect(bootstrap).not.toContain("Hey, I'm Player One");
  });

  it("travels in the kickoff turn itself, as the first message of a chat the agent has not spoken in", () => {
    expect(ONBOARDING_KICKOFF_TEXT).toContain("following BOOTSTRAP.md");
    expect(ONBOARDING_KICKOFF_TEXT).toContain("If you have not said anything in this chat yet");
    expect(ONBOARDING_KICKOFF_TEXT).toContain(`"${ONBOARDING_OPENING_LINE}"`);
  });
});
