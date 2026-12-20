import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue, type ModelHandle } from "../../../test/helpers/models.js";
import {
  clampEffortLevel,
  curatedAnthropicAdaptiveThinking,
  curatedEffortSpec,
  curatedRequestShape,
  curatedThinkingBindingForModelId,
  type EffortLevel,
  toModelDefinition,
} from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import {
  planAnthropicThinking,
  resetAnthropicRequestShapeNotesForTest,
  shapeAnthropicPayload,
} from "./anthropic-request-shape.js";
import { bindsThinkingToPrefixStopgap, createAnthropicEffortWrapper } from "./anthropic-stream-wrappers.js";
import { log } from "./logger.js";

// The one Anthropic request shaper (anthropic-request-shape.ts): every
// Anthropic row's request at every effort is what it was before the row said
// how its request is shaped, and each field changes the request as the row says.

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const API_KEY = "sk-ant-api03-test-key"; // secret-scan-ok -- a fake test key
const OAUTH_TOKEN = "sk-ant-oat01-test-token"; // secret-scan-ok -- a fake test token

const LEVELS: Array<string | undefined> = [
  undefined,
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "adaptive",
];

type Payload = Record<string, unknown>;
type Sent = { payload: Payload; headers: Record<string, string | null> | undefined };

/** Runs the effort wrapper as pi-ai does, returning the payload and the headers it hands on. */
function send(
  model: { provider: string; id: string },
  thinkingLevel: string | undefined,
  payload: Payload,
  apiKey = API_KEY,
): Sent {
  let headers: Record<string, string | null> | undefined;
  const underlying: StreamFn = (m, _context, options) => {
    headers = options?.headers;
    options?.onPayload?.(payload, m);
    return {} as ReturnType<StreamFn>;
  };
  void createAnthropicEffortWrapper(underlying, thinkingLevel)(
    { api: "anthropic-messages", provider: model.provider, id: model.id } as Model<"anthropic-messages">,
    { messages: [] } as Context,
    { apiKey },
  );
  return { payload, headers };
}

function betas(headers: Record<string, string | null> | undefined): string[] {
  const value = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "anthropic-beta")?.[1];
  return value ? value.split(",") : [];
}

/**
 * The effort wrapper's payload rule before the row said how its request is
 * shaped (a88a85a63), frozen here as the proof's reference. It returns whether
 * the request carried the binding beta.
 */
function legacyPatch(provider: string, id: string, thinkingLevel: string | undefined, payload: Payload): boolean {
  // A row that says `thinkingBinding: "prefix"` binds as the field says, which is how a model the stopgap's id list
  // never named (Claude Haiku 5.5) gets the same request.
  const bindsThinking = (modelId: string) =>
    bindsThinkingToPrefixStopgap(modelId) || curatedRequestShape(provider, modelId)?.thinkingBinding === "prefix";
  const spec = curatedAnthropicAdaptiveThinking(provider, id) ? curatedEffortSpec(provider, id) : undefined;
  if (!spec || !spec.levels.includes("adaptive")) {
    if (!bindsThinking(id)) {
      return false;
    }
    const thinking = payload.thinking as { type?: unknown; display?: unknown } | undefined;
    if (thinking === undefined || thinking.type === "adaptive" || thinking.type === "enabled") {
      const display = thinking && typeof thinking.display === "string" ? { display: thinking.display } : {};
      payload.thinking = { type: "adaptive", ...display, block_binding: { prefix_mismatch_behavior: "drop_block" } };
      delete payload.temperature;
      delete payload.top_p;
      delete payload.top_k;
    }
    return true;
  }
  const level = clampEffortLevel((thinkingLevel ?? spec.default) as EffortLevel, spec);
  const binds = level !== "off" && level !== "minimal" && bindsThinking(id);
  const setEffort = (effort: EffortLevel | undefined) => {
    const existing =
      payload.output_config && typeof payload.output_config === "object" && !Array.isArray(payload.output_config)
        ? (payload.output_config as Payload)
        : {};
    if (effort) {
      payload.output_config = { ...existing, effort };
    } else {
      delete existing.effort;
      if (Object.keys(existing).length > 0) {
        payload.output_config = existing;
      } else {
        delete payload.output_config;
      }
    }
  };
  const dropSamplingParams = () => {
    delete payload.temperature;
    delete payload.top_p;
    delete payload.top_k;
  };
  if (level === "off") {
    delete payload.thinking;
    setEffort(undefined);
    // A row that declares `thinkingOff` sends its declared off setting (e.g.
    // Claude Opus 4.6's `{ type: "disabled" }`, even though its native default
    // is off), matching the thinkingOff contract in catalogue-format.ts and
    // dev-skills/models-runbook ("Request shape").
    const offType = curatedRequestShape(provider, id)?.thinkingOff?.type;
    if (offType || (spec.native === "adaptive" && spec.levels.includes("off"))) {
      payload.thinking = { type: offType ?? "disabled" };
      dropSamplingParams();
    }
    return false;
  }
  if (level === "minimal") {
    payload.thinking = { type: "disabled" };
    setEffort("low");
    dropSamplingParams();
    return false;
  }
  payload.thinking = {
    type: "adaptive",
    display: "summarized",
    ...(binds ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {}),
  };
  setEffort(level === "adaptive" ? undefined : level);
  dropSamplingParams();
  return binds;
}

