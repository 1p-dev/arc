import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractInboundSenderLabel, stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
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

/** One provider request, streamed, resolved with everything that came back. */
function postTelephonyTurn(params: { callId: string; messages: Array<{ role: string; content: string }> }) {
  return new Promise<string>((resolve, reject) => {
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
        if (res.statusCode !== 200) {
          reject(new Error(`unexpected status ${res.statusCode}`));
          return;
        }
        res.on("data", (chunk) => {
          received += String(chunk);
        });
        res.on("end", () => resolve(received));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(
      JSON.stringify({
        model: "player-one",
        stream: true,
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
      // A stranger's number: non-owner, explicitly (operator ruling, 2026-09-04).
      expect(run.senderIsOwner).toBe(false);
    }
    expect(second.runId).not.toBe(first.runId);

    expect(getVoiceSession({ callId })?.metadata?.lastReplyText).toBe(`You said: ${secondWords}`);
    endVoiceSession({ callId });
  }, 60_000);
});
