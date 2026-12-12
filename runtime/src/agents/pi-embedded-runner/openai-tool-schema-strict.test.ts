import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, Provider, Tool, Usage } from "@earendil-works/pi-ai";
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as bedrockStream } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { stream as googleStream } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as openaiCodexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { stream as openaiCompletionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CURATED, curatedRowsForProvider, toModelDefinition } from "../../catalog/curated-models.js";
import { registerCuratedProviders } from "../../catalog/register-curated-providers.js";
import { zodShapeOf } from "../../mcp-server/tools/agent-tool-shape.js";
import { sessionSearchShape } from "../../mcp-server/tools/search-shape.js";
import { classifyContextSearchCall } from "../../search/context-search-ranked.js";
import { createContextSearchTool } from "../../search/context-search.js";
import { HARNESS_SESSION_ACTIONS, runHarnessSearch } from "../../search/harness-search.js";
import { normalizeModelCompat } from "../model-compat.js";
import { createOllamaStreamFn } from "../ollama-stream.js";
import { convertTools as convertWsTools } from "../openai-ws-stream.js";
import { normalizeToolParameters } from "../pi-tools.schema.js";
import { createCliProxyStreamWrapper } from "../providers/cliproxy-wire.js";
import { createTeammateSendTool } from "../tools/teammate-send-tool.js";
import { prepareCheckedToolArguments, ToolArgumentRefusalError } from "../tools/tool-arguments.js";
import {
  applyOpenAIResponsesFunctionToolsStrictDefault,
  createOpenAIResponsesToolStrictDefaultWrapper,
  shouldApplyOpenAIResponsesStrictDefault,
} from "./openai-stream-wrappers.js";

// T-1212 regression suite: OpenAI's Responses API defaults an omitted `strict`
// field on function tools to `true`, causing the server to auto-normalize
// compatible schemas by marking every property required (non-nullable). That
// forced models to supply `action` on `context_search` (making ranked search
// impossible when `action` omitted "search") and all four target fields on
// `teammate_send`. This suite pins every provider family's outbound wire tool
// schemas plus the explicit `"search"` action across agent and MCP doors.

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const b64url = (obj: unknown): string => Buffer.from(JSON.stringify(obj)).toString("base64url");
const FAKE_CODEX_JWT = `${b64url({ alg: "none" })}.${b64url({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" },
})}.sig`;

function realAgentTools(modelProvider: string): Tool[] {
  const contextSearch = normalizeToolParameters(createContextSearchTool("main") as never, { modelProvider });
  const teammateSend = normalizeToolParameters(createTeammateSendTool(), { modelProvider });
  return [
    {
      name: contextSearch.name,
      description: contextSearch.description,
      parameters: contextSearch.parameters as Tool["parameters"],
    },
    {
      name: teammateSend.name,
      description: teammateSend.description,
      parameters: teammateSend.parameters as Tool["parameters"],
    },
  ];
}

function buildContext(tools: Tool[]): Context {
  return {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "Search memory for CLIProxyAPI port.", timestamp: 1 }],
    tools,
  };
}

function buildDeferredContext(model: { api: string; provider: string; id: string }, tools: Tool[]): Context {
  return {
    systemPrompt: "You are a helpful assistant.",
    messages: [
      { role: "user", content: "Load teammate_send.", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_load", name: "tools_load", arguments: { tools: ["teammate_send"] } }],
        api: model.api as never,
        provider: model.provider,
        model: model.id,
        usage: EMPTY_USAGE,
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call_load",
        toolName: "tools_load",
        content: [{ type: "text", text: "Loaded teammate_send." }],
        addedToolNames: ["teammate_send"],
        isError: false,
        timestamp: 3,
      },
      { role: "user", content: "Now notify the lead.", timestamp: 4 },
    ],
    tools,
  };
}

async function captureWirePayload(
  streamFn: StreamFn,
  model: Model<never>,
  context: Context,
  apiKey = "test-key",
  extraOptions?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  const stream = await streamFn(model, context, {
    apiKey,
    ...extraOptions,
    onPayload: (payload: unknown) => {
      captured = payload;
      throw new Error("captured: stop before network");
    },
  } as never);
  const result = await stream.result();
  expect(result.stopReason).toBe("error");
  expect(captured, "onPayload should have observed the outbound payload").toBeDefined();
  return captured as Record<string, unknown>;
}