/** Payloads as pi-ai builds them, with what a request may carry. */
const INPUTS: Array<() => Payload> = [
  () => ({ thinking: { type: "enabled", budget_tokens: 16384 }, temperature: 0.7 }),
  () => ({
    thinking: { type: "disabled" },
    temperature: 0.2,
    top_p: 0.9,
    top_k: 5,
    output_config: { effort: "high", format: { type: "json_schema" } },
    tool_choice: { type: "auto" },
    tools: [{ name: "lookup", input_schema: { type: "object" } }],
  }),
  () => ({}),
];

describe("the request shaper on the shipped catalogue", () => {
  it("sends every Anthropic row's request at every effort exactly as before the row said how", () => {
    const rows = realCatalogue.all().filter((handle) => handle.row.api === "anthropic-messages");
    expect(rows.length).toBeGreaterThan(0);
    let compared = 0;
    for (const handle of rows) {
      for (const level of LEVELS) {
        for (const input of INPUTS) {
          for (const apiKey of [API_KEY, OAUTH_TOKEN]) {
            const at = `${handle.ref} at ${level ?? "the default"}`;
            const expected = input();
            const legacyBinds = legacyPatch(handle.provider, handle.id, level, expected);
            const { payload, headers } = send(handle, level, input(), apiKey);
            expect(payload, at).toEqual(expected);
            if (legacyBinds) {
              expect(betas(headers), at).toContain(BINDING_BETA);
            } else {
              expect(headers, at).toBeUndefined();
            }
            compared += 1;
          }
        }
      }
    }
    // Every row, every level, every input, both credentials.
    expect(compared).toBe(rows.length * LEVELS.length * INPUTS.length * 2);
  });
});

