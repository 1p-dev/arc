import type { Context, Model, Provider, Tool, Usage } from "@earendil-works/pi-ai";
import { stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { CURATED } from "../../catalog/curated-models.js";
import { registerCuratedProviders } from "../../catalog/register-curated-providers.js";

// OpenAI Responses tool_search / defer_loading (gpt-5.4+): pi 0.82's
// openai-responses path calls splitDeferredTools(context,
// compat.supportsToolSearch) and, for tools whose names ride `addedToolNames`
// on a toolResult (our tools_load marker), drops them from the request `tools`
// array and replays their definitions at the load point as synthetic
// tool_search_call/tool_search_output input items with defer_loading: true.
// That keeps the prompt prefix byte-stable across a mid-session tools_load, so
// the prompt cache survives -- the OpenAI twin of the Anthropic
// tool-references mechanism. The switch is Model.compat.supportsToolSearch
// (pi defaults it to false, no per-model detection), which our curated
// gpt-5.4+ openai/openai-codex rows now set.

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function tool(name: string, description: string): Tool {
  return { name, description, parameters: Type.Object({}) };
}

const TOOLS: Tool[] = [
  tool("always_tool", "available from session start"),
  tool("tools_load", "loads deferred tools"),
  tool("late_tool", "loaded mid-session via tools_load"),
];

// user -> assistant tools_load call -> toolResult carrying addedToolNames ->
// user continuation. Exactly the transcript shape the embedded runner persists
// after a tools_load (pi-tool-definition-adapter lifts addedToolNames onto the
// ToolResultMessage).
function buildContext(model: Model<"openai-responses">): Context {
  return {
    systemPrompt: "system prompt",
    messages: [
      { role: "user", content: "load more tools", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "tools_load", arguments: {} }],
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
        content: [{ type: "text", text: "Loaded late_tool." }],
        addedToolNames: ["late_tool"],
        isError: false,
        timestamp: 3,
      },
      { role: "user", content: "continue", timestamp: 4 },
    ],
    tools: TOOLS,
  };
}

function buildModel(compat: Model<"openai-responses">["compat"]): Model<"openai-responses"> {
  return {
    id: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_050_000,
    maxTokens: 128_000,
    compat,
  };
}

// Capture the exact request params pi builds, then abort before any network
// I/O: onPayload runs after buildParams and before client.responses.create,
// and a throw there surfaces as the stream's terminal error event.
async function captureRequestParams(
  model: Model<"openai-responses">,
  context: Context,
): Promise<Record<string, unknown>> {
  let captured: unknown;
  const stream = openaiResponsesStream(model, context, {
    apiKey: "test-key",
    onPayload: (payload) => {
      captured = payload;
      throw new Error("captured: stop before network");
    },
  });
  const result = await stream.result();
  expect(result.stopReason).toBe("error");
  expect(captured, "onPayload should have observed the built request").toBeDefined();
  return captured as Record<string, unknown>;
}

type WireTool = { type?: string; name?: string; defer_loading?: boolean };
type WireItem = {
  type?: string;
  call_id?: string;
  execution?: string;
  status?: string;
  arguments?: { query?: string; limit?: number };
  tools?: WireTool[];
};

describe("curated gpt-5.4+ rows enable OpenAI tool_search deferral", () => {
  it("marks every dispatchable openai and openai-codex curated row", () => {
    const rows = [...CURATED.openai, ...CURATED.codex].filter((m) => m.api);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.compat?.supportsToolSearch, `${row.provider}/${row.id}`).toBe(true);
    }
  });

  it("forwards compat onto the registered dispatch rows (and only there)", () => {
    type RegisteredConfig = {
      models?: Array<{ id: string; compat?: { supportsToolSearch?: boolean } }>;
    };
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
        expect(m.compat?.supportsToolSearch, `${providerId}/${m.id}`).toBe(true);
      }
    }
    // supportsToolSearch is an OpenAI Responses field: no Anthropic row may
    // carry it. Anthropic rows DO carry the Anthropic-side twin,
    // compat.supportsDeferredToolUniverse, which has its own per-row pin in
    // catalog/curated-models.deferred-tool-universe.test.ts.
    for (const m of providers.get("anthropic")?.models ?? []) {
      expect(m.compat?.supportsToolSearch, `anthropic/${m.id}`).toBeUndefined();
    }
  });
});

describe("openai-responses request with a supportsToolSearch model", () => {
  it("defers the tools_load-added tool into tool_search replay items", async () => {
    // The curated row's compat is the exact object that reaches dispatch.
    const terra = CURATED.openai.find((m) => m.id === "gpt-5.6-terra");
    expect(terra?.compat?.supportsToolSearch).toBe(true);
    const model = buildModel(terra?.compat);
    const params = await captureRequestParams(model, buildContext(model));

    // The loaded tool leaves the request tools array; the prefix keeps only
    // the session-start tools, unchanged (no defer_loading, no tool_search
    // declaration -- pi's client-executed replay does not add one).
    const requestTools = (params.tools ?? []) as WireTool[];
    expect(requestTools.map((t) => t.name)).toEqual(["always_tool", "tools_load"]);
    for (const t of requestTools) {
      expect(t.type).toBe("function");
      expect(t.defer_loading).toBeUndefined();
    }

    // The definition rides the transcript at the load point instead: a
    // client-executed tool_search_call + tool_search_output pair right after
    // the tools_load function_call_output, with defer_loading: true.
    const input = (params.input ?? []) as WireItem[];
    const searchCallIndex = input.findIndex((item) => item.type === "tool_search_call");
    const searchCall = input[searchCallIndex];
    expect(searchCall).toBeDefined();
    expect(searchCall?.execution).toBe("client");
    expect(searchCall?.status).toBe("completed");
    expect(searchCall?.call_id).toMatch(/^pi_tool_load_/);
    expect(searchCall?.arguments).toEqual({ query: "late_tool", limit: 1 });
    expect(input[searchCallIndex - 1]?.type).toBe("function_call_output");

    const searchOutput = input[searchCallIndex + 1];
    expect(searchOutput?.type).toBe("tool_search_output");
    expect(searchOutput?.execution).toBe("client");
    expect(searchOutput?.call_id).toBe(searchCall?.call_id);
    expect(searchOutput?.tools?.map((t) => t.name)).toEqual(["late_tool"]);
    expect(searchOutput?.tools?.[0]?.defer_loading).toBe(true);
  });

  it("keeps the flat tools array when the model lacks supportsToolSearch", async () => {
    const model = buildModel(undefined);
    const params = await captureRequestParams(model, buildContext(model));

    const requestTools = (params.tools ?? []) as WireTool[];
    expect(requestTools.map((t) => t.name)).toEqual(["always_tool", "tools_load", "late_tool"]);
    const input = (params.input ?? []) as WireItem[];
    expect(input.some((item) => item.type === "tool_search_call")).toBe(false);
    expect(input.some((item) => item.type === "tool_search_output")).toBe(false);
  });
});
