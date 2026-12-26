import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOperatorChannelAdapters,
  getOperatorRequest,
  listOperatorRequests,
  setOperatorConfigReader,
  setOperatorOutboundSender,
} from "../../../channels/operator/registry.js";
import { resolveStorePath, SessionStore } from "../../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import type { SessionEntry, SkillWindowRow } from "../../../config/sessions/types.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { forgetHydratedRecord, recordHydrated } from "../../../search/hydrate/record.runtime.js";
import { loadSkill } from "../../../sessions/session-skill-state.js";
import { recordCompactionEdge } from "../../compaction-service.js";
import { clearConfirmTokensForTest, CONFIRM_TOKEN_TTL_MS } from "../../confirm/tokens.js";
import { handleAutoCompactionEnd } from "../../pi-embedded-subscribe.handlers.compaction.js";
import {
  forgetInboxWritingGate,
  INBOX_WRITING_SKILL_NAME,
  resetInboxWritingGateForTests,
} from "./inbox-writing-gate.js";
import { createQuestionsTool } from "./questions.js";

/**
 * Tests for the `inbox-writing` skill gate on `questions`.
 *
 * All assertions go through `createQuestionsTool` so reverting the wiring in
 * `questions.ts` turns every gate test red on real behaviour assertions rather
 * than missing-module errors.
 */

const CHAT = "agent:main:aa:inbox-gate-1";
const OTHER_CHAT = "agent:main:aa:inbox-gate-2";

type Reply = {
  ok: boolean;
  error?: string;
  message?: string;
  requestId?: string;
  urgency?: string;
  reason?: string;
  status?: string;
  questions?: unknown[];
};

function extractConfirmToken(message: string | undefined): string {
  const match = message?.match(/confirm:\s*"(confirm-[^"]+)"/);
  if (!match?.[1]) {
    throw new Error(`Expected confirm token in message, got: ${String(message)}`);
  }
  return match[1];
}

function makeTool(
  opts: {
    sessionKey?: string;
    agentId?: string;
    runId?: string;
    row?: () => SkillWindowRow | undefined;
  } = {},
) {
  const sessionKey = opts.sessionKey ?? CHAT;
  const agentId = opts.agentId ?? "main";
  return createQuestionsTool(agentId, sessionKey, { agentId, sessionKey }, async () => ({ ok: true }), undefined, {
    runId: opts.runId ?? "run-1",
    readSkillWindow: opts.row ?? (() => undefined),
  });
}

async function call(tool: ReturnType<typeof createQuestionsTool>, params: Record<string, unknown>): Promise<Reply> {
  const result = (await tool.execute("call-1", params)) as { content: Array<{ type: string; text: string }> };
  return JSON.parse(result.content[0].text) as Reply;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-15T01:00:00.000Z"));
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  clearConfirmTokensForTest();
  resetInboxWritingGateForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({
      emitAlert: () => undefined,
      hasConnectedBrowser: () => false,
    }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
});