type JsonSchemaObject = {
  type?: string;
  properties?: Record<string, { type?: string; enum?: string[]; description?: string }>;
  required?: string[];
};

type ResponsesWireTool = {
  type?: string;
  name?: string;
  strict?: unknown;
  defer_loading?: boolean;
  parameters?: JsonSchemaObject;
};

type CompletionsWireTool = {
  type?: string;
  function?: {
    name?: string;
    strict?: unknown;
    parameters?: JsonSchemaObject;
  };
};

type AnthropicWireTool = {
  name?: string;
  strict?: unknown;
  input_schema?: JsonSchemaObject;
};

function assertContextSearchSchemaNotExpanded(
  schema: JsonSchemaObject | undefined,
  options?: { expectEmptyRequired?: boolean },
): void {
  expect(schema).toBeDefined();
  expect(schema?.type).toBe("object");
  if (options?.expectEmptyRequired) {
    expect(schema?.required).toEqual([]);
  } else {
    expect(schema?.required).toBeUndefined();
  }
  const action = schema?.properties?.action;
  expect(action?.enum).toContain("search");
  expect(action?.enum?.[0]).toBe("search");
  expect(schema?.required ?? []).not.toContain("action");
}

function assertTeammateSendSchemaNotExpanded(schema: JsonSchemaObject | undefined): void {
  expect(schema).toBeDefined();
  expect(schema?.type).toBe("object");
  expect(schema?.required).toEqual(["message"]);
  for (const field of ["sessionKey", "label", "agentId", "to"]) {
    expect(schema?.properties?.[field]).toBeDefined();
    expect(schema?.required).not.toContain(field);
  }
}

describe("curated OpenAI Responses rows declare compat.supportsStrictMode", () => {
  it("marks openai, openai-codex, player-one-provider (inherited), github-copilot, opencode, and opencode-go OpenAI Responses rows", () => {
    for (const row of [...CURATED.openai, ...CURATED.codex].filter((m) => m.api)) {
      expect(row.compat?.supportsStrictMode, `${row.provider}/${row.id}`).toBe(true);
    }

    const p1OpenAi = curatedRowsForProvider("player-one-provider").filter(
      (m) => m.api === "openai-responses" && m.id.startsWith("gpt-"),
    );
    expect(p1OpenAi.length).toBeGreaterThan(0);
    for (const row of p1OpenAi) {
      expect(row.compat?.supportsStrictMode, `player-one-provider/${row.id}`).toBe(true);
      expect(toModelDefinition(row).compat?.supportsStrictMode, `def player-one-provider/${row.id}`).toBe(true);
    }

    for (const providerId of ["github-copilot", "opencode", "opencode-go"] as const) {
      const openaiResponsesRows = curatedRowsForProvider(providerId).filter((m) => m.api === "openai-responses");
      expect(openaiResponsesRows.length, providerId).toBeGreaterThan(0);
      for (const row of openaiResponsesRows) {
        expect(row.compat?.supportsStrictMode, `${row.provider}/${row.id}`).toBe(true);
      }
    }
  });

  it("leaves non-OpenAI Responses hosts (xai, perplexity) and anthropic untouched", () => {
    for (const row of [
      ...curatedRowsForProvider("xai"),
      ...curatedRowsForProvider("perplexity"),
      ...curatedRowsForProvider("anthropic"),
    ]) {
      expect(row.compat?.supportsStrictMode, `${row.provider}/${row.id}`).toBeUndefined();
    }
  });

  it("forwards compat.supportsStrictMode onto registered openai and openai-codex dispatch rows", () => {
    type RegisteredConfig = { models?: Array<{ id: string; compat?: { supportsStrictMode?: boolean } }> };
    const providers = new Map<string, RegisteredConfig>();
    registerCuratedProviders({
      registerProvider(nameOrProvider: string | Provider, config?: unknown) {
        if (typeof nameOrProvider === "string") {
          providers.set(nameOrProvider, config as RegisteredConfig);
        }
      },
    });
    for (const providerId of ["openai", "openai-codex"] as const) {
      const models = providers.get(providerId)?.models ?? [];
      expect(models.length, providerId).toBeGreaterThan(0);
      for (const m of models) {
        expect(m.compat?.supportsStrictMode, `${providerId}/${m.id}`).toBe(true);
      }
    }
    for (const m of providers.get("anthropic")?.models ?? []) {
      expect(m.compat?.supportsStrictMode, `anthropic/${m.id}`).toBeUndefined();
    }
  });
});

