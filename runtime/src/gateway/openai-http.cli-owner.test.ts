import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cliOwnerRunDoor,
  type CliOwnerRunDoor,
  noteCliRunRefused,
  resetCliOwnerRunsForTest,
} from "../agents/cli-owner-runs.js";
import { OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "../agents/outside-turn-text.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../vault/runtime.js";
import { endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import { registerPhoneLine } from "../voice/telephony/lines.js";
import { readPhoneLineSecret } from "../voice/telephony/secrets.js";
import { beginVoiceTunnelRequest, VOICE_TUNNEL_REQUEST_HEADER } from "../voice/tunnel-request-marks.js";
import { agentCommand, createGatewaySuiteHarness, installGatewayTestHooks } from "./test-helpers.js";

/**
 * The OpenAI-compatible endpoints and a model that runs as a program on this computer: which requests mark their run
 * as the owner's for that model's check (only Arc's own voice connection's, by its request mark, on a call the owner
 * started), and what a failed turn reads like: on a non-streamed request (or a streamed run that throws before a
 * lifecycle error closes the stream), the neutral sentence when a command-line model was refused for it — a streamed
 * `/v1` caller usually gets an empty answer when the lifecycle error closes the stream first — and the full message
 * otherwise, whoever the caller. The model side is the harness's stand-in agent command, which records what it is
 * handed and what the run's mark is while it runs.
 */

installGatewayTestHooks({ scope: "suite" });

const SERVER_OPTIONS = {
  host: "127.0.0.1",
  auth: { mode: "token" as const, token: "secret" },
  controlUiEnabled: false,
  openAiChatCompletionsEnabled: true,
  openResponsesEnabled: true,
};

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture

const VOICE_CHAT = "agent:main:voice:cli-owner-call-1";
/** A walk that ended with a command-line model refused for the request. */
const REFUSAL_FAILURE = `All models failed (1): claude-cli/opus: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`;
/** A walk that ended for any other reason. */
const OTHER_FAILURE = "All models failed (1): anthropic/x: rate limited";
const NAMES_A_MODEL = /claude|cli|opus/i;

/** What the stand-in agent command is handed. */
type RunOpts = {
  runId: string;
  sessionKey?: string;
  messageChannel?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  provider?: string;
  model?: string;
};

type Seen = { opts: RunOpts; door: CliOwnerRunDoor | undefined; ownerFlag?: boolean };

let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({ serverOptions: SERVER_OPTIONS });
});

afterAll(async () => {
  await harness.close();
});

beforeEach(() => {
  resetCliOwnerRunsForTest();
});

afterEach(async () => {
  endVoiceSession({ sessionKey: VOICE_CHAT });
  resetCliOwnerRunsForTest();
  const { clearPlatformCallerCheckerForTest } = await import("./platform-caller.js");
  clearPlatformCallerCheckerForTest();
  const { resetOutsideAgentTurnLimitForTests } = await import("../infra/outside-turn-limit.js");
  resetOutsideAgentTurnLimitForTests();
});

/** A software caller on a hosted install: the hosting extension's check allows the exchanged token. */
async function allowSoftwareCaller(): Promise<void> {
  const { registerPlatformCallerCheckerFor } = await import("./platform-caller.js");
  const registered = registerPlatformCallerCheckerFor("player-one-cloud", {
    check: async () => ({ outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 }),
  });
  expect(registered.ok).toBe(true);
}

/** The tool gate's owner flag for a turn, as the embedded runner reads it from the command's fields. */
async function toolGateOwnerFlag(opts: RunOpts): Promise<boolean> {
  const { readTurnOrigin } = await import("../agents/turn-origin.js");
  const { withSessionPassOnMark } = await import("../agents/tools/policy/inside-session.js");
  const { turnOriginHasOwnerFlag } = await import("../agents/tools/policy/outside-turn-gate.js");
  const sessionKey = opts.sessionKey ?? "";
  return turnOriginHasOwnerFlag(
    withSessionPassOnMark(
      readTurnOrigin({
        sessionKey,
        inputProvenance: opts.inputProvenance,
        senderIsOwner: opts.senderIsOwner,
        ownerAuthoritySource: opts.ownerAuthoritySource,
        messageChannel: opts.messageChannel,
        trigger: "user",
      }),
      sessionKey,
    ),
  );
}

