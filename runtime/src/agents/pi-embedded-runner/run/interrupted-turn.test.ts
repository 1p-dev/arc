import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGatewayInterruptionInput, type GatewayInterruptionFacts } from "../../../gateway/active-runs.js";
import { appendUserTranscriptMessage } from "../../../gateway/server-methods/chat-transcript-append.js";
import { APPENDED_WITHOUT_RUN_FIELD } from "../../../sessions/appended-without-run.js";
import { SCHEDULED_TASK_POST_FIELD } from "../../../sessions/scheduled-task-post.js";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { REMOTE_LIVE_VOICE_FIELD } from "../../../voice/remote-live-voice.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { closeInterruptedTurnIfNeeded, shouldCloseInterruptedTurnForAttempt } from "./interrupted-turn.js";

/** How every closer opens, whatever it goes on to say about the time. */
const CLOSER_HEAD = "[Response interrupted";
const CLOSER_TAIL =
  " The user message above may not have been acted on. " +
  "Check whether its request was completed, and finish anything still outstanding.]";

// 14:03:22 UTC, when the run was cut off, and 14:10:00 UTC, when the next run starts.
const CUT_OFF_AT = Date.UTC(2026, 10, 11, 14, 3, 22);
const NEXT_RUN_AT = Date.UTC(2026, 10, 11, 14, 10, 0);

let tmpDir: string;

async function createTmpDir(): Promise<string> {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "interrupted-turn-test-"));
  return tmpDir;
}