describe("the request shaper, field by field (fixture)", () => {
  useFixtureCatalogue();
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetAnthropicRequestShapeNotesForTest();
    info = vi.spyOn(log, "info").mockImplementation(() => undefined);
  });
  afterEach(() => info.mockRestore());

  const between = () => fixtureModel("shape-between");
  const disabled = () => fixtureModel("shape-disabled");
  const always = () => fixtureModel("shape-always");
  const budget = () => fixtureModel("shape-budget");
  const history = () => ({
    temperature: 0.4,
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "sig" },
          { type: "redacted_thinking", data: "x" },
          { type: "text", text: "a note" },
          { type: "tool_use", id: "t1", name: "lookup", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
    ],
  });

  it("sends a between-tools off setting with no other thinking field, and no binding or beta", () => {
    const { payload, headers } = send(between(), "off", { thinking: { type: "enabled", budget_tokens: 1024 } });
    expect(payload).toEqual({ thinking: { type: "between_tools" } });
    expect(headers).toBeUndefined();
    expect(send(between(), "minimal", {}).payload).toEqual({
      thinking: { type: "between_tools" },
      output_config: { effort: "low" },
    });
  });

  it("sends a disabled off setting where the row says so", () => {
    expect(send(disabled(), "off", {}).payload).toEqual({ thinking: { type: "disabled" } });
    expect(send(disabled(), "minimal", {}).payload).toEqual({
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
    });
  });

  it("sends thinking disabled at off over an incoming thinking setting, with no effort or sampling controls", () => {
    // Claude Opus 4.6's shape, the one shipped Claude row with a disabled off setting until catalogue revision 236.
    for (const apiKey of [API_KEY, OAUTH_TOKEN]) {
      const { payload, headers } = send(
        disabled(),
        "off",
        {
          thinking: { type: "enabled", budget_tokens: 16384 },
          temperature: 0.7,
          top_p: 0.9,
          top_k: 5,
          output_config: { effort: "high", format: { type: "json_schema" } },
        },
        apiKey,
      );
      expect(payload).toEqual({
        thinking: { type: "disabled" },
        output_config: { format: { type: "json_schema" } },
      });
      expect(headers).toBeUndefined();
    }
  });

  it("holds an off setting's effort to its ceiling, and says so once", () => {
    const shape = curatedRequestShape(between().provider, between().id);
    const payload: Payload = {};
    shapeAnthropicPayload(payload, {
      ref: between().ref,
      plan: { kind: "off", type: "between_tools", effort: "xhigh", maxEffort: "high" },
      shape,
      binds: false,
    });
    expect(payload).toEqual({ thinking: { type: "between_tools" }, output_config: { effort: "high" } });
    expect(info).toHaveBeenCalledWith(
      `anthropic request shape: ${between().ref}: effort xhigh clamped to high, the highest its off setting accepts`,
    );
    // A level at or under the ceiling goes as it is.
    const kept: Payload = {};
    shapeAnthropicPayload(kept, {
      ref: between().ref,
      plan: { kind: "off", type: "between_tools", effort: "medium", maxEffort: "high" },
      shape,
      binds: false,
    });
    expect(kept.output_config).toEqual({ effort: "medium" });
  });

  it("strips the refused sampling parameters at every level, off included, and logs each once", () => {
    for (const level of LEVELS) {
      const { payload } = send(disabled(), level, { temperature: 0.4, top_p: 0.9, top_k: 5 });
      expect(
        Object.keys(payload).filter((key) => ["temperature", "top_p", "top_k"].includes(key)),
        level,
      ).toEqual([]);
    }
    const lines = (info.mock.calls as unknown[][])
      .map((call) => String(call[0]))
      .filter((line) => line.includes("left out"));
    expect(lines).toEqual([
      `anthropic request shape: ${disabled().ref}: temperature left out, which the model refuses`,
      `anthropic request shape: ${disabled().ref}: top_p left out, which the model refuses`,
      `anthropic request shape: ${disabled().ref}: top_k left out, which the model refuses`,
    ]);
  });

  it("strips a refused tool type and keeps every other tool", () => {
    const { payload } = send(between(), "high", {
      tools: [
        { type: "fixture_computer_20250101", name: "computer" },
        { name: "lookup", input_schema: { type: "object" } },
      ],
    });
    expect(payload.tools).toEqual([{ name: "lookup", input_schema: { type: "object" } }]);
    // A row that refuses no tool type keeps them all.
    const plain = send(disabled(), "high", { tools: [{ type: "fixture_computer_20250101", name: "computer" }] });
    expect(plain.payload.tools).toEqual([{ type: "fixture_computer_20250101", name: "computer" }]);
  });

  it("sends a forced tool choice as auto where the row refuses it, and as it is where the row takes it", () => {
    for (const choice of [{ type: "any" }, { type: "tool", name: "lookup", disable_parallel_tool_use: true }]) {
      expect(send(between(), "high", { tool_choice: choice }).payload.tool_choice).toEqual({
        type: "auto",
        ...(choice.type === "tool" ? { disable_parallel_tool_use: true } : {}),
      });
      expect(send(disabled(), "high", { tool_choice: choice }).payload.tool_choice).toEqual(choice);
    }
  });

  it("asks a binding row's adaptive requests to drop a changed prefix's blocks, with the beta", () => {
    for (const level of ["low", "high", "max", "adaptive"]) {
      const { payload, headers } = send(always(), level, {});
      expect(payload.thinking, level).toEqual({
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      });
      // The list pi-ai's own client sends, restated because the header replaces it, then the binding beta.
      expect(betas(headers), level).toEqual(["interleaved-thinking-2025-05-14", BINDING_BETA]);
    }
    // A row that does not bind asks for neither.
    const plain = send(disabled(), "high", {});
    expect(plain.payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(plain.headers).toBeUndefined();
  });

  it("replays none of a binding row's thinking blocks at its between-tools off setting", () => {
    const { payload, headers } = send(between(), "off", history());
    expect(payload.thinking).toEqual({ type: "between_tools" });
    expect((payload.messages as Array<{ content: Array<{ type: string }> }>)[1]?.content.map((b) => b.type)).toEqual([
      "text",
      "tool_use",
    ]);
    expect(headers).toBeUndefined();
    // Without a binding the history goes as it is.
    const plain = send(disabled(), "off", history());
    expect((plain.payload.messages as Array<{ content: unknown[] }>)[1]?.content).toHaveLength(4);
  });

  it("gives the between-tools row its whole shape at every level", () => {
    const expected: Record<string, Payload> = {
      default: {
        thinking: {
          type: "adaptive",
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
        output_config: { effort: "high" },
      },
      off: { thinking: { type: "between_tools" } },
      minimal: { thinking: { type: "between_tools" }, output_config: { effort: "low" } },
    };
    for (const level of LEVELS) {
      const { payload } = send(between(), level, {
        thinking: { type: "enabled", budget_tokens: 1024 },
        temperature: 0.7,
      });
      const want =
        expected[level ?? "default"] ??
        ({
          thinking: {
            type: "adaptive",
            display: "summarized",
            block_binding: { prefix_mismatch_behavior: "drop_block" },
          },
          ...(level === "adaptive" ? {} : { output_config: { effort: level } }),
        } as Payload);
      expect(payload, level ?? "default").toEqual(want);
    }
  });

  it("protects a custom provider's model through a curated row naming the same model", () => {
    const custom = { provider: "player-one-custom-anthropic-proxy", id: always().id };
    const { payload, headers } = send(custom, "high", {
      thinking: { type: "enabled", budget_tokens: 1024 },
      temperature: 0.2,
    });
    expect(payload).toEqual({
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    });
    expect(betas(headers)).toEqual(["interleaved-thinking-2025-05-14", BINDING_BETA]);
    // A gateway's spelling names the same model; a row that does not bind answers nothing.
    expect(curatedThinkingBindingForModelId(`player-one/${always().id}-20260301`)).toBe("prefix");
    expect(curatedThinkingBindingForModelId(disabled().id)).toBeUndefined();
    const other = send({ provider: "player-one-custom-anthropic-proxy", id: disabled().id }, "high", {
      temperature: 0.2,
    });
    expect(other).toEqual({ payload: { temperature: 0.2 }, headers: undefined });
  });

  it("leaves a budget-thinking row to pi-ai", () => {
    const input = { thinking: { type: "enabled", budget_tokens: 2048 }, temperature: 0.4 };
    expect(send(budget(), "high", structuredClone(input)).payload).toEqual(input);
  });
});