/** Answers the next run with "ok", recording its fields and its mark while it runs. */
function answerNextRun(params: { withOwnerFlag?: boolean } = {}): Seen[] {
  const seen: Seen[] = [];
  agentCommand.mockReset();
  agentCommand.mockImplementationOnce((async (opts: RunOpts) => {
    seen.push({
      opts,
      door: cliOwnerRunDoor(opts.runId),
      ...(params.withOwnerFlag ? { ownerFlag: await toolGateOwnerFlag(opts) } : {}),
    });
    return { payloads: [{ text: "ok" }] };
  }) as never);
  return seen;
}

/** What a stand-in run fails with: a message (thrown as an Error), an error, or one made from the run's fields. */
type Failure = string | Error | ((opts: RunOpts) => string | Error);

/** Fails the next run with this failure, recording its fields while it runs. */
function failNextRun(failure: Failure): Seen[] {
  const seen: Seen[] = [];
  agentCommand.mockReset();
  agentCommand.mockImplementationOnce((async (opts: RunOpts) => {
    seen.push({ opts, door: cliOwnerRunDoor(opts.runId) });
    const made = typeof failure === "function" ? failure(opts) : failure;
    throw typeof made === "string" ? new Error(made) : made;
  }) as never);
  return seen;
}

async function postChat(params: {
  bearer?: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}): Promise<Response> {
  return await fetch(`http://127.0.0.1:${harness.port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.bearer ?? "secret"}`,
      ...params.headers,
    },
    body: JSON.stringify({
      model: "player-one:main",
      messages: [{ role: "user", content: "hello" }],
      ...params.body,
    }),
  });
}

/** A live call on a chat that the operator started, as the voice connection registers one. */
function startOperatorCall(sessionKey: string): void {
  startVoiceSession({
    sessionKey,
    agentId: "main",
    transport: "pipecat",
    startedByOrigin: "operator",
    startedByOperatorId: "user-owner-1",
  });
}

/** The headers the voice connection forwards: the chat, the voice surface and, when given, a request mark. */
function voiceHeaders(sessionKey: string, mark?: string): Record<string, string> {
  return {
    "x-player-one-session-key": sessionKey,
    "x-player-one-routing-surface": "voice",
    ...(mark === undefined ? {} : { [VOICE_TUNNEL_REQUEST_HEADER]: mark }),
  };
}

/** The content of the streamed chunk that ends the reply. */
function stopChunkContent(sse: string): unknown {
  const chunks = sse
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)) as { choices?: Array<Record<string, unknown>> });
  const stop = chunks.flatMap((chunk) => chunk.choices ?? []).find((choice) => choice.finish_reason === "stop");
  return (stop?.delta as { content?: unknown } | undefined)?.content;
}

describe("the owner's voice call through Arc's own voice connection marks its run for a program model", () => {
  it("marks the run while it runs, releases it after, and leaves the tool gate's owner flag as it is", async () => {
    startOperatorCall(VOICE_CHAT);
    const tunnel = beginVoiceTunnelRequest();
    try {
      const seen = answerNextRun({ withOwnerFlag: true });
      const res = await postChat({ headers: voiceHeaders(VOICE_CHAT, tunnel.mark) });
      expect(res.status).toBe(200);
      await res.text();

      expect(seen).toHaveLength(1);
      const [run] = seen as [Seen];
      expect(run.opts.senderIsOwner).toBe(true);
      expect(run.door).toEqual({ kind: "browser-voice" });
      expect(cliOwnerRunDoor(run.opts.runId)).toBeUndefined();
      expect(run.ownerFlag).toBe(await toolGateOwnerFlag(run.opts));
    } finally {
      tunnel.end();
    }
  });
});

describe("the owner speaking on a live standard voice call is person activity", () => {
  it("notes the owner's voice turn, and not an app's request on the same chat without the connection's mark", async () => {
    const { listenToPersonActivity } = await import("../test-helpers/person-activity.js");
    let heard = 0;
    const release = listenToPersonActivity(() => {
      heard++;
    });
    startOperatorCall(VOICE_CHAT);
    const tunnel = beginVoiceTunnelRequest();
    try {
      answerNextRun();
      await (await postChat({ headers: voiceHeaders(VOICE_CHAT, tunnel.mark) })).text();
      expect(heard).toBe(1);
      answerNextRun();
      await (await postChat({ headers: voiceHeaders(VOICE_CHAT) })).text();
      expect(heard).toBe(1);
    } finally {
      tunnel.end();
      release();
    }
  });
});

