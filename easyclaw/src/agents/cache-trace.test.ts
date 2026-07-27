import crypto from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolveUserPath } from "../utils.js";
import { createCacheTrace } from "./cache-trace.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createCacheTrace", () => {
  it("returns null when diagnostics cache tracing is disabled", () => {
    const trace = createCacheTrace({
      cfg: {} as OpenClawConfig,
      env: {},
    });

    expect(trace).toBeNull();
  });

  it("honors diagnostics cache trace config and expands file paths", () => {
    const lines: string[] = [];
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
            filePath: "~/.openclaw/logs/cache-trace.jsonl",
          },
        },
      },
      env: {},
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    expect(trace).not.toBeNull();
    expect(trace?.filePath).toBe(resolveUserPath("~/.openclaw/logs/cache-trace.jsonl"));

    trace?.recordStage("session:loaded", {
      messages: [],
      system: "sys",
    });

    expect(lines.length).toBe(1);
  });

  it("records empty prompt/system values when enabled", () => {
    const lines: string[] = [];
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
            includePrompt: true,
            includeSystem: true,
          },
        },
      },
      env: {},
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    trace?.recordStage("prompt:before", { prompt: "", system: "" });

    const event = JSON.parse(lines[0]?.trim() ?? "{}") as Record<string, unknown>;
    expect(event.prompt).toBe("");
    expect(event.system).toBe("");
  });

  it("respects env overrides for enablement", () => {
    const lines: string[] = [];
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
          },
        },
      },
      env: {
        OPENCLAW_CACHE_TRACE: "0",
      },
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    expect(trace).toBeNull();
  });

  it("sanitizes cache-trace payloads before writing", () => {
    const lines: string[] = [];
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
          },
        },
      },
      env: {},
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    trace?.recordStage("stream:context", {
      system: {
        provider: { apiKey: "sk-system-secret", baseUrl: "https://api.example.com" },
      },
      model: {
        id: "test-model",
        apiKey: "sk-model-secret",
        tokenCount: 8192,
      },
      options: {
        apiKey: "sk-options-secret",
        nested: {
          password: "super-secret-password",
          safe: "keep-me",
          tokenCount: 42,
        },
        images: [{ type: "image", mimeType: "image/png", data: "QUJDRA==" }],
      },
      messages: [
        {
          role: "user",
          token: "message-secret-token",
          metadata: {
            secretKey: "message-secret-key",
            label: "preserve-me",
          },
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: "U0VDUkVU" },
            },
          ],
        },
      ] as unknown as [],
    });

    const event = JSON.parse(lines[0]?.trim() ?? "{}") as Record<string, unknown>;
    expect(event.system).toEqual({
      provider: {
        baseUrl: "https://api.example.com",
      },
    });
    expect(event.model).toEqual({
      id: "test-model",
      tokenCount: 8192,
    });
    expect(event.options).toEqual({
      nested: {
        safe: "keep-me",
        tokenCount: 42,
      },
      images: [
        {
          type: "image",
          mimeType: "image/png",
          data: "<redacted>",
          bytes: 4,
          sha256: crypto.createHash("sha256").update("QUJDRA==").digest("hex"),
        },
      ],
    });

    const optionsImages = (
      ((event.options as { images?: unknown[] } | undefined)?.images ?? []) as Array<
        Record<string, unknown>
      >
    )[0];
    expect(optionsImages?.data).toBe("<redacted>");
    expect(optionsImages?.bytes).toBe(4);
    expect(optionsImages?.sha256).toBe(
      crypto.createHash("sha256").update("QUJDRA==").digest("hex"),
    );

    const firstMessage = ((event.messages as Array<Record<string, unknown>> | undefined) ?? [])[0];
    expect(firstMessage).not.toHaveProperty("token");
    expect(firstMessage).not.toHaveProperty("metadata.secretKey");
    expect(firstMessage).toMatchObject({
      role: "user",
      metadata: {
        label: "preserve-me",
      },
    });
    const source = (((firstMessage?.content as Array<Record<string, unknown>> | undefined) ?? [])[0]
      ?.source ?? {}) as Record<string, unknown>;
    expect(source.data).toBe("<redacted>");
    expect(source.bytes).toBe(6);
    expect(source.sha256).toBe(crypto.createHash("sha256").update("U0VDUkVU").digest("hex"));
  });

  it("handles circular references in messages without stack overflow", () => {
    const lines: string[] = [];
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
          },
        },
      },
      env: {},
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    const parent: Record<string, unknown> = { role: "user", content: "hello" };
    const child: Record<string, unknown> = { ref: parent };
    parent.child = child; // circular reference

    trace?.recordStage("prompt:images", {
      messages: [parent] as unknown as [],
    });

    expect(lines.length).toBe(1);
    const event = JSON.parse(lines[0]?.trim() ?? "{}") as Record<string, unknown>;
    expect(event.messageCount).toBe(1);
    expect(event.messageFingerprints).toHaveLength(1);
  });

  it("records per-call cache metrics, prompt digests, TTFT, and history-change flags", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    const lines: string[] = [];
    const upstream = createAssistantMessageEventStream();
    const baseStreamFn: StreamFn = () => upstream;
    const trace = createCacheTrace({
      cfg: {
        diagnostics: {
          cacheTrace: {
            enabled: true,
            includeMessages: false,
            includePrompt: false,
            includeSystem: false,
          },
        },
      } as OpenClawConfig,
      env: {},
      provider: "openai",
      modelId: "gpt-test",
      writer: {
        filePath: "memory",
        write: (line) => lines.push(line),
      },
    });

    trace?.recordStage("session:loaded", {
      messages: [
        {
          role: "user",
          content: "mode changed",
          openclawSystem: {
            type: "mode-change",
            data: { source: "conversation-mode", mode: "research" },
          },
        },
        { role: "user", content: "Continue after changing mode" },
      ] as unknown as [],
    });

    const wrapped = trace?.wrapStreamFn(baseStreamFn) ?? baseStreamFn;
    const stream = await wrapped(
      {
        id: "gpt-test",
        provider: "openai",
        api: "openai-responses",
      } as Parameters<StreamFn>[0],
      {
        systemPrompt: "stable system",
        tools: [{ name: "read", description: "Read a file" }],
        messages: [{ role: "compactionSummary", content: "Earlier context" }],
      } as unknown as Parameters<StreamFn>[1],
      { sessionId: "session-1" },
    );

    const collected = (async () => {
      for await (const _event of stream) {
        // Consume the wrapped stream so its diagnostic iterator sees each event.
      }
    })();
    upstream.push({ type: "start", partial: {} } as never);
    vi.setSystemTime(new Date("2026-07-15T12:00:00.042Z"));
    upstream.push({ type: "text_start", contentIndex: 0, partial: {} } as never);
    const message = {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-test",
      usage: {
        input: 100,
        output: 10,
        cacheRead: 900,
        cacheWrite: 50,
        totalTokens: 1_060,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    upstream.push({ type: "done", reason: "stop", message } as never);
    upstream.end(message as never);
    await collected;
    trace?.recordStage("session:after", {
      messages: [{ role: "compactionSummary", content: "Earlier context" }] as unknown as [],
      compactionCount: 1,
    });

    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const context = events.find((event) => event.stage === "stream:context");
    const result = events.find((event) => event.stage === "stream:result");
    const after = events.find((event) => event.stage === "session:after");

    expect(context).toMatchObject({
      call: 1,
      modeTransition: true,
      compactionBoundary: true,
    });
    expect(context?.systemDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(context?.toolsDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(result).toMatchObject({
      call: 1,
      model: {
        id: "gpt-test",
        provider: "openai",
        api: "openai-responses",
      },
      inputTokens: 100,
      promptTokens: 1_050,
      cacheReadTokens: 900,
      cacheWriteTokens: 50,
      cacheHitRatio: 900 / 1_050,
      ttftMs: 42,
      modeTransition: true,
      compactionBoundary: true,
    });
    expect(after).toMatchObject({
      compactionBoundary: true,
      compactionCount: 1,
    });
  });
});