describe("provider-family outbound wire tool schemas (context_search & teammate_send)", () => {
  it("openai-responses HTTP: sends explicit strict:false on immediate and deferred tools without expanding required", async () => {
    const astra = CURATED.openai.find((m) => m.id === "gpt-6.3-astra");
    expect(astra?.compat?.supportsStrictMode).toBe(true);
    const model: Model<"openai-responses"> = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_050_000,
      maxTokens: 128_000,
      compat: astra?.compat,
    };

    const payload = await captureWirePayload(
      openaiResponsesStream as unknown as StreamFn,
      model as unknown as Model<never>,
      buildDeferredContext(model, realAgentTools("openai")),
    );

    const immediateTools = (payload.tools ?? []) as ResponsesWireTool[];
    const cs = immediateTools.find((t) => t.name === "context_search");
    expect(cs?.type).toBe("function");
    expect(cs?.strict).toBe(false);
    assertContextSearchSchemaNotExpanded(cs?.parameters);

    const input = (payload.input ?? []) as Array<{ type?: string; tools?: ResponsesWireTool[] }>;
    const deferredOut = input.find((item) => item.type === "tool_search_output");
    const ts = deferredOut?.tools?.find((t) => t.name === "teammate_send");
    expect(ts?.type).toBe("function");
    expect(ts?.defer_loading).toBe(true);
    expect(ts?.strict).toBe(false);
    assertTeammateSendSchemaNotExpanded(ts?.parameters);
  });

  it("openai-responses WebSocket (openai-ws-stream convertTools): sends explicit strict:false without expanding required", () => {
    const converted = convertWsTools(realAgentTools("openai"));
    const cs = converted.find((t) => t.name === "context_search");
    const ts = converted.find((t) => t.name === "teammate_send");
    expect(cs?.strict).toBe(false);
    expect(ts?.strict).toBe(false);
    assertContextSearchSchemaNotExpanded(cs?.parameters as JsonSchemaObject | undefined);
    assertTeammateSendSchemaNotExpanded(ts?.parameters as JsonSchemaObject | undefined);
  });

  it("openai-codex-responses direct: wrapper normalizes pi-ai strict:null to explicit strict:false on immediate and deferred tools", async () => {
    const codexRow = CURATED.codex.find((m) => m.id === "gpt-6.3-astra");
    const model: Model<"openai-codex-responses"> = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 872_000,
      maxTokens: 128_000,
      compat: codexRow?.compat,
    };

    const wrapped = createOpenAIResponsesToolStrictDefaultWrapper(openaiCodexStream as unknown as StreamFn);
    const payload = await captureWirePayload(
      wrapped,
      model as unknown as Model<never>,
      buildDeferredContext(model, realAgentTools("openai-codex")),
      FAKE_CODEX_JWT,
    );

    const immediateTools = (payload.tools ?? []) as ResponsesWireTool[];
    const cs = immediateTools.find((t) => t.name === "context_search");
    expect(cs?.strict).toBe(false);
    assertContextSearchSchemaNotExpanded(cs?.parameters);

    const input = (payload.input ?? []) as Array<{ type?: string; tools?: ResponsesWireTool[] }>;
    const deferredOut = input.find((item) => item.type === "tool_search_output");
    const ts = deferredOut?.tools?.find((t) => t.name === "teammate_send");
    expect(ts?.strict).toBe(false);
    assertTeammateSendSchemaNotExpanded(ts?.parameters);
  });

  it("cliproxy route (openai-codex:via:cliproxy:* and unsplit cliproxy/gpt-*): wrapper enforces strict:false even when compat omits supportsStrictMode", async () => {
    const wrapped = createCliProxyStreamWrapper(openaiResponsesStream as unknown as StreamFn);

    for (const model of [
      // Derived virtual account (openai-codex:via:cliproxy:a6) rewritten to openai-responses
      {
        id: "gpt-6.3-astra",
        name: "GPT-6.3 Astra",
        api: "openai-responses" as const,
        provider: "openai-codex",
        baseUrl: "http://127.0.0.1:8317/v1",
        reasoning: true,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 872_000,
        maxTokens: 128_000,
        // Deliberately omit supportsStrictMode to exercise the wrapper safety net
        compat: { supportsToolSearch: true },
      },
      // Unsplit router row (cliproxy/gpt-6.2-astra)
      {
        id: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        api: "openai-responses" as const,
        provider: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        reasoning: true,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_050_000,
        maxTokens: 128_000,
      },
    ]) {
      const payload = await captureWirePayload(
        wrapped,
        model as unknown as Model<never>,
        buildDeferredContext(model, realAgentTools(model.provider)),
      );
      const immediateTools = (payload.tools ?? []) as ResponsesWireTool[];
      const cs = immediateTools.find((t) => t.name === "context_search");
      expect(cs?.strict, `${model.provider}/${model.id} context_search`).toBe(false);
      assertContextSearchSchemaNotExpanded(cs?.parameters);

      const input = (payload.input ?? []) as Array<{ type?: string; tools?: ResponsesWireTool[] }>;
      const deferredOut = input.find((item) => item.type === "tool_search_output");
      const ts =
        deferredOut?.tools?.find((t) => t.name === "teammate_send") ??
        immediateTools.find((t) => t.name === "teammate_send");
      expect(ts?.strict, `${model.provider}/${model.id} teammate_send`).toBe(false);
      assertTeammateSendSchemaNotExpanded(ts?.parameters);
    }
  });

  it("openai-completions (OpenRouter / Chat Completions): does not enable strict or expand required", async () => {
    const openrouterModel = normalizeModelCompat({
      id: "openai/gpt-6.2-astra",
      name: "GPT-6.2 Astra",
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_050_000,
      maxTokens: 128_000,
    });
    const payload = await captureWirePayload(
      openaiCompletionsStream as unknown as StreamFn,
      openrouterModel as unknown as Model<never>,
      buildContext(realAgentTools("openrouter")),
    );
    const tools = (payload.tools ?? []) as CompletionsWireTool[];
    const cs = tools.find((t) => t.function?.name === "context_search");
    const ts = tools.find((t) => t.function?.name === "teammate_send");
    // Non-native openai-completions omits strict (Chat Completions defaults strict to false).
    expect(cs?.function?.strict).not.toBe(true);
    expect(ts?.function?.strict).not.toBe(true);
    assertContextSearchSchemaNotExpanded(cs?.function?.parameters);
    assertTeammateSendSchemaNotExpanded(ts?.function?.parameters);
  });

  it("anthropic-messages (Claude control): omits strict and preserves unexpanded input_schema", async () => {
    const model: Model<"anthropic-messages"> = {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    };
    const payload = await captureWirePayload(
      anthropicStream as unknown as StreamFn,
      model as unknown as Model<never>,
      buildContext(realAgentTools("anthropic")),
    );
    const tools = (payload.tools ?? []) as AnthropicWireTool[];
    const cs = tools.find((t) => t.name === "context_search");
    const ts = tools.find((t) => t.name === "teammate_send");
    expect(cs?.strict).toBeUndefined();
    expect(ts?.strict).toBeUndefined();
    assertContextSearchSchemaNotExpanded(cs?.input_schema, { expectEmptyRequired: true });
    assertTeammateSendSchemaNotExpanded(ts?.input_schema);
  });

  it("MCP door (sessionSearchShape & teammate_send via zodShapeOf): action is optional with search default and required is unexpanded", () => {
    const mcpSearchJson = z.toJSONSchema(z.object(sessionSearchShape()), { target: "draft-7" }) as JsonSchemaObject;
    expect(mcpSearchJson.required ?? []).not.toContain("action");
    expect(mcpSearchJson.properties?.action?.enum).toEqual([...HARNESS_SESSION_ACTIONS]);
    expect(mcpSearchJson.properties?.action?.enum).toEqual(["search", "read", "named_sources"]);
    expect(mcpSearchJson.properties?.action?.description).toContain("leaving action out still searches");

    const mcpTeammateJson = z.toJSONSchema(z.object(zodShapeOf(createTeammateSendTool().parameters)), {
      target: "draft-7",
    }) as JsonSchemaObject;
    assertTeammateSendSchemaNotExpanded(mcpTeammateJson);
  });

  it("google-generative-ai (Gemini): preserves optional action and unexpanded required after Gemini schema clean-up", async () => {
    const model: Model<"google-generative-ai"> = {
      id: "gemini-3-flash",
      name: "Gemini 3 Flash",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 65_536,
    };
    const payload = await captureWirePayload(
      googleStream as unknown as StreamFn,
      model as unknown as Model<never>,
      buildContext(realAgentTools("google")),
    );
    const config = payload.config as {
      tools?: Array<{
        functionDeclarations?: Array<{
          name?: string;
          parametersJsonSchema?: JsonSchemaObject;
          parameters?: JsonSchemaObject;
        }>;
      }>;
    };
    const decls = config?.tools?.[0]?.functionDeclarations ?? [];
    const cs = decls.find((t) => t.name === "context_search");
    const ts = decls.find((t) => t.name === "teammate_send");
    assertContextSearchSchemaNotExpanded(cs?.parametersJsonSchema ?? cs?.parameters);
    assertTeammateSendSchemaNotExpanded(ts?.parametersJsonSchema ?? ts?.parameters);
  });

  it("bedrock-converse-stream: omits strict and preserves unexpanded inputSchema.json", async () => {
    const model: Model<"bedrock-converse-stream"> = {
      id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      name: "Claude Sonnet 4.5 (Bedrock)",
      api: "bedrock-converse-stream",
      provider: "amazon-bedrock",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    };
    const payload = await captureWirePayload(
      bedrockStream as unknown as StreamFn,
      model as unknown as Model<never>,
      buildContext(realAgentTools("amazon-bedrock")),
      "test-key",
      {
        region: "us-east-1",
        env: { AWS_REGION: "us-east-1", AWS_BEDROCK_SKIP_AUTH: "1" },
      },
    );
    const toolConfig = payload.toolConfig as {
      tools?: Array<{
        toolSpec?: {
          name?: string;
          strict?: unknown;
          inputSchema?: { json?: JsonSchemaObject };
        };
      }>;
    };
    const tools = toolConfig?.tools ?? [];
    const cs = tools.find((t) => t.toolSpec?.name === "context_search")?.toolSpec;
    const ts = tools.find((t) => t.toolSpec?.name === "teammate_send")?.toolSpec;
    expect(cs?.strict).toBeUndefined();
    expect(ts?.strict).toBeUndefined();
    assertContextSearchSchemaNotExpanded(cs?.inputSchema?.json);
    assertTeammateSendSchemaNotExpanded(ts?.inputSchema?.json);
  });

  it("ollama native stream: omits strict and preserves unexpanded tool parameters", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
      throw new Error("captured: stop before network");
    }) as typeof fetch);
    try {
      const model: Model<"ollama"> = {
        id: "qwen3:32b",
        name: "Qwen 3 32B",
        api: "ollama",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65_536,
        maxTokens: 8_192,
      };
      const streamFn = createOllamaStreamFn("http://127.0.0.1:11434");
      const stream = await streamFn(model as unknown as Model<never>, buildContext(realAgentTools("ollama")), {});
      const result = await stream.result();
      expect(result.stopReason).toBe("error");
      expect(capturedBody).toBeDefined();
      const tools = (capturedBody?.tools ?? []) as CompletionsWireTool[];
      const cs = tools.find((t) => t.function?.name === "context_search");
      const ts = tools.find((t) => t.function?.name === "teammate_send");
      expect(cs?.function?.strict).toBeUndefined();
      expect(ts?.function?.strict).toBeUndefined();
      assertContextSearchSchemaNotExpanded(cs?.function?.parameters);
      assertTeammateSendSchemaNotExpanded(ts?.function?.parameters);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("wrapper safety net boundaries and explicit search action", () => {
  it("preserves explicit strict:true and non-function tools, and leaves non-OpenAI Responses hosts untouched", () => {
    expect(
      shouldApplyOpenAIResponsesStrictDefault({
        api: "openai-responses",
        provider: "xai",
        id: "grok-4.7",
        baseUrl: "https://api.x.ai/v1",
      }),
    ).toBe(false);
    expect(
      shouldApplyOpenAIResponsesStrictDefault({
        api: "openai-responses",
        provider: "perplexity",
        id: "sonar",
        baseUrl: "https://api.perplexity.ai",
      }),
    ).toBe(false);
    expect(
      shouldApplyOpenAIResponsesStrictDefault({
        api: "openai-responses",
        provider: "cliproxy",
        id: "grok-4.7",
        baseUrl: "http://127.0.0.1:8317/v1",
      }),
    ).toBe(false);
    expect(
      shouldApplyOpenAIResponsesStrictDefault({
        api: "openai-responses",
        provider: "openai",
        id: "gpt-6.3-astra",
        compat: { supportsStrictMode: false },
      }),
    ).toBe(false);

    const payload: Record<string, unknown> = {
      tools: [
        { type: "function", name: "omitted_strict", parameters: { type: "object", properties: {} } },
        { type: "function", name: "null_strict", strict: null, parameters: { type: "object", properties: {} } },
        { type: "function", name: "opt_in_strict", strict: true, parameters: { type: "object", properties: {} } },
        { type: "web_search" },
        { type: "custom", name: "apply_patch" },
      ],
      input: [
        {
          type: "tool_search_output",
          tools: [
            { type: "function", name: "deferred_omitted", defer_loading: true },
            { type: "function", name: "deferred_null", strict: null, defer_loading: true },
            { type: "function", name: "deferred_strict", strict: true, defer_loading: true },
          ],
        },
      ],
    };
    applyOpenAIResponsesFunctionToolsStrictDefault(payload);

    expect((payload.tools as ResponsesWireTool[]).map((t) => [t.name ?? t.type, t.strict])).toEqual([
      ["omitted_strict", false],
      ["null_strict", false],
      ["opt_in_strict", true],
      ["web_search", undefined],
      ["apply_patch", undefined],
    ]);
    const deferred = (payload.input as Array<{ tools: ResponsesWireTool[] }>)[0]?.tools ?? [];
    expect(deferred.map((t) => [t.name, t.strict])).toEqual([
      ["deferred_omitted", false],
      ["deferred_null", false],
      ["deferred_strict", true],
    ]);
  });

  it("treats action:'search' identically to omitted action without flagging action as ignored", () => {
    const omitted = classifyContextSearchCall({ brief: "find CLIProxyAPI port", query: "CLIProxyAPI port" });
    const explicit = classifyContextSearchCall({
      action: "search",
      brief: "find CLIProxyAPI port",
      query: "CLIProxyAPI port",
    });
    expect(explicit).toEqual(omitted);
    expect(explicit).toEqual({ mode: "ranked", brief: "find CLIProxyAPI port" });

    expect(classifyContextSearchCall({ action: "search", query: "CLIProxyAPI", raw: true })).toEqual({ mode: "raw" });
    expect(classifyContextSearchCall({ action: "search" })).toEqual({ mode: "sources" });
  });

  it("MCP runHarnessSearch still refuses management actions and names search, read and named_sources", async () => {
    await expect(
      runHarnessSearch({ kind: "session", agentId: "main", sessionKey: "agent:main:acp:test" }, { action: "sources" }),
    ).rejects.toThrow('Only actions "search", "read" and "named_sources" are open here');
  });

  it("sparse tool-call argument dispatch accepts omitted/explicit search action and single-target teammate_send", () => {
    const csTool = createContextSearchTool("main") as never;
    const tsTool = createTeammateSendTool();

    // Omitted action ranked search passes argument preparation untouched.
    expect(
      prepareCheckedToolArguments(csTool, {
        brief: "Find CLIProxyAPI port",
        query: "CLIProxyAPI port",
      }),
    ).toEqual({
      brief: "Find CLIProxyAPI port",
      query: "CLIProxyAPI port",
    });

    // Explicit action: "search" also passes argument preparation cleanly.
    expect(
      prepareCheckedToolArguments(csTool, {
        action: "search",
        brief: "Find CLIProxyAPI port",
        query: "CLIProxyAPI port",
      }),
    ).toEqual({
      action: "search",
      brief: "Find CLIProxyAPI port",
      query: "CLIProxyAPI port",
    });

    // Unknown action still fails closed with invalid_argument.
    expect(() => prepareCheckedToolArguments(csTool, { action: "bogus", query: "port" })).toThrow(
      ToolArgumentRefusalError,
    );

    // Sparse single-target teammate_send passes without requiring the other three target fields.
    expect(prepareCheckedToolArguments(tsTool, { label: "arc-lead", message: "done" })).toEqual({
      label: "arc-lead",
      message: "done",
    });

    // Strict-mode all-4-target dump with empty strings fails schema validation (minLength: 1).
    expect(() =>
      prepareCheckedToolArguments(tsTool, {
        sessionKey: "",
        label: "arc-lead",
        agentId: "",
        to: "",
        message: "done",
      }),
    ).toThrow(ToolArgumentRefusalError);
  });
});
