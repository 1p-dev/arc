import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createOpenRouterSystemCacheWrapper,
  createOpenRouterWrapper,
} from "../../../extensions/openrouter/stream.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import {
  appliesAnthropicNativeCacheControl,
  createAnthropicNativeCacheControlWrapper,
  createAnthropicToolsCacheWrapper,
  createInterimAnthropicMessagesCacheControlWrapper,
} from "./proxy-stream-wrappers.js";
import { createRunToolPlan, INERT_RUN_TOOL_PLAN, withSessionLoads, type RunToolPlanDrift } from "./run-tool-plan.js";
import { withFinalSystemContextForCache } from "./system-prompt-cache-context.js";
import { withTrailingModelContext } from "./trailing-model-context.js";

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

  // #631. The message-array cache exists ONLY as the prefix ending at the last
  // cache breakpoint, and that marker goes on the last user-role message --
  // exactly where ephemeral per-turn content lands. Marking ephemeral text
  // caches something that is gone next turn: the next request cannot match the
  // entry and falls back to the system breakpoint, losing the whole message
  // cache. Moving volatile text out of the system prompt without moving the
  // marker changes nothing measurable, so this is the acceptance line.
  describe("final message cache breakpoint placement", () => {
    const anthropicModel = {
      api: "anthropic",
      provider: "anthropic",
      id: "claude-sonnet-4-5",
    } as Model<"anthropic">;

    const payloadWithTrailingEntry = (trailingText: string) => ({
      system: [{ type: "text", text: "base prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "stable question" }] },
        { role: "assistant", content: [{ type: "text", text: "stable answer" }] },
        {
          role: "user",
          content: [{ type: "text", text: trailingText, cache_control: { type: "ephemeral" } }],
        },
      ],
      tools: [{ name: "tool_a" }],
    });

    const runDirectAnthropic = (context: Context, payload: Record<string, unknown>) => {
      let observed: unknown;
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(payload, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };
      const wrapped = createAnthropicToolsCacheWrapper(baseStreamFn);
      void wrapped(anthropicModel, context, { onPayload: (p) => (observed = p) });
      return observed as { messages: Array<Record<string, any>> };
    };

    it("keeps the marker off an ephemeral trailing entry and puts it on the last stable message", () => {
      const context = withTrailingModelContext(
        { messages: [] },
        '[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]',
      );
      // The payload text, as `finalizeSystemMessagesForModel` re-labels it on
      // the way out -- NOT the `[system] ...` text the entry was built with.
      const trailingText = '[System message]\n\n[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]';
      const observed = runDirectAnthropic(context, payloadWithTrailingEntry(trailingText));

      // The volatile entry must carry no breakpoint at all...
      expect(observed.messages[2].content[0].cache_control).toBeUndefined();
      // ...and the newest stable user message must carry it instead.
      expect(observed.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    });

    it("hands the released TTL to the stable message rather than re-deriving a default", () => {
      const context = withTrailingModelContext({ messages: [] }, "counters");
      const payload = payloadWithTrailingEntry("[System message]\n\ncounters");
      (payload.messages[2] as any).content[0].cache_control = { type: "ephemeral", ttl: "1h" };
      const observed = runDirectAnthropic(context, payload);

      expect(observed.messages[2].content[0].cache_control).toBeUndefined();
      expect(observed.messages[0].content[0].cache_control).toEqual({
        type: "ephemeral",
        ttl: "1h",
      });
    });

    it("leaves an ordinary turn's placement untouched when nothing ephemeral was registered", () => {
      const payload = payloadWithTrailingEntry("an ordinary last user message");
      const observed = runDirectAnthropic({ messages: [] }, payload);

      // No ephemeral content this turn: the last user message keeps its marker
      // and the first is not promoted.
      expect(observed.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
      expect(observed.messages[0].content[0].cache_control).toBeUndefined();
    });

    it("marks nothing when every user message this turn is ephemeral", () => {
      const context = withTrailingModelContext({ messages: [] }, "counters");
      const observed = runDirectAnthropic(context, {
        system: [{ type: "text", text: "base prompt", cache_control: { type: "ephemeral" } }],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "[System message]\n\ncounters", cache_control: { type: "ephemeral" } }],
          },
        ],
        tools: [{ name: "tool_a" }],
      });

      expect(observed.messages[0].content[0].cache_control).toBeUndefined();
    });

    it("applies the same rule on the OpenRouter Anthropic path", () => {
      const context = withTrailingModelContext({ messages: [] }, "counters");
      const payload = payloadWithTrailingEntry("[System message]\n\ncounters");
      let observed: unknown;
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(payload, {} as Model<"openai-completions">);
        return createAssistantMessageEventStream();
      };
      const wrapped = createOpenRouterSystemCacheWrapper(baseStreamFn);
      void wrapped(
        {
          api: "openai-completions",
          provider: "openrouter",
          id: "anthropic/claude-sonnet-4.5",
        } as Model<"openai-completions">,
        context,
        { onPayload: (p) => (observed = p) },
      );

      const messages = (observed as { messages: Array<Record<string, any>> }).messages;
      expect(messages[2].content[0].cache_control).toBeUndefined();
      expect(messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    });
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
            system: [{ type: "text", text: "you are helpful", cache_control: { type: "ephemeral" } }],
            tools: [{ name: "tool_a" }, { name: "tool_b" }, { name: "loaded_late", defer_loading: true }],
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

  describe("declared deferred tool universe", () => {
    type ToolEntry = { name: string; defer_loading?: boolean; cache_control?: { type: string; ttl?: string } };

    const anthropicModel = {
      api: "anthropic",
      provider: "anthropic",
      id: "claude-opus-5",
    } as Model<"anthropic">;

    /**
     * Stand in for pi 0.82's own serialisation: immediate tools first with the
     * breakpoint on the last of them, then whatever the transcript has taught
     * it to defer, appended after. `loaded` names the tools a `tools_load` has
     * already put in a tool result's `addedToolNames`.
     */
    function piPayload(params: { kernel: string[]; universe: string[]; loaded: string[] }): { tools: ToolEntry[] } {
      const deferred = params.universe.filter((name) => params.loaded.includes(name));
      const immediate = [...params.kernel, ...params.universe.filter((name) => !params.loaded.includes(name))];
      const tools: ToolEntry[] = immediate.map((name) => ({ name }));
      if (tools.length > 0) {
        tools[tools.length - 1].cache_control = { type: "ephemeral" };
      }
      for (const name of deferred) {
        tools.push({ name, defer_loading: true });
      }
      return { tools };
    }

    function run(
      payload: { tools: ToolEntry[] },
      plan: Parameters<typeof createAnthropicNativeCacheControlWrapper>[2],
    ) {
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(payload, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };
      const wrapped = createAnthropicNativeCacheControlWrapper(
        baseStreamFn,
        { cache_control: { type: "ephemeral", ttl: "1h" } },
        plan,
      );
      let observed: unknown;
      void wrapped(anthropicModel, { messages: [] } as Context, { onPayload: (p) => (observed = p) });
      return observed as { tools: ToolEntry[] };
    }

    const kernel = ["tools_search", "tools_load"];
    const universe = ["oc_resource_status", "audio_say", "web_search"];
    const plan = createRunToolPlan({ kernel, deferred: universe, enabled: true, fingerprint: "fp-1" });

    it("declares the universe deferred and keeps the breakpoint on the last kernel tool", () => {
      const out = run(piPayload({ kernel, universe, loaded: [] }), plan);

      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "audio_say",
        "oc_resource_status",
        "web_search",
      ]);
      expect(out.tools.slice(0, 2).every((tool) => tool.defer_loading === undefined)).toBe(true);
      expect(out.tools.slice(2).every((tool) => tool.defer_loading === true)).toBe(true);
      // The breakpoint rides the last KERNEL tool, never a deferred entry.
      expect(out.tools[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(out.tools.slice(2).every((tool) => tool.cache_control === undefined)).toBe(true);
    });

    // pi defers a name only when its load result precedes every call of it in
    // the context, and emits a `tool_reference` only for names it deferred. A
    // compaction that summarises the load result away while keeping a later
    // call of the tool leaves exactly that shape, and forcing the entry back to
    // `defer_loading` would hand the model a transcript that calls a tool whose
    // schema it cannot see -- for the rest of the session.
    function messagesCalling(name: string, options?: { reference?: string }) {
      return [
        { role: "assistant", content: [{ type: "tool_use", id: "call-1", name, input: {} }] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call-1",
              content: options?.reference
                ? [{ type: "tool_reference", tool_name: options.reference }]
                : [{ type: "text", text: "ok" }],
            },
          ],
        },
      ];
    }

    it("leaves a plan-deferred tool immediate when the transcript calls it and nothing reveals it", () => {
      const payload = {
        ...piPayload({ kernel, universe, loaded: [] }),
        messages: messagesCalling("oc_resource_status"),
      };

      const out = run(payload as unknown as { tools: ToolEntry[] }, plan);

      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "oc_resource_status",
        "audio_say",
        "web_search",
      ]);
      // The used-but-unreferenced tool keeps its full schema...
      expect(out.tools[2].defer_loading).toBeUndefined();
      // ...and the rest of the universe is declared deferred as always.
      expect(out.tools.slice(3).every((tool) => tool.defer_loading === true)).toBe(true);
      // One breakpoint still, on the last immediate entry.
      expect(out.tools.filter((tool) => tool.cache_control)).toHaveLength(1);
      expect(out.tools[2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("defers it as usual once a tool_reference in the transcript reveals it", () => {
      const payload = {
        ...piPayload({ kernel, universe, loaded: ["oc_resource_status"] }),
        messages: messagesCalling("oc_resource_status", { reference: "oc_resource_status" }),
      };

      const out = run(payload as unknown as { tools: ToolEntry[] }, plan);

      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "audio_say",
        "oc_resource_status",
        "web_search",
      ]);
      expect(out.tools.slice(2).every((tool) => tool.defer_loading === true)).toBe(true);
      expect(out.tools[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    // A tool written straight to the row (the reply tool a delivery gives a
    // session before its run) has no `tools_load` result in the transcript, so
    // pi leaves it immediate and nothing would ever reveal it. Declaring it
    // deferred anyway hid it from the model while the run counted it loaded
    // (roll 14: a placed manager on Claude loaded `teammate_send` instead of
    // the `teammate` its row held).
    it("keeps a tool the session already holds in full when nothing in the transcript reveals it", () => {
      const held = withSessionLoads(plan, ["oc_resource_status"]);

      const out = run(piPayload({ kernel, universe, loaded: [] }), held);

      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "oc_resource_status",
        "audio_say",
        "web_search",
      ]);
      expect(out.tools[2].defer_loading).toBeUndefined();
      expect(out.tools.slice(3).every((tool) => tool.defer_loading === true)).toBe(true);
      expect(out.tools.filter((tool) => tool.cache_control)).toHaveLength(1);
      expect(out.tools[2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("still defers a held tool the transcript reveals, byte for byte as if it were not held", () => {
      const revealed = run(
        {
          ...piPayload({ kernel, universe, loaded: ["oc_resource_status"] }),
          messages: messagesCalling("oc_resource_status", { reference: "oc_resource_status" }),
        } as unknown as { tools: ToolEntry[] },
        withSessionLoads(plan, ["oc_resource_status"]),
      );

      expect(JSON.stringify(revealed.tools)).toEqual(
        JSON.stringify(run(piPayload({ kernel, universe, loaded: [] }), plan).tools),
      );
    });

    it("sends a byte-identical tools array when the model loads another tool while one is held", () => {
      // The held tool is full and fixed; a mid-session load of another tool
      // moves nothing, because pi puts that one in the deferred tail it was in.
      const held = withSessionLoads(plan, ["oc_resource_status"]);

      const before = run(piPayload({ kernel, universe, loaded: [] }), held);
      const after = run(piPayload({ kernel, universe, loaded: ["web_search"] }), held);

      expect(JSON.stringify(after.tools)).toEqual(JSON.stringify(before.tools));
    });

    // The sign-in route renames `read` to `Read`, and the plan reads that back.
    // Every other route renames nothing, so a client tool whose name differs
    // from a plan name only by case is its own tool and the plan has no say over it.
    it("does not take a client tool that differs from a plan name only by case for the plan's tool", () => {
      const payload = piPayload({ kernel, universe, loaded: [] });
      payload.tools.push({ name: "Audio_say" });

      const out = run(payload, plan);

      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "Audio_say",
        "audio_say",
        "oc_resource_status",
        "web_search",
      ]);
      expect(out.tools[2].defer_loading).toBeUndefined();
      expect(out.tools.slice(3).every((tool) => tool.defer_loading === true)).toBe(true);
    });

    // The tripwire. A request that names plan tools nobody answers to, beside
    // tools the plan does not name, is the shape of the 2026-11-12 defect (a
    // `Read` the plan did not know as `read`) whatever the next rename is.
    describe("the tripwire for a name the plan does not read", () => {
      /** Every request goes through one wrapper, as a run's requests do. */
      function driftOver(
        payloads: Array<{ tools: ToolEntry[] }>,
        extraParams: Record<string, unknown> = { cache_control: { type: "ephemeral", ttl: "1h" } },
      ): RunToolPlanDrift[] {
        const drifts: RunToolPlanDrift[] = [];
        let current: { tools: ToolEntry[] } | undefined;
        const baseStreamFn: StreamFn = (_model, _context, options) => {
          options?.onPayload?.(current, {} as Model<"anthropic">);
          return createAssistantMessageEventStream();
        };
        const wrapped = createAnthropicNativeCacheControlWrapper(baseStreamFn, extraParams, plan, (drift) =>
          drifts.push(drift),
        );
        for (const payload of payloads) {
          current = payload;
          void wrapped(anthropicModel, { messages: [] } as Context, { onPayload: () => undefined });
        }
        return drifts;
      }

      /** The payload as pi builds it, with one plan tool going out under another spelling. */
      function withWireName(from: string, to: string) {
        const payload = piPayload({ kernel, universe, loaded: [] });
        for (const tool of payload.tools) {
          if (tool.name === from) {
            tool.name = to;
          }
        }
        return payload;
      }

      // Both wrapper paths: the explicit generic setting is mai's.
      const paths: Array<[string, Record<string, unknown>]> = [
        ["a native cache_control", { cache_control: { type: "ephemeral", ttl: "1h" } }],
        ["a generic cache retention", { cacheRetention: "short" }],
      ];

      it.each(paths)("fires once an attempt on a name that is not a change of case, with %s", (_label, extraParams) => {
        // `audio_say` goes out as `Audio-Say`: not a rename the plan reads.
        const drifts = driftOver(
          [withWireName("audio_say", "Audio-Say"), withWireName("audio_say", "Audio-Say")],
          extraParams,
        );

        expect(drifts).toEqual([{ unmatchedDeferred: ["audio_say"], unplanned: ["Audio-Say"] }]);
      });

      it.each(paths)("is silent on a change of case the plan reads, with %s", (_label, extraParams) => {
        // The sign-in route's `Audio_say`: the plan reads it back, so nothing is unmatched.
        expect(driftOver([withWireName("audio_say", "Audio_say")], extraParams)).toEqual([]);
      });

      it("is silent on a client tool beside a plan every name of which is answered", () => {
        const payload = piPayload({ kernel, universe, loaded: [] });
        payload.tools.push({ name: "client_tool" });

        expect(driftOver([payload])).toEqual([]);
      });

      it("is silent when the plan names a tool the request has no definition for and nothing else is unplanned", () => {
        const payload = piPayload({ kernel, universe: ["oc_resource_status", "audio_say"], loaded: [] });

        expect(driftOver([payload])).toEqual([]);
      });

      // The limit: a plan name the run has no definition for (attempt.ts warns
      // about that on its own) reads the same as a rename once a client tool is
      // also on the request.
      it("also fires for a plan name with no definition when a client tool is on the request", () => {
        const payload = piPayload({ kernel, universe: ["oc_resource_status", "audio_say"], loaded: [] });
        payload.tools.push({ name: "client_tool" });

        expect(driftOver([payload])).toEqual([{ unmatchedDeferred: ["web_search"], unplanned: ["client_tool"] }]);
      });

      it("never fails the request when the report throws, and leaves the array as it was", () => {
        const throwing = withWireName("audio_say", "Audio-Say");
        const baseStreamFn: StreamFn = (_model, _context, options) => {
          options?.onPayload?.(throwing, {} as Model<"anthropic">);
          return createAssistantMessageEventStream();
        };
        const wrapped = createAnthropicNativeCacheControlWrapper(
          baseStreamFn,
          { cache_control: { type: "ephemeral", ttl: "1h" } },
          plan,
          () => {
            throw new Error("the sink is down");
          },
        );

        expect(() =>
          wrapped(anthropicModel, { messages: [] } as Context, { onPayload: () => undefined }),
        ).not.toThrow();
        expect(JSON.stringify(throwing.tools)).toEqual(
          JSON.stringify(run(withWireName("audio_say", "Audio-Say"), plan).tools),
        );
      });

      it("is silent on a request that carries none of the plan's deferred tools", () => {
        // Another call through the agent's stream function, with its own tools.
        expect(driftOver([{ tools: [{ name: "tools_search" }, { name: "client_tool" }] }])).toEqual([]);
      });

      it("changes nothing about the array it leaves on the wire", () => {
        const reported = withWireName("audio_say", "Audio-Say");
        driftOver([reported]);

        expect(JSON.stringify(reported.tools)).toEqual(
          JSON.stringify(run(withWireName("audio_say", "Audio-Say"), plan).tools),
        );
      });
    });

    it("orders two held tools by the plan, whichever order the row holds them in", () => {
      const forward = run(
        piPayload({ kernel, universe, loaded: [] }),
        withSessionLoads(plan, ["audio_say", "web_search"]),
      );
      const reversed = run(
        piPayload({ kernel, universe, loaded: [] }),
        withSessionLoads(plan, ["web_search", "audio_say"]),
      );

      expect(forward.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "audio_say",
        "web_search",
        "oc_resource_status",
      ]);
      expect(JSON.stringify(reversed.tools)).toEqual(JSON.stringify(forward.tools));
      expect(forward.tools[3].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("moves nothing for a held name that is a kernel tool", () => {
      const untouched = run(piPayload({ kernel, universe, loaded: [] }), plan);
      const out = run(piPayload({ kernel, universe, loaded: [] }), withSessionLoads(plan, ["tools_load"]));

      expect(JSON.stringify(out.tools)).toEqual(JSON.stringify(untouched.tools));
    });

    it("keeps a held tool in full on the path with no explicit cache control too", () => {
      // The generic-cache-setting path shapes the tools array the same way; only
      // the marker placement differs, and it leaves pi's markers alone.
      const payload = piPayload({ kernel, universe, loaded: [] });
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(payload, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };
      const wrapped = createAnthropicNativeCacheControlWrapper(
        baseStreamFn,
        { cacheRetention: "long" },
        withSessionLoads(plan, ["oc_resource_status"]),
      );
      void wrapped(anthropicModel, { messages: [] } as Context, { onPayload: () => undefined });

      expect(payload.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "oc_resource_status",
        "audio_say",
        "web_search",
      ]);
      expect(payload.tools[2].defer_loading).toBeUndefined();
      expect(payload.tools.slice(3).every((tool) => tool.defer_loading === true)).toBe(true);
    });

    it("sends a byte-identical tools array before and after a mid-session load", () => {
      // This is the whole point: pi moves a loaded tool into its deferred tail,
      // which is the `tools_changed` divergence. After our marking the two
      // requests must serialise identically.
      const before = run(piPayload({ kernel, universe, loaded: [] }), plan);
      const afterOne = run(piPayload({ kernel, universe, loaded: ["oc_resource_status"] }), plan);
      const afterTwo = run(piPayload({ kernel, universe, loaded: ["oc_resource_status", "web_search"] }), plan);

      expect(JSON.stringify(afterOne.tools)).toEqual(JSON.stringify(before.tools));
      expect(JSON.stringify(afterTwo.tools)).toEqual(JSON.stringify(before.tools));
    });

    it("keeps one cache_control on the tools array, inside the four-breakpoint budget", () => {
      const out = run(piPayload({ kernel, universe, loaded: ["web_search"] }), plan);
      expect(out.tools.filter((tool) => tool.cache_control)).toHaveLength(1);
    });

    it("carries our 1h TTL, never pi's default short marker, so TTL ordering holds", () => {
      // tools precede system in the prefix, and a 1h block must not follow a 5m
      // one, so pi's bare ephemeral marker must be replaced rather than kept.
      const out = run(piPayload({ kernel, universe, loaded: [] }), plan);
      const marked = out.tools.filter((tool) => tool.cache_control);
      expect(marked).toHaveLength(1);
      expect(marked[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("leaves a payload untouched when the plan is inert, matching today byte for byte", () => {
      const source = piPayload({ kernel, universe, loaded: ["oc_resource_status"] });
      const withPlan = run(structuredClone(source), INERT_RUN_TOOL_PLAN);
      const withoutPlan = run(structuredClone(source), undefined);

      expect(JSON.stringify(withPlan.tools)).toEqual(JSON.stringify(withoutPlan.tools));
      // pi's own order survives: the loaded tool stays in its deferred tail.
      expect(withPlan.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "audio_say",
        "web_search",
        "oc_resource_status",
      ]);
    });

    it("never promotes a tool pi deferred that the plan does not name", () => {
      // Promoting it would move it INTO the cached tools prefix mid-session and
      // cost the whole cache, which is worse than the miss it already costs.
      const payload = piPayload({ kernel, universe, loaded: [] });
      payload.tools.push({ name: "client_side_thing", defer_loading: true });
      const out = run(payload, plan);

      const stranger = out.tools.find((tool) => tool.name === "client_side_thing");
      expect(stranger?.defer_loading).toBe(true);
      expect(out.tools[out.tools.length - 1].name).toBe("client_side_thing");
    });

    it("un-defers a kernel tool that the transcript talked pi into deferring", () => {
      const payload = piPayload({ kernel, universe, loaded: [] });
      const kernelEntry = payload.tools.find((tool) => tool.name === "tools_load");
      expect(kernelEntry).toBeDefined();
      (kernelEntry as ToolEntry).defer_loading = true;
      const out = run(payload, plan);

      expect(out.tools.find((tool) => tool.name === "tools_load")?.defer_loading).toBeUndefined();
      expect(out.tools.map((tool) => tool.name).slice(0, 2)).toEqual(["tools_search", "tools_load"]);
    });

    it("leaves the array alone when none of the plan's deferred tools are present", () => {
      const payload = { tools: [{ name: "tools_search" }, { name: "tools_load" }] as ToolEntry[] };
      const out = run(payload, plan);
      expect(out.tools.map((tool) => tool.name)).toEqual(["tools_search", "tools_load"]);
    });

    it("does not touch a non-Anthropic provider", () => {
      const payload = piPayload({ kernel, universe, loaded: ["web_search"] });
      const baseStreamFn: StreamFn = (_model, _context, options) => {
        options?.onPayload?.(payload, {} as Model<"anthropic">);
        return createAssistantMessageEventStream();
      };
      const wrapped = createAnthropicNativeCacheControlWrapper(
        baseStreamFn,
        { cache_control: { type: "ephemeral", ttl: "1h" } },
        plan,
      );
      let observed: unknown;
      void wrapped(
        { api: "openai-completions", provider: "openai", id: "gpt-5" } as unknown as Model<"anthropic">,
        { messages: [] } as Context,
        { onPayload: (p) => (observed = p) },
      );

      const out = observed as { tools: ToolEntry[] };
      expect(out.tools.map((tool) => tool.name)).toEqual([
        "tools_search",
        "tools_load",
        "oc_resource_status",
        "audio_say",
        "web_search",
      ]);
    });
  });

  describe("interim anthropic-messages cache control for custom providers serving curated Claude ids", () => {
    it("applies 1h cache_control, system-block split, and tool-schema mark via applyExtraParamsToAgent without applying RunToolPlan", () => {
      const payload = {
        system: [
          {
            type: "text",
            text: "Shared system prefix.\n\nAgent-only tail.",
            cache_control: { type: "ephemeral" },
          },
        ],
        tools: [{ name: "read" }, { name: "web_search" }, { name: "tools_search" }] as Array<Record<string, unknown>>,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }],
          },
        ],
      };
      let observed: unknown;
      const baseStreamFn: StreamFn = (model, _context, options) => {
        options?.onPayload?.(payload, model);
        return createAssistantMessageEventStream();
      };
      const agent = { streamFn: baseStreamFn };
      const plan = createRunToolPlan({
        kernel: ["tools_search"],
        deferred: ["read", "web_search"],
        enabled: true,
        fingerprint: "interim-custom-cache-test",
      });

      applyExtraParamsToAgent(
        agent,
        undefined,
        "1p-provider",
        "claude-sonnet-5-5",
        undefined,
        undefined,
        undefined,
        undefined,
        plan,
      );

      const context = withFinalSystemContextForCache({ messages: [] } as Context, "Agent-only tail.");
      void agent.streamFn(
        {
          api: "anthropic-messages",
          provider: "1p-provider",
          id: "claude-sonnet-5-5",
        } as unknown as Model<"anthropic">,
        context,
        { onPayload: (p) => (observed = p) },
      );

      const out = observed as typeof payload;
      expect(out.system).toEqual([
        {
          type: "text",
          text: "Shared system prefix.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
        {
          type: "text",
          text: "Agent-only tail.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ]);
      // Tool-schema cache breakpoint carries 1h TTL; RunToolPlan defer_loading stays off.
      expect(out.tools.map((t) => t.name)).toEqual(["read", "web_search", "tools_search"]);
      expect(out.tools.every((t) => t.defer_loading === undefined)).toBe(true);
      expect(out.tools[2]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(out.messages[0]?.content).toEqual([
        { type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } },
      ]);
      expect(appliesAnthropicNativeCacheControl("1p-provider", "claude-sonnet-5-5", "anthropic-messages")).toBe(true);
    });

    it("is a no-op on curated non-Anthropic providers (such as opencode), non-anthropic-messages transports, or non-Anthropic model ids", () => {
      const makePayload = () => ({
        system: [
          {
            type: "text",
            text: "Shared system prefix.\n\nAgent-only tail.",
            cache_control: { type: "ephemeral" },
          },
        ],
        tools: [{ name: "read" }] as Array<Record<string, unknown>>,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }],
          },
        ],
      });

      const runWrapper = (model: { api: string; provider: string; id: string }) => {
        const payload = makePayload();
        let observed: unknown;
        const baseStreamFn: StreamFn = (m, _context, options) => {
          options?.onPayload?.(payload, m);
          return createAssistantMessageEventStream();
        };
        const wrapped = createInterimAnthropicMessagesCacheControlWrapper(baseStreamFn, undefined);
        const context = withFinalSystemContextForCache({ messages: [] } as Context, "Agent-only tail.");
        void wrapped(model as unknown as Model<"anthropic">, context, {
          onPayload: (p) => (observed = p),
        });
        return observed as ReturnType<typeof makePayload>;
      };

      // Curated non-Anthropic provider sharing anthropic-messages + curated Anthropic id:
      // must stay untouched both through applyExtraParamsToAgent and direct wrapper calls.
      expect(appliesAnthropicNativeCacheControl("opencode", "claude-opus-5-5", "anthropic-messages")).toBe(false);
      const opencodeDirect = runWrapper({
        api: "anthropic-messages",
        provider: "opencode",
        id: "claude-opus-5-5",
      });
      expect(opencodeDirect.system).toHaveLength(1);
      expect(opencodeDirect.system[0]?.cache_control).toEqual({ type: "ephemeral" });
      expect(opencodeDirect.tools[0]?.cache_control).toBeUndefined();

      const opencodePayload = makePayload();
      let opencodeObserved: unknown;
      const opencodeAgent = {
        streamFn: ((m, _context, options) => {
          options?.onPayload?.(opencodePayload, m);
          return createAssistantMessageEventStream();
        }) as StreamFn,
      };
      applyExtraParamsToAgent(opencodeAgent, undefined, "opencode", "claude-opus-5-5");
      void opencodeAgent.streamFn(
        { api: "anthropic-messages", provider: "opencode", id: "claude-opus-5-5" } as unknown as Model<"anthropic">,
        withFinalSystemContextForCache({ messages: [] } as Context, "Agent-only tail."),
        { onPayload: (p) => (opencodeObserved = p) },
      );
      const opencodeViaApply = opencodeObserved as ReturnType<typeof makePayload>;
      expect(opencodeViaApply.system).toHaveLength(1);
      expect(opencodeViaApply.system[0]?.cache_control).toEqual({ type: "ephemeral" });
      expect(opencodeViaApply.tools[0]?.cache_control).toBeUndefined();

      const wrongWire = runWrapper({ api: "openai-completions", provider: "1p-provider", id: "claude-sonnet-5-5" });
      expect(wrongWire.system[0]?.cache_control).toEqual({ type: "ephemeral" });
      expect(wrongWire.tools[0]?.cache_control).toBeUndefined();

      const wrongModel = runWrapper({ api: "anthropic-messages", provider: "kimi", id: "k3" });
      expect(wrongModel.system[0]?.cache_control).toEqual({ type: "ephemeral" });
      expect(wrongModel.tools[0]?.cache_control).toBeUndefined();
    });

    it("honors explicit cacheRetention / cacheControlTtl overrides (none, short/5m, long/1h)", () => {
      const runWith = (extraParams: Record<string, unknown>) => {
        const payload = {
          system: [
            {
              type: "text",
              text: "Shared system prefix.\n\nAgent-only tail.",
              cache_control: { type: "ephemeral" },
            },
          ] as Array<Record<string, unknown>>,
          tools: [{ name: "read", cache_control: { type: "ephemeral" } }] as Array<Record<string, unknown>>,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }] as Array<
                Record<string, unknown>
              >,
            },
          ],
        };
        let observed: unknown;
        let seenCacheRetention: unknown;
        const baseStreamFn: StreamFn = (model, _context, options) => {
          seenCacheRetention = (options as Record<string, unknown> | undefined)?.cacheRetention;
          options?.onPayload?.(payload, model);
          return createAssistantMessageEventStream();
        };
        const wrapped = createInterimAnthropicMessagesCacheControlWrapper(baseStreamFn, extraParams);
        const context = withFinalSystemContextForCache({ messages: [] } as Context, "Agent-only tail.");
        void wrapped(
          {
            api: "anthropic-messages",
            provider: "1p-provider",
            id: "claude-sonnet-5-5",
          } as unknown as Model<"anthropic">,
          context,
          { onPayload: (p) => (observed = p) },
        );
        return { out: observed as typeof payload, seenCacheRetention };
      };

      // "none" disables pi-ai caching and strips every cache_control block (wins over legacy 1h).
      for (const params of [{ cacheRetention: "none" }, { cacheRetention: "none", cacheControlTtl: "1h" }]) {
        const { out, seenCacheRetention } = runWith(params);
        expect(seenCacheRetention).toBe("none");
        expect(out.system[0]?.cache_control).toBeUndefined();
        expect(out.tools[0]?.cache_control).toBeUndefined();
        expect(out.messages[0]?.content[0]?.cache_control).toBeUndefined();
      }

      // "short" / "5m" leaves plain 5m markers untouched (no 1h upgrade or system split).
      for (const params of [{ cacheRetention: "short" }, { cacheControlTtl: "5m" }]) {
        const { out } = runWith(params);
        expect(out.system).toHaveLength(1);
        expect(out.system[0]?.cache_control).toEqual({ type: "ephemeral" });
        expect(out.messages[0]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
      }

      // "long" / "1h" takes the interim 1h path (1h marks on system/messages/tools + system split).
      for (const params of [{ cacheRetention: "long" }, { cacheControlTtl: "1h" }]) {
        const { out } = runWith(params);
        expect(out.system).toEqual([
          { type: "text", text: "Shared system prefix.", cache_control: { type: "ephemeral", ttl: "1h" } },
          { type: "text", text: "Agent-only tail.", cache_control: { type: "ephemeral", ttl: "1h" } },
        ]);
        expect(out.tools[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
        expect(out.messages[0]?.content[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      }
    });
  });
});
