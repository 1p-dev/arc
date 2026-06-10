import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createAnthropicToolsCacheWrapper,
  createOpenRouterSystemCacheWrapper,
  createOpenRouterWrapper,
} from "./proxy-stream-wrappers.js";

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

  describe("cache_control on tool definitions", () => {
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
