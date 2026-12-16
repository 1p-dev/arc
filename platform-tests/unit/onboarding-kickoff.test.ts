import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  buildOnboardingKickoffText,
  ensureOnboardingKickoff,
  initialOnboardingKickoffKey,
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

  it("includes browser language/timezone hints and non-English translation guidance without warm-up steps", () => {
    const italian = buildOnboardingKickoffText({ languageHint: "it", timezoneHint: "Europe/Rome" });
    expect(italian).toContain("no tool calls or warm-up steps");
    expect(italian).toContain("languageHint=it");
    expect(italian).toContain("timezoneHint=Europe/Rome");
    expect(italian).toContain('translated naturally into "it"');

    const english = buildOnboardingKickoffText({ languageHint: "en", timezoneHint: "Europe/London" });
    expect(english).toContain("languageHint=en");
    expect(english).toContain("timezoneHint=Europe/London");
    expect(english).not.toContain("translated naturally");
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

describe("the onboarding opening line (operator ruling, 2026-10-16)", () => {
  it("is the operator's wording, punctuated as given", () => {
    expect(ONBOARDING_OPENING_LINE).toBe("Hey, I've got no name right now. What would you like to call me?");
  });

  it("is the playbook's whole first message, sent with no preflight before it and before the language question", () => {
    const bootstrap = readFileSync(join(__dirname, "../../ops/deploy/templates/BOOTSTRAP.md"), "utf-8");
    const stage1 = bootstrap.split("## Stage 1: basic questions")[1]?.split("## Save what you learned")[0] ?? "";
    const opening = stage1.indexOf(`> "${ONBOARDING_OPENING_LINE}"`);
    const naming = stage1.indexOf("1. **Your name** (the question you just opened with)");
    const language = stage1.indexOf("2. **Language.**");

    expect(opening).toBeGreaterThan(-1);
    expect(stage1.slice(0, opening)).not.toMatch(/silently load|skills_load|tools_load|operator_notes/u);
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

  it("skips asking for the operator's name in BOOTSTRAP.md step 3 when the card already has one", () => {
    const bootstrap = readFileSync(join(__dirname, "../../ops/deploy/templates/BOOTSTRAP.md"), "utf-8");
    const step3 = bootstrap.split("3. **Their name.**")[1]?.split("4. **Their time zone.**")[0] ?? "";
    expect(step3).toContain("Skip this if their card already has one");
  });
});
