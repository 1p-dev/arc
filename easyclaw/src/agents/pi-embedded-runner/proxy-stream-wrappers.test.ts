import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createAnthropicNativeCacheControlWrapper,
  createAnthropicToolsCacheWrapper,
  createOpenRouterSystemCacheWrapper,
  createOpenRouterWrapper,
} from "./proxy-stream-wrappers.js";
import { withFinalSystemContextForCache } from "./system-prompt-cache-context.js";

describe("proxy stream wrappers", () => {
  it("adds OpenRouter attribution headers to stream options", () => {
    const calls: Array<{ headers?: ProviderHeaders }> = [];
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

    it("copies the direct Anthropic payload cache control to the last tool", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              {
                type: "text",
                text: "you are helpful",
                cache_control: { type: "ephemeral" },
              },
            ],
            tools: [{ name: "tool_a" }, { name: "tool_b" }],
          },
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

    it("replaces pi's short-TTL tool marker with the payload control", () => {
      // pi 0.8x marks the last immediate tool with the default short TTL.
      // Keeping it while our system blocks carry ttl 1h violates Anthropic's
      // TTL ordering; adding a second marker on the deferred tail breaches
      // the four-breakpoint budget ("Found 5"). The wrapper must therefore
      // strip and re-place exactly one marker on the last immediate tool.
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              {
                type: "text",
                text: "you are helpful",
                cache_control: { type: "ephemeral", ttl: "1h" },
              },
            ],
            tools: [
              { name: "tool_a" },
              { name: "tool_b", cache_control: { type: "ephemeral" } },
              { name: "loaded_late", defer_loading: true },
            ],
          },
          {} as Model<"openai-completions">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-opus-4-8",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (p) => (observed = p) });

      const payload = observed as {
        tools?: Array<{ name: string; cache_control?: { type: string; ttl?: string } }>;
      };
      expect(payload.tools?.filter((tool) => tool.cache_control)).toHaveLength(1);
      expect(payload.tools?.[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(payload.tools?.[2].cache_control).toBeUndefined();
    });

    it("marks the last immediate tool, never a deferred one", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              { type: "text", text: "you are helpful", cache_control: { type: "ephemeral" } },
            ],
            tools: [
              { name: "tool_a" },
              { name: "tool_b" },
              { name: "loaded_late", defer_loading: true },
            ],
          },
          {} as Model<"openai-completions">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-opus-4-8",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (p) => (observed = p) });

      const payload = observed as {
        tools?: Array<{ name: string; cache_control?: { type: string } }>;
      };
      expect(payload.tools?.[1].cache_control).toEqual({ type: "ephemeral" });
      expect(payload.tools?.[2].cache_control).toBeUndefined();
    });

    it("copies a direct Anthropic one-hour payload control without reading stream options", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              {
                type: "text",
                text: "you are helpful",
                cache_control: { type: "ephemeral", ttl: "1h" },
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
        id: "claude-opus-4-8",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (payload) => (observed = payload) });

      const payload = observed as { tools: Array<{ cache_control?: Record<string, unknown> }> };
      expect(payload.tools[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("applies Anthropic's native one-hour control to every cache breakpoint", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [
              {
                type: "text",
                text: "you are helpful",
                cache_control: { type: "ephemeral" },
              },
            ],
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "hello",
                    cache_control: { type: "ephemeral" },
                  },
                ],
              },
            ],
            tools: [{ name: "tool_a" }],
          },
          {} as Model<"anthropic">,
        );
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicNativeCacheControlWrapper(baseStreamFn, {
        cache_control: { type: "ephemeral", ttl: "1h" },
      });
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-opus-4-8",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (payload) => (observed = payload) });

      const payload = observed as {
        system: Array<{ cache_control?: Record<string, unknown> }>;
        messages: Array<{ content: Array<{ cache_control?: Record<string, unknown> }> }>;
        tools: Array<{ cache_control?: Record<string, unknown> }>;
      };
      const expected = { type: "ephemeral", ttl: "1h" };
      expect(payload.system[0]?.cache_control).toEqual(expected);
      expect(payload.messages[0]?.content[0]?.cache_control).toEqual(expected);
      expect(payload.tools[0]?.cache_control).toEqual(expected);
    });

    it("does not invent a direct Anthropic tool marker when caching is disabled", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.({ tools: [{ name: "tool_a" }] }, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (payload) => (observed = payload) });

      expect(observed).toEqual({ tools: [{ name: "tool_a" }] });
    });

    it("lets an explicit generic Anthropic cache override suppress the catalogue value", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.({ tools: [{ name: "tool_a" }] }, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };

      const wrapped = createAnthropicNativeCacheControlWrapper(baseStreamFn, {
        cache_control: { type: "ephemeral", ttl: "1h" },
        cacheRetention: "none",
      });
      const model = {
        api: "anthropic",
        provider: "anthropic",
        id: "claude-opus-4-8",
      } as Model<"anthropic">;
      let observed: unknown;
      void wrapped(model, { messages: [] }, { onPayload: (payload) => (observed = payload) });

      expect(observed).toEqual({ tools: [{ name: "tool_a" }] });
    });

    it("appends a native cache point after Bedrock Claude tool definitions", () => {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(
          {
            system: [{ text: "you are helpful" }, { cachePoint: { type: "default" } }],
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
          {
            system: [{ text: "you are helpful" }, { cachePoint: { type: "default", ttl: "1h" } }],
            toolConfig: { tools: [{ toolSpec: { name: "tool_a" } }] },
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