afterEach(() => {
  vi.useRealTimers();
  clearConfirmTokensForTest();
  resetInboxWritingGateForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("inbox-writing skill gate on questions", () => {
  it("asks a fresh session once, accepts the token re-send, and does not ask on a second write", async () => {
    const tool = makeTool();

    const first = await call(tool, { action: "ask", question: "Ship release 4.1?" });
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    expect(first.message).toContain(INBOX_WRITING_SKILL_NAME);
    expect(first.message).toContain("skills_load");
    expect(listOperatorRequests()).toEqual([]);

    const token = extractConfirmToken(first.message);
    const confirmed = await call(tool, {
      action: "ask",
      question: "Ship release 4.1?",
      confirm: token,
      reason: "Loaded inbox-writing skill",
    });
    expect(confirmed).toMatchObject({ ok: true });
    expect(confirmed.requestId).toBeTruthy();

    // Second write in the same session passes without asking again (ask, inform, update, replace).
    const second = await call(tool, { action: "inform", question: "Build finished" });
    expect(second).toMatchObject({ ok: true });

    const updated = await call(tool, {
      action: "update",
      requestId: confirmed.requestId,
      tagline: "Updated tagline",
    });
    expect(updated).toMatchObject({ ok: true });

    const replaced = await call(tool, {
      action: "replace",
      requestId: confirmed.requestId,
      question: "Ship release 4.2?",
    });
    expect(replaced).toMatchObject({ ok: true });
  });

  it("asks again after a compaction (both mid-run reset and compactionCount increment)", async () => {
    let compactionCount = 0;
    const tool = makeTool({ row: () => ({ loadedSkills: [], compactionCount }) });

    // Confirm in compaction 0.
    const first = await call(tool, { action: "ask", question: "Before compaction?" });
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    const token1 = extractConfirmToken(first.message);
    expect(
      await call(tool, {
        action: "ask",
        question: "Before compaction?",
        confirm: token1,
        reason: "Loaded inbox-writing skill",
      }),
    ).toMatchObject({ ok: true });

    // 1. Mid-run compaction edge (compactionCount not yet bumped in SessionStore).
    forgetInboxWritingGate(CHAT);
    const afterMidRun = await call(tool, { action: "ask", question: "After mid-run compaction?" });
    expect(afterMidRun).toMatchObject({ ok: false, error: "confirm_required" });
    const token2 = extractConfirmToken(afterMidRun.message);
    expect(
      await call(tool, {
        action: "ask",
        question: "After mid-run compaction?",
        confirm: token2,
        reason: "Reloaded inbox-writing skill",
      }),
    ).toMatchObject({ ok: true });

    // 2. End-of-run / offline compaction bumps compactionCount on the session row.
    compactionCount = 1;
    const afterBump = await call(tool, { action: "inform", question: "After compactionCount bump" });
    expect(afterBump).toMatchObject({ ok: false, error: "confirm_required" });
    const token3 = extractConfirmToken(afterBump.message);
    expect(
      await call(tool, {
        action: "inform",
        question: "After compactionCount bump",
        confirm: token3,
        reason: "Reloaded inbox-writing skill",
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses wrong, reused, missing-reason, modified-call, other-session, other-run, and expired tokens", async () => {
    const tool = makeTool({ runId: "run-a" });
    const first = await call(tool, { action: "ask", question: "Approve deploy?" });
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    const token = extractConfirmToken(first.message);

    // Missing reason asks for a reason and does NOT spend the token.
    const noReason = await call(tool, { action: "ask", question: "Approve deploy?", confirm: token });
    expect(noReason).toMatchObject({ ok: false, error: "confirm_reason_required" });

    // Wrong token is refused without writing.
    const wrongToken = await call(tool, {
      action: "ask",
      question: "Approve deploy?",
      confirm: "confirm-not-a-real-token",
      reason: "Loaded inbox-writing skill",
    });
    expect(wrongToken).toMatchObject({ ok: false, error: "confirm_required" });
    expect(wrongToken.message).toContain("already used, or is not one this gateway issued");
    expect(listOperatorRequests()).toEqual([]);

    // Original token still works after missing-reason and wrong-token attempts.
    const okReply = await call(tool, {
      action: "ask",
      question: "Approve deploy?",
      confirm: token,
      reason: "Loaded inbox-writing skill",
    });
    expect(okReply).toMatchObject({ ok: true });

    // Reusing the spent token in another session (or after compaction) is refused.
    const otherTool = makeTool({ sessionKey: OTHER_CHAT, runId: "run-a" });
    const reusedOther = await call(otherTool, {
      action: "ask",
      question: "Approve deploy?",
      confirm: token,
      reason: "Trying to reuse token",
    });
    expect(reusedOther).toMatchObject({ ok: false, error: "confirm_required" });
    expect(reusedOther.message).toContain("already used, or is not one this gateway issued");

    // Token bound to one call is refused on modified arguments (and spent on that refusal).
    const otherAsk = await call(otherTool, { action: "ask", question: "Original?" });
    const boundToken = extractConfirmToken(otherAsk.message);
    const modified = await call(otherTool, {
      action: "ask",
      question: "Different?",
      confirm: boundToken,
      reason: "Loaded inbox-writing skill",
    });
    expect(modified).toMatchObject({ ok: false, error: "confirm_required" });
    expect(modified.message).toContain("different call");
    const retryOriginal = await call(otherTool, {
      action: "ask",
      question: "Original?",
      confirm: boundToken,
      reason: "Loaded inbox-writing skill",
    });
    expect(retryOriginal).toMatchObject({ ok: false, error: "confirm_required" });
    expect(retryOriginal.message).toContain("already used");

    // Other run is refused.
    const freshAsk = await call(otherTool, { action: "ask", question: "Run bound?" });
    const runToken = extractConfirmToken(freshAsk.message);
    const otherRunTool = makeTool({ sessionKey: OTHER_CHAT, runId: "run-b" });
    const wrongRun = await call(otherRunTool, {
      action: "ask",
      question: "Run bound?",
      confirm: runToken,
      reason: "Loaded inbox-writing skill",
    });
    expect(wrongRun).toMatchObject({ ok: false, error: "confirm_required" });
    expect(wrongRun.message).toContain("another chat or another run");

    // Expired token is refused.
    const expAsk = await call(otherTool, { action: "ask", question: "Will expire?" });
    const expToken = extractConfirmToken(expAsk.message);
    vi.advanceTimersByTime(CONFIRM_TOKEN_TTL_MS + 1_000);
    const expired = await call(otherTool, {
      action: "ask",
      question: "Will expire?",
      confirm: expToken,
      reason: "Loaded inbox-writing skill",
    });
    expect(expired).toMatchObject({ ok: false, error: "confirm_required" });
    expect(expired.message).toContain("expired");
  });

  it("never gates exempt actions (list, close, withdraw, answered_here, remind) and gates update/replace", async () => {
    const fresh = makeTool();

    // Exempt actions never return confirm_required even on a fresh session.
    expect(await call(fresh, { action: "list" })).toMatchObject({ ok: true, questions: [] });
    expect(await call(fresh, { action: "close", requestId: "missing", outcome: "Done" })).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await call(fresh, { action: "withdraw", requestId: "missing" })).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await call(fresh, { action: "answered_here", requestId: "missing", answer: "Yes" })).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await call(fresh, { action: "remind", requestId: "missing", remindAfterMinutes: 15 })).toMatchObject({
      ok: false,
      error: "not_found",
    });

    // Gated actions still require confirmation on a fresh session.
    expect(await call(fresh, { action: "update", requestId: "missing", question: "New?" })).toMatchObject({
      ok: false,
      error: "confirm_required",
    });
    expect(await call(fresh, { action: "replace", requestId: "missing", question: "New?" })).toMatchObject({
      ok: false,
      error: "confirm_required",
    });
  });

  it("passes with no token when inbox-writing is recorded in hydrated.skills for the current compaction", async () => {
    let row: SkillWindowRow = {
      loadedSkills: [],
      compactionCount: 2,
      hydrated: { compactionCount: 2, skills: { [INBOX_WRITING_SKILL_NAME]: "digest-abc" }, notes: {} },
    };
    const tool = makeTool({ row: () => row });

    const asked = await call(tool, { action: "ask", question: "Already loaded?" });
    expect(asked).toMatchObject({ ok: true });

    // A load from before a compaction does NOT pass.
    row = {
      loadedSkills: [],
      compactionCount: 3,
      hydrated: { compactionCount: 2, skills: { [INBOX_WRITING_SKILL_NAME]: "digest-abc" }, notes: {} },
    };
    const staleLoad = await call(tool, { action: "ask", question: "After compaction?" });
    expect(staleLoad).toMatchObject({ ok: false, error: "confirm_required" });

    // An emptied hydration record (mid-run forgetHydratedRecord) does NOT pass.
    row = { loadedSkills: [], compactionCount: 3, hydrated: { compactionCount: 4, skills: {}, notes: {} } };
    const clearedLoad = await call(tool, { action: "inform", question: "Cleared mid-run" });
    expect(clearedLoad).toMatchObject({ ok: false, error: "confirm_required" });

    // Re-loading inbox-writing at compaction 3 lets the re-send pass with no token.
    row = {
      loadedSkills: [],
      compactionCount: 3,
      hydrated: { compactionCount: 3, skills: { [INBOX_WRITING_SKILL_NAME]: "digest-def" }, notes: {} },
    };
    const reloaded = await call(tool, { action: "inform", question: "Cleared mid-run" });
    expect(reloaded).toMatchObject({ ok: true });
  });

  it("passes with no token when inbox-writing is pinned in loadedSkills (even across compactions)", async () => {
    let compactionCount = 0;
    const tool = makeTool({
      row: () => ({ loadedSkills: [INBOX_WRITING_SKILL_NAME], compactionCount }),
    });

    expect(await call(tool, { action: "ask", question: "Pinned at 0?" })).toMatchObject({ ok: true });
    compactionCount = 4;
    expect(await call(tool, { action: "inform", question: "Pinned at 4" })).toMatchObject({ ok: true });
  });

  it("token fallback on an urgent call refuses a changed reason and preserves the original urgent reason", async () => {
    const tool = makeTool();
    const urgentReason = "Root disk is at 99% and backups are failing.";

    const first = await call(tool, {
      action: "ask",
      question: "Expand root volume?",
      urgency: "urgent",
      reason: urgentReason,
    });
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    expect(first.message).toContain("keep your reason as written");
    const token1 = extractConfirmToken(first.message);

    // Overwriting reason with a confirm note is refused (and spends token1).
    const changed = await call(tool, {
      action: "ask",
      question: "Expand root volume?",
      urgency: "urgent",
      reason: "Loaded inbox-writing skill",
      confirm: token1,
    });
    expect(changed).toMatchObject({ ok: false, error: "confirm_required" });
    expect(changed.message).toContain("urgent reason changed");
    expect(listOperatorRequests()).toEqual([]);

    // Fresh urgent ask -> re-sending unchanged with confirm passes and stores the exact urgent reason.
    const second = await call(tool, {
      action: "ask",
      question: "Expand root volume?",
      urgency: "critical",
      reason: urgentReason,
    });
    expect(second).toMatchObject({ ok: false, error: "confirm_required" });
    const token2 = extractConfirmToken(second.message);

    const confirmed = await call(tool, {
      action: "ask",
      question: "Expand root volume?",
      urgency: "critical",
      reason: urgentReason,
      confirm: token2,
    });
    expect(confirmed).toMatchObject({ ok: true, urgency: "urgent", reason: urgentReason });
    expect(getOperatorRequest(String(confirmed.requestId))?.reason).toBe(urgentReason);
  });

  it("never forwards a confirm-time reason as an urgent reason on non-urgent writes", async () => {
    const tool = makeTool();

    const first = await call(tool, { action: "ask", question: "Review draft?" });
    expect(first).toMatchObject({ ok: false, error: "confirm_required" });
    const token = extractConfirmToken(first.message);

    // Confirm reason over 200 chars (valid for confirm up to 300 chars, invalid for urgent_reason_too_long)
    // must succeed on a non-urgent write and never be stored as an urgent reason.
    const longConfirmReason = `Loaded inbox-writing skill: ${"a".repeat(220)}`;
    const confirmed = await call(tool, {
      action: "ask",
      question: "Review draft?",
      confirm: token,
      reason: longConfirmReason,
    });
    expect(confirmed).toMatchObject({ ok: true, urgency: "normal" });
    expect(confirmed.reason).toBeUndefined();
    expect(getOperatorRequest(String(confirmed.requestId))?.reason).toBeUndefined();

    // Same protection on inform even when hydrated.skills already passes the gate.
    const hydratedTool = makeTool({
      sessionKey: OTHER_CHAT,
      row: () => ({
        loadedSkills: [],
        compactionCount: 0,
        hydrated: { compactionCount: 0, skills: { [INBOX_WRITING_SKILL_NAME]: "digest" }, notes: {} },
      }),
    });
    const informed = await call(hydratedTool, {
      action: "inform",
      question: "Nightly sync complete",
      urgency: "low",
      confirm: "confirm-unused-but-sent",
      reason: longConfirmReason,
    });
    expect(informed).toMatchObject({ ok: true, urgency: "low" });
    expect(informed.reason).toBeUndefined();
    expect(getOperatorRequest(String(informed.requestId))?.reason).toBeUndefined();
  });

  it("reads real SessionStore hydrated.skills, forgetHydratedRecord, and pinned loadedSkills end to end", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-gate-sessions-"));
    const sessionKey = "agent:main:aa:real-store-gate";
    try {
      setSessionsDbPathForTests(path.join(root, "sessions.db"));
      const storePath = resolveStorePath(undefined, { agentId: "main" });
      await SessionStore.upsert(storePath, sessionKey, {
        sessionId: "s-gate-1",
        updatedAt: Date.now(),
        compactionCount: 0,
      } as SessionEntry);

      // Uses default readSkillWindowRow against the real SessionStore (no mock).
      const tool = createQuestionsTool("main", sessionKey, { agentId: "main", sessionKey }, async () => ({ ok: true }));

      expect(await call(tool, { action: "ask", question: "Before load?" })).toMatchObject({
        ok: false,
        error: "confirm_required",
      });

      // Simulate skills_load recording inbox-writing in hydrated.skills.
      await recordHydrated(
        { agentId: "main", sessionKey },
        { skills: { [INBOX_WRITING_SKILL_NAME]: "digest-1" } },
        { storePath },
      );
      expect(await call(tool, { action: "ask", question: "After skills_load?" })).toMatchObject({ ok: true });

      // Compaction clears hydrated -> gate asks again.
      await forgetHydratedRecord(sessionKey, { agentId: "main", storePath });
      expect(await call(tool, { action: "ask", question: "After compaction?" })).toMatchObject({
        ok: false,
        error: "confirm_required",
      });

      // A load after a compaction inside the run still passes once the run's end counts that compaction.
      await recordHydrated(
        { agentId: "main", sessionKey },
        { skills: { [INBOX_WRITING_SKILL_NAME]: "digest-1" } },
        { storePath },
      );
      await SessionStore.mutate(
        storePath,
        sessionKey,
        (existing) => ({ ...existing, compactionCount: 1 }) as SessionEntry,
      );
      expect(await call(tool, { action: "ask", question: "After the run ended?" })).toMatchObject({ ok: true });

      // The next compaction asks again.
      await forgetHydratedRecord(sessionKey, { agentId: "main", storePath });
      expect(await call(tool, { action: "ask", question: "After the next compaction?" })).toMatchObject({
        ok: false,
        error: "confirm_required",
      });

      // Pinning inbox-writing via loadSkill lets writes pass without a token.
      await loadSkill("main", sessionKey, INBOX_WRITING_SKILL_NAME);
      expect(await call(tool, { action: "inform", question: "After persistent pin" })).toMatchObject({ ok: true });
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-arms via compaction-service completed edge and Pi auto-compaction end (not aborted)", async () => {
    const tool = makeTool();

    const confirmOnce = async (question: string) => {
      const first = await call(tool, { action: "ask", question });
      expect(first).toMatchObject({ ok: false, error: "confirm_required" });
      const token = extractConfirmToken(first.message);
      expect(
        await call(tool, { action: "ask", question, confirm: token, reason: "Loaded inbox-writing skill" }),
      ).toMatchObject({ ok: true });
    };

    await confirmOnce("Before compaction-service edge?");

    // Non-completed states must NOT reset the gate.
    for (const state of ["requested", "running", "failed", "cancelled", "skipped"] as const) {
      recordCompactionEdge({ sessionKey: CHAT, operationId: "op-1", state });
    }
    expect(await call(tool, { action: "inform", question: "Still confirmed" })).toMatchObject({ ok: true });

    // Completed edge resets the gate immediately.
    recordCompactionEdge({ sessionKey: CHAT, operationId: "op-1", state: "completed" });
    await confirmOnce("After compaction-service completed?");

    const piContext = () => ({
      params: { agentId: "main", runId: "run-1", sessionKey: CHAT, session: { messages: [] } },
      state: { compactionInFlight: true, activeCompactionOperationId: undefined },
      incrementCompactionCount: vi.fn(),
      noteCompactionRetry: vi.fn(),
      resetForCompactionRetry: vi.fn(),
      maybeResolveCompactionWait: vi.fn(),
      getCompactionCount: vi.fn(() => 1),
      hookRunner: { hasHooks: () => false },
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    // Aborted Pi auto-compaction must NOT reset the gate.
    handleAutoCompactionEnd(piContext() as never, { type: "agent_end", aborted: true, result: {} } as never);
    expect(await call(tool, { action: "inform", question: "Still confirmed after abort" })).toMatchObject({ ok: true });

    // Completed Pi auto-compaction resets the gate immediately.
    handleAutoCompactionEnd(piContext() as never, { type: "agent_end", result: { summary: "done" } } as never);
    expect(await call(tool, { action: "ask", question: "After Pi auto-compaction?" })).toMatchObject({
      ok: false,
      error: "confirm_required",
    });
  });
});
