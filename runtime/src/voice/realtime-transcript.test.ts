import { beforeEach, describe, expect, it, vi } from "vitest";
/**
 * A fast-voice call's words reach its chat only through this writer (#821):
 * OpenAI Realtime answers, so no agent run writes them. Only a live
 * fast-voice call on the same attempt may write, and a retry appends once.
 */

const { sessions, lookup, append, index, scope, zone, participation } = vi.hoisted(() => ({
  sessions: { getVoiceSession: vi.fn() },
  lookup: { loadSessionEntry: vi.fn() },
  append: { appendAssistantTranscriptMessage: vi.fn(), appendUserTranscriptMessage: vi.fn() },
  index: { indexTranscriptMessage: vi.fn() },
  scope: { resolveSessionAgentId: vi.fn(() => "ada") },
  zone: { operatorTimeZoneForTurn: vi.fn(() => "Europe/Malta") },
  participation: { recordOperatorParticipation: vi.fn(async () => null) },
}));

vi.mock("./sessions.js", () => sessions);
vi.mock("../gateway/session-utils.lookup.js", () => lookup);
vi.mock("../gateway/server-methods/chat-transcript-append.js", () => append);
vi.mock("../sessions/session-index-message.js", () => index);
vi.mock("../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: participation.recordOperatorParticipation,
}));
vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  ...scope,
}));
vi.mock("../agents/prompt/operator-section.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  operatorTimeZoneForTurn: zone.operatorTimeZoneForTurn,
}));

const { appendRealtimeVoiceTranscript } = await import("./realtime-transcript.js");
type RealtimeTranscriptLine = Parameters<typeof appendRealtimeVoiceTranscript>[0];

const call = {
  agentId: "ada",
  callId: "call-1",
  instanceId: "attempt-1",
  sessionKey: "agent:ada:voice:call-1",
  realtimeMode: true,
  realtimeProvider: "openai",
  realtimeModel: "gpt-realtime",
};

