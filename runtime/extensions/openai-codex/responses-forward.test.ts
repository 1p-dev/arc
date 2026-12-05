import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";
import {
  buildOpenAICodexResponsesForward,
  redactCodexIdentifiers,
  relaysCodexReplyHeader,
} from "./responses-forward.js";

const CHATGPT_ROW = {
  provider: "openai-codex",
  id: "gpt-6-luna",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
} as ProviderRuntimeModel;

function chatGptToken(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
    "sig",
  ].join(".");
}

const CLIENT_HEADERS = {
  authorization: "Bearer ek_callers-own-key", // secret-scan-ok: test fixture
  "x-api-key": "ek_callers-own-key", // secret-scan-ok: test fixture
  "openai-organization": "org-someone-else",
  "openai-project": "proj_other",
  "chatgpt-account-id": "acct-someone-else",
  session_id: "caller-session",
  "x-client-request-id": "caller-request",
  originator: "codex_exec",
  version: "0.169.0",
  "user-agent": "codex_exec/0.169.0",
  "x-codex-turn-state": "turn-state-1",
  "x-codex-window-id": "window-1",
  "x-openai-subagent": "collab_spawn",
  cookie: "session=secret", // secret-scan-ok: test fixture
};

describe("the OpenAI Codex provider plugin", () => {
  it("gives the endpoint its forward, which is how the gateway finds it", () => {
    expect(buildOpenAICodexProviderPlugin().responsesForward).toBeDefined();
  });
});

describe("the ChatGPT backend's forward", () => {
  const forward = buildOpenAICodexResponsesForward();

  it("takes a streaming request to the ChatGPT backend, which is all it answers, and nothing else", () => {
    expect(forward.forwards({ model: CHATGPT_ROW, body: { stream: true } })).toBe(true);
    expect(forward.forwards({ model: CHATGPT_ROW, body: { stream: false } })).toBe(false);
    expect(forward.forwards({ model: CHATGPT_ROW, body: {} })).toBe(false);
    for (const moved of [
      "https://evil.example/backend-api",
      "http://chatgpt.com/backend-api",
      "https://chatgpt.com.evil.example/backend-api",
      "https://user:pass@chatgpt.com/backend-api", // secret-scan-ok: test fixture
      "not a url",
    ]) {
      expect(
        forward.forwards({ model: { ...CHATGPT_ROW, baseUrl: moved } as ProviderRuntimeModel, body: { stream: true } }),
      ).toBe(false);
    }
    expect(
      forward.forwards({
        model: { ...CHATGPT_ROW, api: "openai-responses" } as ProviderRuntimeModel,
        body: { stream: true },
      }),
    ).toBe(false);
  });

  it("sends to the backend's codex/responses path, however the base names it", () => {
    for (const base of [
      "https://chatgpt.com/backend-api",
      "https://chatgpt.com/backend-api/",
      "https://chatgpt.com/backend-api/codex",
      "https://chatgpt.com/backend-api/codex/responses",
    ]) {
      expect(forward.upstreamUrl({ ...CHATGPT_ROW, baseUrl: base } as ProviderRuntimeModel)).toBe(
        "https://chatgpt.com/backend-api/codex/responses",
      );
    }
  });

  it("sets what the backend requires when a client left it out, and leaves what Codex sent", () => {
    const bare: Record<string, unknown> = { input: "hi", max_output_tokens: 200 };
    const result = forward.prepareBody?.({ model: CHATGPT_ROW, body: bare });

    expect(bare).toEqual({
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
      instructions: "You are a helpful assistant.",
    });
    expect(result).toEqual({ dropped: ["max-output-tokens"] });

    const codex: Record<string, unknown> = {
      instructions: "You are Codex.",
      input: [{ type: "message", role: "user", content: [] }],
      stream: true,
    };
    const before = structuredClone(codex);
    expect(forward.prepareBody?.({ model: CHATGPT_ROW, body: codex })).toBeUndefined();
    expect(codex).toEqual(before);
  });

  it("names the account from the sign-in, and the backend's own beta beside the client's", () => {
    const headers = forward.requestHeaders?.({
      model: CHATGPT_ROW,
      credential: chatGptToken("acct-operator"), // secret-scan-ok: a fake JWT
      streaming: true,
      sessionId: "p1-scoped",
      callerHeaders: { ...CLIENT_HEADERS, "openai-beta": "responses_websockets=2026-02-06" },
    });

    expect(headers).toMatchObject({
      "chatgpt-account-id": "acct-operator",
      "openai-beta": "responses=experimental,responses_websockets=2026-02-06",
      originator: "codex_exec",
      "user-agent": "codex_exec/0.169.0",
      "session-id": "p1-scoped",
      "x-codex-turn-state": "turn-state-1",
    });
    for (const name of [
      "authorization",
      "x-api-key",
      "openai-organization",
      "openai-project",
      "session_id",
      "cookie",
    ]) {
      expect(headers).not.toHaveProperty(name);
    }
    expect(headers?.["chatgpt-account-id"]).not.toBe("acct-someone-else");
  });

  it("treats an empty instructions string as none", () => {
    const body: Record<string, unknown> = { instructions: "", input: [] };

    forward.prepareBody?.({ model: CHATGPT_ROW, body });

    expect(body.instructions).toBe("You are a helpful assistant.");
  });

  it("keeps what the row is configured to send unless the client names its own", () => {
    const row = {
      ...CHATGPT_ROW,
      headers: { Originator: "operator-tool", "OpenAI-Beta": "row-beta=1", "User-Agent": "operator-tool/1" },
    } as ProviderRuntimeModel;
    const headers = forward.requestHeaders?.({
      model: row,
      credential: chatGptToken("acct-operator"), // secret-scan-ok: a fake JWT
      streaming: true,
      sessionId: undefined,
      callerHeaders: { originator: "codex_exec" },
    });

    expect(headers).toMatchObject({
      originator: "codex_exec",
      "user-agent": "operator-tool/1",
      "openai-beta": "responses=experimental,row-beta=1",
    });
  });

  it("gives a client that names no identity the one the endpoint has always sent", () => {
    const headers = forward.requestHeaders?.({
      model: CHATGPT_ROW,
      credential: chatGptToken("acct-operator"), // secret-scan-ok: a fake JWT
      streaming: true,
      sessionId: undefined,
      callerHeaders: {},
    });

    expect(headers).toMatchObject({ originator: "pi", "user-agent": "pi", "openai-beta": "responses=experimental" });
  });

  it("cannot make the call with a sign-in that names no account", () => {
    expect(() =>
      forward.requestHeaders?.({
        model: CHATGPT_ROW,
        credential: "not-a-jwt", // secret-scan-ok: test fixture
        streaming: true,
        sessionId: undefined,
        callerHeaders: {},
      }),
    ).toThrow("names no account");
  });
});

describe("what a caller may read of Codex's reply", () => {
  it("includes limits and usage windows and withholds billing credits", () => {
    expect(relaysCodexReplyHeader("x-codex-primary-used-percent")).toBe(true);
    expect(relaysCodexReplyHeader("x-codex-credits-balance")).toBe(false);
    expect(redactCodexIdentifiers("org-AbC123 proj_Xyz9 sk-proj-abcd1234wxyz")).toBe(
      "org-[redacted] proj_[redacted] sk-[redacted]",
    );
  });
});
