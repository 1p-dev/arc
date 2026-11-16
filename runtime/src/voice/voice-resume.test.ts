import { describe, expect, it, vi } from "vitest";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import type { VoiceSessionRecord } from "./sessions.js";
import {
  __testing,
  abortCutVoiceRuns,
  buildVoiceResumeEntry,
  resolveVoiceBotResume,
  startVoiceResume,
  VOICE_RESUME_MESSAGE,
  VOICE_RESUME_TEXT,
  trackLiveVoiceRun,
  type VoiceResumeDeps,
} from "./voice-resume.js";

/**
 * A reconnect that cut the agent off mid-reply: the gateway starts the turn
 * that continues it on a typed entry. The browser used to send "Please
 * continue where you left off." as a chat message, shown as the operator's
 * (2026-11-16).
 */

const call = {
  agentId: "ada",
  callId: "call-1",
  instanceId: "attempt-1",
  sessionKey: "agent:ada:voice:call-1",
} as VoiceSessionRecord;

function deps(overrides: Partial<VoiceResumeDeps> = {}) {
  const run = vi.fn(async () => ({ runId: "run-1" }));
  const d: VoiceResumeDeps = {
    subagent: { run } as unknown as VoiceResumeDeps["subagent"],
    getVoiceSession: vi.fn(() => call) as unknown as VoiceResumeDeps["getVoiceSession"],
    isHostedChat: vi.fn(async () => false),
    ...overrides,
  };
  return { d, run };
}

