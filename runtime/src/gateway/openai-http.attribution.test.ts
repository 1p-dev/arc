import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveAttemptPromptOptions } from "../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import { endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import { agentCommand, createGatewaySuiteHarness, installGatewayTestHooks } from "./test-helpers.js";

/**
 * #772: whose words a turn through the OpenAI-compatible endpoints is.
 *
 * The shared gateway token names any chat with the session-key header, and
 * until this the turn reached the model and the chat as the operator typing.
 * Every turn the shared token writes now carries provenance naming the HTTP
 * surface, into an API chat or into the operator's own. The one exception is
 * the operator's own voice: the voice tunnel reaches a chat with a live call
 * through this same header, and those words are the operator's. The exception
 * is read from the voice registry, never from anything in the request.
 */

installGatewayTestHooks({ scope: "suite" });

const SERVER_OPTIONS = {
  host: "127.0.0.1",
  auth: { mode: "token" as const, token: "secret" },
  controlUiEnabled: false,
  openAiChatCompletionsEnabled: true,
  openResponsesEnabled: true,
};

const OPERATOR_CHAT = "agent:main:main";

type Surface = "/v1/chat/completions" | "/v1/responses";

function bodyFor(surface: Surface, extra: Record<string, unknown> = {}, text = "hello from a script"): unknown {
  return surface === "/v1/chat/completions"
    ? { model: "player-one:main", messages: [{ role: "user", content: text }], ...extra }
    : { model: "player-one:main", input: text, ...extra };
}

let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  harness = await createGatewaySuiteHarness({ serverOptions: SERVER_OPTIONS });
});

afterAll(async () => {
  await harness.close();
});

async function firstTurnOptions(
  surface: Surface,
  headers: Record<string, string> = {},
  body: Record<string, unknown> = {},
  text?: string,
) {
  agentCommand.mockReset();
  agentCommand.mockResolvedValueOnce({ payloads: [{ text: "ok" }] } as never);
  const res = await fetch(`http://127.0.0.1:${harness.port}${surface}`, {
    method: "POST",
    // An empty User-Agent unless a case sends one: fetch's own ("node") would
    // otherwise name every app in this file.
    headers: { "content-type": "application/json", authorization: "Bearer secret", "user-agent": "", ...headers },
    body: JSON.stringify(bodyFor(surface, body, text)),
  });
  expect(res.status).toBe(200);
  await res.text();
  return (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0] as
    | {
        sessionKey?: string;
        inputProvenance?: unknown;
        senderIsOwner?: boolean;
        message?: string;
        parseInlineDirectives?: boolean;
      }
    | undefined;
}

describe("a shared-token turn on the OpenAI-compatible endpoints (#772)", () => {
  afterEach(() => {
    endVoiceSession({ sessionKey: OPERATOR_CHAT });
  });

  it.each([
    ["/v1/chat/completions", "openai-http"],
    ["/v1/responses", "openresponses-http"],
  ] as const)("%s into the operator's own chat is attributed to the HTTP surface", async (surface, channel) => {
    const options = await firstTurnOptions(surface, { "x-player-one-session-key": OPERATOR_CHAT });
    expect(options?.sessionKey).toBe(OPERATOR_CHAT);
    expect(options?.inputProvenance).toEqual({ kind: "external_user", sourceChannel: channel });
  });

  it.each([
    ["/v1/chat/completions", "openai-http"],
    ["/v1/responses", "openresponses-http"],
  ] as const)("%s into a chat of its own is attributed to the HTTP surface too", async (surface, channel) => {
    const options = await firstTurnOptions(surface);
    expect(options?.sessionKey).not.toBe(OPERATOR_CHAT);
    expect(options?.inputProvenance).toEqual({ kind: "external_user", sourceChannel: channel });
  });

  it("a turn into a chat with the operator's live voice call stays the operator's", async () => {
    startVoiceSession({ sessionKey: OPERATOR_CHAT, agentId: "main" });
    const options = await firstTurnOptions("/v1/chat/completions", { "x-player-one-session-key": OPERATOR_CHAT });
    expect(options?.sessionKey).toBe(OPERATOR_CHAT);
    expect(options?.inputProvenance).toBeUndefined();
    // Attribution only: the shared token's authority is what it was.
    expect(options?.senderIsOwner).toBe(true);
  });

  it("the same chat after the call has ended is attributed to the HTTP surface again", async () => {
    startVoiceSession({ sessionKey: OPERATOR_CHAT, agentId: "main" });
    endVoiceSession({ sessionKey: OPERATOR_CHAT });
    const options = await firstTurnOptions("/v1/chat/completions", { "x-player-one-session-key": OPERATOR_CHAT });
    expect(options?.inputProvenance).toEqual({ kind: "external_user", sourceChannel: "openai-http" });
  });
});

/**
 * The app's SELF-DECLARED name (2026-09-24): `X-Title`, else the body's `user`,
 * else the first product token of `User-Agent`. Cleaned (printable only,
 * whitespace collapsed, 40 characters), absent when nothing is left, and
 * display only: the turn's authority and chat are what they were without it.
 */
