import { beforeEach, describe, expect, it, vi } from "vitest";
/**
 * A fast-voice call's words reach its chat only through this writer (#821):
 * OpenAI Realtime answers, so no agent run writes them. Only a live
 * fast-voice call on the same attempt may write, and a retry appends once.
 */

const { sessions, lookup, append, index, scope } = vi.hoisted(() => ({
  sessions: { getVoiceSession: vi.fn() },
  lookup: { loadSessionEntry: vi.fn() },
  append: { appendAssistantTranscriptMessage: vi.fn(), appendUserTranscriptMessage: vi.fn() },
  index: { indexTranscriptMessage: vi.fn() },
  scope: { resolveSessionAgentId: vi.fn(() => "ada") },
}));

vi.mock("./sessions.js", () => sessions);
vi.mock("../gateway/session-utils.lookup.js", () => lookup);
vi.mock("../gateway/server-methods/chat-transcript-append.js", () => append);
vi.mock("../sessions/session-index-message.js", () => index);
vi.mock("../agents/agent-scope.js", () => scope);

const { appendRealtimeVoiceTranscript } = await import("./realtime-transcript.js");
type RealtimeTranscriptLine = Parameters<typeof appendRealtimeVoiceTranscript>[0];

const call = {
  agentId: "ada",
  callId: "call-1",
  instanceId: "attempt-1",
  sessionKey: "agent:ada:voice:call-1",
  realtimeMode: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  sessions.getVoiceSession.mockReturnValue(call);
  lookup.loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: "/state/sessions.db",
    entry: { sessionId: "sess-1", sessionFile: "/state/sess-1.jsonl", easySessionVersion: 1 },
    canonicalKey: "agent:ada:voice:call-1",
  });
  append.appendUserTranscriptMessage.mockReturnValue({ ok: true, messageId: "m-user", message: { role: "user" } });
  append.appendAssistantTranscriptMessage.mockReturnValue({
    ok: true,
    messageId: "m-assistant",
    message: { role: "assistant" },
  });
});

const line = { sessionKey: call.sessionKey, callId: "call-1", instanceId: "attempt-1" };

describe("a fast-voice call's transcript", () => {
  it("writes the caller's words as a user row and the reply as an assistant row, keyed by the call's order", () => {
    expect(
      appendRealtimeVoiceTranscript({ ...line, role: "user", text: " What is the capital of France? ", seq: 0 }),
    ).toEqual({ status: "appended", messageId: "m-user" });
    expect(appendRealtimeVoiceTranscript({ ...line, role: "assistant", text: "Paris.", seq: 1 })).toEqual({
      status: "appended",
      messageId: "m-assistant",
    });

    expect(append.appendUserTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "What is the capital of France?",
        sessionId: "sess-1",
        sessionKey: "agent:ada:voice:call-1",
        idempotencyKey: "voice-realtime:call-1:attempt-1:0",
        createIfMissing: true,
      }),
    );
    expect(append.appendAssistantTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Paris.",
        idempotencyKey: "voice-realtime:call-1:attempt-1:1",
        broadcastSessionKey: "agent:ada:voice:call-1",
      }),
    );
    // Counted in the chat catalogue, as a run's own rows are.
    expect(index.indexTranscriptMessage).toHaveBeenCalledTimes(2);
  });

  it("appends a retried line once", () => {
    append.appendAssistantTranscriptMessage.mockReturnValue({ ok: true });
    expect(appendRealtimeVoiceTranscript({ ...line, role: "assistant", text: "Paris.", seq: 1 })).toEqual({
      status: "duplicate",
    });
    expect(index.indexTranscriptMessage).not.toHaveBeenCalled();
  });

  it("refuses a line for an ordinary call, an ended call or another attempt", () => {
    sessions.getVoiceSession.mockReturnValueOnce({ ...call, realtimeMode: undefined });
    expect(appendRealtimeVoiceTranscript({ ...line, role: "user", text: "hi", seq: 0 })).toMatchObject({
      status: "refused",
      reason: "not_realtime_call",
    });
    sessions.getVoiceSession.mockReturnValueOnce(undefined);
    expect(
      appendRealtimeVoiceTranscript({ ...line, instanceId: "old", role: "user", text: "hi", seq: 0 }),
    ).toMatchObject({
      status: "refused",
      reason: "not_realtime_call",
    });
    // The lookup is by the exact attempt, so a stale line cannot land.
    expect(sessions.getVoiceSession).toHaveBeenLastCalledWith({
      sessionKey: call.sessionKey,
      callId: "call-1",
      instanceId: "old",
    });
    expect(append.appendUserTranscriptMessage).not.toHaveBeenCalled();
  });

  it("refuses an empty or malformed line before looking anything up", () => {
    for (const bad of [
      { role: "user", text: "   ", seq: 0 },
      { role: "system", text: "hi", seq: 0 },
      { role: "user", text: "hi", seq: -1 },
      { role: "user", text: "hi", seq: 1.5 },
    ]) {
      expect(appendRealtimeVoiceTranscript({ ...line, ...bad } as RealtimeTranscriptLine)).toMatchObject({
        reason: "invalid_line",
      });
    }
    expect(sessions.getVoiceSession).not.toHaveBeenCalled();
  });
});
