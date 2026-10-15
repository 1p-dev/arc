import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import { curatedRowsForProvider, toModelDefinition } from "../catalog/curated-models.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import { PREFILL_REFUSAL, runProtocolProxyModel } from "./protocol-proxy-inference.js";
import {
  applyReasoningEffort,
  forcedToolChoiceRefused,
  narrowToolsForRefusedChoice,
  samplingParamRefused,
} from "./protocol-proxy-shared.js";

// A proxied request to an adaptive Claude row is shaped from the row, as a chat
// turn is (agents/pi-embedded-runner/anthropic-request-shape.ts): the effort a
// caller asked for goes as adaptive thinking, none asked for leaves thinking as
// the caller built it, and what the row refuses is stripped or narrowed.

const API_KEY = "sk-ant-api03-test-key"; // secret-scan-ok -- a fake test key
const BINDING_BETA = "thinking-binding-controls-2026-08-01";

type Payload = Record<string, unknown>;

function asModel(handle: ModelHandle): Model<Api> {
  return {
    ...toModelDefinition(handle.row),
    provider: handle.provider,
    baseUrl: "https://api.anthropic.com",
  } as unknown as Model<Api>;
}

/** Runs a proxied request as the proxies do, returning the payload and headers the provider stream would send. */
function proxied(
  handle: ModelHandle,
  options: Omit<ProviderStreamOptions, "apiKey">,
  payload: Payload,
): { payload: Payload; headers: Record<string, string | null> | undefined } {
  let headers: Record<string, string | null> | undefined;
  runProtocolProxyModel({
    resolved: {
      id: handle.ref,
      model: asModel(handle),
      apiKey: API_KEY,
      stream: (model, _context, streamOptions) => {
        headers = streamOptions?.headers;
        void streamOptions?.onPayload?.(payload, model);
        return {} as AssistantMessageEventStream;
      },
    },
    context: { messages: [] },
    options,
  });
  return { payload, headers };
}

describe("a proxied request to an adaptive Claude row (fixture)", () => {
  useFixtureCatalogue();

  it("sends the effort the caller asked for as adaptive thinking, not pi-ai's budget", () => {
    const always = fixtureModel("shape-always");
    const { payload, headers } = proxied(
      always,
      { thinkingEnabled: true, effort: "medium", temperature: 0.5 } as Omit<ProviderStreamOptions, "apiKey">,
      { thinking: { type: "enabled", budget_tokens: 1024 }, temperature: 0.5 },
    );
    expect(payload).toEqual({
      thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      output_config: { effort: "medium" },
    });
    expect(headers?.["anthropic-beta"]).toBe(`interleaved-thinking-2025-05-14,${BINDING_BETA}`);
  });

  it("leaves thinking as the caller built it when no effort was asked for, and still strips a refused temperature", () => {
    const { payload, headers } = proxied(fixtureModel("shape-disabled"), { temperature: 0.5 }, { temperature: 0.5 });
    expect(payload).toEqual({});
    expect(headers).toBeUndefined();
  });

  it("sends a forced tool choice the row refuses as auto", () => {
    const { payload } = proxied(
      fixtureModel("shape-between"),
      {},
      { tool_choice: { type: "tool", name: "lookup" }, tools: [{ name: "lookup", input_schema: { type: "object" } }] },
    );
    expect(payload.tool_choice).toEqual({ type: "auto" });
  });

  it("sends any other model's request as the caller built it", () => {
    const input = { thinking: { type: "enabled", budget_tokens: 1024 }, temperature: 0.5 };
    expect(proxied(fixtureModel("api-flagship"), { temperature: 0.5 }, structuredClone(input)).payload).toEqual(input);
  });
});

describe("what the proxies read from the row before they send (fixture)", () => {
  useFixtureCatalogue();
  const context = (): Context => ({
    messages: [],
    tools: [
      { name: "lookup", description: "", parameters: { type: "object", properties: {} } },
      { name: "other", description: "", parameters: { type: "object", properties: {} } },
    ] as Context["tools"],
  });

  it("names a forced tool choice the row refuses, and narrows the tools to the one named", () => {
    const refusing = asModel(fixtureModel("shape-between"));
    const taking = asModel(fixtureModel("shape-disabled"));
    const named = { type: "function" as const, name: "lookup" };
    expect(forcedToolChoiceRefused(refusing, named)).toBe(true);
    expect(forcedToolChoiceRefused(refusing, "required")).toBe(true);
    expect(forcedToolChoiceRefused(refusing, "auto")).toBe(false);
    expect(forcedToolChoiceRefused(taking, named)).toBe(false);
    expect(narrowToolsForRefusedChoice(refusing, named, context()).tools?.map((tool) => tool.name)).toEqual(["lookup"]);
    // Unchanged where the row takes the choice, for `required`, and when the named tool is not there.
    expect(narrowToolsForRefusedChoice(taking, named, context()).tools).toHaveLength(2);
    expect(narrowToolsForRefusedChoice(refusing, "required", context()).tools).toHaveLength(2);
    expect(narrowToolsForRefusedChoice(refusing, { type: "function", name: "missing" }, context()).tools).toHaveLength(
      2,
    );
  });

  it("says when a sampling parameter the caller set is one the row refuses", () => {
    const refusing = asModel(fixtureModel("shape-between"));
    expect(samplingParamRefused(refusing, "temperature", 0.3)).toBe(true);
    expect(samplingParamRefused(refusing, "temperature", undefined)).toBe(false);
    expect(samplingParamRefused(asModel(fixtureModel("shape-budget")), "temperature", 0.3)).toBe(false);
  });
});