afterEach(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeAssistant(text: string, timestamp: number) {
  return makeAgentAssistantMessage({
    content: [{ type: "text", text }],
    timestamp,
  });
}

function appendSystemEntryMessage(sm: SessionManager, text: string, timestamp: number) {
  sm.appendMessage({
    role: "user",
    content: `[system] ${text}`,
    timestamp,
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "gateway-restart",
      severity: "warn",
      forwardToModel: true,
    },
  } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
}

/**
 * A voice chunk as `chat.appendMessage` with `startTurn=false` writes it: an
 * ordinary user row carrying the appended-without-run mark. The field name
 * comes from the shared constant, so the two sides cannot drift.
 */
function appendVoiceChunkMessage(sm: SessionManager, text: string, timestamp: number) {
  sm.appendMessage({
    role: "user",
    content: text,
    timestamp,
    [APPENDED_WITHOUT_RUN_FIELD]: true,
  } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
}

function userTexts(sm: SessionManager): string[] {
  const messages = sm.buildSessionContext().messages as Array<{
    role?: string;
    content?: unknown;
  }>;
  return messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
}

async function createCompletedTurnSession(): Promise<SessionManager> {
  const dir = await createTmpDir();
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  sm.appendMessage(makeAssistant("hi there", 2));
  return sm;
}

/**
 * A gateway-restart entry as the gateway writes it: its text and data come from
 * the gateway's own builder and the row from the system-entry builder, so the
 * closer is read against the real shape, not one made up here.
 */
function appendGatewayInterruption(sm: SessionManager, facts: Partial<GatewayInterruptionFacts>) {
  const { input } = buildGatewayInterruptionInput({
    runId: "run-1",
    interruptedAt: CUT_OFF_AT,
    restartId: "instance-1",
    restartCount: 1,
    rootRunId: "run-1",
    ...facts,
  });
  sm.appendMessage(
    buildSystemEntryMessage({
      type: input.type,
      text: input.text,
      ...(input.severity ? { severity: input.severity } : {}),
      ...(input.rollupKey ? { rollupKey: input.rollupKey } : {}),
      ...(input.data ? { data: input.data } : {}),
    }) as unknown as Parameters<SessionManager["appendMessage"]>[0],
  );
}

function leafSystemMeta(sm: SessionManager): unknown {
  const leaf = sm.getLeafEntry();
  return leaf?.type === "message" ? (leaf.message as unknown as Record<string, unknown>).playerOneSystem : undefined;
}

function leafText(sm: SessionManager): string {
  const leaf = sm.getLeafEntry();
  if (leaf?.type !== "message") {
    return "";
  }
  const content = (leaf.message as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => (block as { text?: string }).text ?? "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

describe("closeInterruptedTurnIfNeeded", () => {
  it("closes a dangling user turn with an assistant notice instead of dropping it", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    const leaf = sm.getLeafEntry();
    expect(leaf?.type).toBe("message");
    expect(leaf?.type === "message" && leaf.message.role).toBe("assistant");
    expect(leafText(sm).startsWith(CLOSER_HEAD)).toBe(true);

    // The interrupted user message stays in the model context, followed by the closer.
    const contextMessages = sm.buildSessionContext().messages as Array<{
      role?: string;
      content?: unknown;
    }>;
    const roles = contextMessages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "user", "assistant"]);
    expect(JSON.stringify(contextMessages[2].content)).toContain("do it");
  });

  it("keeps forwarded system entries on the chain without a closer when the turn completed", async () => {
    const sm = await createCompletedTurnSession();
    appendSystemEntryMessage(sm, "The gateway restarted.", 3);
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
  });

  it("closes the turn when system entries sit on top of a dangling user message", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendSystemEntryMessage(sm, "The gateway restarted.", 4);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    // Chain order is preserved: dangling user message, system entry, closer.
    const branch = sm.getBranch();
    const tail = branch.slice(-3);
    expect(tail[0].type === "message" && tail[0].message.role).toBe("user");
    expect(
      JSON.stringify(tail[0].type === "message" ? (tail[0].message as { content?: unknown }).content : ""),
    ).toContain("do it");
    expect(
      tail[1].type === "message" && (tail[1].message as unknown as Record<string, unknown>).playerOneSystem,
    ).toBeTruthy();
    expect(tail[2].type === "message" && tail[2].message.role).toBe("assistant");
    expect(leafText(sm).startsWith(CLOSER_HEAD)).toBe(true);
  });

  it("leaves streamed voice chunks alone: appended-without-run messages are not a dangling turn", async () => {
    const sm = await createCompletedTurnSession();
    appendVoiceChunkMessage(sm, "chunk-0000 text", 3);
    appendVoiceChunkMessage(sm, "chunk-0001 text", 4);
    appendVoiceChunkMessage(sm, "chunk-0002 text", 5);
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);

    // The final chunk starts the run, so the runner appends it as an ordinary
    // user message. The model must see one unbroken dictated sentence.
    sm.appendMessage({ role: "user", content: "chunk-0003-final text", timestamp: 6 });
    const contextMessages = sm.buildSessionContext().messages as Array<{ role?: string }>;
    expect(contextMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "user", "user"]);
    expect(userTexts(sm).slice(1)).toEqual([
      JSON.stringify("chunk-0000 text"),
      JSON.stringify("chunk-0001 text"),
      JSON.stringify("chunk-0002 text"),
      JSON.stringify("chunk-0003-final text"),
    ]);
    expect(JSON.stringify(contextMessages)).not.toContain(CLOSER_HEAD);
  });

  it("leaves a realtime call's caller line alone: the voice model answered it, no run took it", async () => {
    const sm = await createCompletedTurnSession();
    // The voice model's acknowledgement, then the caller's line, written once its transcription finished.
    sm.appendMessage({
      ...makeAssistant("Checking with her.", 3),
      [REMOTE_LIVE_VOICE_FIELD]: { speaker: "voice-model", provider: "xai", callId: "call-1" },
    } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    sm.appendMessage({
      role: "user",
      content: "Can you check the mailbox?",
      timestamp: 4,
      [REMOTE_LIVE_VOICE_FIELD]: { speaker: "operator", provider: "xai", callId: "call-1" },
    } as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    const leafBefore = sm.getLeafId();

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
  });

  it("still closes a genuinely interrupted turn that streamed voice chunks were appended on top of", async () => {
    const sm = await createCompletedTurnSession();
    // A real run input that no reply ever answered (the gateway restarted).
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendVoiceChunkMessage(sm, "chunk-0000 text", 4);
    appendVoiceChunkMessage(sm, "chunk-0001 text", 5);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);

    // The session tree is append-only and appendMessage only ever writes a
    // child of the leaf, so the closer lands at the end. Branching back to slot
    // it in behind "do it" would drop the chunks from the chain, which is the
    // defect this module was written to stop (see its header).
    expect(leafText(sm).startsWith(CLOSER_HEAD)).toBe(true);
    const contextMessages = sm.buildSessionContext().messages as Array<{ role?: string }>;
    expect(contextMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "user", "assistant"]);
    expect(userTexts(sm).slice(1)).toEqual([
      JSON.stringify("do it"),
      JSON.stringify("chunk-0000 text"),
      JSON.stringify("chunk-0001 text"),
    ]);
  });

  it("closes a dangling turn that only appended-without-run rows follow, once, not once per chunk", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendVoiceChunkMessage(sm, "chunk-0000 text", 4);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);
    // Second call at the next run start: the closer now answers the chain.
    expect(closeInterruptedTurnIfNeeded(sm)).toBe(false);
    const closers = (sm.buildSessionContext().messages as Array<{ content?: unknown }>).filter((m) =>
      JSON.stringify(m.content).includes(CLOSER_HEAD),
    );
    expect(closers).toHaveLength(1);
  });

  it("still closes a dangling turn when a scheduled task's post landed after it: the post answers nobody", async () => {
    // After a restart the catch-up runs a missed task, which posts into the
    // chat before the person writes again (`cron/chat-delivery.ts`).
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendSystemEntryMessage(sm, "The gateway restarted.", 4);
    sm.appendMessage({
      ...makeAssistant("Three things need you today.", 5),
      [SCHEDULED_TASK_POST_FIELD]: { jobId: "job-1", jobName: "Morning triage", runAtMs: 5, status: "ok" },
    } as unknown as Parameters<SessionManager["appendMessage"]>[0]);

    expect(closeInterruptedTurnIfNeeded(sm)).toBe(true);
    expect(leafText(sm).startsWith(CLOSER_HEAD)).toBe(true);
  });

  it("is a no-op when the previous turn has an assistant reply, and never asks for the zone", async () => {
    const sm = await createCompletedTurnSession();
    const leafBefore = sm.getLeafId();
    const resolveTimeZone = vi.fn(() => "Europe/Berlin");

    expect(closeInterruptedTurnIfNeeded(sm, { resolveTimeZone })).toBe(false);
    expect(sm.getLeafId()).toBe(leafBefore);
    expect(resolveTimeZone).not.toHaveBeenCalled();
  });
});

