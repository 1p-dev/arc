import type { Api, AssistantMessageEventStream, Context, Model, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import { toModelDefinition } from "../catalog/curated-models.js";
import { runProtocolProxyModel } from "./protocol-proxy-inference.js";
import { forcedToolChoiceRefused, narrowToolsForRefusedChoice, samplingParamRefused } from "./protocol-proxy-shared.js";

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
