import { request as httpRequest } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readAbortReason } from "../agents/abort-reason.js";
import { HISTORY_CONTEXT_MARKER } from "../auto-reply/reply/history.js";
import { CURRENT_MESSAGE_MARKER } from "../auto-reply/reply/mentions.js";
import { extractInboundSenderLabel, stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { ROUTING_SURFACE_HEADER, TRANSPORT_HEADER } from "../canon/wire-headers.js";
import { updateSessionStore } from "../config/sessions/store.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../vault/runtime.js";
import { endVoiceSession, getVoiceSession, startVoiceSession } from "../voice/sessions.js";
import {
  holdPhoneLineForTests,
  releasePhoneLineHolds,
  writeLegacyPlaintextSecretForTests,
} from "../voice/telephony/line-store.js";
import { registerPhoneLine } from "../voice/telephony/lines.js";
import { TELEPHONY_GREETING_TEXT } from "../voice/telephony/resolver.js";
import { clearOwnerPin, readPhoneLineSecret, setOwnerPin } from "../voice/telephony/secrets.js";
import { createApiKey } from "./api-keys-store.js";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
} from "./local-runtime-capability.js";
import { loadSessionEntry } from "./session-utils.js";
import { buildAssistantDeltaResult } from "./test-helpers.agent-results.js";
import { agentCommand, getFreePort, installGatewayTestHooks, testState, withGatewayServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

let startGatewayServer: typeof import("./server.js").startGatewayServer;
let enabledServer: Awaited<ReturnType<typeof startServer>>;
let enabledPort: number;

beforeAll(async () => {
  ({ startGatewayServer } = await import("./server.js"));
  enabledPort = await getFreePort();
  enabledServer = await startServer(enabledPort);
});

afterAll(async () => {
  await enabledServer.close({ reason: "openai http enabled suite done" });
});

async function startServerWithDefaultConfig(port: number) {
  return await startGatewayServer(port, {
    host: "127.0.0.1",
    auth: { mode: "token", token: "secret" },
    controlUiEnabled: false,
    openAiChatCompletionsEnabled: false,
  });
}

async function startServer(port: number, opts?: { openAiChatCompletionsEnabled?: boolean }) {
  return await startGatewayServer(port, {
    host: "127.0.0.1",
    auth: { mode: "token", token: "secret" },
    controlUiEnabled: false,
    openAiChatCompletionsEnabled: opts?.openAiChatCompletionsEnabled ?? true,
  });
}

async function postChatCompletions(port: number, body: unknown, headers?: Record<string, string>) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer secret",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return res;
}

async function expectChatCompletionsDisabled(
  start: (port: number) => Promise<{ close: (opts?: { reason?: string }) => Promise<void> }>,
) {
  const port = await getFreePort();
  const server = await start(port);
  try {
    const res = await postChatCompletions(port, {
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(404);
    await res.text();
  } finally {
    await server.close({ reason: "test done" });
  }
}

function parseSseDataLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));
}

