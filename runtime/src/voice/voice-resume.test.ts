import { describe, expect, it, vi } from "vitest";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import type { VoiceSessionRecord } from "./sessions.js";
import { buildVoiceResumeEntry, startVoiceResume, VOICE_RESUME_TEXT, type VoiceResumeDeps } from "./voice-resume.js";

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
