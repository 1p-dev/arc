import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";
import { buildOpenAIProvider } from "./openai-provider.js";
import {
  buildOpenAICodexResponsesForward,
  buildOpenAIResponsesForward,
  redactOpenAIIdentifiers,
  relaysOpenAIReplyHeader,
} from "./responses-forward.js";

/**
 * What OpenAI's upstreams need for a Responses request to be forwarded to them
 * untouched: the rows that speak the wire, the URLs, the fields the ChatGPT
 * backend requires, the client headers that go with a request, the reply
 * headers a caller may see and what is cut out of an error. The gateway's half
 * (the relay, the call log, the account pin) is tested with the gateway, in
 * src/gateway/protocol-proxy-responses-forward.test.ts.
 */

const API_ROW = {
  provider: "openai",
  id: "gpt-6-luna",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
} as ProviderRuntimeModel;

const CHATGPT_ROW = {
  provider: "openai-codex",
  id: "gpt-6-luna",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
} as ProviderRuntimeModel;

/** A ChatGPT access token: a JWT whose auth claim names the account, as ChatGPT issues it. */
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

describe("the OpenAI provider plugins", () => {
  it("each give the endpoint their forward, which is how the gateway finds it", () => {
    expect(buildOpenAIProvider().responsesForward).toBeDefined();
    expect(buildOpenAICodexProviderPlugin().responsesForward).toBeDefined();
  });
});

describe("the OpenAI API's forward", () => {
  const forward = buildOpenAIResponsesForward();

  it("takes a request to a row on the Responses wire, streaming or not, and no other", () => {
    expect(forward.forwards({ model: API_ROW, body: {} })).toBe(true);
    expect(forward.forwards({ model: API_ROW, body: { stream: true } })).toBe(true);
    expect(
      forward.forwards({ model: { ...API_ROW, api: "openai-completions" } as ProviderRuntimeModel, body: {} }),
    ).toBe(false);
  });

  it("sends to the row's own base URL", () => {
    expect(forward.upstreamUrl(API_ROW)).toBe("https://api.openai.com/v1/responses");
    expect(forward.upstreamUrl({ ...API_ROW, baseUrl: "https://proxy.example/v1/" } as ProviderRuntimeModel)).toBe(
      "https://proxy.example/v1/responses",
    );
    expect(
      forward.upstreamUrl({ ...API_ROW, baseUrl: "https://proxy.example/v1/responses" } as ProviderRuntimeModel),
    ).toBe("https://proxy.example/v1/responses");
  });

  it("sends the client's identity and what it declares, and the session ids, and nothing that steers or authenticates", () => {
    const headers = forward.requestHeaders?.({
      model: API_ROW,
      credential: "sk-account", // secret-scan-ok: test fixture
      streaming: true,
      sessionId: "p1-scoped",
      callerHeaders: CLIENT_HEADERS,
    });

    expect(headers).toEqual({
      originator: "codex_exec",
      version: "0.169.0",
      "user-agent": "codex_exec/0.169.0",
      "x-codex-turn-state": "turn-state-1",
      "x-codex-window-id": "window-1",
      "x-openai-subagent": "collab_spawn",
      "session-id": "p1-scoped",
      "x-client-request-id": "p1-scoped",
    });
  });

  it("sends no session ids for a caller with no session", () => {
    const headers = forward.requestHeaders?.({
      model: API_ROW,
      credential: "sk-account", // secret-scan-ok: test fixture
      streaming: false,
      sessionId: undefined,
      callerHeaders: {},
    });

    expect(headers).toEqual({});
  });

  it("leaves the body as the route made it", () => {
    expect(forward.prepareBody).toBeUndefined();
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

describe("what a caller may read of OpenAI's reply", () => {
  it("includes the limits a client waits on and paces by, and the plan's usage windows", () => {
    for (const name of [
      "x-ratelimit-remaining-tokens",
      "x-codex-primary-used-percent",
      "x-codex-secondary-reset-at",
      "x-reasoning-included",
      "x-models-etag",
      "openai-model",
    ]) {
      expect(relaysOpenAIReplyHeader(name)).toBe(true);
    }
  });

  it("withholds the operator's credit balance and identity", () => {
    for (const name of [
      "x-codex-credits-balance",
      "x-codex-credits-has-credits",
      "x-codex-credits-unlimited",
      "openai-organization",
      "openai-project",
      "set-cookie",
    ]) {
      expect(relaysOpenAIReplyHeader(name)).toBe(false);
    }
  });
});

describe("what is cut out of an OpenAI error", () => {
  it("is the operator's organisation, project and key, wherever they stand in the text", () => {
    const cleaned = redactOpenAIIdentifiers(
      "Rate limit reached for gpt-6-luna in organization org-AbC123 on tokens.\norg-DeF456 proj_Xyz9 key sk-proj-abcd1234wxyz.",
    );

    for (const leaked of ["AbC123", "DeF456", "Xyz9", "abcd1234wxyz"]) {
      expect(cleaned).not.toContain(leaked);
    }
    expect(cleaned).toContain("org-[redacted]");
    expect(cleaned).toContain("proj_[redacted]");
    expect(cleaned).toContain("sk-[redacted]");
    expect(cleaned).toContain("Rate limit reached for gpt-6-luna");
  });

  it("leaves a message with none of them, and words that merely contain them, as they are", () => {
    const text = "Your input exceeds the context window; see the task-force and the risk-based limits.";

    expect(redactOpenAIIdentifiers(text)).toBe(text);
  });
});