describe("OpenAI-compatible HTTP API (e2e)", () => {
  it("rejects when disabled (default + config)", { timeout: 15_000 }, async () => {
    await expectChatCompletionsDisabled(startServerWithDefaultConfig);
    await expectChatCompletionsDisabled((port) =>
      startServer(port, {
        openAiChatCompletionsEnabled: false,
      }),
    );
  });

  it("rejects direct inference when gateway auth mode is none", async () => {
    const port = await getFreePort();
    const server = await startGatewayServer(port, {
      host: "127.0.0.1",
      auth: { mode: "none" },
      controlUiEnabled: false,
      openAiChatCompletionsEnabled: true,
    });
    try {
      agentCommand.mockClear();
      const headerCases: Array<Record<string, string>> = [
        { "content-type": "application/json" },
        { "content-type": "application/json", authorization: "Bearer arbitrary" },
      ];
      for (const headers of headerCases) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: "player-one",
            messages: [{ role: "user", content: "hi" }],
          }),
        });
        expect(res.status).toBe(401);
        await res.text();
      }
      expect(agentCommand).not.toHaveBeenCalled();
    } finally {
      await server.close({ reason: "auth none inference test done" });
    }
  });

  it("rejects scoped API keys on the direct owner-authority endpoint", async () => {
    const { token } = createApiKey({ name: "direct-chat-boundary" });
    agentCommand.mockClear();
    const res = await fetch(`http://127.0.0.1:${enabledPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-player-one-agent-id": "main",
      },
      body: JSON.stringify({
        model: "player-one",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(401);
    await res.text();
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it("handles request validation and routing", async () => {
    const port = enabledPort;
    const mockAgentOnce = (payloads: Array<{ text: string }>) => {
      agentCommand.mockClear();
      agentCommand.mockResolvedValueOnce({ payloads } as never);
    };
    const expectAgentSessionKeyMatch = async (request: {
      body: unknown;
      headers?: Record<string, string>;
      matcher: RegExp;
    }) => {
      mockAgentOnce([{ text: "hello" }]);
      const res = await postChatCompletions(port, request.body, request.headers);
      expect(res.status).toBe(200);
      expect(agentCommand).toHaveBeenCalledTimes(1);
      const opts = (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0];
      expect((opts as { sessionKey?: string } | undefined)?.sessionKey ?? "").toMatch(request.matcher);
      await res.text();
    };
    const expectMessageContext = (message: string, expected: { history: string[]; current: string[] }) => {
      expect(message).toContain(HISTORY_CONTEXT_MARKER);
      for (const line of expected.history) {
        expect(message).toContain(line);
      }
      expect(message).toContain(CURRENT_MESSAGE_MARKER);
      for (const line of expected.current) {
        expect(message).toContain(line);
      }
    };
    const getFirstAgentCall = () =>
      (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0] as
        | {
            sessionKey?: string;
            message?: string;
            extraSystemPrompt?: string;
            images?: Array<{ type: string; data: string; mimeType: string }>;
            provider?: string;
            model?: string;
          }
        | undefined;
    const getFirstAgentMessage = () => getFirstAgentCall()?.message ?? "";
    const expectInvalidRequestNoDispatch = async (messages: unknown[]) => {
      agentCommand.mockClear();
      const res = await postChatCompletions(port, {
        model: "player-one",
        messages,
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as Record<string, unknown>;
      expect((json.error as Record<string, unknown> | undefined)?.type).toBe("invalid_request_error");
      expect(agentCommand).toHaveBeenCalledTimes(0);
    };
    const postSyncUserMessage = async (message: string) => {
      const res = await postChatCompletions(port, {
        stream: false,
        model: "player-one",
        messages: [{ role: "user", content: message }],
      });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    try {
      {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "GET",
          headers: { authorization: "Bearer secret" },
        });
        expect(res.status).toBe(405);
        await res.text();
      }

      {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
        });
        expect(res.status).toBe(401);
        await res.text();
      }

      {
        await expectAgentSessionKeyMatch({
          body: { model: "player-one", messages: [{ role: "user", content: "hi" }] },
          headers: { "x-player-one-agent-id": "beta" },
          matcher: /^agent:beta:/,
        });
      }

      {
        await expectAgentSessionKeyMatch({
          body: {
            model: "player-one:beta",
            messages: [{ role: "user", content: "hi" }],
          },
          matcher: /^agent:beta:/,
        });
      }

      {
        await expectAgentSessionKeyMatch({
          body: {
            model: "player-one:beta",
            messages: [{ role: "user", content: "hi" }],
          },
          headers: { "x-player-one-agent-id": "alpha" },
          matcher: /^agent:alpha:/,
        });
      }

      {
        mockAgentOnce([{ text: "codex reply" }]);
        const res = await postChatCompletions(port, {
          model: "openai-codex/gpt-5.6-sol",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(res.status).toBe(200);
        expect(getFirstAgentCall()).toMatchObject({
          provider: "openai-codex",
          model: "gpt-5.6-sol",
        });
        const json = (await res.json()) as { model?: string };
        expect(json.model).toBe("openai-codex/gpt-5.6-sol");
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const res = await postChatCompletions(
          port,
          { model: "player-one", messages: [{ role: "user", content: "hi" }] },
          {
            "x-player-one-agent-id": "beta",
            "x-player-one-session-key": "agent:beta:openai:custom",
          },
        );
        expect(res.status).toBe(200);

        const opts = (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0];
        expect((opts as { sessionKey?: string } | undefined)?.sessionKey).toBe("agent:beta:openai:custom");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const res = await postChatCompletions(port, {
          user: "alice",
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(res.status).toBe(200);

        const opts = (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0];
        expect((opts as { sessionKey?: string } | undefined)?.sessionKey ?? "").toContain("openai-user:alice");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "hello" },
                { type: "input_text", text: "world" },
              ],
            },
          ],
        });
        expect(res.status).toBe(200);

        const opts = (agentCommand.mock.calls[0] as unknown[] | undefined)?.[0];
        expect((opts as { message?: string } | undefined)?.message).toBe("hello\nworld");
        await res.text();
      }

      {
        const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAA";
        mockAgentOnce([{ text: "looks good" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "describe this" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${imageData}` },
                },
              ],
            },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.message).toBe("describe this");
        expect(firstCall?.images).toEqual([{ type: "image", data: imageData, mimeType: "image/png" }]);
        await res.text();
      }

      {
        const imageData = "QUJDRA==";
        mockAgentOnce([{ text: "supports data-uri params" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "with metadata params" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;charset=utf-8;base64,${imageData}` },
                },
              ],
            },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.images).toEqual([{ type: "image", data: imageData, mimeType: "image/png" }]);
        await res.text();
      }

      {
        await expectInvalidRequestNoDispatch([
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "https://example.com/image.png" },
              },
            ],
          },
        ]);
      }

      {
        mockAgentOnce([{ text: "I can see the image" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: "data:image/jpeg;base64,QUJDRA==" },
                },
              ],
            },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.message).toContain("User sent image(s) with no text.");
        expect(firstCall?.images).toEqual([{ type: "image", data: "QUJDRA==", mimeType: "image/jpeg" }]);
        await res.text();
      }

      {
        mockAgentOnce([{ text: "follow up answer" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJDRA==" } }],
            },
            { role: "assistant", content: "I can see it." },
            { role: "user", content: "What color was it?" },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.images).toBeUndefined();
        expect(firstCall?.message ?? "").not.toContain("User sent image(s) with no text.");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "latest image only" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "first" },
                { type: "image_url", image_url: { url: "data:image/png;base64,QUFBQQ==" } },
              ],
            },
            { role: "assistant", content: "noted" },
            {
              role: "user",
              content: [
                { type: "text", text: "second" },
                { type: "image_url", image_url: { url: "data:image/png;base64,QkJCQg==" } },
              ],
            },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.images).toEqual([{ type: "image", data: "QkJCQg==", mimeType: "image/png" }]);
        await res.text();
      }

      {
        const largeMessage = "x".repeat(1_200_000);
        mockAgentOnce([{ text: "accepted" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [{ role: "user", content: largeMessage }],
        });
        expect(res.status).toBe(200);
        await res.text();
      }

      {
        await expectInvalidRequestNoDispatch([
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:application/pdf;base64,QUJDRA==" },
              },
            ],
          },
        ]);
      }

      {
        const manyImageParts = Array.from({ length: 9 }).map(() => ({
          type: "image_url",
          image_url: { url: "data:image/png;base64,QUJDRA==" },
        }));
        await expectInvalidRequestNoDispatch([
          {
            role: "user",
            content: manyImageParts,
          },
        ]);
      }

      {
        mockAgentOnce([{ text: "I am Claude" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "Hello, who are you?" },
            { role: "assistant", content: "I am Claude." },
            { role: "user", content: "What did I just ask you?" },
          ],
        });
        expect(res.status).toBe(200);

        const message = getFirstAgentMessage();
        expectMessageContext(message, {
          history: ["User: Hello, who are you?", "Assistant: I am Claude."],
          current: ["User: What did I just ask you?"],
        });
        await res.text();
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "Hello" },
          ],
        });
        expect(res.status).toBe(200);

        const message = getFirstAgentMessage();
        expect(message).not.toContain(HISTORY_CONTEXT_MARKER);
        expect(message).not.toContain(CURRENT_MESSAGE_MARKER);
        expect(message).toBe("Hello");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            { role: "developer", content: "You are a helpful assistant." },
            { role: "user", content: "Hello" },
          ],
        });
        expect(res.status).toBe(200);

        const extraSystemPrompt = getFirstAgentCall()?.extraSystemPrompt ?? "";
        expect(extraSystemPrompt).toBe("You are a helpful assistant.");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "ok" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "What's the weather?" },
            { role: "assistant", content: "Checking the weather." },
            { role: "tool", content: "Sunny, 70F." },
          ],
        });
        expect(res.status).toBe(200);

        const message = getFirstAgentMessage();
        expectMessageContext(message, {
          history: ["User: What's the weather?", "Assistant: Checking the weather."],
          current: ["Tool: Sunny, 70F."],
        });
        await res.text();
      }

      {
        mockAgentOnce([{ text: "tool follow-up ok" }]);
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "look at this" },
                { type: "image_url", image_url: { url: "https://example.com/image.png" } },
              ],
            },
            { role: "assistant", content: "Checking the image." },
            { role: "tool", content: "Vision tool says it is blue." },
          ],
        });
        expect(res.status).toBe(200);

        const firstCall = getFirstAgentCall();
        expect(firstCall?.images).toBeUndefined();
        const message = getFirstAgentMessage();
        expectMessageContext(message, {
          history: ["User: look at this", "Assistant: Checking the image."],
          current: ["Tool: Vision tool says it is blue."],
        });
        expect(message).not.toContain("User sent image(s) with no text.");
        await res.text();
      }

      {
        mockAgentOnce([{ text: "hello" }]);
        const json = await postSyncUserMessage("hi");
        expect(json.object).toBe("chat.completion");
        expect(Array.isArray(json.choices)).toBe(true);
        const choice0 = (json.choices as Array<Record<string, unknown>>)[0] ?? {};
        const msg = (choice0.message as Record<string, unknown> | undefined) ?? {};
        expect(msg.role).toBe("assistant");
        expect(msg.content).toBe("hello");
      }

      {
        agentCommand.mockClear();
        agentCommand.mockResolvedValueOnce({ payloads: [{ text: "" }] } as never);
        const json = await postSyncUserMessage("hi");
        const choice0 = (json.choices as Array<Record<string, unknown>>)[0] ?? {};
        const msg = (choice0.message as Record<string, unknown> | undefined) ?? {};
        // #545: no fabricated sentence. Empty content, and a field saying
        // which kind of empty, so a caller can tell this from a real answer.
        expect(msg.content).toBe("");
        expect(json.player_one_empty_reason).toBe("no_output");
      }

      {
        const res = await postChatCompletions(port, {
          model: "player-one",
          messages: [{ role: "system", content: "yo" }],
        });
        expect(res.status).toBe(400);
        const missingUserJson = (await res.json()) as Record<string, unknown>;
        expect((missingUserJson.error as Record<string, unknown> | undefined)?.type).toBe("invalid_request_error");
      }
    } finally {
      // shared server
    }
  });

  // A terminal quota ceiling used to leave here as 500 "api_error", which
  // openai_compat clients treat as a retryable server blip -- so a rate-limited
  // instance served a fresh request every second or two, each spawning a
  // passthrough session, for as long as the limit lasted. It has to arrive as a
  // 429 the client can back off on, with the wait attached.
  it("answers an exhausted provider with 429 and a Retry-After", async () => {
    const port = enabledPort;
    const { createModelFallbackFailureError } = await import("../agents/model-fallback-failure.js");
    agentCommand.mockClear();
    agentCommand.mockRejectedValueOnce(
      createModelFallbackFailureError({
        message: "All models failed (2)",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-test",
            error: "usage limit reached",
            reason: "rate_limit",
          },
        ],
        retryAfterMs: 125_000,
      }) as never,
    );

    const res = await postChatCompletions(port, {
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(429);
    // Rounded UP: waking a second early lands straight back on the ceiling.
    expect(res.headers.get("retry-after")).toBe("125");
    const json = (await res.json()) as Record<string, unknown>;
    const error = json.error as Record<string, unknown> | undefined;
    expect(error?.type).toBe("rate_limit_error");
    expect(error?.code).toBe("rate_limit");
    expect(String(error?.message)).not.toContain("internal error");
  });

  it("omits Retry-After when no cooldown window is known", async () => {
    const port = enabledPort;
    const { createModelFallbackFailureError } = await import("../agents/model-fallback-failure.js");
    agentCommand.mockClear();
    agentCommand.mockRejectedValueOnce(
      createModelFallbackFailureError({
        message: "All models failed (1)",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-test",
            error: "usage limit reached",
            reason: "rate_limit",
          },
        ],
      }) as never,
    );

    const res = await postChatCompletions(port, {
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeNull();
    await res.text();
  });

  it("returns 429 for repeated failed auth when gateway.auth.rateLimit is configured", async () => {
    testState.gatewayAuth = {
      mode: "token",
      token: "secret",
      rateLimit: { maxAttempts: 1, windowMs: 60_000, lockoutMs: 60_000, exemptLoopback: false },
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;
    await withGatewayServer(
      async ({ port }) => {
        const headers = {
          "content-type": "application/json",
          authorization: "Bearer wrong",
        };
        const body = {
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        };

        const first = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        expect(first.status).toBe(401);

        const second = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        expect(second.status).toBe(429);
        expect(second.headers.get("retry-after")).toBeTruthy();
      },
      {
        serverOptions: {
          host: "127.0.0.1",
          controlUiEnabled: false,
          openAiChatCompletionsEnabled: true,
        },
      },
    );
  });

  it("streams SSE chunks when stream=true", async () => {
    const port = enabledPort;
    try {
      {
        agentCommand.mockClear();
        agentCommand.mockImplementationOnce((async (opts: unknown) =>
          buildAssistantDeltaResult({
            opts,
            emit: emitAgentEvent,
            deltas: ["he", "llo"],
            text: "hello",
          })) as never);

        const res = await postChatCompletions(port, {
          stream: true,
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");

        const text = await res.text();
        const data = parseSseDataLines(text);
        expect(data[data.length - 1]).toBe("[DONE]");

        const jsonChunks = data.filter((d) => d !== "[DONE]").map((d) => JSON.parse(d) as Record<string, unknown>);
        expect(jsonChunks.some((c) => c.object === "chat.completion.chunk")).toBe(true);
        const allContent = jsonChunks
          .flatMap((c) => (c.choices as Array<Record<string, unknown>> | undefined) ?? [])
          .map((choice) => (choice.delta as Record<string, unknown> | undefined)?.content)
          .filter((v): v is string => typeof v === "string")
          .join("");
        expect(allContent).toBe("hello");
      }

      {
        agentCommand.mockClear();
        agentCommand.mockImplementationOnce((async (opts: unknown) =>
          buildAssistantDeltaResult({
            opts,
            emit: emitAgentEvent,
            deltas: ["hi", "hi"],
            text: "hihi",
          })) as never);

        const repeatedRes = await postChatCompletions(port, {
          stream: true,
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(repeatedRes.status).toBe(200);
        const repeatedText = await repeatedRes.text();
        const repeatedData = parseSseDataLines(repeatedText);
        const repeatedChunks = repeatedData
          .filter((d) => d !== "[DONE]")
          .map((d) => JSON.parse(d) as Record<string, unknown>);
        const repeatedContent = repeatedChunks
          .flatMap((c) => (c.choices as Array<Record<string, unknown>> | undefined) ?? [])
          .map((choice) => (choice.delta as Record<string, unknown> | undefined)?.content)
          .filter((v): v is string => typeof v === "string")
          .join("");
        expect(repeatedContent).toBe("hihi");
      }

      {
        agentCommand.mockClear();
        agentCommand.mockResolvedValueOnce({
          payloads: [{ text: "hello" }],
        } as never);

        const fallbackRes = await postChatCompletions(port, {
          stream: true,
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(fallbackRes.status).toBe(200);
        const fallbackText = await fallbackRes.text();
        expect(fallbackText).toContain("[DONE]");
        expect(fallbackText).toContain("hello");
      }

      {
        agentCommand.mockClear();
        agentCommand.mockRejectedValueOnce(new Error("boom"));

        const errorRes = await postChatCompletions(port, {
          stream: true,
          model: "player-one",
          messages: [{ role: "user", content: "hi" }],
        });
        expect(errorRes.status).toBe(200);
        const errorText = await errorRes.text();
        const errorData = parseSseDataLines(errorText);
        expect(errorData[errorData.length - 1]).toBe("[DONE]");

        const errorChunks = errorData
          .filter((d) => d !== "[DONE]")
          .map((d) => JSON.parse(d) as Record<string, unknown>);
        const stopChoice = errorChunks
          .flatMap((c) => (c.choices as Array<Record<string, unknown>> | undefined) ?? [])
          .find((choice) => choice.finish_reason === "stop");
        // Unknown errors keep the generic prefix but now surface the real
        // message so the cause is diagnosable, not opaque "internal error".
        expect((stopChoice?.delta as Record<string, unknown> | undefined)?.content).toBe("Error: internal error: boom");
      }
    } finally {
      // shared server
    }
  });

  it("maps a classified provider failure to the matching HTTP status + error type (non-stream)", async () => {
    const port = await getFreePort();
    const server = await startServer(port);
    try {
      const { FailoverError } = await import("../agents/failover-error.js");

      // Rate-limit: client should see 429 / rate_limit_error so it can back off,
      // not a generic 500 that looks like a runtime bug.
      agentCommand.mockClear();
      agentCommand.mockRejectedValueOnce(
        new FailoverError("upstream is rate limited", {
          reason: "rate_limit",
          status: 429,
          provider: "anthropic",
          model: "claude-opus-4-8",
        }),
      );
      const rlRes = await postChatCompletions(port, {
        model: "player-one",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(rlRes.status).toBe(429);
      const rlBody = (await rlRes.json()) as {
        error?: { type?: string; code?: string; message?: string };
      };
      expect(rlBody.error?.type).toBe("rate_limit_error");
      expect(rlBody.error?.code).toBe("rate_limit");
      expect(rlBody.error?.message).toContain("rate limited");

      // Unknown error still falls back to 500 / api_error, but carries the cause.
      agentCommand.mockClear();
      agentCommand.mockRejectedValueOnce(new Error("boom"));
      const genRes = await postChatCompletions(port, {
        model: "player-one",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(genRes.status).toBe(500);
      const genBody = (await genRes.json()) as { error?: { type?: string; message?: string } };
      expect(genBody.error?.type).toBe("api_error");
      expect(genBody.error?.message).toContain("boom");
    } finally {
      await server.close({ reason: "test done" });
    }
  });

  it("reports a terminal missing model only for implicit passthrough", async () => {
    const port = await getFreePort();
    const server = await startServer(port);
    const terminalAgentEnd = vi.fn();
    resetGlobalHookRunner();
    initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "agent_end", handler: terminalAgentEnd }]));

    try {
      const { FailoverError } = await import("../agents/failover-error.js");
      const missingModel = () =>
        new FailoverError("Unknown model: missing/example", {
          reason: "model_not_found",
          status: 404,
          provider: "missing",
          model: "example",
        });

      agentCommand.mockClear();
      agentCommand.mockRejectedValueOnce(missingModel());
      const implicit = await postChatCompletions(port, {
        messages: [{ role: "user", content: "index this" }],
      });
      expect(implicit.status).toBe(404);
      await implicit.text();
      expect(terminalAgentEnd).toHaveBeenCalledOnce();
      expect(terminalAgentEnd.mock.calls[0]?.[0]).toMatchObject({
        terminal: true,
        failureReason: "model_not_found",
        implicitModel: true,
      });

      terminalAgentEnd.mockClear();
      agentCommand.mockRejectedValueOnce(missingModel());
      const explicit = await postChatCompletions(port, {
        model: "agent:passthrough",
        messages: [{ role: "user", content: "test this model" }],
      });
      expect(explicit.status).toBe(404);
      await explicit.text();
      expect(terminalAgentEnd).not.toHaveBeenCalled();
    } finally {
      resetGlobalHookRunner();
      await server.close({ reason: "test done" });
    }
  });

  it("accepts a direct ELRC chat completion without granting operator authority", async () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "worker-1",
      projectId: "project-1",
      sessionKey: "agent:worker-1:issued-session",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
      runtimeIdentity: "player-one-agent-22001",
      runtimeUid: 22_001,
    });
    const capabilityHeaders = {
      authorization: `Bearer ${issued.token}`,
      "x-player-one-agent-id": "main",
      "x-player-one-session-key": "agent:main:attacker-selected",
      "x-player-one-routing-surface": "voice",
    };

    try {
      agentCommand.mockClear();
      agentCommand.mockResolvedValueOnce({ payloads: [{ text: "hello" }] } as never);
      const res = await postChatCompletions(
        enabledPort,
        {
          model: "openai/proxy",
          messages: [{ role: "user", content: "hi" }],
        },
        capabilityHeaders,
      );

      expect(res.status).toBe(200);
      await res.text();
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(agentCommand.mock.calls[0]?.[0]).toMatchObject({
        senderIsOwner: false,
        allowModelOverride: false,
        messageChannel: "webchat",
        runContext: { routing: { surface: "cli" } },
      });
      const commandInput = agentCommand.mock.calls[0]?.[0] as { sessionKey?: string } | undefined;
      expect(commandInput?.sessionKey).toMatch(/^agent:passthrough:.*:proxy:/);

      agentCommand.mockClear();
      const streamingValidation = await postChatCompletions(
        enabledPort,
        { model: "openai/proxy", stream: true, messages: [] },
        capabilityHeaders,
      );
      expect(streamingValidation.status).toBe(400);
      await streamingValidation.text();
      expect(agentCommand).not.toHaveBeenCalled();

      const forwarded = await postChatCompletions(
        enabledPort,
        { model: "openai/proxy", messages: [{ role: "user", content: "hi" }] },
        { ...capabilityHeaders, "x-forwarded-for": "127.0.0.1" },
      );
      expect(forwarded.status).toBe(401);
      await forwarded.text();
      expect(agentCommand).not.toHaveBeenCalled();
    } finally {
      clearLocalRuntimeGatewayCapabilitiesForTest();
    }
  });
});

/**
 * #489: the response must name the model that SERVED the turn.
 *
 * The bite is the fallback case: a caller names a model, something else
 * answers, and the old code returned 200 wearing the requested model's name.
 * The mock stands in for the run result the runner stamps `agentMeta` on, so
 * these assert the seam the surface actually reads.
 */
describe("served-model reporting", () => {
  const mockServedBy = (agentMeta: Record<string, unknown> | undefined) => {
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({
      payloads: [{ text: "hello" }],
      ...(agentMeta ? { meta: { agentMeta } } : {}),
    } as never);
  };

  it("names the model that served after a fallback, not the requested one", async () => {
    mockServedBy({ provider: "anthropic", model: "claude-opus-5" });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model?: string };
    expect(body.model).toBe("anthropic/claude-opus-5");
  });

  it("answers a qualified request with a qualified id, so the value round-trips", async () => {
    mockServedBy({ provider: "player-one-dev-fake", model: "echo-16k" });
    const res = await postChatCompletions(enabledPort, {
      model: "player-one-dev-fake/echo-16k",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model?: string };
    expect(body.model).toBe("player-one-dev-fake/echo-16k");
  });

  it("keeps the alias when the caller addressed an agent", async () => {
    mockServedBy({ provider: "anthropic", model: "claude-opus-5" });
    const res = await postChatCompletions(enabledPort, {
      model: "agent:main",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model?: string };
    expect(body.model).toBe("agent:main");
  });

  it("echoes the request when the run reported no model", async () => {
    mockServedBy(undefined);
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model?: string };
    expect(body.model).toBe("openai-codex/gpt-5.6-luna");
  });
});

/**
 * #489 streaming half: each chunk names the model producing THAT chunk.
 *
 * The mid-stream switch is the case worth pinning -- a turn interrupted after
 * partial output continues on another model, and both models' output lands on
 * one stream. The run context is mutated between deltas here to stand in for
 * the runner recording its second dispatch.
 */
describe("served-model reporting while streaming", () => {
  function chunkModels(body: string): string[] {
    return body
      .split("\n")
      .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
      .map((line) => {
        try {
          return (JSON.parse(line.slice("data: ".length)) as { model?: string }).model ?? "";
        } catch {
          return "";
        }
      })
      .filter(Boolean);
  }

  it("labels each chunk with the dispatch producing it, and follows a mid-stream switch", async () => {
    const { registerAgentRunContext, getAgentRunContext, clearAgentRunContext } =
      await import("../infra/agent-events.js");
    let runId = "";
    agentCommand.mockClear();
    agentCommand.mockImplementationOnce((async (opts: unknown) => {
      runId = (opts as { runId?: string }).runId ?? "";
      // MUTATE, never re-register: registerAgentRunContext merges only a known
      // list of fields into an existing context, so a second register() with
      // these two silently does nothing. That is exactly why the runner's
      // writer mutates, and this test has to do the same or it pins nothing.
      registerAgentRunContext(runId, {});
      const dispatch = (activeProvider: string, activeModel: string) => {
        const context = getAgentRunContext(runId);
        if (context) {
          Object.assign(context, { activeProvider, activeModel });
        }
      };

      // The first dispatch answers part way...
      dispatch("openai-codex", "gpt-5.6-luna");
      emitAgentEvent({ runId, stream: "assistant", data: { delta: "par" } });
      // ...then the turn is continued on a second model.
      dispatch("anthropic", "claude-opus-5");
      emitAgentEvent({ runId, stream: "assistant", data: { delta: "tial" } });
      return {
        payloads: [{ text: "partial" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5" } },
      };
    }) as never);

    const res = await postChatCompletions(enabledPort, {
      stream: true,
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const models = chunkModels(await res.text());
    if (runId) {
      clearAgentRunContext(runId);
    }

    // The first chunks name the model that began the answer, the later ones the
    // model that finished it. A client reading only the first chunk sees the
    // earlier model: that gap is accepted, not a defect to engineer around.
    expect(models.length).toBeGreaterThan(1);
    expect(models[0]).toBe("openai-codex/gpt-5.6-luna");
    expect(models.at(-1)).toBe("anthropic/claude-opus-5");
  });

  it("falls back to the requested id when no dispatch was recorded", async () => {
    agentCommand.mockClear();
    agentCommand.mockImplementationOnce((async (opts: unknown) =>
      buildAssistantDeltaResult({
        opts,
        emit: emitAgentEvent,
        deltas: ["he", "llo"],
        text: "hello",
      })) as never);

    const res = await postChatCompletions(enabledPort, {
      stream: true,
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const models = chunkModels(await res.text());
    expect(models.length).toBeGreaterThan(0);
    expect(new Set(models)).toEqual(new Set(["openai-codex/gpt-5.6-luna"]));
  });
});

/**
 * #533: an inadmissible model must read as the caller's error, not ours.
 * These assert the STATUS above all: a client retries 5xx and does not retry
 * 4xx, so the old 500 turned a typo into a retry storm.
 */
describe("refused model reporting", () => {
  async function refuse(refusal: "not_in_catalog" | "not_allowed") {
    const { ModelRefusedError } = await import("../agents/model-refused-error.js");
    agentCommand.mockClear();
    agentCommand.mockRejectedValueOnce(
      new ModelRefusedError({
        message: `Model override "anthropic/nope" is not allowed for agent "main".`,
        refusal,
        requestedModel: "anthropic/nope",
        agentId: "main",
      }),
    );
    const res = await postChatCompletions(enabledPort, {
      model: "anthropic/nope",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      error?: { message?: string; type?: string; code?: string };
    };
    return { res, body };
  }

  it("answers an unknown model with 404 model_not_found", async () => {
    const { res, body } = await refuse("not_in_catalog");
    expect(res.status).toBe(404);
    expect(body.error?.code).toBe("model_not_found");
    // `not_found_error`, not OpenAI's literal `invalid_request_error` for this
    // case: openAiErrorTypeForStatus is the single owner of status -> type and
    // is what clients key retry/backoff on, and forking it for one code would
    // change every other 404 this surface can produce. The status and the code
    // are what carry the fix; the type is deliberately left to the table.
    expect(body.error?.type).toBe("not_found_error");
    expect(body.error?.message).toContain("/v1/models");
    expect(body.error?.message).not.toContain("internal error");
  });

  it("answers a closed model with 403 model_not_available", async () => {
    const { res, body } = await refuse("not_allowed");
    expect(res.status).toBe(403);
    expect(body.error?.code).toBe("model_not_available");
    expect(body.error?.message).toContain("retrying");
  });

  it("sends no Retry-After: retrying a refusal changes nothing", async () => {
    const { res } = await refuse("not_in_catalog");
    expect(res.headers.get("retry-after")).toBeNull();
  });
});

/**
 * #509: a stop landing mid-turn must reach the caller. A zero-byte body with a
 * success exit is indistinguishable from "the request produced nothing", and
 * an automated caller treats an empty success as an answer.
 */
describe("gateway restart reporting", () => {
  // Unconditional: a test that fails before its own cleanup would otherwise
  // leave the runtime draining and break the next one for the wrong reason.
  afterEach(async () => {
    const { resetAllLanes } = await import("../process/command-queue.js");
    resetAllLanes();
  });

  async function resetDraining() {
    const { resetAllLanes } = await import("../process/command-queue.js");
    resetAllLanes();
  }

  async function failWith(err: Error) {
    agentCommand.mockClear();
    agentCommand.mockRejectedValueOnce(err);
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      error?: { message?: string; type?: string; code?: string };
    };
    return { res, body };
  }

  it("answers 503 when the turn is refused because the gateway is draining", async () => {
    await resetDraining();
    const { GatewayDrainingError } = await import("../process/command-queue.js");
    const { res, body } = await failWith(new GatewayDrainingError());

    // 503 rather than 500: the instance is coming back, so a client should
    // retry rather than page on a fault of its own request.
    expect(res.status).toBe(503);
    expect(body.error?.message).not.toContain("internal error");
    expect(body.error?.message).toMatch(/stopping or restarting/i);
  });

  it("answers 503 for a turn that ends any other way while the gateway drains", async () => {
    const { markGatewayDraining } = await import("../process/command-queue.js");
    markGatewayDraining("stop");
    // The in-flight case: the run is torn down by an abort, so the proximate
    // error says nothing about a restart. The cause the caller needs is the
    // restart, and it is knowable.
    const { res, body } = await failWith(new Error("request was aborted"));

    expect(res.status).toBe(503);
    expect(body.error?.message).toMatch(/stopping or restarting/i);
    await resetDraining();
  });

  it("leaves an ordinary failure alone when nothing is draining", async () => {
    await resetDraining();
    const { res } = await failWith(new Error("request was aborted"));

    expect(res.status).not.toBe(503);
  });

  it("answers 503 rather than a placeholder when a stop empties the turn", async () => {
    // The live shape on mai: an abort RESOLVES the run, so this arrives looking
    // like a completed turn with nothing in it, and the placeholder used to go
    // out as the assistant's answer with finish_reason "stop" (#509).
    const { markGatewayDraining } = await import("../process/command-queue.js");
    markGatewayDraining("stop");
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({ payloads: [] });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      error?: { code?: string };
      choices?: Array<{ message?: { content?: string } }>;
    };

    expect(res.status).toBe(503);
    expect(body.error?.code).toBe("gateway_restarting");
    expect(JSON.stringify(body)).not.toContain("No response from Player One.");
    await resetDraining();
  });

  it("records the interruption in the transcript without touching the response body", async () => {
    // #546: the API stays on the standard contract; the truth goes to the
    // transcript. This asserts BOTH halves, because the value of the entry
    // depends on the body not changing to carry it.
    const { markGatewayDraining } = await import("../process/command-queue.js");
    const spy = vi.spyOn(await import("./system-entry.js"), "appendSystemEntryInSessionLane");
    markGatewayDraining("stop");
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({ payloads: [{ text: "half an answer" }] });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: unknown;
    };

    expect(res.status).toBe(200);
    expect(body.choices?.[0]?.message?.content).toBe("half an answer");
    expect(body.error).toBeUndefined();
    expect(spy).toHaveBeenCalled();
    const entry = spy.mock.calls[0]?.[0] as { type?: string; data?: Record<string, unknown> };
    expect(entry?.type).toBe("gateway-restart");
    expect(entry?.data).toMatchObject({ interruptedBy: "stop", deliveredChars: 14 });
    spy.mockRestore();
    await resetDraining();
  });

  it("writes no interruption entry when nothing is draining", async () => {
    await resetDraining();
    const spy = vi.spyOn(await import("./system-entry.js"), "appendSystemEntryInSessionLane");
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({ payloads: [{ text: "a whole answer" }] });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("keeps a partial answer when a stop cuts the turn short", async () => {
    // Deliberately NOT 503: discarding text the caller can use is the worse
    // trade. How to mark a cut-short turn is a wire-contract question, raised
    // separately rather than decided here.
    const { markGatewayDraining } = await import("../process/command-queue.js");
    markGatewayDraining("stop");
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({ payloads: [{ text: "half an answer" }] });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    expect(res.status).toBe(200);
    expect(body.choices?.[0]?.message?.content).toBe("half an answer");
    await resetDraining();
  });

  it("answers an empty turn with empty content and a reason when nothing is draining", async () => {
    await resetDraining();
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({ payloads: [] });
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      player_one_empty_reason?: string;
    };

    expect(res.status).toBe(200);
    expect(body.choices?.[0]?.message?.content).toBe("");
    expect(body.player_one_empty_reason).toBe("no_output");
  });

  it("keeps a classified provider failure's own reason during the drain window", async () => {
    // The drain state explains an UNEXPLAINED failure, never one that already
    // knows what it is. Relabelling a provider ceiling "restarting" barely
    // changes what a client does -- both are retryable -- but it sends the
    // next person reading its log hunting the wrong cause entirely.
    const { markGatewayDraining } = await import("../process/command-queue.js");
    const { FailoverError } = await import("../agents/failover-error.js");
    markGatewayDraining("stop");
    const { res, body } = await failWith(
      new FailoverError("Rate limit reached", { reason: "rate_limit", status: 429 }),
    );

    expect(res.status).toBe(429);
    expect(body.error?.code).not.toBe("gateway_restarting");
    await resetDraining();
  });
});

/**
 * #545: an empty turn must not be answered with a fabricated sentence.
 * Operator: "never fabricate prose". Empty content, standard finish_reason,
 * and an additive field saying which kind of empty it was.
 */
describe("empty-turn reporting", () => {
  async function emptyTurnBody(result: Record<string, unknown>) {
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce(result as never);
    const res = await postChatCompletions(enabledPort, {
      model: "openai-codex/gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
    });
    const body = (await res.json()) as {
      player_one_empty_reason?: string;
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    };
    return { res, body };
  }

  it("says a run was interrupted rather than answering for it", async () => {
    const { res, body } = await emptyTurnBody({ payloads: [], meta: { aborted: true } });
    expect(res.status).toBe(200);
    expect(body.choices?.[0]?.message?.content).toBe("");
    expect(body.player_one_empty_reason).toBe("interrupted");
    // The finish reason stays on the standard vocabulary: the extension field
    // carries the detail, so an OpenAI client that ignores it still parses.
    expect(body.choices?.[0]?.finish_reason).toBe("stop");
  });

  // #565. This used to assert `tool_only` here by mocking a meta carrying tool
  // calls onto a NON-proxy request, which that path cannot receive: nothing
  // fills `pendingToolCalls` without a client tool call, and where the meta does
  // carry them the surface returns real `tool_calls` instead. So it proved the
  // resolver, which empty-turn.test.ts already covers, and not the surface.
  //
  // The property that actually holds is the opposite one, and it is the one a
  // careless fix breaks: a turn ending on tool calls is NOT an empty turn, so it
  // comes back as tool calls and carries no empty reason at all.
  it("calls a tool-call turn tool calls, and gives it no empty reason", async () => {
    agentCommand.mockClear();
    agentCommand.mockResolvedValueOnce({
      payloads: [],
      meta: { stopReason: "tool_calls", pendingToolCalls: [{ id: "t1", name: "read", arguments: "{}" }] },
    } as never);
    const res = await postChatCompletions(enabledPort, {
      model: "openai/proxy",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      player_one_empty_reason?: string;
      choices?: Array<{
        message?: { tool_calls?: Array<{ id?: string }> };
        finish_reason?: string;
      }>;
    };
    expect(body.choices?.[0]?.message?.tool_calls).toHaveLength(1);
    expect(body.choices?.[0]?.finish_reason).toBe("tool_calls");
    expect("player_one_empty_reason" in body).toBe(false);
  });

  it("leaves an ordinary answer byte-for-byte unchanged", async () => {
    // The guarantee that makes this additive: a response with content carries
    // no new field at all.
    const { body } = await emptyTurnBody({ payloads: [{ text: "hello" }] });
    expect(body.choices?.[0]?.message?.content).toBe("hello");
    expect("player_one_empty_reason" in body).toBe(false);
  });

  it("never sends the old placeholder on any empty path", async () => {
    for (const result of [
      { payloads: [] },
      { payloads: [{ text: "" }] },
      { payloads: [], meta: { aborted: true } },
      { payloads: [], meta: { stopReason: "tool_calls" } },
    ]) {
      const { body } = await emptyTurnBody(result);
      expect(JSON.stringify(body)).not.toContain("No response from Player One");
    }
  });
});

describe("client disconnect", () => {
  // The caller closing the connection is the only stop this surface has, and
  // the run used to finish anyway (#523). These prove that the abort signal the
  // handler puts on the ingress options fires with the structured reason when
  // the caller drops, and stays quiet when the caller reads to the end.

  function waitForAbort(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    if (signal.aborted) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        { once: true },
      );
    });
  }

  /** A run that holds until its abort signal fires (or a safety timeout), keeping the signal. */
  function holdRunUntilAborted(params: { delta?: string }) {
    let signal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<"aborted" | "timed out">((resolve) => {
      agentCommand.mockImplementationOnce((async (opts: { runId: string; abortSignal?: AbortSignal }) => {
        signal = opts.abortSignal;
        markStarted();
        if (params.delta) {
          emitAgentEvent({ runId: opts.runId, stream: "assistant", data: { delta: params.delta } });
        }
        const aborted = signal ? await waitForAbort(signal, 5_000) : false;
        resolve(aborted ? "aborted" : "timed out");
        return { payloads: [{ text: params.delta ?? "" }] };
      }) as never);
    });
    return { started, released, signal: () => signal };
  }

  /** POST over a raw socket the test can drop mid-flight, which fetch cannot. */
  function openDroppableRequest(port: number, body: unknown) {
    let resolveFirstChunk!: (chunk: string) => void;
    const firstChunk = new Promise<string>((resolve) => {
      resolveFirstChunk = resolve;
    });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret" },
      },
      (res) => {
        res.once("data", (chunk) => resolveFirstChunk(String(chunk)));
        res.on("error", () => {});
      },
    );
    // Dropping the socket resets it from our side; that error is the point.
    req.on("error", () => {});
    req.end(JSON.stringify(body));
    return { firstChunk, drop: () => req.destroy() };
  }

  it("aborts the run with connection_lost when a streaming caller drops mid-turn", async () => {
    agentCommand.mockClear();
    const run = holdRunUntilAborted({ delta: "one moment" });
    const client = openDroppableRequest(enabledPort, {
      stream: true,
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });
    // The stream is live: a chunk reached the wire before the drop.
    expect(await client.firstChunk).toContain("chat.completion.chunk");
    client.drop();
    expect(await run.released).toBe("aborted");
    const signal = run.signal();
    expect(signal?.aborted).toBe(true);
    expect(readAbortReason(signal?.reason)).toBe("connection_lost");
  });

  it("aborts a non-streaming run when the caller drops before the answer", async () => {
    agentCommand.mockClear();
    const run = holdRunUntilAborted({});
    const client = openDroppableRequest(enabledPort, {
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });
    await run.started;
    client.drop();
    expect(await run.released).toBe("aborted");
    expect(readAbortReason(run.signal()?.reason)).toBe("connection_lost");
  });

  // A live call's model request reaches this endpoint as the voice tunnel's
  // fetch (voice/tunnel.ts), and a barge-in aborts that fetch. These prove the
  // abort closes the connection while the response is unfinished, so the
  // handler's writableEnded guard lets it through and the run stops with
  // connection_lost: on the SSE stream a live call uses, and while a request
  // still waits for its headers.
  function voiceTunnelFetch(body: unknown, signal: AbortSignal) {
    return fetch(`http://127.0.0.1:${enabledPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer secret",
        [TRANSPORT_HEADER]: "voice",
        [ROUTING_SURFACE_HEADER]: "voice",
      },
      body: JSON.stringify(body),
      signal,
    });
  }

  it("aborts the run with connection_lost when the voice tunnel aborts its streaming fetch mid-reply", async () => {
    agentCommand.mockClear();
    const run = holdRunUntilAborted({ delta: "one moment" });
    const fetchAbort = new AbortController();
    const res = await voiceTunnelFetch(
      { stream: true, model: "player-one", messages: [{ role: "user", content: "hi" }] },
      fetchAbort.signal,
    );
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("chat.completion.chunk");

    fetchAbort.abort();
    await reader.read().catch(() => undefined);

    expect(await run.released).toBe("aborted");
    expect(readAbortReason(run.signal()?.reason)).toBe("connection_lost");
  });

  it("aborts the run with connection_lost when the voice tunnel aborts its fetch before any headers", async () => {
    agentCommand.mockClear();
    const run = holdRunUntilAborted({});
    const fetchAbort = new AbortController();
    const pending = voiceTunnelFetch(
      { model: "player-one", messages: [{ role: "user", content: "hi" }] },
      fetchAbort.signal,
    ).catch((err: unknown) => err);
    await run.started;

    fetchAbort.abort();
    await pending;

    expect(await run.released).toBe("aborted");
    expect(readAbortReason(run.signal()?.reason)).toBe("connection_lost");
  });

  it("leaves the run alone when the caller reads the stream to the end", async () => {
    agentCommand.mockClear();
    let signal: AbortSignal | undefined;
    agentCommand.mockImplementationOnce((async (opts: { runId: string; abortSignal?: AbortSignal }) => {
      signal = opts.abortSignal;
      return buildAssistantDeltaResult({ opts, emit: emitAgentEvent, deltas: ["hi"], text: "hi" });
    }) as never);
    const res = await postChatCompletions(enabledPort, {
      stream: true,
      model: "player-one",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(await res.text()).toContain("[DONE]");
    // Our own end() closes the response too; give that close a turn to land.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false);
  });
});