describe("the off plan for a row from a catalogue published before thinkingOff", () => {
  it("reads off by the rule the field replaced", () => {
    const adaptiveOn = { levels: ["off", "minimal", "low", "adaptive"], native: "adaptive", default: "low" } as const;
    const adaptiveOff = { levels: ["off", "low", "adaptive"], native: "off", default: "low" } as const;
    const shape = { refusedParams: [], refusedToolTypes: [], forcedToolChoice: true };
    expect(planAnthropicThinking("off", { ...adaptiveOn, levels: [...adaptiveOn.levels] }, shape)).toEqual({
      kind: "off",
      type: "disabled",
    });
    expect(planAnthropicThinking("off", { ...adaptiveOff, levels: [...adaptiveOff.levels] }, shape)).toEqual({
      kind: "omit",
    });
    expect(planAnthropicThinking("minimal", { ...adaptiveOn, levels: [...adaptiveOn.levels] }, shape)).toEqual({
      kind: "off",
      type: "disabled",
      effort: "low",
    });
  });

  it("drops sampling with a thinking mode when the row declares no refused parameters", () => {
    const payload: Payload = { temperature: 0.3 };
    shapeAnthropicPayload(payload, {
      ref: "player-one-fixture/pre-field",
      plan: { kind: "adaptive", effort: "low" },
      shape: { refusedParams: [], refusedToolTypes: [], forcedToolChoice: true },
      binds: false,
    });
    expect(payload.temperature).toBeUndefined();
    const omitted: Payload = { temperature: 0.3 };
    shapeAnthropicPayload(omitted, {
      ref: "player-one-fixture/pre-field",
      plan: { kind: "omit" },
      shape: { refusedParams: [], refusedToolTypes: [], forcedToolChoice: true },
      binds: false,
    });
    expect(omitted.temperature).toBe(0.3);
  });
});

