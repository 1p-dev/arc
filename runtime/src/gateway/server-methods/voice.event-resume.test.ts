/**
 * `voice.event` on a reconnect that cut the agent off mid-reply (`resume: true`): the reconnect notice is appended
 * as before, and the gateway starts the turn that continues the reply (voice-resume.ts). The browser used to send
 * "Please continue where you left off." as a chat message, shown as the operator's (2026-11-16).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { appendSystemEntry, startVoiceResume } = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "notice-1" })),
  startVoiceResume: vi.fn(async () => "started"),
}));

vi.mock("../system-entry.js", () => ({ appendSystemEntry }));
vi.mock("../../voice/voice-resume.js", () => ({ startVoiceResume }));

const { voiceHandlers } = await import("./voice.js");

async function report(params: Record<string, unknown>) {
  let outcome: { ok: boolean; payload?: Record<string, unknown> } = { ok: false };
  await voiceHandlers["voice.event"]({
    params,
    respond(ok: boolean, payload?: Record<string, unknown>) {
      outcome = { ok, payload };
    },
  } as never);
  return outcome;
}

describe("voice.event on a reconnect", () => {
  beforeEach(() => {
    appendSystemEntry.mockClear();
    startVoiceResume.mockClear();
  });

  it("appends the reconnect notice and starts the resume turn for the call named", async () => {
    const outcome = await report({
      sessionKey: "agent:main:aa:voice-1",
      event: "reconnected",
      text: "Voice call connection dropped and reconnected (while the assistant was speaking).",
      data: { mode: "bot-speaking", attempt: 2 },
      resume: true,
      callId: "call-1",
      instanceId: "attempt-1",
    });

    expect(outcome).toEqual({ ok: true, payload: { ok: true, messageId: "notice-1", resume: "started" } });
    expect(appendSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:voice-1",
        type: "system-notice",
        data: expect.objectContaining({ source: "voice", event: "reconnected", mode: "bot-speaking" }),
      }),
    );
    expect(startVoiceResume).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:voice-1",
      callId: "call-1",
      instanceId: "attempt-1",
      attempt: 2,
    });
  });

  it("starts no turn for a reconnect that asks for none, or for any other event", async () => {
    await report({ sessionKey: "agent:main:aa:voice-1", event: "reconnected", data: { mode: "idle" } });
    await report({ sessionKey: "agent:main:aa:voice-1", event: "error", resume: true });
    expect(appendSystemEntry).toHaveBeenCalledTimes(2);
    expect(startVoiceResume).not.toHaveBeenCalled();
  });

  it("keeps the notice when the resume turn cannot start", async () => {
    startVoiceResume.mockRejectedValueOnce(new Error("no runtime"));
    const outcome = await report({ sessionKey: "agent:main:aa:voice-1", event: "reconnected", resume: true });
    expect(outcome).toEqual({ ok: true, payload: { ok: true, messageId: "notice-1", resume: "failed" } });
  });
});
