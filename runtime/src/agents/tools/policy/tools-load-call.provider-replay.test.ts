import type { Context, Model, Tool, Usage } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as bedrockStream } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import {
  convertMessages as convertGoogleMessages,
  convertTools as convertGoogleTools,
} from "@earendil-works/pi-ai/api/google-shared";
import { stream as openaiCompletionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { convertResponsesMessages, convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { buildToolsLoadCallArgs, readToolsLoadCall } from "../../../canon/tools-load-call.js";
import { cleanToolSchemaForGemini } from "../../pi-tools.schema.js";
import { createToolsLoadTool } from "./tools-load.js";

// #807: a call rewritten into tools_load keeps the model's arguments as `call`.
// These pin that the shape is well formed for tools_load's own schema and that
// every provider family carries it through replay unchanged: the rewritten call
// is persisted and resent on every later turn, so a provider that dropped or
// reshaped `call` would both lose the record and move the cached prefix.

const CALL = { path: "canvas/scene.html", content: '<html>\n  "quoted" & <tags>\n</html>' };
const REWRITTEN = buildToolsLoadCallArgs("write", CALL);

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toolsLoadTool(): Tool {
  const tool = createToolsLoadTool("agent:main:call-shape", "main", true);
  return { name: tool.name, description: tool.description, parameters: tool.parameters as Tool["parameters"] };
}

function buildModel<A extends string>(api: A, provider: string, id: string, baseUrl: string): Model<A> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  } as Model<A>;
}

/** user -> the guard's rewritten call -> the write's result -> user. */
function buildContext(model: Model<string>): Context {
  return {
    systemPrompt: "system prompt",
    messages: [
      { role: "user", content: "write the page", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "tools_load", arguments: structuredClone(REWRITTEN) }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: EMPTY_USAGE,
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "tools_load",
        content: [{ type: "text", text: "Successfully wrote 52 bytes to canvas/scene.html" }],
        isError: false,
        timestamp: 3,
      },
      { role: "user", content: "continue", timestamp: 4 },
    ],
    tools: [toolsLoadTool()],
  } as Context;
}

/** The request pi builds, captured in onPayload before any network I/O. */
async function capture(
  streamFn: (model: never, context: Context, options: Record<string, unknown>) => { result(): Promise<unknown> },
  model: Model<string>,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  await streamFn(model as never, buildContext(model), {
    apiKey: "test-key",
    onPayload: (payload: unknown) => {
      captured = payload;
      throw new Error("captured: stop before network");
    },
  }).result();
  expect(captured, "onPayload should have observed the built request").toBeDefined();
  return captured as Record<string, unknown>;
}

describe("the tools_load call shape", () => {
  it("puts tools before call and leaves call out when the arguments are not an object", () => {
    expect(Object.keys(REWRITTEN)).toEqual(["tools", "call"]);
    expect(buildToolsLoadCallArgs("write", "raw text")).toEqual({ tools: ["write"] });
    expect(buildToolsLoadCallArgs("write", ["a"])).toEqual({ tools: ["write"] });
  });

  it("reads a call only beside exactly one tool name and no toolsets", () => {
    expect(readToolsLoadCall(REWRITTEN)).toEqual({ name: "write", args: CALL });
    expect(readToolsLoadCall({ tools: " write ", call: CALL })).toEqual({ name: "write", args: CALL });
    expect(readToolsLoadCall({ tools: ["write", "read"], call: CALL })).toBeUndefined();
    expect(readToolsLoadCall({ tools: ["write"], toolsets: ["web"], call: CALL })).toBeUndefined();
    expect(readToolsLoadCall({ tools: ["write"], call: "x" })).toBeUndefined();
    expect(readToolsLoadCall({ tools: ["write"] })).toBeUndefined();
  });
});

describe("tools_load's schema accepts the call", () => {
  it("declares call as an open object", () => {
    const parameters = toolsLoadTool().parameters as unknown as { properties: Record<string, unknown> };
    expect(parameters.properties.call).toMatchObject({
      type: "object",
      properties: {},
      additionalProperties: true,
    });
  });

  it("validates the rewritten arguments and hands call through untouched", () => {
    const validated = validateToolArguments(toolsLoadTool(), {
      type: "toolCall",
      id: "call_1",
      name: "tools_load",
      arguments: structuredClone(REWRITTEN),
    });

    expect(validated).toEqual(REWRITTEN);
  });

  it("rejects a call that is not an object", () => {
    expect(() =>
      validateToolArguments(toolsLoadTool(), {
        type: "toolCall",
        id: "call_1",
        name: "tools_load",
        arguments: { tools: ["write"], call: "write it" },
      }),
    ).toThrow(/tools_load/);
  });

  it("cleans for Gemini exactly as the open objects Gemini already takes", () => {
    // cron's `job` is `Type.Object({}, { additionalProperties: true })` and is
    // sent to every provider, Gemini included.
    const cleaned = cleanToolSchemaForGemini(toolsLoadTool().parameters as never) as {
      properties: Record<string, { description?: string }>;
    };
    const { description, ...callShape } = cleaned.properties.call;
    const reference = cleanToolSchemaForGemini(
      Type.Object({ job: Type.Object({}, { additionalProperties: true }) }) as never,
    ) as { properties: Record<string, unknown> };

    expect(description).toContain("tools");
    expect(callShape).toEqual(reference.properties.job);
  });
});

