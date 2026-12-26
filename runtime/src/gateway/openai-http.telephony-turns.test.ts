import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { extractInboundSenderLabel, stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../vault/runtime.js";
import { endVoiceSession, getVoiceSession } from "../voice/sessions.js";
import { registerPhoneLine } from "../voice/telephony/lines.js";
import { readPhoneLineSecret } from "../voice/telephony/secrets.js";
import { agentCommand, getFreePort, installGatewayTestHooks } from "./test-helpers.js";

/**
 * Two phone turns through the real /v1 request path, against a live gateway.
 *
 * A phone turn is an ordinary turn on this request's own run (operator ruling,
 * 2026-09-03): the resolver binds the request to its chat and the caller's
 * words run as a user message wearing the untrusted-sender envelope, exactly
 * as a Telegram sender's message does. The only double is the model side, the
 * agent command the request reaches, which records what it is handed and
 * answers the words it was given.
 *
 * Two turns rather than one because the failure this guards is an off-by-one:
 * a second request answered from the FIRST caller's words. That is not
 * hypothetical. On mai (2026-09-03, 22:07) three turns were answered as if the
 * caller had said nothing, and the reply on the wire is the only place the
 * mistake is visible from outside, which is why the double answers what it
 * heard rather than a fixed string.
 */

const { cardsWritten } = vi.hoisted(() => ({
  cardsWritten: [] as Array<{ rawError: string; cardOnly?: boolean }>,
}));
vi.mock("./chat-request-failure.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-request-failure.js")>();
  return {
    ...actual,
    persistChatRequestFailureInSessionLane: (
      params: Parameters<typeof actual.persistChatRequestFailureInSessionLane>[0],
    ) => {
      cardsWritten.push(params);
      return actual.persistChatRequestFailureInSessionLane(params);
    },
  };
});

installGatewayTestHooks({ scope: "suite" });

let startGatewayServer: typeof import("./server.js").startGatewayServer;
let server: Awaited<ReturnType<typeof import("./server.js").startGatewayServer>>;
let port: number;
let lineKey: string;
let previousPublicUrl: string | undefined;

beforeAll(async () => {
  ({ startGatewayServer } = await import("./server.js"));
  port = await getFreePort();
  server = await startGatewayServer(port, {
    host: "127.0.0.1",
    auth: { mode: "token", token: "secret" },
    controlUiEnabled: false,
    openAiChatCompletionsEnabled: true,
  });
  previousPublicUrl = process.env.PLAYER_ONE_PUBLIC_URL;
  process.env.PLAYER_ONE_PUBLIC_URL = "https://tenant.example.test";
  setVaultRuntimeOptionsForTests({
    dbPath: `${process.env.PLAYER_ONE_STATE_DIR ?? "."}/telephony-turns-vault-${Date.now()}.db`,
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "telephony-turns-key",
      keys: { "telephony-turns-key": Buffer.alloc(32, 12) },
      protection: "memory",
    }),
  });
  const receipt = await registerPhoneLine({
    agentId: "main",
    projectId: "project-turns",
    provider: "vapi",
    numbers: ["+442079460001"],
    operatorNumbers: ["+447400123456"],
  });
  lineKey = (await readPhoneLineSecret(receipt.line.lineId, receipt.line.keyVaultItemId))!;
});

afterAll(async () => {
  closeVaultRuntimeForTests();
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_PUBLIC_URL = previousPublicUrl;
  }
  await server.close({ reason: "telephony turns suite done" });
});

/** What the model side was handed for one turn. */
type RunOpts = {
  runId: string;
  sessionKey?: string;
  message?: string;
  messageChannel?: string;
  deliver?: boolean;
  replyIsSpoken?: boolean;
  senderIsOwner?: boolean;
  inputSystemEntry?: unknown;
  runContext?: { routing?: { surface?: string; voiceMode?: boolean; scope?: string } };
};

function contentOf(sse: string): string {
  return sse
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
    .flatMap((chunk) => chunk.choices ?? [])
    .map((choice) => choice.delta?.content)
    .filter((value): value is string => typeof value === "string")
    .join("");
}

