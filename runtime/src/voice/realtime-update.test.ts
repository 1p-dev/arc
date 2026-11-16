import { beforeEach, describe, expect, it, vi } from "vitest";
import { VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE } from "../canon/voice-speech-models.js";
import {
  buildRealtimeUpdate,
  handOnRunReplyToCall,
  type RealtimeUpdateDeps,
  resetRealtimeUpdatesForTests,
} from "./realtime-update.js";
import type { VoiceSessionRecord } from "./sessions.js";

const sessionKey = "agent:wanda:voice:7443a7de";

function call(overrides: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord {
  return {
    agentId: "wanda",
    callId: "7443a7de",
    instanceId: "instance-1",
    sessionKey,
    transport: "websocket",
    startedAt: "2026-11-16T23:35:00.000Z",
    updatedAt: "2026-11-16T23:35:00.000Z",
    realtimeMode: true,
    ...overrides,
  } as VoiceSessionRecord;
}

function deps(overrides: Partial<RealtimeUpdateDeps> = {}) {
  const tell = vi.fn(async (_call: { callId: string; instanceId: string }, _text: string) => true);
  const given: RealtimeUpdateDeps = {
    getVoiceSession: () => call(),
    supports: (capability) => capability === VOICE_TUNNEL_CAPABILITY_FAST_VOICE_UPDATE,
    voiceTookAnswerOf: async () => false,
    agentName: () => "Wanda",
    tell,
    ...overrides,
  };
  return { tell, given };
}

describe("handOnRunReplyToCall", () => {
  beforeEach(() => resetRealtimeUpdatesForTests());

  it("tells a live realtime call a teammate's result the agent answered in the chat, once", async () => {
    const { tell, given } = deps();
    const reply = { sessionKey, runId: "run-teammate", text: "Mai found two new messages in the mailbox." };
    await expect(handOnRunReplyToCall(reply, given)).resolves.toBe(true);
    await expect(handOnRunReplyToCall(reply, given)).resolves.toBe(false);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell).toHaveBeenCalledWith(
      { callId: "7443a7de", instanceId: "instance-1" },
      buildRealtimeUpdate("Wanda", "Mai found two new messages in the mailbox."),
    );
    expect(tell.mock.calls[0]?.[1]).toContain('starting with "Wanda says"');
  });

  it("leaves an answer the voice already took from ask_agent alone", async () => {
    const { tell, given } = deps({ voiceTookAnswerOf: async () => true });
    await expect(
      handOnRunReplyToCall({ sessionKey, runId: "voice-request:7443a7de:instance-1:call-9", text: "Done." }, given),
    ).resolves.toBe(false);
    expect(tell).not.toHaveBeenCalled();
  });

  it("tells an ask_agent answer that came after the voice stopped waiting", async () => {
    const { tell, given } = deps({ voiceTookAnswerOf: async () => false });
    await expect(
      handOnRunReplyToCall({ sessionKey, runId: "voice-request:7443a7de:instance-1:call-9", text: "Sent." }, given),
    ).resolves.toBe(true);
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it("does nothing on a chained call, where the agent speaks for itself", async () => {
    const { tell, given } = deps({ getVoiceSession: () => call({ realtimeMode: false }) });
    await expect(handOnRunReplyToCall({ sessionKey, runId: "run-1", text: "Hello." }, given)).resolves.toBe(false);
    expect(tell).not.toHaveBeenCalled();
  });

  it("does nothing for a voice-bot that does not tell updates, or a chat with no call", async () => {
    const older = deps({ supports: () => false });
    await expect(handOnRunReplyToCall({ sessionKey, runId: "run-1", text: "Hello." }, older.given)).resolves.toBe(
      false,
    );
    const noCall = deps({ getVoiceSession: () => undefined });
    await expect(handOnRunReplyToCall({ sessionKey, runId: "run-1", text: "Hello." }, noCall.given)).resolves.toBe(
      false,
    );
    expect(older.tell).not.toHaveBeenCalled();
    expect(noCall.tell).not.toHaveBeenCalled();
  });

  it("does not tell a call that was replaced while the request settled", async () => {
    let lookups = 0;
    const { tell, given } = deps({
      getVoiceSession: () => (lookups++ === 0 ? call() : call({ instanceId: "instance-2" })),
    });
    await expect(handOnRunReplyToCall({ sessionKey, runId: "run-1", text: "Hello." }, given)).resolves.toBe(false);
    expect(tell).not.toHaveBeenCalled();
  });

  it("says so when the call's voice model could not take the update, and may tell it again", async () => {
    const answers = [false, true];
    const tell = vi.fn(async (_call: { callId: string; instanceId: string }, _text: string) => answers.shift() ?? true);
    const { given } = deps({ tell });
    const reply = { sessionKey, runId: "run-1", text: "Hello." };
    await expect(handOnRunReplyToCall(reply, given)).resolves.toBe(false);
    await expect(handOnRunReplyToCall(reply, given)).resolves.toBe(true);
    expect(tell).toHaveBeenCalledTimes(2);
  });

  it("never throws when the voice-bot cannot be reached", async () => {
    const { given } = deps({
      tell: async () => {
        throw new Error("The voice bot did not respond in time.");
      },
    });
    await expect(handOnRunReplyToCall({ sessionKey, runId: "run-1", text: "Hello." }, given)).resolves.toBe(false);
  });
});