beforeEach(() => {
  vi.clearAllMocks();
  sessions.getVoiceSession.mockReturnValue(call);
  lookup.loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: "/state/sessions.db",
    entry: { sessionId: "sess-1", sessionFile: "/state/sess-1.jsonl", playerOneSessionVersion: 1 },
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

  it("records on each row who spoke, the provider and model that served the call, and when the line began", () => {
    // 21:17:50 in Malta (CEST) on the day of the first calls.
    const at = Date.UTC(2026, 8, 24, 19, 17, 50);
    vi.useFakeTimers({ now: at + 3_000 });
    try {
      appendRealtimeVoiceTranscript({ ...line, role: "user", text: "What do you know about me?", seq: 2, at });
      appendRealtimeVoiceTranscript({
        ...line,
        role: "assistant",
        text: "Your name is Frank.",
        seq: 3,
        at: at + 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
    expect(append.appendUserTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        timestamp: at,
        remoteLiveVoice: {
          speaker: "operator",
          provider: "openai",
          model: "gpt-realtime",
          callId: "call-1",
          spokenAt: "9:17:50pm 24/Sep/2026 Europe/Malta",
        },
      }),
    );
    expect(append.appendAssistantTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        timestamp: at + 2_000,
        remoteLiveVoice: {
          speaker: "voice-model",
          provider: "openai",
          model: "gpt-realtime",
          callId: "call-1",
          spokenAt: "9:17:52pm 24/Sep/2026 Europe/Malta",
        },
      }),
    );
    // The operator's zone for this agent and chat, as every time the model reads.
    expect(zone.operatorTimeZoneForTurn).toHaveBeenCalledWith({ agentId: "ada", sessionKey: "agent:ada:voice:call-1" });
  });

  it("dates a line from now when the voice-bot's time is missing, in the future or implausibly old", () => {
    const now = Date.UTC(2026, 8, 24, 19, 20, 0);
    vi.useFakeTimers({ now });
    try {
      // A voice-bot clock a moment ahead of the gateway's is read as now.
      for (const at of [undefined, now + 60_000, now - 3_600_000, Number.NaN, now + 2_000]) {
        appendRealtimeVoiceTranscript({ ...line, role: "user", text: "hi", seq: 0, at });
      }
    } finally {
      vi.useRealTimers();
    }
    for (const [params] of append.appendUserTranscriptMessage.mock.calls) {
      expect(params).toMatchObject({
        timestamp: now,
        remoteLiveVoice: { spokenAt: "9:20:00pm 24/Sep/2026 Europe/Malta" },
      });
    }
    expect(append.appendUserTranscriptMessage).toHaveBeenCalledTimes(5);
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

const { queueRealtimeVoiceTranscript } = await import("./realtime-transcript.js");
const { enqueueCommandInLane } = await import("../process/command-queue.js");
const { resolveSessionLane } = await import("../agents/pi-embedded-runner/lanes.js");

describe("a fast-voice line spoken while a turn runs in the chat", () => {
  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it("is written after the turn ends, in order, and the voice-bot is answered at once", async () => {
    // The agent's turn for ask_agent holds the chat's lane, as a run does.
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(call.sessionKey),
      async () => await new Promise<void>((resolve) => (endTurn = resolve)),
    );

    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Anything yet?", seq: 4 })).toEqual({
      status: "queued",
    });
    expect(queueRealtimeVoiceTranscript({ ...line, role: "assistant", text: "Still on it.", seq: 5 })).toEqual({
      status: "queued",
    });
    await settle();
    expect(append.appendUserTranscriptMessage).not.toHaveBeenCalled();
    expect(append.appendAssistantTranscriptMessage).not.toHaveBeenCalled();

    endTurn();
    await turn;
    await settle();
    expect(append.appendUserTranscriptMessage).toHaveBeenCalledTimes(1);
    expect(append.appendAssistantTranscriptMessage).toHaveBeenCalledTimes(1);
    expect(append.appendUserTranscriptMessage.mock.invocationCallOrder[0]).toBeLessThan(
      append.appendAssistantTranscriptMessage.mock.invocationCallOrder[0],
    );
  });

  it("is written for the call it was accepted for, though the call ends while it waits", async () => {
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(call.sessionKey),
      async () => await new Promise<void>((resolve) => (endTurn = resolve)),
    );
    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Bye.", seq: 6 })).toEqual({ status: "queued" });
    sessions.getVoiceSession.mockReturnValue(undefined);
    endTurn();
    await turn;
    await settle();
    expect(append.appendUserTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "voice-realtime:call-1:attempt-1:6" }),
    );
  });

  it("is written at once, and answered with the write's own result, when no turn holds the chat", async () => {
    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Hello", seq: 9 })).toEqual({
      status: "appended",
      messageId: "m-user",
    });
    // The lane lets go of a finished write a moment later; a call's next line comes later still.
    await settle();
    append.appendUserTranscriptMessage.mockReturnValue({ ok: false, error: "disk full" });
    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Again", seq: 10 })).toMatchObject({
      status: "refused",
      reason: "write_failed",
    });
  });

  it("records operator participation for browser operator user lines, never for telephony or assistant lines", () => {
    sessions.getVoiceSession.mockReturnValue({
      ...call,
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-frank",
    });
    expect(appendRealtimeVoiceTranscript({ ...line, role: "user", text: "Hello browser", seq: 20 })).toEqual({
      status: "appended",
      messageId: "m-user",
    });
    expect(participation.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(participation.recordOperatorParticipation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:ada:voice:call-1",
        agentId: "ada",
        operatorId: "user-frank",
      }),
    );

    participation.recordOperatorParticipation.mockClear();
    expect(appendRealtimeVoiceTranscript({ ...line, role: "assistant", text: "Reply", seq: 21 })).toEqual({
      status: "appended",
      messageId: "m-assistant",
    });
    expect(participation.recordOperatorParticipation).not.toHaveBeenCalled();

    sessions.getVoiceSession.mockReturnValue({
      ...call,
      transport: "telephony",
      startedByOrigin: "operator",
      startedByOperatorId: "user-frank",
    });
    expect(appendRealtimeVoiceTranscript({ ...line, role: "user", text: "Phone caller", seq: 22 })).toEqual({
      status: "appended",
      messageId: "m-user",
    });
    expect(participation.recordOperatorParticipation).not.toHaveBeenCalled();
  });

  it("notes the operator's words on their own call once, never a retried line, the reply, another's call or a refused line", async () => {
    const { listenToPersonActivity } = await import("../test-helpers/person-activity.js");
    const heard: number[] = [];
    const release = listenToPersonActivity((at) => heard.push(at));
    try {
      const operatorsCall = { ...call, transport: "pipecat", startedByOrigin: "operator" };
      sessions.getVoiceSession.mockReturnValue(operatorsCall);
      const at = Date.now() - 60_000;
      queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Hello", seq: 20, at });
      await settle();
      expect(heard).toEqual([at]);

      append.appendUserTranscriptMessage.mockReturnValueOnce({ ok: true, message: { role: "user" } });
      queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Hello", seq: 20, at }); // the voice-bot's retry
      await settle();
      queueRealtimeVoiceTranscript({ ...line, role: "assistant", text: "Hi.", seq: 21 });
      await settle();
      sessions.getVoiceSession.mockReturnValue({ ...call, transport: "pipecat", startedByOrigin: "api" });
      queueRealtimeVoiceTranscript({ ...line, role: "user", text: "Someone else's call", seq: 22 });
      await settle();
      sessions.getVoiceSession.mockReturnValue(undefined);
      queueRealtimeVoiceTranscript({ ...line, role: "user", text: "hi", seq: 23 });
      await settle();
      expect(heard).toEqual([at]);
    } finally {
      release();
    }
  });

  it("is refused at once, not queued, when there is no live Fast voice call or the line is malformed", () => {
    sessions.getVoiceSession.mockReturnValue(undefined);
    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "hi", seq: 0 })).toMatchObject({
      status: "refused",
      reason: "not_realtime_call",
    });
    sessions.getVoiceSession.mockReturnValue(call);
    expect(queueRealtimeVoiceTranscript({ ...line, role: "user", text: "  ", seq: 0 })).toMatchObject({
      status: "refused",
      reason: "invalid_line",
    });
  });
});