describe("the closer says when the response was interrupted", () => {
  it("states the time a stop cut the run off, taken from the gateway's own notice", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    // The drain saw the stop and wrote its notice; the next boot wrote its own,
    // whose time is only as good as the run marker it was built from.
    appendGatewayInterruption(sm, { interruptedBy: "stop", deliveredChars: 0 });
    appendGatewayInterruption(sm, { restartId: "instance-2", interruptedAt: CUT_OFF_AT - 90_000 });

    expect(closeInterruptedTurnIfNeeded(sm, { now: NEXT_RUN_AT })).toBe(true);

    expect(leafText(sm)).toBe(
      "[Response interrupted at 2:03:22pm 11/Nov/2026 UTC: " +
        "the gateway restarted before the previous run replied." +
        CLOSER_TAIL,
    );
    expect(leafSystemMeta(sm)).toEqual({
      type: "abort",
      severity: "warn",
      forwardToModel: true,
      rollupKey: "interrupted-turn",
      data: { reason: "gateway_restart", interruptedAt: CUT_OFF_AT },
    });
  });

  it("does not pass the boot sweep's time off as the cut-off: after a crash it is the run's start", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendGatewayInterruption(sm, {});

    expect(closeInterruptedTurnIfNeeded(sm, { now: NEXT_RUN_AT })).toBe(true);

    expect(leafText(sm)).toBe(
      "[Response interrupted: the gateway restarted before the previous run replied. " +
        "The time it was cut off was not recorded; " +
        "this notice was written at 2:10:00pm 11/Nov/2026 UTC, when the next run started." +
        CLOSER_TAIL,
    );
    expect(leafSystemMeta(sm)).toMatchObject({ data: { reason: "gateway_restart" } });
    expect(leafSystemMeta(sm)).not.toHaveProperty("data.interruptedAt");
  });

  it("says the time was not recorded, and when it was written, when nothing in the transcript says why", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });

    expect(closeInterruptedTurnIfNeeded(sm, { now: NEXT_RUN_AT })).toBe(true);

    const text = leafText(sm);
    expect(text).toBe(
      "[Response interrupted: the previous run ended before it replied, " +
        "for example because the gateway restarted. " +
        "The time it was cut off was not recorded; " +
        "this notice was written at 2:10:00pm 11/Nov/2026 UTC, when the next run started." +
        CLOSER_TAIL,
    );
    expect(text).not.toMatch(/--|\u2014/);
    expect(leafSystemMeta(sm)).toEqual({
      type: "abort",
      severity: "warn",
      forwardToModel: true,
      rollupKey: "interrupted-turn",
      data: { reason: "run_ended" },
    });
  });

  it("prints its times in the zone the turn is given", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendGatewayInterruption(sm, { interruptedBy: "stop", deliveredChars: 0 });

    closeInterruptedTurnIfNeeded(sm, { now: NEXT_RUN_AT, resolveTimeZone: () => "Europe/Berlin" });

    expect(leafText(sm)).toContain("[Response interrupted at 3:03:22pm 11/Nov/2026 Europe/Berlin: ");
  });

  it("ignores a stored time that is not a time", async () => {
    const sm = await createCompletedTurnSession();
    sm.appendMessage({ role: "user", content: "do it", timestamp: 3 });
    appendGatewayInterruption(sm, { interruptedBy: "stop", interruptedAt: Number.MAX_VALUE });

    expect(closeInterruptedTurnIfNeeded(sm, { now: NEXT_RUN_AT })).toBe(true);

    expect(leafText(sm)).toContain("The time it was cut off was not recorded");
  });

  it("walks past a persisted /compact command row marked appendedWithoutRun while still closing real interrupted turns", async () => {
    const dir = await createTmpDir();
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
    sm.appendMessage(makeAssistant("hi there", 2));
    const sessionFile = sm.getSessionFile();
    if (!sessionFile) {
      throw new Error("expected persisted session file");
    }

    const appended = appendUserTranscriptMessage({
      message: "/compact ",
      savedImages: [],
      sessionKey: "agent:main:aa:compact-test",
      sessionId: "compact-test",
      storePath: path.join(dir, "sessions.json"),
      sessionFile,
      timestamp: 3,
      appendedWithoutRun: true,
    });
    expect(appended.ok).toBe(true);

    const reopened = SessionManager.open(sessionFile);
    const leafBefore = reopened.getLeafId();
    expect(closeInterruptedTurnIfNeeded(reopened, { now: NEXT_RUN_AT })).toBe(false);
    expect(reopened.getLeafId()).toBe(leafBefore);

    // A real user turn persisted after that without a reply is still closed.
    reopened.appendMessage({ role: "user", content: "do the real task", timestamp: 4 });
    expect(closeInterruptedTurnIfNeeded(reopened, { now: NEXT_RUN_AT })).toBe(true);
    expect(leafText(reopened).startsWith(CLOSER_HEAD)).toBe(true);
  });
});

describe("shouldCloseInterruptedTurnForAttempt", () => {
  it("skips interrupted-turn closure for pre-compaction-check, compactOnly, and resumed failed turns", () => {
    expect(
      shouldCloseInterruptedTurnForAttempt({
        inputSystemEntry: { type: "pre-compaction-check" },
      }),
    ).toBe(false);
    expect(shouldCloseInterruptedTurnForAttempt({ compactOnly: true })).toBe(false);
    expect(shouldCloseInterruptedTurnForAttempt({ resumeFailedTurn: true })).toBe(false);
    expect(shouldCloseInterruptedTurnForAttempt({})).toBe(true);
    expect(
      shouldCloseInterruptedTurnForAttempt({
        inputSystemEntry: { type: "post-compaction-check" },
      }),
    ).toBe(true);
  });
});
