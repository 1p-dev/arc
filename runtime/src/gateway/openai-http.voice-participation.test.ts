import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cliOwnerRunDoor, type CliOwnerRunDoor, resetCliOwnerRunsForTest } from "../agents/cli-owner-runs.js";
import { readTurnOrigin, type TurnOriginRun } from "../agents/turn-origin.js";
import { endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import { beginVoiceTunnelRequest, VOICE_TUNNEL_REQUEST_HEADER } from "../voice/tunnel-request-marks.js";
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
  let doorDuringRun: CliOwnerRunDoor | undefined;
  let runId: string | undefined;
  agentCommand.mockReset();
  agentCommand.mockImplementationOnce((async (opts: { runId?: string }) => {
    runId = opts.runId;
    doorDuringRun = cliOwnerRunDoor(opts.runId);
    return { payloads: [{ text: "ok" }] };
  }) as never);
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
  return { doorDuringRun, runId };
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

describe("whose turn a standard voice call's is", () => {
  afterEach(() => {
    endVoiceSession({ sessionKey: VOICE_CHAT });
    resetCliOwnerRunsForTest();
  });

  /** The turn's origin as the run reads it, from the options the endpoint handed the agent. */
  function turnOriginOfLastRun() {
    const options = (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0] as TurnOriginRun;
    return readTurnOrigin({
      inputProvenance: options.inputProvenance,
      senderIsOwner: options.senderIsOwner,
      ownerAuthoritySource: options.ownerAuthoritySource,
      messageChannel: options.messageChannel,
      trigger: "user",
    });
  }

  /** Sends a completion carrying an open voice-tunnel request mark, releasing the mark after. */
  async function sendTunnelCompletion(headers: Record<string, string> = {}) {
    const tunnel = beginVoiceTunnelRequest();
    try {
      return await sendCompletion({ [VOICE_TUNNEL_REQUEST_HEADER]: tunnel.mark, ...headers });
    } finally {
      tunnel.end();
    }
  }

  it("is the operator's on a call the operator started through the voice tunnel", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-owner-1",
    });
    const { doorDuringRun, runId } = await sendTunnelCompletion();
    expect(turnOriginOfLastRun()).toMatchObject({ origin: "operator", passedOn: false });
    expect(doorDuringRun).toEqual({ kind: "browser-voice" });
    expect(cliOwnerRunDoor(runId)).toBeUndefined();
  });

  it("is an API client's when the request has no open voice tunnel mark", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "pipecat",
      startedByOrigin: "operator",
      startedByOperatorId: "user-owner-1",
    });
    const unmarked = await sendCompletion();
    expect(turnOriginOfLastRun().origin).toBe("api");
    expect(unmarked.doorDuringRun).toBeUndefined();

    const ended = beginVoiceTunnelRequest();
    ended.end();
    const afterEnd = await sendCompletion({ [VOICE_TUNNEL_REQUEST_HEADER]: ended.mark });
    expect(turnOriginOfLastRun().origin).toBe("api");
    expect(afterEnd.doorDuringRun).toBeUndefined();
  });

  it.each([
    ["an API client started", { transport: "pipecat", startedByOrigin: "api" as const }],
    ["another installation started", { transport: "pipecat", startedByOrigin: "remote" as const }],
    ["nothing recorded a starter for", { transport: "pipecat" }],
    ["came in by phone", { transport: "telephony", startedByOrigin: "phone" as const }],
    ["came in by phone under the operator's name", { transport: "telephony", startedByOrigin: "operator" as const }],
  ])("is never the operator's on a call %s", async (_label, call) => {
    startVoiceSession({ sessionKey: VOICE_CHAT, agentId: "main", ...call });
    const { doorDuringRun } = await sendTunnelCompletion();
    expect(turnOriginOfLastRun().origin).not.toBe("operator");
    expect(doorDuringRun).toBeUndefined();
  });

  it("is an API client's again once the call has ended", async () => {
    startVoiceSession({ sessionKey: VOICE_CHAT, agentId: "main", transport: "pipecat", startedByOrigin: "operator" });
    endVoiceSession({ sessionKey: VOICE_CHAT });
    const { doorDuringRun } = await sendTunnelCompletion();
    expect(turnOriginOfLastRun().origin).toBe("api");
    expect(doorDuringRun).toBeUndefined();
  });

  it("is an API client's when the request does not arrive on the voice surface", async () => {
    startVoiceSession({ sessionKey: VOICE_CHAT, agentId: "main", transport: "pipecat", startedByOrigin: "operator" });
    const { doorDuringRun } = await sendTunnelCompletion({ "x-player-one-routing-surface": "api" });
    expect(turnOriginOfLastRun().origin).toBe("api");
    expect(doorDuringRun).toBeUndefined();
  });

  it("is an API client's on /v1/chat/completions during a Fast voice call", async () => {
    startVoiceSession({
      sessionKey: VOICE_CHAT,
      agentId: "main",
      transport: "pipecat",
      startedByOrigin: "operator",
      realtimeMode: true,
    });
    const { doorDuringRun } = await sendTunnelCompletion();
    expect(turnOriginOfLastRun().origin).toBe("api");
    expect(doorDuringRun).toBeUndefined();
  });
});
