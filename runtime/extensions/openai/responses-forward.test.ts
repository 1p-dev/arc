import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import { buildOpenAIProvider } from "./openai-provider.js";
import { buildOpenAIResponsesForward, redactOpenAIIdentifiers, relaysOpenAIReplyHeader } from "./responses-forward.js";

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

describe("the OpenAI provider plugin", () => {
  it("gives the endpoint its forward, which is how the gateway finds it", () => {
    expect(buildOpenAIProvider().responsesForward).toBeDefined();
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