/** The body pi-ai builds for a simple completion at `thinking`, after the completion's preparation. */
async function completionBody(handle: ModelHandle, thinking?: string): Promise<Payload> {
  const model = {
    ...toModelDefinition(handle.row),
    provider: handle.provider,
    baseUrl: "https://api.anthropic.com",
  } as unknown as Model<Api>;
  let body: Payload | undefined;
  const prepared = prepareModelForSimpleCompletion({
    model,
    ...(thinking ? { thinking: thinking as never } : {}),
  });
  const stream = streamSimple(
    prepared,
    { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
    {
      apiKey: API_KEY,
      maxTokens: 16,
      temperature: 0.3,
      ...(thinking && thinking !== "off" ? { reasoning: "low" as const } : {}),
      onPayload: (payload) => {
        body = payload as Payload;
        throw new Error("captured");
      },
    },
  );
  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") {
      break;
    }
  }
  if (!body) {
    throw new Error(`no body for ${handle.ref}`);
  }
  return body;
}

describe("a simple completion is shaped from the row, as a chat turn is (fixture)", () => {
  useFixtureCatalogue();

  it("sends the row's off setting when no level is asked for, and a refused temperature never", async () => {
    expect(await completionBody(fixtureModel("shape-between"))).toMatchObject({ thinking: { type: "between_tools" } });
    expect("temperature" in (await completionBody(fixtureModel("shape-between")))).toBe(false);
    expect((await completionBody(fixtureModel("shape-disabled"))).thinking).toEqual({ type: "disabled" });
  });

  it("runs an always-thinking row at its lowest level with no level asked for, and at the level asked for", async () => {
    const always = fixtureModel("shape-always");
    expect(await completionBody(always)).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
    });
    expect((await completionBody(always, "high")).output_config).toEqual({ effort: "high" });
  });

  it("leaves a budget-thinking row to pi-ai", async () => {
    const body = await completionBody(fixtureModel("shape-budget"), "high");
    expect((body.thinking as { type?: string }).type).toBe("enabled");
  });
});
