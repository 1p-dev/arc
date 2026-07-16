import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createAnthropicToolsCacheWrapper,
  createOpenRouterSystemCacheWrapper,
  createOpenRouterWrapper,
} from "./proxy-stream-wrappers.js";
import { withFinalSystemContextForCache } from "./system-prompt-cache-context.js";

describe("proxy stream wrappers", () => {
  it("adds OpenRouter attribution headers to stream options", () => {
    const calls: Array<{ headers?: Record<string, string> }> = [];
    const baseStreamFn: StreamFn = (_model, _context, options) => {
      calls.push({
        headers: options?.headers,
      });
      return createAssistantMessageEventStream();
    };

    const wrapped = createOpenRouterWrapper(baseStreamFn);
    const model = {
      api: "openai-completions",
      provider: "openrouter",
      id: "openrouter/auto",
    } as Model<"openai-completions">;
    const context: Context = { messages: [] };

    void wrapped(model, context, { headers: { "X-Custom": "1" } });

    expect(calls).toEqual([
      {
        headers: {
          "HTTP-Referer": "https://openclaw.ai",
          "X-OpenRouter-Title": "OpenClaw",
          "X-OpenRouter-Categories": "cli-agent",
          "X-Custom": "1",
        },
      },
    ]);
  });

  it("adds the stream session ID to OpenRouter payloads", () => {
    let observed: unknown;
    const baseStreamFn: StreamFn = (_model, _context, options) => {
      options?.onPayload?.({ messages: [] }, {} as Model<"openai-completions">);
      return createAssistantMessageEventStream();
    };

    const wrapped = createOpenRouterWrapper(baseStreamFn);
    const model = {
      api: "openai-completions",
      provider: "openrouter",
      id: "openrouter/auto",
    } as Model<"openai-completions">;

    void wrapped(
      model,
      { messages: [] },
      {
        sessionId: " session-123 ",
        onPayload: (payload) => {
          observed = payload;
        },
      },
    );

    expect(observed).toEqual({ messages: [], session_id: "session-123" });
  });

  it("does not invent an OpenRouter session ID when stream options omit it", () => {
    let observed: unknown;
    const baseStreamFn: StreamFn = (_model, _context, options) => {
      options?.onPayload?.({ messages: [] }, {} as Model<"openai-completions">);
      return createAssistantMessageEventStream();
    };

    const wrapped = createOpenRouterWrapper(baseStreamFn);
    const model = {
      api: "openai-completions",
      provider: "openrouter",
      id: "openrouter/auto",
    } as Model<"openai-completions">;

    void wrapped(model, { messages: [] }, { onPayload: (payload) => (observed = payload) });

    expect(observed).toEqual({ messages: [] });
  });

  describe("cache_control on tool definitions", () => {
    it("gives direct Anthropic a stable system breakpoint before final agent context", () => {
      const finalContext = "# Agent Core\n\n## Primary memory READ.md\n\nRead memory.";
      let observed: unknown;
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              {
                type: "text",
                text: `# Shared Worker Loop\n\n${finalContext}`,
                cache_control: { type: "ephemeral" },
              },
            ],
            tools: [{ name: "tool_a" }],
          },
          {} as Model<"anthropic">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
      } as Model<"anthropic">;
      const context = {
        ...withFinalSystemContextForCache({ messages: [] }, finalContext),
      } as Context;
      void wrapped(model, context, { onPayload: (payload) => (observed = payload) });

      expect((observed as { system: unknown[] }).system).toEqual([
        {
          type: "text",
          text: "# Shared Worker Loop",
          cache_control: { type: "ephemeral" },
        },
        {
          type: "text",
          text: finalContext,
          cache_control: { type: "ephemeral" },
        },
      ]);
    });

    it("gives OpenRouter Anthropic the same stable system breakpoint", () => {
      const finalContext = "# Agent Core\n\n## Primary memory READ.md\n\nRead memory.";
      let observed: unknown;
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            messages: [
              {
                role: "system",
                content: `# Shared Worker Loop\n\n${finalContext}`,
              },
            ],
          },
          {} as Model<"openai-completions">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createOpenRouterSystemCacheWrapper(baseStreamFn);
      const model = {
        api: "openai-completions",
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4-5",
      } as Model<"openai-completions">;
      const context = withFinalSystemContextForCache({ messages: [] }, finalContext);
      void wrapped(model, context, { onPayload: (payload) => (observed = payload) });

      const [message] = (observed as { messages: Array<{ content: unknown[] }> }).messages;
      expect(message.content).toEqual([
        {
          type: "text",
          text: "# Shared Worker Loop",
          cache_control: { type: "ephemeral" },
        },
        {
          type: "text",
          text: finalContext,
          cache_control: { type: "ephemeral" },
        },
      ]);
    });

    it("marks last tool ephemeral for OpenRouter Anthropic models", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            messages: [{ role: "system", content: "you are helpful" }],
            tools: [
              { name: "tool_a", description: "a" },
              { name: "tool_b", description: "b" },
            ],
          },
          {} as Model<"openai-completions">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createOpenRouterSystemCacheWrapper(baseStreamFn);
      const model = {
        api: "openai-completions",
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4-5",
      } as Model<"openai-completions">;
      let observed: unknown;
      void wrapped(
        { ...model },
        { messages: [] },
        {
          onPayload: (p) => {
            observed = p;
          },
        },
      );

      const payload = observed as { tools?: Array<{ cache_control?: { type: string } }> };
      expect(payload.tools?.[0].cache_control).toBeUndefined();
      expect(payload.tools?.[1].cache_control).toEqual({ type: "ephemeral" });
    });

    it("marks last tool ephemeral for direct Anthropic models", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          { tools: [{ name: "tool_a" }, { name: "tool_b" }] },
          {} as Model<"openai-completions">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(
        model,
        { messages: [] },
        {
          onPayload: (p) => {
            observed = p;
          },
        },
      );

      const payload = observed as { tools?: Array<{ cache_control?: { type: string } }> };
      expect(payload.tools?.[0].cache_control).toBeUndefined();
      expect(payload.tools?.[1].cache_control).toEqual({ type: "ephemeral" });
    });

    it("appends a native cache point after Bedrock Claude tool definitions", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            toolConfig: {
              tools: [{ toolSpec: { name: "tool_a" } }, { toolSpec: { name: "tool_b" } }],
            },
          },
          {} as Model<"bedrock-converse-stream">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        id: "anthropic.claude-sonnet-4-5-v1:0",
      } as Model<"bedrock-converse-stream">;
      let observed: unknown;
      void wrapped(
        model,
        { messages: [] },
        {
          onPayload: (payload) => {
            observed = payload;
          },
        },
      );

      const payload = observed as {
        toolConfig?: { tools?: Array<Record<string, unknown>> };
      };
      expect(payload.toolConfig?.tools).toEqual([
        { toolSpec: { name: "tool_a" } },
        { toolSpec: { name: "tool_b" } },
        { cachePoint: { type: "default" } },
      ]);
    });

    it("uses the one-hour Bedrock tool cache point for long retention", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          { toolConfig: { tools: [{ toolSpec: { name: "tool_a" } }] } },
          {} as Model<"bedrock-converse-stream">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        id: "anthropic.claude-sonnet-4-5-v1:0",
      } as Model<"bedrock-converse-stream">;
      let observed: unknown;
      void wrapped(
        model,
        { messages: [] },
        {
          cacheRetention: "long",
          onPayload: (payload) => {
            observed = payload;
          },
        },
      );

      const payload = observed as {
        toolConfig?: { tools?: Array<Record<string, unknown>> };
      };
      expect(payload.toolConfig?.tools?.at(-1)).toEqual({
        cachePoint: { type: "default", ttl: "1h" },
      });
    });

    it("does not add a Bedrock tool cache point when caching is disabled", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          { toolConfig: { tools: [{ toolSpec: { name: "tool_a" } }] } },
          {} as Model<"bedrock-converse-stream">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        id: "anthropic.claude-sonnet-4-5-v1:0",
      } as Model<"bedrock-converse-stream">;
      let observed: unknown;
      void wrapped(
        model,
        { messages: [] },
        {
          cacheRetention: "none",
          onPayload: (payload) => {
            observed = payload;
          },
        },
      );

      const payload = observed as {
        toolConfig?: { tools?: Array<Record<string, unknown>> };
      };
      expect(payload.toolConfig?.tools).toEqual([{ toolSpec: { name: "tool_a" } }]);
    });

    it("is a no-op for non-Anthropic providers (e.g. OpenAI direct)", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.({ tools: [{ name: "tool_a" }] }, {} as Model<"openai-completions">);
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "openai-completions",
        provider: "openai",
        id: "gpt-5",
      } as Model<"openai-completions">;
      let observed: unknown;
      void wrapped(
        model,
        { messages: [] },
        {
          onPayload: (p) => {
            observed = p;
          },
        },
      );

      const payload = observed as { tools?: Array<{ cache_control?: unknown }> };
      expect(payload.tools?.[0].cache_control).toBeUndefined();
    });
  });
});