describe("every provider replays the carried call unchanged", () => {
  it("Anthropic: tool_use input and the declared schema", async () => {
    const model = buildModel("anthropic-messages", "anthropic", "claude-opus-5", "https://api.anthropic.com");
    const params = await capture(anthropicStream as never, model);
    const toolUse = (params.messages as Array<{ content: unknown }>)
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block: { type?: string }) => block.type === "tool_use") as { input: unknown };
    const declared = (
      params.tools as Array<{ name: string; input_schema: { properties: Record<string, unknown> } }>
    ).find((tool) => tool.name === "tools_load");

    expect(toolUse.input).toEqual(REWRITTEN);
    expect(declared?.input_schema.properties.call).toMatchObject({ type: "object" });
  });

  it("Bedrock: toolUse input and the declared schema", async () => {
    const model = buildModel(
      "bedrock-converse-stream",
      "amazon-bedrock",
      "anthropic.claude-opus-5-v1:0",
      "https://bedrock-runtime.us-east-1.amazonaws.com",
    );
    const params = await capture(bedrockStream as never, model);
    const toolUse = (params.messages as Array<{ content: Array<{ toolUse?: { input: unknown } }> }>)
      .flatMap((message) => message.content)
      .find((block) => block.toolUse)?.toolUse;
    const declared = (
      params.toolConfig as {
        tools: Array<{ toolSpec: { name: string; inputSchema: { json: { properties: Record<string, unknown> } } } }>;
      }
    ).tools.find((tool) => tool.toolSpec.name === "tools_load");

    expect(toolUse?.input).toEqual(REWRITTEN);
    expect(declared?.toolSpec.inputSchema.json.properties.call).toMatchObject({ type: "object" });
  });

  for (const [label, provider, baseUrl] of [
    ["OpenAI Chat Completions", "openai", "https://api.openai.com/v1"],
    ["OpenRouter", "openrouter", "https://openrouter.ai/api/v1"],
  ] as const) {
    it(`${label}: tool_calls arguments and the declared schema`, async () => {
      const model = buildModel("openai-completions", provider, "gpt-5", baseUrl);
      const params = await capture(openaiCompletionsStream as never, model);
      const call = (params.messages as Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>).find(
        (message) => message.tool_calls,
      )?.tool_calls?.[0];
      const declared = (
        params.tools as Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }>
      ).find((tool) => tool.function.name === "tools_load");

      expect(JSON.parse(call?.function.arguments ?? "null")).toEqual(REWRITTEN);
      expect(declared?.function.parameters.properties.call).toMatchObject({ type: "object" });
    });
  }

  it("OpenAI Responses: function_call arguments and the declared schema", () => {
    const model = buildModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1");
    const context = buildContext(model);
    const input = convertResponsesMessages(model as never, context, new Set(["openai"])) as Array<{
      type?: string;
      arguments?: string;
    }>;
    const functionCall = input.find((item) => item.type === "function_call");
    const declared = (
      convertResponsesTools(context.tools ?? []) as unknown as Array<{
        name: string;
        parameters: { properties: Record<string, unknown> };
      }>
    ).find((tool) => tool.name === "tools_load");

    expect(JSON.parse(functionCall?.arguments ?? "null")).toEqual(REWRITTEN);
    expect(declared?.parameters.properties.call).toMatchObject({ type: "object" });
  });

  it("Google: functionCall args and the declared schema", () => {
    const model = buildModel(
      "google-generative-ai",
      "google",
      "gemini-3-pro",
      "https://generativelanguage.googleapis.com",
    );
    const context = buildContext(model);
    const contents = convertGoogleMessages(model as never, context) as Array<{
      parts: Array<{ functionCall?: { args: unknown } }>;
    }>;
    const functionCall = contents.flatMap((content) => content.parts).find((part) => part.functionCall)?.functionCall;
    const declarations = convertGoogleTools(context.tools ?? []) as Array<{
      functionDeclarations: Array<{ name: string; parametersJsonSchema?: { properties: Record<string, unknown> } }>;
    }>;
    const declared = declarations[0]?.functionDeclarations.find((tool) => tool.name === "tools_load");

    expect(functionCall?.args).toEqual(REWRITTEN);
    expect(declared?.parametersJsonSchema?.properties.call).toMatchObject({ type: "object" });

    // The OpenAPI-subset path some Google endpoints take keeps call an object too.
    const openApi = convertGoogleTools(context.tools ?? [], true) as Array<{
      functionDeclarations: Array<{ name: string; parameters?: { properties: Record<string, { type?: string }> } }>;
    }>;
    const openApiCall = openApi[0]?.functionDeclarations.find((tool) => tool.name === "tools_load")?.parameters
      ?.properties.call;
    expect(openApiCall?.type?.toLowerCase()).toBe("object");
  });
});
