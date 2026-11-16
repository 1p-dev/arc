import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentCommand, installGatewayTestHooks, withGatewayServer } from "./test-helpers.js";

/**
 * A voice-bot's own resume after a mid-reply reconnect (voice/voice-resume.ts): the turn runs on the typed entry, not
 * on the request's words, and a refused one answers with no reply instead of replaying the caller's last words.
 */
const { resolveVoiceBotResume, abortCutVoiceRuns } = vi.hoisted(() => ({
  resolveVoiceBotResume: vi.fn(),
  abortCutVoiceRuns: vi.fn((_sessionKey: string, _resumeRunId: string, _reason: unknown) => "aborted"),
}));
vi.mock("../voice/voice-resume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voice/voice-resume.js")>()),
  resolveVoiceBotResume,
  abortCutVoiceRuns,
}));

installGatewayTestHooks({ scope: "test" });

const OPENAI_SERVER_OPTIONS = {
  host: "127.0.0.1",
  auth: { mode: "token" as const, token: "secret" },
  controlUiEnabled: false,
  openAiChatCompletionsEnabled: true,
};

async function post(headers: Record<string, string>, stream = false) {
  let status = 0;
  let body = "";
  await withGatewayServer(
    async ({ port }) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret", ...headers },
        body: JSON.stringify({
          model: "player-one",
          stream,
          messages: [{ role: "user", content: "What is on my calendar?" }],
        }),
      });
      status = res.status;
      body = await res.text();
    },
    { serverOptions: OPENAI_SERVER_OPTIONS },
  );
  return { status, body };
}

const entry = {
  type: "system-notice",
  severity: "info",
  text: "The live voice call dropped while you were speaking, and has reconnected.",
  data: { source: "voice", event: "resume", callId: "call-1", instanceId: "attempt-1", spoken: true },
  idempotencyKey: "voice-resume:call-1:attempt-1:r",
};

describe("the voice-bot's resume request", () => {
  beforeEach(() => {
    agentCommand.mockReset();
    agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] } as never);
    resolveVoiceBotResume.mockReset();
    abortCutVoiceRuns.mockClear();
  });

  it("runs the turn on the typed entry, never on the request's words", async () => {
    resolveVoiceBotResume.mockResolvedValue({ message: "Continue the voice reply.", entry });
    const { status } = await post({ "x-player-one-voice-resume": "1", "x-player-one-voice-resume-heard": "the%203pm" });
    expect(status).toBe(200);
    expect(resolveVoiceBotResume.mock.calls[0]?.[0]).toMatchObject({ header: "1", heard: "the%203pm" });
    const input = agentCommand.mock.calls[0]?.[0] as { message?: string; inputSystemEntry?: unknown };
    expect(input.inputSystemEntry).toEqual(entry);
    expect(input.message).toBe("Continue the voice reply.");
    expect(JSON.stringify(input)).not.toContain("What is on my calendar?");
    // The cut turn on the chat is stopped so the rest is spoken at once (a turn with a tool running is left).
    expect(abortCutVoiceRuns).toHaveBeenCalledTimes(1);
    expect(abortCutVoiceRuns.mock.calls[0]?.[0]).toBeTruthy();
  });

  it("answers a refused resume with an empty reply and starts no turn", async () => {
    resolveVoiceBotResume.mockResolvedValue("refused");
    const plain = await post({ "x-player-one-voice-resume": "1" });
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.body).choices[0].message.content).toBe("");
    const streamed = await post({ "x-player-one-voice-resume": "1" }, true);
    expect(streamed.status).toBe(200);
    expect(streamed.body).toContain("data: [DONE]");
    expect(streamed.body).not.toContain("What is on my calendar?");
    expect(agentCommand).not.toHaveBeenCalled();
    expect(abortCutVoiceRuns).not.toHaveBeenCalled();
  });

  it("leaves an ordinary request as it was", async () => {
    resolveVoiceBotResume.mockResolvedValue(undefined);
    await post({});
    const input = agentCommand.mock.calls[0]?.[0] as { message?: string; inputSystemEntry?: unknown };
    expect(input.inputSystemEntry).toBeUndefined();
    expect(input.message).toContain("What is on my calendar?");
    expect(abortCutVoiceRuns).not.toHaveBeenCalled();
  });
});
