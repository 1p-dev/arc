import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import { agentCommand, createGatewaySuiteHarness, installGatewayTestHooks } from "./test-helpers.js";

const participationSpy = vi.hoisted(() => vi.fn(async () => null));

vi.mock("../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: participationSpy,
}));

installGatewayTestHooks({ scope: "suite" });

const SERVER_OPTIONS = {
  host: "127.0.0.1",
  auth: { mode: "token" as const, token: "secret" },
  controlUiEnabled: false,
  openAiChatCompletionsEnabled: true,
};

const VOICE_CHAT = "agent:main:voice:browser-call-1";

let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({ serverOptions: SERVER_OPTIONS });
});

afterAll(async () => {
  await harness.close();
});

async function sendCompletion(headers: Record<string, string> = {}) {
  agentCommand.mockReset();
  agentCommand.mockResolvedValueOnce({ payloads: [{ text: "ok" }] } as never);
  const res = await fetch(`http://127.0.0.1:${harness.port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer secret",
      "x-player-one-session-key": VOICE_CHAT,
      "x-player-one-routing-surface": "voice",
      ...headers,
    },
    body: JSON.stringify({
      model: "player-one:main",
      messages: [{ role: "user", content: "hello over voice" }],
    }),
  });
  expect(res.status).toBe(200);
  await res.text();
}

describe("openai-http standard voice operator participation (T-1214)", () => {
  afterEach(() => {
    endVoiceSession({ sessionKey: VOICE_CHAT });
    participationSpy.mockClear();
  });

  it("records participation for a live non-telephony operator voice call with starter operatorId", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-owner-1",
    });

    await sendCompletion();

    expect(participationSpy).toHaveBeenCalledTimes(1);
    expect(participationSpy).toHaveBeenCalledWith({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      operatorId: "user-owner-1",
    });
  });

  it("does NOT record participation for a telephony call (even with ownerAuthority metadata, until #1339 PIN)", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: { ownerAuthority: true },
    });

    await sendCompletion();

    expect(participationSpy).not.toHaveBeenCalled();
  });

  it("does NOT record participation for a non-operator voice call or a plain HTTP API call", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "pipecat",
      startedByOrigin: "api",
    });
    await sendCompletion();
    expect(participationSpy).not.toHaveBeenCalled();

    endVoiceSession({ sessionKey: VOICE_CHAT });
    await sendCompletion();
    expect(participationSpy).not.toHaveBeenCalled();
  });
});