describe("telephony: a phone line's key on /v1/chat/completions", () => {
  // A line is a key. These prove the resolver binds the provider's request to
  // its chat, that the newest caller utterance runs on THIS request's own run
  // as an ordinary user turn wearing the untrusted-sender envelope (operator
  // ruling, 2026-09-03), on the voice surface in the telephony scope as a
  // non-owner, that the reply comes back spoken with the in-band tags out,
  // and that the browser path is untouched.
  let lineKey: string;
  let lineId: string;
  let previousPublicUrl: string | undefined;
  /** The provider's call-control endpoint, played by a local server that records what it is asked. */
  let controlServer: ReturnType<typeof import("node:http").createServer>;
  let controlUrl: string;
  const controlRequests: Array<{ url: string; body: unknown }> = [];

  beforeAll(async () => {
    previousPublicUrl = process.env.PLAYER_ONE_PUBLIC_URL;
    process.env.PLAYER_ONE_PUBLIC_URL = "https://tenant.example.test";
    setVaultRuntimeOptionsForTests({
      dbPath: `${process.env.PLAYER_ONE_STATE_DIR ?? "."}/telephony-vault-${Date.now()}.db`,
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "telephony-e2e-key",
        keys: { "telephony-e2e-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    const { createServer } = await import("node:http");
    controlServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        controlRequests.push({ url: req.url ?? "", body: raw ? JSON.parse(raw) : undefined });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
      });
    });
    await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
    const address = controlServer.address() as { port: number };
    controlUrl = `http://127.0.0.1:${address.port}/call/control`;
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-e2e",
      provider: "vapi",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447400123456"],
      control: { url: "{{controlUrl}}", actions: { end: { type: "end-call" } } },
    });
    lineId = receipt.line.lineId;
    // The provider learns the key through the vault; the test plays the provider.
    lineKey = (await readPhoneLineSecret(lineId, receipt.line.keyVaultItemId))!;
    expect(JSON.stringify(receipt)).not.toContain(lineKey);
  });

  afterAll(async () => {
    closeVaultRuntimeForTests();
    await new Promise<void>((resolve) => controlServer.close(() => resolve()));
    if (previousPublicUrl === undefined) {
      delete process.env.PLAYER_ONE_PUBLIC_URL;
    } else {
      process.env.PLAYER_ONE_PUBLIC_URL = previousPublicUrl;
    }
  });

  type CapturedOpts = {
    runId: string;
    sessionKey?: string;
    message?: string;
    messageChannel?: string;
    senderIsOwner?: boolean;
    allowModelOverride?: boolean;
    inputSystemEntry?: unknown;
    abortSignal?: AbortSignal;
    runContext?: { routing?: { surface?: string; voiceMode?: boolean; scope?: string } };
  };

  /**
   * Script the model side of the next run: the double records exactly what the
   * agent command was handed and plays the reply back as assistant deltas, the
   * way the runner emits them. `hold` keeps the run open until released or the
   * caller's disconnect aborts it.
   */
  function scriptRun(reply: (opts: CapturedOpts) => { deltas: string[]; hold?: Promise<void> }) {
    let captured: CapturedOpts | undefined;
    agentCommand.mockClear();
    agentCommand.mockImplementationOnce((async (opts: CapturedOpts) => {
      captured = opts;
      const scripted = reply(opts);
      for (const delta of scripted.deltas) {
        emitAgentEvent({ runId: opts.runId, stream: "assistant", data: { delta } });
      }
      if (scripted.hold) {
        await Promise.race([
          scripted.hold,
          new Promise((resolve) => opts.abortSignal?.addEventListener("abort", resolve, { once: true })),
        ]);
      }
      return { payloads: [{ text: scripted.deltas.join("") }] };
    }) as never);
    return { opts: () => captured };
  }

  function vapiBody(callId: string, customer: string, userTurns: string[], extra: Record<string, unknown> = {}) {
    const messages: Array<{ role: string; content: string }> = [{ role: "system", content: "You are the clinic." }];
    for (const [index, turn] of userTurns.entries()) {
      messages.push({ role: "user", content: turn });
      if (index < userTurns.length - 1) {
        messages.push({ role: "assistant", content: `reply ${index + 1}` });
      }
    }
    return {
      model: "player-one",
      messages,
      call: {
        id: callId,
        type: "inboundPhoneCall",
        customer: { number: customer },
        phoneNumber: { number: "+442079460000" },
        monitor: { controlUrl },
        ...extra,
      },
    };
  }

  function spokenOf(sse: string): string {
    return parseSseDataLines(sse)
      .filter((d) => d !== "[DONE]")
      .map((d) => JSON.parse(d) as { choices?: Array<{ delta?: { content?: string } }> })
      .flatMap((c) => c.choices ?? [])
      .map((choice) => choice.delta?.content)
      .filter((v): v is string => typeof v === "string")
      .join("");
  }

  it("binds a stranger's call to a per-call chat and runs only the newest utterance, under the caller envelope", async () => {
    const callId = `vapi-${Date.now()}-a`;
    const first = scriptRun((opts) => ({
      deltas: [`[[e:say]]You asked: ${stripInboundMetadata(opts.message ?? "")}[[/e:say]]`],
    }));
    const res = await postChatCompletions(
      enabledPort,
      { ...vapiBody(callId, "+447700900123", ["Hello, is that the clinic?"]), stream: true },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(res.status).toBe(200);
    const spoken = spokenOf(await res.text());
    const opts = first.opts();
    expect(opts).toMatchObject({
      sessionKey: `agent:main:voice:${callId}`,
      messageChannel: "webchat",
      senderIsOwner: false,
      allowModelOverride: false,
      runContext: { routing: { surface: "voice", voiceMode: true, scope: "telephony" } },
    });
    // An ordinary user turn: nothing typed, the caller's identity in the same
    // untrusted envelope a Telegram sender's arrives in, and the words last.
    expect(opts?.inputSystemEntry).toBeUndefined();
    expect(opts?.message).toContain("Sender (untrusted metadata):");
    expect(opts?.message).toContain('"label": "Caller (+447700900123)"');
    expect(opts?.message?.endsWith("Hello, is that the clinic?")).toBe(true);
    expect(extractInboundSenderLabel(opts?.message ?? "")).toBe("Caller (+447700900123)");
    // What the UI shows once the envelope is stripped: the caller's words alone.
    expect(stripInboundMetadata(opts?.message ?? "")).toBe("Hello, is that the clinic?");
    expect(opts?.message).not.toContain(HISTORY_CONTEXT_MARKER);
    expect(spoken).toBe("You asked: Hello, is that the clinic?");

    // The provider resends the whole history; only the newest utterance runs.
    const second = scriptRun((o) => ({
      deltas: [`[[e:say]]You asked: ${stripInboundMetadata(o.message ?? "")}[[/e:say]]`],
    }));
    const again = await postChatCompletions(
      enabledPort,
      {
        ...vapiBody(callId, "+447700900123", ["Hello, is that the clinic?", "Can I book for tomorrow?"]),
        stream: true,
      },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(again.status).toBe(200);
    // The second turn's answer is to the SECOND utterance: an off-by-one would
    // come back wearing the first caller's words.
    expect(spokenOf(await again.text())).toBe("You asked: Can I book for tomorrow?");
    expect(stripInboundMetadata(second.opts()?.message ?? "")).toBe("Can I book for tomorrow?");
    expect(second.opts()?.sessionKey).toBe(`agent:main:voice:${callId}`);
    expect(second.opts()?.runId).not.toBe(first.opts()?.runId);
    expect(getVoiceSession({ callId })?.transport).toBe("telephony");
    endVoiceSession({ callId });
  });

  it("holds the operator's own number in a holding chat until PIN confirmation, joins main as owner, and keeps main's browser call untouched", async () => {
    await setOwnerPin("482910");
    try {
      const callId = `vapi-${Date.now()}-b`;
      const turn1 = scriptRun(() => ({ deltas: ["[[e:say]]What is your phone PIN?[[/e:say]] [pin]"] }));
      const res1 = await postChatCompletions(
        enabledPort,
        { ...vapiBody(callId, "+447400123456", ["It is me."]), stream: true },
        { authorization: `Bearer ${lineKey}` },
      );
      expect(res1.status).toBe(200);
      const spoken1 = spokenOf(await res1.text());
      expect(spoken1).toBe("What is your phone PIN?");
      expect(spoken1).not.toContain("[pin]");
      // Holding chat: no view of main and non-owner until PIN is confirmed (D-1213).
      expect(turn1.opts()?.sessionKey).toBe(`agent:main:voice:${callId}`);
      expect(turn1.opts()?.senderIsOwner).toBe(false);
      expect(getVoiceSession({ callId })?.metadata?.pinArmed).toBe(true);

      // Caller speaks the PIN -> intercepted before model, joins main with owner authority.
      const turn2 = scriptRun(() => ({ deltas: ["[[e:say]]PIN confirmed, you are in your main chat.[[/e:say]]"] }));
      const res2 = await postChatCompletions(
        enabledPort,
        { ...vapiBody(callId, "+447400123456", ["It is me.", "four eight two nine one zero"]), stream: true },
        { authorization: `Bearer ${lineKey}` },
      );
      expect(res2.status).toBe(200);
      await res2.text();
      expect(turn2.opts()?.sessionKey).toBe("agent:main:main");
      expect(turn2.opts()?.senderIsOwner).toBe(true);
      expect(turn2.opts()?.message).not.toContain("482910");
      expect(turn2.opts()?.message).not.toContain("four eight two nine one zero");
      endVoiceSession({ callId });

      // While a browser call is live on main, a confirmed operator call stays in its holding chat instead of clobbering main.
      startVoiceSession({ sessionKey: "agent:main:main", callId: `browser-${Date.now()}`, transport: "pipecat" });
      try {
        const busyCallId = `vapi-${Date.now()}-c`;
        const busyTurn = scriptRun(() => ({ deltas: ["[[e:say]]Confirmed here.[[/e:say]]"] }));
        const busyRes = await postChatCompletions(
          enabledPort,
          { ...vapiBody(busyCallId, "+447400123456", ["PIN 482910"]), stream: true },
          { authorization: `Bearer ${lineKey}` },
        );
        expect(busyRes.status).toBe(200);
        await busyRes.text();
        expect(busyTurn.opts()?.sessionKey).toBe(`agent:main:voice:${busyCallId}`);
        expect(busyTurn.opts()?.senderIsOwner).toBe(true);
        endVoiceSession({ callId: busyCallId });
      } finally {
        endVoiceSession({ sessionKey: "agent:main:main" });
      }

      // Live-path sticky-stamp test (P3-5): main's session row carries ownerAuthority: true,
      // yet an unconfirmed outbound call on main passes senderIsOwner: false on /v1/chat/completions,
      // while main's own stored ownerAuthority stamp remains intact for typed/browser turns.
      const mainEntry = loadSessionEntry("agent:main:main");
      await updateSessionStore(mainEntry.storePath, "openai-http.test", (store) => {
        store[mainEntry.canonicalKey] = {
          ...store[mainEntry.canonicalKey],
          sessionId: store[mainEntry.canonicalKey]?.sessionId ?? "sid-main-sticky",
          updatedAt: Date.now(),
          ownerAuthority: true,
        };
      });
      const outToken = `ct_live_${Date.now()}`; // secret-scan-ok -- synthetic test call token
      const outCallId = `vapi-out-${Date.now()}`;
      startVoiceSession({
        agentId: "main",
        sessionKey: "agent:main:main",
        callId: outToken,
        transport: "telephony",
        startedByOrigin: "phone",
        metadata: { lineId, direction: "outbound", provider: "vapi", ownerNumber: true },
      });
      try {
        const outRun = scriptRun(() => ({ deltas: ["[[e:say]]Please give your phone PIN first.[[/e:say]] [pin]"] }));
        const outRes = await postChatCompletions(
          enabledPort,
          {
            ...vapiBody(outCallId, "+447400123456", ["Run my cron jobs"], {
              call: {
                id: outCallId,
                type: "outboundPhoneCall",
                customer: { number: "+447400123456" },
                metadata: { callToken: outToken }, // secret-scan-ok -- synthetic test token
                monitor: { controlUrl },
              },
            }),
            stream: true,
          },
          { authorization: `Bearer ${lineKey}` },
        );
        expect(outRes.status).toBe(200);
        await outRes.text();
        expect(outRun.opts()?.sessionKey).toBe("agent:main:main");
        expect(outRun.opts()?.senderIsOwner).toBe(false);
        expect(loadSessionEntry("agent:main:main").entry?.ownerAuthority).toBe(true);
      } finally {
        endVoiceSession({ callId: outCallId });
        endVoiceSession({ sessionKey: "agent:main:main" });
      }
    } finally {
      await clearOwnerPin();
    }
  });

  it("treats a request with no user message as a greeting turn, with no sender to carry", async () => {
    const callId = `vapi-${Date.now()}-d`;
    const run = scriptRun(() => ({ deltas: ["[[e:say]]Hi, you're through to the clinic.[[/e:say]]"] }));
    const res = await postChatCompletions(
      enabledPort,
      { ...vapiBody(callId, "+447700900124", []), stream: true },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(res.status).toBe(200);
    expect(spokenOf(await res.text())).toBe("Hi, you're through to the clinic.");
    expect(run.opts()?.message).toBe(TELEPHONY_GREETING_TEXT);
    expect(run.opts()?.message).not.toContain("Sender (untrusted metadata):");
    endVoiceSession({ callId });
  });

  it("records what was spoken when the provider drops the stream mid-reply, so the next turn can see a barge-in", async () => {
    const callId = `vapi-${Date.now()}-g`;
    const said = "I can book that for you, one moment ok"; // 38 characters, the mai shape
    let releaseRun!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    scriptRun(() => ({ hold: held, deltas: [`[[e:say]]${said}`] }));
    // Collect SSE until the spoken text has reached the wire (the role chunk
    // comes first, on its own or with the content).
    let received = "";
    let resolveSpoken!: () => void;
    const spokenOnWire = new Promise<void>((resolve) => {
      resolveSpoken = resolve;
    });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: enabledPort,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${lineKey}` },
      },
      (res) => {
        res.on("data", (chunk) => {
          received += String(chunk);
          if (received.includes("I can book")) {
            resolveSpoken();
          }
        });
        res.on("error", () => {});
      },
    );
    req.on("error", () => {});
    req.end(JSON.stringify({ ...vapiBody(callId, "+447700900128", ["book me in"]), stream: true }));
    try {
      await Promise.race([
        spokenOnWire,
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error("no spoken text on the wire")), 5_000)),
      ]);
      // The caller barges in: the provider cancels the request while still speaking.
      req.destroy();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(getVoiceSession({ callId })?.metadata?.lastReplyText).toBe(said);
    } finally {
      releaseRun();
      req.destroy();
      endVoiceSession({ callId });
    }
  });

  it("answers 'hang up' with a goodbye, strips [hangup], and asks the provider to end the call after it", async () => {
    const callId = `vapi-${Date.now()}-e`;
    controlRequests.length = 0;
    const run = scriptRun(() => ({ deltas: ["[[e:say]]Goodbye, ", "take care.[[/e:say]] [hang", "up]"] }));
    const res = await postChatCompletions(
      enabledPort,
      { ...vapiBody(callId, "+447700900125", ["hang up"]), stream: true },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(stripInboundMetadata(run.opts()?.message ?? "")).toBe("hang up");
    expect(spokenOf(text)).toBe("Goodbye, take care.");
    expect(text).not.toContain("[hangup]");
    expect(text).not.toContain("e:say");
    expect(getVoiceSession({ callId })?.transport).toBe("telephony");
    // The goodbye plays first: 800 ms plus 60 ms a character, then the exit
    // posts the line's "end" action to THIS call's control URL.
    await new Promise((resolve) => setTimeout(resolve, 800 + "Goodbye, take care.".length * 60 + 400));
    expect(getVoiceSession({ callId })).toBeUndefined();
    expect(controlRequests).toEqual([{ url: "/call/control", body: { type: "end-call" } }]);
  });

  it("speaks only the say block and keeps the chat-only text out of the provider's stream", async () => {
    const callId = `vapi-${Date.now()}-f`;
    scriptRun(() => ({
      deltas: [
        "[[e:say]]One moment, let me check.",
        "[[/e:say]] Operator: the booking system",
        " is slow this morning.",
      ],
    }));
    const res = await postChatCompletions(
      enabledPort,
      { ...vapiBody(callId, "+447700900126", ["check my booking"]), stream: true },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("One moment, let me check.");
    expect(text).not.toContain("Operator:");
    expect(text).not.toContain("booking system");
    endVoiceSession({ callId });
  });

  it("streams the opener the moment its say block closes, before the tool runs, with the line's flush token after it", async () => {
    // mai, 2026-09-04 00:28 (call 01a06963): "Let me have a look, one second."
    // was on the wire before the tool ran and the caller still heard it with
    // the answer, because the provider speaks sentences of a minimum length.
    // A line registered with the provider's flush token gets it after each
    // closed block: on the wire, never in the spoken record. The tool here
    // resolves on a promise the test holds, so "before the tool ran" is a
    // fact about this response, not a timing.
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-e2e",
      provider: "vapi",
      numbers: ["+442079460010"],
      flushToken: "<flush />",
    });
    const flushLineKey = (await readPhoneLineSecret(receipt.line.lineId, receipt.line.keyVaultItemId))!;
    const callId = `vapi-${Date.now()}-h`;
    const opener = "Let me have a look, one second.";
    const answer = "Here's a recent one: last month you asked when I had rebooted.";
    let releaseTool!: () => void;
    const toolDone = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let toolResolved = false;
    agentCommand.mockClear();
    agentCommand.mockImplementationOnce((async (opts: CapturedOpts) => {
      const say = (delta: string) => emitAgentEvent({ runId: opts.runId, stream: "assistant", data: { delta } });
      say("[[e:say]]Let me have a look,");
      say(" one second.[[/e:");
      say("say]]\n\n");
      // The tool call: nothing streams until the test lets it finish.
      await Promise.race([
        toolDone,
        new Promise((resolve) => opts.abortSignal?.addEventListener("abort", resolve, { once: true })),
      ]);
      toolResolved = true;
      say(`[[e:say]]${answer}[[/e:say]]`);
      return { payloads: [{ text: `[[e:say]]${opener}[[/e:say]]\n\n[[e:say]]${answer}[[/e:say]]` }] };
    }) as never);

    /** The content on the wire so far, from the complete SSE lines only. */
    const wireSoFar = (sse: string): string =>
      sse
        .split("\n")
        .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
        .flatMap((line) => {
          try {
            const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
            return chunk.choices ?? [];
          } catch {
            return [];
          }
        })
        .map((choice) => choice.delta?.content)
        .filter((value): value is string => typeof value === "string")
        .join("");
    let received = "";
    let resolveOpener!: () => void;
    const openerOnWire = new Promise<void>((resolve) => {
      resolveOpener = resolve;
    });
    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: enabledPort,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${flushLineKey}` },
      },
      (res) => {
        res.on("data", (chunk) => {
          received += String(chunk);
          if (wireSoFar(received).includes(`${opener}<flush />`)) {
            resolveOpener();
          }
        });
        res.on("end", resolveEnded);
        res.on("error", () => {});
      },
    );
    req.on("error", () => {});
    req.end(JSON.stringify({ ...vapiBody(callId, "+447700900130", ["what did you save recently"]), stream: true }));
    try {
      await Promise.race([
        openerOnWire,
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("the opener never reached the wire")), 5_000),
        ),
      ]);
      // The opener and its flush token are on the wire while the tool is still running: nothing of the answer yet.
      expect(toolResolved).toBe(false);
      expect(wireSoFar(received)).toBe(`${opener}<flush />`);
      expect(received).not.toContain("recent one");
    } finally {
      releaseTool();
    }
    await Promise.race([
      ended,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("the stream never closed")), 5_000)),
    ]);
    expect(wireSoFar(received)).toBe(`${opener}<flush />${answer}<flush />`);
    expect(received).not.toContain("e:say");
    // What was said is recorded without the token, so the next turn's barge-in
    // check compares like with like against the provider's copy.
    expect(getVoiceSession({ callId })?.metadata?.lastReplyText).toBe(`${opener}${answer}`);
    endVoiceSession({ callId });
  });

  it("refuses a line registered before its secrets moved to the vault, until it is registered again", async () => {
    const legacy = await registerPhoneLine({ agentId: "main", projectId: "project-e2e", provider: "vapi" });
    const legacyKey = (await readPhoneLineSecret(legacy.line.lineId, legacy.line.keyVaultItemId))!;
    writeLegacyPlaintextSecretForTests(legacy.line.lineId, "leaked-plaintext");
    agentCommand.mockClear();
    const res = await postChatCompletions(enabledPort, vapiBody(`vapi-${Date.now()}-legacy`, "+447700900127", ["hi"]), {
      authorization: `Bearer ${legacyKey}`,
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("phone_line_reregister");
    expect(body.error.message).toContain("Remove the line and register it again");
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it("refuses a line a full restore brought until Go live releases it", async () => {
    const held = await registerPhoneLine({ agentId: "main", projectId: "project-e2e", provider: "vapi" });
    const heldKey = (await readPhoneLineSecret(held.line.lineId, held.line.keyVaultItemId))!;
    holdPhoneLineForTests(held.line.lineId);
    agentCommand.mockClear();
    const res = await postChatCompletions(enabledPort, vapiBody(`vapi-${Date.now()}-held`, "+447700900128", ["hi"]), {
      authorization: `Bearer ${heldKey}`,
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("phone_line_held");
    expect(agentCommand).not.toHaveBeenCalled();
    // Go live releases exactly this line; a second release changes nothing.
    expect(releasePhoneLineHolds([held.line.lineId])).toEqual([held.line.lineId]);
    expect(releasePhoneLineHolds([held.line.lineId])).toEqual([]);
  });

  it("refuses a request that carries no call id", async () => {
    agentCommand.mockClear();
    const res = await postChatCompletions(
      enabledPort,
      { model: "player-one", messages: [{ role: "user", content: "hi" }] },
      { authorization: `Bearer ${lineKey}` },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("telephony_call_id_missing");
    expect(agentCommand).not.toHaveBeenCalled();
  });

  it("leaves the browser voice path untouched: gateway token, voice surface, owner, history stuffed", async () => {
    const run = scriptRun(() => ({ deltas: ["hi"] }));
    const res = await postChatCompletions(
      enabledPort,
      {
        model: "player-one",
        messages: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "now" },
        ],
      },
      { "x-player-one-routing-surface": "voice", "x-player-one-transport": "voice" },
    );
    expect(res.status).toBe(200);
    await res.text();
    const opts = run.opts();
    expect(opts?.senderIsOwner).toBe(true);
    expect(opts?.runContext?.routing?.surface).toBe("voice");
    expect(opts?.runContext?.routing?.scope).toBeUndefined();
    expect(opts?.message).toContain(HISTORY_CONTEXT_MARKER);
    expect(opts?.message).not.toContain("Sender (untrusted metadata):");
  });
});