describe("the resume turn after a reconnect", () => {
  it("runs on a typed voice notice, never a user message, for the call that is live", async () => {
    const { d, run } = deps();
    const outcome = await startVoiceResume(
      { sessionKey: call.sessionKey, callId: "call-1", instanceId: "attempt-1", attempt: 2 },
      d,
    );
    expect(outcome).toBe("started");
    expect(d.getVoiceSession).toHaveBeenCalledWith({
      sessionKey: call.sessionKey,
      callId: "call-1",
      instanceId: "attempt-1",
    });
    expect(run).toHaveBeenCalledTimes(1);
    const input = (run.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(input).toMatchObject({
      sessionKey: call.sessionKey,
      deliver: false,
      idempotencyKey: "voice-resume:call-1:attempt-1:2",
      inputSystemEntry: {
        type: "system-notice",
        text: VOICE_RESUME_TEXT,
        data: { source: "voice", event: "resume", callId: "call-1", instanceId: "attempt-1", attempt: 2 },
        idempotencyKey: "voice-resume:call-1:attempt-1:2",
      },
    });
    expect(String(input.message)).not.toContain("Please continue where you left off");
  });

  it("starts nothing when no call is live, on a Fast voice call, or in a chat another installation started", async () => {
    const none = deps({ getVoiceSession: vi.fn(() => undefined) as unknown as VoiceResumeDeps["getVoiceSession"] });
    expect(await startVoiceResume({ sessionKey: call.sessionKey }, none.d)).toBe("no_call");
    expect(none.run).not.toHaveBeenCalled();

    const fast = deps({
      getVoiceSession: vi.fn(() => ({ ...call, realtimeMode: true })) as unknown as VoiceResumeDeps["getVoiceSession"],
    });
    expect(await startVoiceResume({ sessionKey: call.sessionKey }, fast.d)).toBe("fast_voice");
    expect(fast.run).not.toHaveBeenCalled();

    const hosted = deps({ isHostedChat: vi.fn(async () => true) });
    expect(await startVoiceResume({ sessionKey: call.sessionKey }, hosted.d)).toBe("hosted_chat");
    expect(hosted.run).not.toHaveBeenCalled();
  });

  it("is one turn per call attempt, and runs without tools", () => {
    expect(buildVoiceResumeEntry(call, 1).idempotencyKey).toBe("voice-resume:call-1:attempt-1:1");
    expect(buildVoiceResumeEntry(call, 1).idempotencyKey).not.toBe(buildVoiceResumeEntry(call, 2).idempotencyKey);
    expect(
      resolveSystemEntryToolDisable({
        agentId: "ada",
        lane: undefined,
        inputType: "system-notice",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
  });
});

// Frank, 2026-11-16: "the agent should say the rest out loud". A voice-bot that asks for the continue itself speaks it.
describe("the resume a voice-bot asks for itself", () => {
  const lookups = (record: Partial<VoiceSessionRecord> | undefined, hosted = false) => ({
    getVoiceSession: vi.fn(() =>
      record ? ({ ...call, voiceResume: true, ...record } as VoiceSessionRecord) : undefined,
    ) as unknown as VoiceResumeDeps["getVoiceSession"],
    isHostedChat: vi.fn(async () => hosted),
  });

  it("is nothing without the header, so an ordinary turn runs as before", async () => {
    expect(
      await resolveVoiceBotResume(
        { header: undefined, heard: undefined, sessionKey: call.sessionKey, runId: "r1" },
        lookups({}),
      ),
    ).toBeUndefined();
    expect(
      await resolveVoiceBotResume(
        { header: "0", heard: undefined, sessionKey: call.sessionKey, runId: "r1" },
        lookups({}),
      ),
    ).toBeUndefined();
  });

  it("runs on a typed voice notice with what the caller last heard, one per request", async () => {
    const answer = await resolveVoiceBotResume(
      { header: "1", heard: encodeURIComponent("the 3pm slot is"), sessionKey: call.sessionKey, runId: "chatcmpl_1" },
      lookups({}),
    );
    expect(answer).toMatchObject({
      message: VOICE_RESUME_MESSAGE,
      entry: {
        type: "system-notice",
        data: { source: "voice", event: "resume", callId: "call-1", instanceId: "attempt-1", spoken: true },
        idempotencyKey: "voice-resume:call-1:attempt-1:chatcmpl_1",
      },
    });
    const entry = (answer as { entry: { text: string } }).entry;
    expect(entry.text).toBe(`${VOICE_RESUME_TEXT} The caller last heard you say: "the 3pm slot is"`);
  });

  it("keeps the end of a long or broken heard text, and leaves it out when unreadable", async () => {
    const long = await resolveVoiceBotResume(
      { header: "1", heard: encodeURIComponent(`${"a".repeat(700)} end`), sessionKey: call.sessionKey, runId: "r" },
      lookups({}),
    );
    expect((long as { entry: { text: string } }).entry.text).toMatch(/a end"$/);
    expect((long as { entry: { text: string } }).entry.text.length).toBeLessThan(VOICE_RESUME_TEXT.length + 650);
    const broken = await resolveVoiceBotResume(
      { header: "1", heard: "%E0%A4%A", sessionKey: call.sessionKey, runId: "r" },
      lookups({}),
    );
    expect((broken as { entry: { text: string } }).entry.text).toBe(VOICE_RESUME_TEXT);
  });

  it("is refused without a live call, on a call not marked for it, on a Fast voice call, and in another installation's chat", async () => {
    const ask = { header: "1", heard: undefined, sessionKey: call.sessionKey, runId: "r" };
    expect(await resolveVoiceBotResume(ask, lookups(undefined))).toBe("refused");
    expect(await resolveVoiceBotResume(ask, lookups({ voiceResume: undefined }))).toBe("refused");
    expect(await resolveVoiceBotResume(ask, lookups({ realtimeMode: true }))).toBe("refused");
    expect(await resolveVoiceBotResume(ask, lookups({}, true))).toBe("refused");
  });

  it("leaves the browser's reconnect report starting nothing on a call its voice-bot resumes, so the reply is given once", async () => {
    const { d, run } = deps({
      getVoiceSession: vi.fn(() => ({ ...call, voiceResume: true })) as unknown as VoiceResumeDeps["getVoiceSession"],
    });
    expect(await startVoiceResume({ sessionKey: call.sessionKey, attempt: 1 }, d)).toBe("voice_bot");
    expect(run).not.toHaveBeenCalled();
  });
});

// Frank, 2026-11-16 (via the Arc coordinator): a resume stops the cut turn so the rest is spoken at once, but only
// while it writes text. A turn with a tool running finishes as before and the resume waits.
describe("the cut turn a resume replaces", () => {
  const key = "agent:ada:voice:call-1";

  it("is stopped while it only writes text, and the resume's own turn is left alone", () => {
    __testing.reset();
    const cut = vi.fn();
    const own = vi.fn();
    trackLiveVoiceRun({ sessionKey: key, runId: "cut", abort: cut });
    trackLiveVoiceRun({ sessionKey: key, runId: "resume", abort: own });
    expect(abortCutVoiceRuns(key, "resume", "why")).toBe("aborted");
    expect(cut).toHaveBeenCalledWith("why");
    expect(own).not.toHaveBeenCalled();
  });

  it("is left to finish while a tool runs, and stopped once the tool is done", () => {
    __testing.reset();
    const cut = vi.fn();
    const run = trackLiveVoiceRun({ sessionKey: key, runId: "cut", abort: cut });
    run.toolStarted("tc-1");
    expect(abortCutVoiceRuns(key, "resume", "why")).toBe("tool_running");
    expect(cut).not.toHaveBeenCalled();
    run.toolEnded("tc-1");
    expect(abortCutVoiceRuns(key, "resume", "why")).toBe("aborted");
    expect(cut).toHaveBeenCalledTimes(1);
  });

  it("is nothing once its request has ended, or on another chat", () => {
    __testing.reset();
    const cut = vi.fn();
    const run = trackLiveVoiceRun({ sessionKey: key, runId: "cut", abort: cut });
    expect(abortCutVoiceRuns("agent:ada:voice:call-2", "resume", "why")).toBe("none");
    run.release();
    expect(abortCutVoiceRuns(key, "resume", "why")).toBe("none");
    expect(cut).not.toHaveBeenCalled();
  });
});
