import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { describe, expect, it } from "vitest";
import cliproxyPlugin from "./index.js";
import { buildCliProxyMessagesForward, buildCliProxyResponsesForward } from "./src/proxy-forward.js";

function fakeModel(overrides: Partial<ProviderRuntimeModel>): ProviderRuntimeModel {
  return {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    provider: "cliproxy",
    baseUrl: "http://127.0.0.1:8317",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
    ...overrides,
  };
}

describe("cliproxy protocol proxy forward hooks", () => {
  it("registers messagesForward and responsesForward on the cliproxy provider plugin", () => {
    let registered: Record<string, unknown> | undefined;
    cliproxyPlugin.register({
      pluginConfig: {},
      registerProvider: (provider: Record<string, unknown>) => {
        registered = provider;
      },
    } as never);
    expect(registered?.id).toBe("cliproxy");
    expect(registered?.messagesForward).toBeDefined();
    expect(registered?.responsesForward).toBeDefined();
  });

  it("forwards Anthropic Messages and count_tokens to CLIProxyAPI with x-api-key only", () => {
    const forward = buildCliProxyMessagesForward();
    const claudeModel = fakeModel({ api: "anthropic-messages", baseUrl: "http://127.0.0.1:8317/" });
    const responsesModel = fakeModel({
      id: "gpt-6.2-sol",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8317/v1",
    });

    expect(forward.forwards({ model: claudeModel, route: "messages" })).toBe(true);
    expect(forward.forwards({ model: claudeModel, route: "count_tokens" })).toBe(true);
    expect(forward.forwards({ model: responsesModel, route: "messages" })).toBe(false);
    expect(forward.forwards({ model: fakeModel({ provider: "my-claude" }), route: "messages" })).toBe(false);
    expect(forward.forwards({ model: fakeModel({ provider: "anthropic" }), route: "messages" })).toBe(false);

    expect(forward.upstreamUrl?.({ model: claudeModel, route: "messages" })).toBe("http://127.0.0.1:8317/v1/messages");
    expect(forward.upstreamUrl?.({ model: claudeModel, route: "count_tokens" })).toBe(
      "http://127.0.0.1:8317/v1/messages/count_tokens",
    );
    expect(
      forward.requestHeaders?.({
        model: claudeModel,
        credential: "cpa-client-key", // secret-scan-ok: test fixture
        route: "messages",
        headers: { "anthropic-beta": "prompt-caching-2024-07-31" },
        callerHeaders: { "anthropic-beta": "prompt-caching-2024-07-31" },
      }),
    ).toEqual({ authHeader: "x-api-key" });
    expect(forward.prepareBody).toBeUndefined();
    expect(forward.relaysReplyHeader?.("anthropic-ratelimit-requests-remaining")).toBe(true);
    expect(forward.relaysReplyHeader?.("x-cpa-trace-id")).toBe(true);
    expect(forward.relaysReplyHeader?.("set-cookie")).toBe(false);
  });

  it("forwards OpenAI Responses to CLIProxyAPI with Codex caller headers, trace header, and secret redaction", () => {
    const forward = buildCliProxyResponsesForward();
    const codexModel = fakeModel({
      id: "gpt-6.2-sol",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8317/v1",
    });
    const chatModel = fakeModel({
      id: "kimi-k2.5",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8317/v1",
    });

    expect(forward.forwards({ model: codexModel, body: {} })).toBe(true);
    expect(forward.forwards({ model: chatModel, body: {} })).toBe(false);
    expect(forward.forwards({ model: { ...codexModel, provider: "openai" }, body: {} })).toBe(false);
    expect(forward.upstreamUrl(codexModel)).toBe("http://127.0.0.1:8317/v1/responses");

    const headers = forward.requestHeaders?.({
      model: codexModel,
      credential: "cpa-client-key", // secret-scan-ok: test fixture
      streaming: true,
      sessionId: "scoped-sess-1",
      callerHeaders: {
        "openai-beta": "responses=experimental",
        "x-codex-turn-state": "ts-1",
        "x-ignored-header": "nope",
        originator: "codex_cli_rs",
      },
    });
    expect(headers).toEqual({
      "openai-beta": "responses=experimental",
      "x-codex-turn-state": "ts-1",
      originator: "codex_cli_rs",
      "session-id": "scoped-sess-1",
      "x-client-request-id": "scoped-sess-1",
    });

    expect(forward.relaysReplyHeader?.("x-codex-primary-remaining")).toBe(true);
    expect(forward.relaysReplyHeader?.("x-codex-credits-balance")).toBe(false);
    expect(forward.relaysReplyHeader?.("x-cpa-trace-id")).toBe(true);
    expect(forward.relaysReplyHeader?.("x-ratelimit-reset-requests")).toBe(true);
    expect(forward.redactRefusalText?.("org-abc123 proj_xyz789 sk-secret1234")).toBe(
      "org-[redacted] proj_[redacted] sk-[redacted]",
    );
  });
});