describe("the name an app gives itself on /v1", () => {
  afterEach(() => {
    endVoiceSession({ sessionKey: OPERATOR_CHAT });
  });

  it.each([
    ["/v1/chat/completions", "openai-http"],
    ["/v1/responses", "openresponses-http"],
  ] as const)("%s: X-Title comes first, over the body's user and the User-Agent", async (surface, channel) => {
    const options = await firstTurnOptions(
      surface,
      { "x-title": "Raycast", "user-agent": "curl/8.4.0" },
      { user: "deploy-bot" },
    );
    expect(options?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: channel,
      app: { name: "Raycast" },
    });
    expect(options?.senderIsOwner).toBe(true);
  });

  it.each([
    ["/v1/chat/completions", "openai-http"],
    ["/v1/responses", "openresponses-http"],
  ] as const)("%s: the body's user comes next, over the User-Agent", async (surface, channel) => {
    const options = await firstTurnOptions(surface, { "user-agent": "curl/8.4.0" }, { user: "deploy-bot" });
    expect(options?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: channel,
      app: { name: "deploy-bot" },
    });
  });

  it("the User-Agent's first product token is last, without its version", async () => {
    const options = await firstTurnOptions("/v1/chat/completions", {
      "user-agent": "python-requests/2.31.0 CPython/3.12.1 Linux/6.1",
    });
    expect(options?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openai-http",
      app: { name: "python-requests" },
    });
  });

  it("a source that is empty once cleaned falls through to the next one", async () => {
    const options = await firstTurnOptions(
      "/v1/chat/completions",
      // The chat is named by the header, so the odd `user` shapes no session key.
      { "x-title": "   ", "user-agent": "curl/8.4.0", "x-player-one-session-key": OPERATOR_CHAT },
      { user: "\u0007\u202e" },
    );
    expect(options?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openai-http",
      app: { name: "curl" },
    });
  });

  it("is cleaned: printable characters only, whitespace collapsed, at most 40 characters", async () => {
    const control = await firstTurnOptions(
      "/v1/responses",
      { "x-player-one-session-key": OPERATOR_CHAT },
      { user: "  My\tApp\u0000\u202e \n\n Name  " },
    );
    expect(control?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openresponses-http",
      app: { name: "My App Name" },
    });

    const long = await firstTurnOptions(
      "/v1/responses",
      { "x-player-one-session-key": OPERATOR_CHAT },
      { user: "A".repeat(39) + "BCDEF" },
    );
    expect(long?.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openresponses-http",
      app: { name: "A".repeat(39) + "B" },
    });
  });

  it("is left out when the app gives no name at all", async () => {
    const options = await firstTurnOptions("/v1/chat/completions", { "x-player-one-session-key": OPERATOR_CHAT });
    expect(options?.inputProvenance).toEqual({ kind: "external_user", sourceChannel: "openai-http" });
  });

  it("changes nothing about the operator's live voice call, which stays the operator's", async () => {
    startVoiceSession({ sessionKey: OPERATOR_CHAT, agentId: "main" });
    const options = await firstTurnOptions(
      "/v1/chat/completions",
      { "x-player-one-session-key": OPERATOR_CHAT, "x-title": "Not the operator" },
      { user: "someone-else" },
    );
    expect(options?.inputProvenance).toBeUndefined();
    expect(options?.senderIsOwner).toBe(true);
  });
});

/**
 * An app's text on /v1 is never a command (ruling of 2026-09-24): no inline
 * directive (the endpoints never parse one) and no agent-library slash layer
 * (`inputProvenanceAllowsCommands` answers no for both HTTP surfaces). The
 * operator's live voice call is the control: its turn carries no provenance, so
 * the slash layer stays on for it, as it was.
 */
describe("an app's text on /v1 is words, never a command", () => {
  const TEXT = "/model other/model /skill:probe hello";

  afterEach(() => {
    endVoiceSession({ sessionKey: OPERATOR_CHAT });
  });

  it.each(["/v1/chat/completions", "/v1/responses"] as const)(
    "%s: `/model x` and `/skill:y` reach the model as text",
    async (surface) => {
      const options = await firstTurnOptions(surface, { "x-player-one-session-key": OPERATOR_CHAT }, {}, TEXT);
      expect(options?.message).toContain(TEXT);
      expect(options?.parseInlineDirectives).toBe(false);
      expect(resolveAttemptPromptOptions({ inputProvenance: options?.inputProvenance as never, images: [] })).toEqual({
        expandPromptTemplates: false,
      });
    },
  );

  it("the operator's voice turn still behaves as the operator's", async () => {
    startVoiceSession({ sessionKey: OPERATOR_CHAT, agentId: "main" });
    const options = await firstTurnOptions(
      "/v1/chat/completions",
      { "x-player-one-session-key": OPERATOR_CHAT },
      {},
      TEXT,
    );
    expect(options?.inputProvenance).toBeUndefined();
    expect(options?.senderIsOwner).toBe(true);
    // Unchanged: the endpoint never parsed inline directives, and the slash
    // layer is on for the operator's own words.
    expect(options?.parseInlineDirectives).toBe(false);
    expect(
      resolveAttemptPromptOptions({ inputProvenance: options?.inputProvenance as never, images: [] }),
    ).toBeUndefined();
  });
});