describe("a proxied request that ends on an assistant turn (local-ai #8)", () => {
  useFixtureCatalogue();

  const stream = () => ({}) as AssistantMessageEventStream;
  const run = (handle: ModelHandle, messages: Context["messages"]) =>
    runProtocolProxyModel({
      resolved: { id: handle.ref, model: asModel(handle), apiKey: API_KEY, stream },
      context: { messages },
      options: {},
    });
  const user = { role: "user" as const, content: "hello", timestamp: 1 };
  const assistant = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "The answer is" }],
    api: "anthropic-messages" as const,
    provider: "p",
    model: "m",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: 2,
  };

  it("is refused with a 400 that names the prefill on an anthropic-messages row, before anything is sent", () => {
    let error: unknown;
    try {
      run(fixtureModel("shape-always"), [user, assistant] as Context["messages"]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ProtocolRequestError);
    expect((error as ProtocolRequestError).status).toBe(400);
    expect((error as ProtocolRequestError).message).toBe(PREFILL_REFUSAL);
  });

  it("is sent as built when it ends on a user turn, and on a row reached over another API", () => {
    expect(() => run(fixtureModel("shape-always"), [user, assistant, user] as Context["messages"])).not.toThrow();
    expect(() => run(fixtureModel("api-flagship"), [user, assistant] as Context["messages"])).not.toThrow();
  });
});

describe("a proxied request to an Amazon Bedrock row (shipped catalogue)", () => {
  const BEDROCK_KEY = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture

  /** Runs a Bedrock request as the proxies do, after applyReasoningEffort, returning the Converse payload sent. */
  function proxiedBedrock(id: string, effort: "low" | "medium" | "high" | undefined): Payload {
    const row = curatedRowsForProvider("amazon-bedrock").find((candidate) => candidate.id === id);
    if (!row) {
      throw new Error(`no Bedrock row ${id}`);
    }
    const model = {
      ...toModelDefinition(row),
      provider: "amazon-bedrock",
      api: "bedrock-converse-stream",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    } as unknown as Model<Api>;
    const options: ProviderStreamOptions = { maxTokens: 500 };
    applyReasoningEffort(options, model.api, effort);
    const payload: Payload = {
      modelId: id,
      messages: [{ role: "user", content: [{ text: "hi" }] }],
      inferenceConfig: { maxTokens: 500 },
    };
    runProtocolProxyModel({
      resolved: {
        id: `amazon-bedrock/${id}`,
        model,
        apiKey: BEDROCK_KEY, // secret-scan-ok: fake fixture
        stream: (streamModel, _context, streamOptions) => {
          void streamOptions?.onPayload?.(payload, streamModel);
          return {} as AssistantMessageEventStream;
        },
      },
      context: { messages: [] },
      options,
    });
    return payload;
  }

  it("sends the caller's effort in each family's own field", () => {
    expect(proxiedBedrock("global.anthropic.claude-opus-5-5", "medium").additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "medium" },
    });
    expect(proxiedBedrock("global.zai.glm-5.3", "low").additionalModelRequestFields).toEqual({
      reasoning_effort: "low",
    });
    expect(proxiedBedrock("global.amazon.nova-2-lite-v1:0", "medium").additionalModelRequestFields).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" },
    });
    expect(proxiedBedrock("deepseek.v3.2", "high").additionalModelRequestFields).toBeUndefined();
  });

  it("sends the row's least reasoning when the caller asked for none, never its default, and keeps max_tokens", () => {
    const nova = proxiedBedrock("global.amazon.nova-2-lite-v1:0", undefined);
    expect(nova.additionalModelRequestFields).toEqual({ reasoningConfig: { type: "disabled" } });
    expect(nova.inferenceConfig).toEqual({ maxTokens: 500 });
    // GLM always reasons: its least is low, not its default max.
    expect(proxiedBedrock("global.zai.glm-5.3", undefined).additionalModelRequestFields).toEqual({
      reasoning_effort: "low",
    });
    // Haiku 5.5 can switch thinking off.
    const haiku = curatedRowsForProvider("amazon-bedrock").find(
      (row) => row.id === "global.anthropic.claude-haiku-5-5",
    )!;
    expect(proxiedBedrock(haiku.id, undefined).additionalModelRequestFields).toEqual({
      thinking: { type: haiku.thinkingOff?.type },
    });
  });

  it("sends Nova's high, and drops max_tokens, only when the caller asked for high", () => {
    const nova = proxiedBedrock("global.amazon.nova-2-lite-v1:0", "high");
    expect(nova.additionalModelRequestFields).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
    });
    expect(nova.inferenceConfig).toBeUndefined();
  });
});