describe("requests that do not mark their run", () => {
  it("an app on the gateway's token naming the chat with the operator's live call, with no mark", async () => {
    startOperatorCall(VOICE_CHAT);
    const seen = answerNextRun();
    const res = await postChat({ headers: voiceHeaders(VOICE_CHAT) });
    expect(res.status).toBe(200);
    await res.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("the same request with a mark value this process never issued", async () => {
    startOperatorCall(VOICE_CHAT);
    const seen = answerNextRun();
    const res = await postChat({ headers: voiceHeaders(VOICE_CHAT, "3f1d9c2e-8a7b-4c55-9e0a-1b2c3d4e5f60") });
    expect(res.status).toBe(200);
    await res.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("the same request with a mark already ended", async () => {
    startOperatorCall(VOICE_CHAT);
    const tunnel = beginVoiceTunnelRequest();
    tunnel.end();
    const seen = answerNextRun();
    const res = await postChat({ headers: voiceHeaders(VOICE_CHAT, tunnel.mark) });
    expect(res.status).toBe(200);
    await res.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("an open mark on a chat whose live call someone else started, or with no live call", async () => {
    startVoiceSession({ sessionKey: VOICE_CHAT, agentId: "main", transport: "pipecat", startedByOrigin: "api" });
    const tunnel = beginVoiceTunnelRequest();
    try {
      const othersCall = answerNextRun();
      const first = await postChat({ headers: voiceHeaders(VOICE_CHAT, tunnel.mark) });
      expect(first.status).toBe(200);
      await first.text();
      expect(othersCall).toHaveLength(1);
      expect(othersCall[0]?.door).toBeUndefined();

      endVoiceSession({ sessionKey: VOICE_CHAT });
      const noCall = answerNextRun();
      const second = await postChat({ headers: voiceHeaders(VOICE_CHAT, tunnel.mark) });
      expect(second.status).toBe(200);
      await second.text();
      expect(noCall).toHaveLength(1);
      expect(noCall[0]?.door).toBeUndefined();
    } finally {
      tunnel.end();
    }
  });

  it("a software caller with an open mark, with an operator call live on its chat", async () => {
    await allowSoftwareCaller();
    const softwareChat = "agent:main:software:cli-owner-voice";
    startOperatorCall(softwareChat);
    const tunnel = beginVoiceTunnelRequest();
    try {
      const seen = answerNextRun();
      const res = await postChat({ bearer: EXCHANGED_JWT, headers: voiceHeaders(softwareChat, tunnel.mark) });
      expect(res.status).toBe(200);
      await res.text();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.opts.senderIsOwner).toBe(false);
      expect(seen[0]?.door).toBeUndefined();
    } finally {
      tunnel.end();
      endVoiceSession({ sessionKey: softwareChat });
    }
  });

  it("/v1/responses with an open mark, on the chat with the operator's live call", async () => {
    startOperatorCall(VOICE_CHAT);
    const tunnel = beginVoiceTunnelRequest();
    try {
      const seen = answerNextRun();
      const res = await fetch(`http://127.0.0.1:${harness.port}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
          ...voiceHeaders(VOICE_CHAT, tunnel.mark),
        },
        body: JSON.stringify({ model: "player-one:main", input: "hello" }),
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.door).toBeUndefined();
    } finally {
      tunnel.end();
    }
  });

  describe("a phone call", () => {
    let lineKey: string;
    let previousPublicUrl: string | undefined;

    beforeAll(async () => {
      previousPublicUrl = process.env.PLAYER_ONE_PUBLIC_URL;
      process.env.PLAYER_ONE_PUBLIC_URL = "https://tenant.example.test";
      setVaultRuntimeOptionsForTests({
        dbPath: `${process.env.PLAYER_ONE_STATE_DIR ?? "."}/cli-owner-vault-${Date.now()}.db`,
        keyProvider: new StaticVaultKeyProvider({
          activeKeyId: "cli-owner-key",
          keys: { "cli-owner-key": Buffer.alloc(32, 7) },
          protection: "memory",
        }),
      });
      const receipt = await registerPhoneLine({
        agentId: "main",
        projectId: "project-cli-owner",
        provider: "vapi",
        numbers: ["+442079460002"],
        operatorNumbers: ["+447400123457"],
      });
      lineKey = (await readPhoneLineSecret(receipt.line.lineId, receipt.line.keyVaultItemId))!;
    });

    afterAll(() => {
      closeVaultRuntimeForTests();
      if (previousPublicUrl === undefined) {
        delete process.env.PLAYER_ONE_PUBLIC_URL;
      } else {
        process.env.PLAYER_ONE_PUBLIC_URL = previousPublicUrl;
      }
    });

    it("a telephony turn carrying an open mark", async () => {
      const callId = `vapi-cli-owner-${Date.now()}`;
      const tunnel = beginVoiceTunnelRequest();
      const seen = answerNextRun();
      const res = await postChat({
        bearer: lineKey,
        headers: { [VOICE_TUNNEL_REQUEST_HEADER]: tunnel.mark },
        body: {
          model: "player-one",
          stream: true,
          call: {
            id: callId,
            type: "inboundPhoneCall",
            customer: { number: "+447700900132" },
            phoneNumber: { number: "+442079460002" },
          },
        },
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.opts.sessionKey).toBe(`agent:main:voice:${callId}`);
      expect(seen[0]?.door).toBeUndefined();
      tunnel.end();
      endVoiceSession({ callId });
    }, 60_000);
  });
});

describe("a caller naming a program model itself", () => {
  // The harness stands in for the whole agent command (test-helpers.mocks.ts), and the real command needs a session
  // store, a configured claude-cli model and the model catalogue before it reaches the runner, which this gateway
  // harness does not provide. So this captures the command input the endpoint builds and asks the runner's own check,
  // with the turn built as commands/agent.ts (cliTurnOfAgentCommand) builds it for runCliAgent. The runner's refusal
  // itself is covered at runCliAgent and agentCommand level.
  async function nameProgramModel(caller: { bearer?: string; sessionKey: string }) {
    const { cliRunMayStartForTurn } = await import("../agents/cli-owner-turn.js");
    const { loadConfig } = await import("../config/config.js");
    const checked: boolean[] = [];
    agentCommand.mockReset();
    agentCommand.mockImplementationOnce((async (opts: RunOpts) => {
      const turn = {
        run: {
          trigger: "user",
          messageChannel: opts.messageChannel,
          senderIsOwner: opts.senderIsOwner,
          ownerAuthoritySource: opts.ownerAuthoritySource,
          inputSystemEntry: opts.inputSystemEntry,
          inputSystemEntries: opts.inputSystemEntries,
          inputProvenance: opts.inputProvenance,
        },
      };
      checked.push(cliRunMayStartForTurn({ turn, sessionKey: opts.sessionKey, runId: opts.runId, cfg: loadConfig() }));
      // What the walk ends with once the runner has refused its only candidate.
      throw new Error(REFUSAL_FAILURE);
    }) as never);

    const res = await postChat({
      bearer: caller.bearer,
      headers: { "x-player-one-session-key": caller.sessionKey },
      body: { model: "claude-cli/opus" },
    });
    const body = (await res.json()) as { error?: { message?: string; code?: string } };
    const calls = agentCommand.mock.calls as unknown as Array<[RunOpts]>;
    expect(calls).toHaveLength(1);
    return { opts: calls[0][0], checked, body };
  }

  it("a software caller: the runner's check refuses the turn, and the reply is the neutral sentence", async () => {
    await allowSoftwareCaller();
    const { opts, checked, body } = await nameProgramModel({
      bearer: EXCHANGED_JWT,
      sessionKey: "agent:main:software:cli-owner-model",
    });
    expect(opts).toMatchObject({ provider: "claude-cli", model: "opus", senderIsOwner: false });
    expect(checked).toEqual([false]);
    expect(body.error?.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(body.error?.code).toBe("unavailable");
  });

  it("an app on the gateway's token: the runner's check refuses the turn, and the reply is the neutral sentence", async () => {
    const { opts, checked, body } = await nameProgramModel({ sessionKey: "agent:main:openai-cli-owner-model" });
    expect(opts).toMatchObject({ provider: "claude-cli", model: "opus", senderIsOwner: true });
    expect(opts.inputProvenance).toMatchObject({ kind: "external_user", sourceChannel: "openai-http" });
    expect(checked).toEqual([false]);
    expect(body.error?.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(body.error?.code).toBe("unavailable");
  });
});

describe("a failed turn's text", () => {
  /** The error message a non-stream reply carries and the content of a streamed reply's last chunk, for one failure. */
  async function failureText(
    failure: Failure,
    caller: { bearer?: string; sessionKey?: string } = {},
  ): Promise<{
    status: number;
    message: string | undefined;
    code: string | undefined;
    retryAfter: string | null;
    streamed: unknown;
  }> {
    const headers: Record<string, string> = caller.sessionKey ? { "x-player-one-session-key": caller.sessionKey } : {};
    failNextRun(failure);
    const res = await postChat({ bearer: caller.bearer, headers });
    const body = (await res.json()) as { error?: { message?: string; code?: string } };
    const streamHeaders: Record<string, string> = caller.sessionKey
      ? { "x-player-one-session-key": `${caller.sessionKey}-stream` }
      : {};
    failNextRun(failure);
    const streamedRes = await postChat({ bearer: caller.bearer, headers: streamHeaders, body: { stream: true } });
    expect(streamedRes.status).toBe(200);
    return {
      status: res.status,
      message: body.error?.message,
      code: body.error?.code,
      retryAfter: res.headers.get("retry-after"),
      streamed: stopChunkContent(await streamedRes.text()),
    };
  }

  it("the owner on the gateway's token reads only the neutral sentence for a command-line model refusal", async () => {
    const text = await failureText(() => REFUSAL_FAILURE);
    expect(text.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(text.code).toBe("unavailable");
    expect(text.streamed).toBe(`Error: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`);
  });

  it("the owner on the gateway's token reads any other failure in full", async () => {
    const text = await failureText(() => OTHER_FAILURE);
    expect(text.status).toBe(500);
    expect(text.message).toContain(OTHER_FAILURE);
    expect(text.streamed).toEqual(expect.stringMatching(/^Error: /));
    expect(text.streamed).toEqual(expect.stringContaining(OTHER_FAILURE));
  });

  it("a software caller reads only the neutral sentence for a command-line model refusal", async () => {
    await allowSoftwareCaller();
    const text = await failureText(() => REFUSAL_FAILURE, {
      bearer: EXCHANGED_JWT,
      sessionKey: "agent:main:software:cli-owner-refusal",
    });
    expect(text.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(text.code).toBe("unavailable");
    expect(text.streamed).toBe(`Error: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`);
  });

  it("a software caller reads a non-model-walk failure in full", async () => {
    await allowSoftwareCaller();
    const nonWalkFailure = "upstream request timed out";
    const text = await failureText(() => nonWalkFailure, {
      bearer: EXCHANGED_JWT,
      sessionKey: "agent:main:software:cli-owner-other",
    });
    expect(text.status).toBe(500);
    expect(text.message).toContain(nonWalkFailure);
    expect(text.streamed).toEqual(expect.stringContaining(nonWalkFailure));
  });

  it("reads only the neutral sentence when the refusal is in a walk attempt and not in the message", async () => {
    const { createModelFallbackFailureError } = await import("../agents/model-fallback-failure.js");
    const walkFailure = () =>
      createModelFallbackFailureError({
        message: "All models failed (1)",
        attempts: [{ provider: "claude-cli", model: "opus", error: OUTSIDE_TURN_NO_ANSWER_MESSAGE, reason: "unknown" }],
      });
    expect(walkFailure().message).not.toContain(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    const text = await failureText(walkFailure);
    expect(text.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(text.code).toBe("unavailable");
    expect(text.streamed).toBe(`Error: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`);
  });

  describe("a run whose command-line model was refused, ending on another model's failure", () => {
    it.each<[string, { bearer?: string; sessionKey?: string }]>([
      ["an app on the gateway's token", {}],
      ["a software caller", { bearer: EXCHANGED_JWT, sessionKey: "agent:main:software:cli-owner-noted" }],
    ])("%s reads the neutral sentence, status 503, code unavailable and no Retry-After", async (_, caller) => {
      if (caller.bearer) {
        await allowSoftwareCaller();
      }
      const { FailoverError } = await import("../agents/failover-error.js");
      const text = await failureText((opts) => {
        noteCliRunRefused(opts.runId);
        return new FailoverError("All models failed (1): anthropic/x: 429 rate limited", {
          reason: "rate_limit",
          status: 429,
          provider: "anthropic",
          model: "x",
          retryAfterMs: 30_000,
        });
      }, caller);
      expect(text.status).toBe(503);
      expect(text.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
      expect(text.code).toBe("unavailable");
      expect(text.retryAfter).toBeNull();
      expect(text.streamed).toBe(`Error: ${OUTSIDE_TURN_NO_ANSWER_MESSAGE}`);
    });

    it("a billing failure reads status 503 and code unavailable, not billing", async () => {
      const { FailoverError } = await import("../agents/failover-error.js");
      const text = await failureText((opts) => {
        noteCliRunRefused(opts.runId);
        return new FailoverError("All models failed (1): anthropic/x: credit balance too low", {
          reason: "billing",
          status: 402,
          provider: "anthropic",
          model: "x",
          retryAfterMs: 30_000,
        });
      });
      expect(text.status).toBe(503);
      expect(text.message).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
      expect(text.code).toBe("unavailable");
      expect(text.retryAfter).toBeNull();
    });

    it("a restart keeps its own message and code", async () => {
      const { GatewayDrainingError } = await import("../process/command-queue.js");
      const { GATEWAY_RESTARTING_MESSAGE } = await import("./openai-http.js");
      const text = await failureText((opts) => {
        noteCliRunRefused(opts.runId);
        return new GatewayDrainingError();
      });
      expect(text.status).toBe(503);
      expect(text.message).toBe(GATEWAY_RESTARTING_MESSAGE);
      expect(text.code).toBe("gateway_restarting");
      expect(text.streamed).toBe(`Error: ${GATEWAY_RESTARTING_MESSAGE}`);
    });

    it("another run's refusal leaves this run's failure in full", async () => {
      noteCliRunRefused("chatcmpl_another-run");
      const text = await failureText(() => OTHER_FAILURE);
      expect(text.message).toContain(OTHER_FAILURE);
    });
  });

  it("redacts ModelFallbackFailureError details for non-owner software callers while keeping status, Retry-After, and owner output", async () => {
    const { createModelFallbackFailureError } = await import("../agents/model-fallback-failure.js");
    const { CONTACT_FAILURE_TEXT } = await import("../canon/contact-failure.js");
    const walkFailure = () =>
      createModelFallbackFailureError({
        message:
          "All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)",
        attempts: [
          {
            provider: "openai-codex",
            model: "gpt-6.3-astra",
            error: "Work (openai-codex:work) rate limited",
            reason: "rate_limit",
          },
        ],
        retryAfterMs: 60_000,
      });

    const ownerText = await failureText(walkFailure);
    expect(ownerText.status).toBe(429);
    expect(ownerText.code).toBe("rate_limit");
    expect(ownerText.retryAfter).toBe("60");
    expect(ownerText.message).toContain("openai-codex:work");
    expect(ownerText.streamed).toContain("openai-codex:work");

    await allowSoftwareCaller();
    const softwareText = await failureText(walkFailure, {
      bearer: EXCHANGED_JWT,
      sessionKey: "agent:main:software:cli-owner-model-walk",
    });
    expect(softwareText.status).toBe(429);
    expect(softwareText.code).toBe("rate_limit");
    expect(softwareText.retryAfter).toBe("60");
    expect(softwareText.message).toBe(CONTACT_FAILURE_TEXT);
    expect(softwareText.message).not.toContain("openai-codex:work");
    expect(softwareText.streamed).toBe(`Error: ${CONTACT_FAILURE_TEXT}`);
    expect(softwareText.streamed).not.toContain("openai-codex:work");
  });

  it("a software caller on /v1/responses reads a failure that names no model or provider", async () => {
    await allowSoftwareCaller();
    failNextRun(REFUSAL_FAILURE);
    const res = await fetch(`http://127.0.0.1:${harness.port}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${EXCHANGED_JWT}`,
        "x-player-one-session-key": "agent:main:software:cli-owner-responses",
      },
      body: JSON.stringify({ model: "agent:main", input: "hello" }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { status?: string; model?: string; error?: { message?: string } };
    expect(agentCommand).toHaveBeenCalledTimes(1);
    expect(body.status).toBe("failed");
    expect(body.error?.message).toBe("internal error");
    expect(JSON.stringify(body.error)).not.toMatch(NAMES_A_MODEL);
    expect(String(body.model)).not.toMatch(NAMES_A_MODEL);
  });
});
