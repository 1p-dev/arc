import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  buildOnboardingKickoffText,
  ensureOnboardingKickoff,
  initialOnboardingKickoffKey,
  ONBOARDING_KICKOFF_TEXT,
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

function decide(entries: OnboardingTranscriptEntry[], options: { retry?: boolean } = {}) {
  return resolveOnboardingKickoffDecision({
    entries,
    sessionId: "session-1",
    transcriptRevision: "empty-1",
    ...(options.retry !== undefined ? { retry: options.retry } : {}),
  });
}

describe("onboarding kickoff recovery", () => {
  it("starts a new or legacy onboarding transcript with a stable initial key independent of transcript leaf", () => {
    expect(decide([])).toEqual({
      action: "deliver",
      attempt: 1,
      idempotencyKey: initialOnboardingKickoffKey("session-1"),
      reason: "initial",
    });
    expect(decide([entry("sidekick-1", null, { systemType: "sidekick-mode-changed" })])).toEqual({
      action: "deliver",
      attempt: 1,
      idempotencyKey: initialOnboardingKickoffKey("session-1"),
      reason: "initial",
    });
    expect(decide([entry("legacy-error", null, { systemType: "auth" })])).toEqual({
      action: "deliver",
      attempt: 1,
      idempotencyKey: initialOnboardingKickoffKey("session-1"),
      reason: "initial",
    });
  });

  it("waits while the typed kickoff is pending", () => {
    expect(
      decide([entry("kickoff", null, { systemType: "onboarding-kickoff", role: "user" })]),
    ).toEqual({ action: "skip", reason: "pending" });
  });

  it("does not auto-retry after a terminal provider failure on reload, and retries only on explicit Try again", () => {
    const kickoff = entry("kickoff", null, {
      systemType: "onboarding-kickoff",
      role: "user",
    });
    const failure = entry("failure", "kickoff", { systemType: "rate-limit", role: "user" });

    // Page reload (default retry=false) must NOT re-deliver after a failure.
    expect(decide([kickoff, failure])).toEqual({
      action: "skip",
      reason: "failed",
    });

    // Explicit operator "Try again" (retry=true) delivers attempt 2.
    expect(decide([kickoff, failure], { retry: true })).toEqual({
      action: "deliver",
      attempt: 2,
      idempotencyKey: "onboarding-kickoff:session-1:retry:failure",
      reason: "retry",
    });

    // Once a visible assistant reply exists, neither reload nor explicit retry fires again.
    const assistant = entry("assistant", "failure", {
      role: "assistant",
      hasVisibleAssistantText: true,
    });
    expect(decide([kickoff, failure, assistant])).toEqual({
      action: "skip",
      reason: "responded",
    });
    expect(decide([kickoff, failure, assistant], { retry: true })).toEqual({
      action: "skip",
      reason: "responded",
    });
  });

  it("never re-fires kickoff when a later turn fails after the assistant already greeted the user", () => {
    const kickoff = entry("kickoff", null, {
      systemType: "onboarding-kickoff",
      role: "user",
    });
    const greeting = entry("greeting", "kickoff", {
      role: "assistant",
      hasVisibleAssistantText: true,
    });
    const userReply = entry("user-1", "greeting", { role: "user" });
    const laterFailure = entry("later-failure", "user-1", {
      systemType: "rate-limit",
      role: "user",
    });

    expect(decide([kickoff, greeting, userReply, laterFailure])).toEqual({
      action: "skip",
      reason: "responded",
    });
    expect(decide([kickoff, greeting, userReply, laterFailure], { retry: true })).toEqual({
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

    expect(decide([kickoff, abandonedReply, currentFailure])).toEqual({
      action: "skip",
      reason: "failed",
    });
    expect(decide([kickoff, abandonedReply, currentFailure], { retry: true })).toMatchObject({
      action: "deliver",
      idempotencyKey: "onboarding-kickoff:session-1:retry:current-failure",
    });
  });

  it("fires at most 1 kickoff across N reloads (queued, pre-append system entry, pending, and failed-turn-then-reload)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-kickoff-reload-"));
    const transcriptPath = join(dir, "session-1.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({ type: "session", id: "session-1" })}\n`, "utf8");

    const queue = new Map<string, { status: "queued" | "processing" | "processed" | "dropped"; deliveryId: string }>();
    const deliver = vi.fn(async (params: { idempotencyKey: string }) => {
      const deliveryId = `delivery-${queue.size + 1}`;
      queue.set(params.idempotencyKey, { status: "queued", deliveryId });
      return { deliveryId, status: "queued" as const };
    });
    const deliveryStatus = vi.fn(async (params: { idempotencyKey: string }) => {
      const hit = queue.get(params.idempotencyKey);
      if (!hit) {
        return { status: "missing" as const };
      }
      if (hit.status === "queued" || hit.status === "processing") {
        return { status: hit.status, deliveryId: hit.deliveryId, attempts: 0 };
      }
      return { status: hit.status, deliveryId: hit.deliveryId };
    });
    const ensureSession = async () => ({
      agentId: "main",
      sessionId: "session-1",
      filePath: transcriptPath,
      created: false,
    });

    try {
      // Load 1: fresh session -> delivers initial kickoff once.
      const r1 = await ensureOnboardingKickoff({ ensureSession, deliveryStatus, deliver: deliver as any });
      expect(r1).toEqual({ ensured: true, status: "queued" });
      expect(deliver).toHaveBeenCalledTimes(1);

      // Load 2: reload before kickoff is written to transcript, even after an
      // unrelated system entry lands -> queue check skips without re-delivering.
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", id: "session-1" })}\n` +
          `${JSON.stringify({
            id: "sidekick-1",
            parentId: null,
            message: { role: "user", content: "[system]", playerOneSystem: { type: "sidekick-mode-changed" } },
          })}\n`,
        "utf8",
      );
      const r2 = await ensureOnboardingKickoff({ ensureSession, deliveryStatus, deliver: deliver as any });
      expect(r2).toEqual({ ensured: false, reason: "pending" });
      expect(deliver).toHaveBeenCalledTimes(1);

      // Load 3: kickoff entry persisted and running -> skips as pending.
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", id: "session-1" })}\n` +
          `${JSON.stringify({
            id: "kickoff-1",
            parentId: null,
            message: { role: "user", content: ONBOARDING_KICKOFF_TEXT, playerOneSystem: { type: "onboarding-kickoff" } },
          })}\n`,
        "utf8",
      );
      queue.set(initialOnboardingKickoffKey("session-1"), { status: "processed", deliveryId: "delivery-1" });
      const r3 = await ensureOnboardingKickoff({ ensureSession, deliveryStatus, deliver: deliver as any });
      expect(r3).toEqual({ ensured: false, reason: "pending" });
      expect(deliver).toHaveBeenCalledTimes(1);

      // Load 4: kickoff failed with rate-limit/billing -> reload does NOT re-fire!
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "session", id: "session-1" })}\n` +
          `${JSON.stringify({
            id: "kickoff-1",
            parentId: null,
            message: { role: "user", content: ONBOARDING_KICKOFF_TEXT, playerOneSystem: { type: "onboarding-kickoff" } },
          })}\n` +
          `${JSON.stringify({
            id: "failure-1",
            parentId: "kickoff-1",
            message: { role: "user", content: "API rate limit reached.", playerOneSystem: { type: "rate-limit" } },
          })}\n`,
        "utf8",
      );
      const r4 = await ensureOnboardingKickoff({ ensureSession, deliveryStatus, deliver: deliver as any });
      expect(r4).toEqual({ ensured: false, reason: "failed" });
      const r5 = await ensureOnboardingKickoff({ ensureSession, deliveryStatus, deliver: deliver as any });
      expect(r5).toEqual({ ensured: false, reason: "failed" });
      expect(deliver).toHaveBeenCalledTimes(1);

      // Explicit operator "Try again" delivers attempt 2 once.
      const retryRes = await ensureOnboardingKickoff({
        retry: true,
        ensureSession,
        deliveryStatus,
        deliver: deliver as any,
      });
      expect(retryRes).toEqual({ ensured: true, status: "queued" });
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(deliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          idempotencyKey: "onboarding-kickoff:session-1:retry:failure-1",
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers the exact tool-free typed system turn with language and time-zone hints through the durable queue", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const }));
    const deliveryStatus = vi.fn(async () => ({ status: "missing" as const }));
    const result = await ensureOnboardingKickoff({
      retry: true,
      languageHint: "it",
      timezoneHint: "Europe/Rome",
      readCardFacts: () => undefined,
      deliver: deliver as any,
      deliveryStatus,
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
    });

    expect(result).toEqual({ ensured: true, status: "queued" });
    expect(deliver).toHaveBeenCalledWith({
      sessionKey: ONBOARDING_SESSION_KEY,
      idempotencyKey: "onboarding-kickoff:session-1:retry:failure",
      input: {
        kind: "system",
        type: "onboarding-kickoff",
        text: buildOnboardingKickoffText({ languageHint: "it", timezoneHint: "Europe/Rome" }),
        severity: "info",
        rollupKey: "onboarding:kickoff",
        modelContextLimit: 1,
        data: {
          source: "onboarding",
          event: "kickoff",
          attempt: 2,
          languageHint: "it",
          timezoneHint: "Europe/Rome",
        },
      },
      steerMode: "defer",
    });
  });

  it("carries the browser's hints as guesses and the card's facts, and no words for the greeting", () => {
    const text = buildOnboardingKickoffText({
      languageHint: "it",
      timezoneHint: "Europe/Rome",
      cardName: "Mila",
      cardLanguage: "de",
      cardTimezone: "Europe/Berlin",
    });
    const lines = text.split("\n");
    const hints = lines.find((line) => line.includes("languageHint=")) ?? "";
    const card = lines.find((line) => line.startsWith("Operator card already has:")) ?? "";
    expect(hints).toContain("languageHint=it, timezoneHint=Europe/Rome");
    expect(hints).toMatch(/guess/u);
    expect(card).toContain('name="Mila", language=de, timezone=Europe/Berlin');
    // What to say, and whether to confirm a hint, is the first-run skills' to decide.
    expect(text).not.toMatch(/confirm|translat|opening line|BOOTSTRAP/iu);

    expect(buildOnboardingKickoffText({})).toBe(ONBOARDING_KICKOFF_TEXT);
  });

  it("gives the chat its tools once its row exists and before the kickoff goes out, and only when one does", async () => {
    const order: string[] = [];
    const deps = {
      ensureSession: async () => {
        order.push("session");
        return { agentId: "main", sessionId: "session-1", filePath: "transcript.jsonl", created: true };
      },
      deliveryStatus: async () => ({ status: "missing" as const }),
      declareTools: async () => {
        order.push("tools");
      },
      deliver: async () => {
        order.push("deliver");
        return { deliveryId: "delivery-1", status: "queued" as const };
      },
      syncSignUpWelcome: async () => {},
    };
    await ensureOnboardingKickoff({
      ...deps,
      inspectTranscript: async () => ({
        action: "deliver" as const,
        attempt: 1,
        idempotencyKey: initialOnboardingKickoffKey("session-1"),
        reason: "initial" as const,
      }),
    });
    expect(order).toEqual(["session", "tools", "deliver"]);

    order.length = 0;
    await ensureOnboardingKickoff({
      ...deps,
      inspectTranscript: async () => ({ action: "skip" as const, reason: "responded" as const }),
    });
    expect(order).toEqual(["session"]);
  });

  it("treats a dropped initial queue row as failed on reload and allows explicit retry", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-2", status: "queued" as const }));
    const deliveryStatus = vi.fn(async () => ({ status: "dropped" as const, deliveryId: "delivery-1" }));
    const deps = {
      deliver: deliver as any,
      deliveryStatus,
      ensureSession: async () => ({
        agentId: "main",
        sessionId: "session-1",
        filePath: "transcript.jsonl",
        created: false,
      }),
      inspectTranscript: async () => ({
        action: "deliver" as const,
        attempt: 1,
        idempotencyKey: initialOnboardingKickoffKey("session-1"),
        reason: "initial" as const,
      }),
    };

    expect(await ensureOnboardingKickoff(deps)).toEqual({ ensured: false, reason: "failed" });
    expect(deliver).not.toHaveBeenCalled();

    expect(await ensureOnboardingKickoff({ ...deps, retry: true })).toEqual({ ensured: true, status: "queued" });
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "onboarding-kickoff:session-1:retry:dropped:delivery-1",
      }),
    );
  });
});