/** One provider request, streamed or JSON, resolved with status and body. */
function postTelephonyRequest(params: {
  callId: string;
  messages: Array<{ role: string; content: string }>;
  stream?: boolean;
}) {
  return new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    let received = "";
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${lineKey}` },
      },
      (res) => {
        res.on("data", (chunk) => {
          received += String(chunk);
        });
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body: received }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        model: "player-one",
        stream: params.stream ?? true,
        messages: params.messages,
        call: {
          id: params.callId,
          type: "inboundPhoneCall",
          customer: { number: "+447700900131" },
          phoneNumber: { number: "+442079460001" },
        },
      }),
    );
  });
}

/** One provider request, streamed, resolved with everything that came back. */
async function postTelephonyTurn(params: { callId: string; messages: Array<{ role: string; content: string }> }) {
  const { statusCode, body } = await postTelephonyRequest({ ...params, stream: true });
  if (statusCode !== 200) {
    throw new Error(`unexpected status ${statusCode}`);
  }
  return body;
}

describe("two phone turns on the real /v1 request path", () => {
  it("runs each utterance on its own run, under the caller envelope, and answers each from its own", async () => {
    const callId = `vapi-turns-${Date.now()}`;
    const chatKey = `agent:main:voice:${callId}`;
    const firstWords = "What model are you running on?";
    const secondWords = "Read out a paragraph of lorem ipsum, please.";
    /** Every run the requests started, in order, as the model side received it. */
    const runs: RunOpts[] = [];

    agentCommand.mockReset();
    // The double answers the words it was handed, so a reply belonging to the
    // previous turn arrives on the wire rather than having to be inferred.
    agentCommand.mockImplementation((async (opts: RunOpts) => {
      runs.push(opts);
      const heard = stripInboundMetadata(opts.message ?? "");
      const spoken = `[[e:say]]You said: ${heard}[[/e:say]]`;
      emitAgentEvent({ runId: opts.runId, stream: "assistant", data: { delta: spoken } });
      return { payloads: [{ text: spoken }] };
    }) as never);

    const firstSse = await postTelephonyTurn({ callId, messages: [{ role: "user", content: firstWords }] });
    expect(contentOf(firstSse)).toBe(`You said: ${firstWords}`);

    // The provider re-sends the whole history and appends the newest words.
    const secondSse = await postTelephonyTurn({
      callId,
      messages: [
        { role: "user", content: firstWords },
        { role: "assistant", content: `You said: ${firstWords}` },
        { role: "user", content: secondWords },
      ],
    });

    // The point of the two turns: the second response answers the SECOND
    // utterance. An off-by-one shows here as the first words coming back.
    expect(contentOf(secondSse)).toBe(`You said: ${secondWords}`);
    expect(contentOf(secondSse)).not.toContain(firstWords);

    expect(runs).toHaveLength(2);
    const [first, second] = runs as [RunOpts, RunOpts];

    // Each request ends with its own turn's words, in the user role, after the
    // caller envelope, and nothing typed.
    for (const [run, words] of [
      [first, firstWords],
      [second, secondWords],
    ] as const) {
      expect(run.inputSystemEntry).toBeUndefined();
      expect(run.message?.startsWith("Sender (untrusted metadata):")).toBe(true);
      expect(run.message?.endsWith(words)).toBe(true);
      // The identity the UI reads off the stored message, and the words alone
      // once the envelope is stripped for display (gateway/chat-sanitize.ts).
      expect(extractInboundSenderLabel(run.message ?? "")).toBe("Caller (+447700900131)");
      expect(stripInboundMetadata(run.message ?? "")).toBe(words);
      // Same call, same chat, voice surface in the telephony scope, on the
      // internal channel, delivering nowhere, and never as the operator.
      expect(run.sessionKey).toBe(chatKey);
      expect(run.runContext?.routing).toMatchObject({ surface: "voice", voiceMode: true, scope: "telephony" });
      expect(run.messageChannel).toBe("webchat");
      expect(run.deliver).toBe(false);
      expect(run.replyIsSpoken).toBe(true);
      // A stranger's number: non-owner, explicitly (operator ruling, 2026-09-04).
      expect(run.senderIsOwner).toBe(false);
    }
    expect(second.runId).not.toBe(first.runId);

    expect(getVoiceSession({ callId })?.metadata?.lastReplyText).toBe(`You said: ${secondWords}`);
    endVoiceSession({ callId });
  }, 60_000);

  it("answers a phone caller with one fixed sentence when the turn fails", async () => {
    const callId = `vapi-fail-${Date.now()}`;
    const rawDetail = "anthropic/work-account: 402 Payment Required";

    agentCommand.mockReset();
    agentCommand.mockRejectedValueOnce(new Error(rawDetail));
    const streamedSse = await postTelephonyTurn({
      callId,
      messages: [{ role: "user", content: "Hello?" }],
    });
    expect(contentOf(streamedSse)).toBe(CONTACT_FAILURE_TEXT);
    expect(streamedSse).not.toContain(rawDetail);

    agentCommand.mockRejectedValueOnce(new Error(rawDetail));
    const nonStreamRes = await postTelephonyRequest({
      callId,
      messages: [{ role: "user", content: "Hello again?" }],
      stream: false,
    });
    const parsed = JSON.parse(nonStreamRes.body) as { error?: { message?: string; code?: string } };
    expect(parsed.error?.message).toBe(CONTACT_FAILURE_TEXT);
    expect(parsed.error?.code).toBe("unavailable");
    expect(nonStreamRes.body).not.toContain(rawDetail);

    agentCommand.mockResolvedValueOnce({
      payloads: [{ text: rawDetail, isError: true }],
      meta: { stopReason: "error" },
    } as never);
    const errorPayloadSse = await postTelephonyTurn({
      callId,
      messages: [{ role: "user", content: "Still there?" }],
    });
    expect(contentOf(errorPayloadSse)).toBe(CONTACT_FAILURE_TEXT);
    expect(errorPayloadSse).not.toContain(rawDetail);

    // What the real command hands back: its delivery already put the sentence in and dropped the error mark.
    for (const stream of [true, false]) {
      agentCommand.mockResolvedValueOnce({
        payloads: [{ text: CONTACT_FAILURE_TEXT }],
        meta: { stopReason: "error" },
      } as never);
      const { statusCode, body } = await postTelephonyRequest({
        callId,
        messages: [{ role: "user", content: "Anyone?" }],
        stream,
      });
      expect(statusCode).toBe(200);
      const spoken = stream
        ? contentOf(body)
        : (JSON.parse(body) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content;
      expect(spoken).toBe(CONTACT_FAILURE_TEXT);
    }

    endVoiceSession({ callId });
  }, 60_000);

  it.each([true, false])(
    "keeps the whole reason no model answered on the owner's card (stream: %s)",
    async (stream) => {
      const callId = `vapi-walk-${stream}-${Date.now()}`;
      const reason = "All models failed (1): openai-codex/gpt-6.3-astra: Work rate limited (rate_limit)";
      const attempt = { provider: "openai-codex", model: "gpt-6.3-astra", error: "Work rate limited" };
      cardsWritten.length = 0;
      agentCommand.mockReset();
      agentCommand.mockRejectedValueOnce(
        createModelFallbackFailureError({ message: reason, attempts: [{ ...attempt, reason: "rate_limit" }] }),
      );
      const { body } = await postTelephonyRequest({ callId, messages: [{ role: "user", content: "Hello?" }], stream });
      expect(body).toContain(CONTACT_FAILURE_TEXT);
      expect(body).not.toContain("Work");
      expect(cardsWritten).toHaveLength(1);
      expect(cardsWritten[0]).toMatchObject({ cardOnly: true, rawError: expect.stringContaining("Work rate limited") });
      endVoiceSession({ callId });
    },
    60_000,
  );
});
