import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "./moonshot-stream-wrappers.js";

type MoonshotThinkingType = "enabled" | "disabled";

function patchMoonshotPayload(params: {
  modelId: string;
  provider?: string;
  thinkingType?: MoonshotThinkingType;
  payload?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload = params.payload ?? {};
  const underlying: StreamFn = (model, _context, options) => {
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createMoonshotThinkingWrapper(underlying, params.thinkingType);
  void wrapped(
    {
      api: "openai-completions",
      provider: params.provider ?? "moonshot",
      id: params.modelId,
    } as Model<"openai-completions">,
    { messages: [] } as Context,
    {},
  );
  return payload;
}

const PINNED_TOOL_CHOICE = { type: "function", function: { name: "exec" } } as const;
// Every curated Kimi API row is always-on today, so the disable-capable branch
// is reached only through ids the catalogue does not carry (self-hosted and
// Ollama Cloud Kimi endpoints). These tests keep that branch pinned so a
// re-curated off-capable row, or a new uncurated endpoint, still behaves.
const UNCURATED_MODEL = "kimi-k2.7-selfhosted";
const ALWAYS_ON_MODELS = ["kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k3"];

describe("moonshot thinking wrapper", () => {
  it("writes the resolved thinking type when the model may be disabled", () => {
    expect(
      patchMoonshotPayload({ modelId: UNCURATED_MODEL, thinkingType: "enabled" }).thinking,
    ).toEqual({ type: "enabled" });
    expect(
      patchMoonshotPayload({ modelId: UNCURATED_MODEL, thinkingType: "disabled" }).thinking,
    ).toEqual({ type: "disabled" });
  });

  // Regression: always-on rows 400 with "invalid thinking: only type=enabled is
  // allowed for this model". EffortSpec carries "off" in `levels` only when
  // reasoning can genuinely be switched off, so the catalogue is the authority
  // and no payload may carry disabled for these rows -- whether the disable
  // came from the resolved level or was already sitting on the payload.
  it.each(ALWAYS_ON_MODELS)("never sends a disabled payload for always-on %s", (modelId) => {
    expect(patchMoonshotPayload({ modelId, thinkingType: "disabled" }).thinking).toBeUndefined();
    expect(
      patchMoonshotPayload({ modelId, payload: { thinking: { type: "disabled" } } }).thinking,
    ).toBeUndefined();
  });

  // Moonshot refuses thinking together with a pinned tool choice. Which side
  // gives depends on the model: where thinking can be switched off, turning it
  // off honours the pin; an always-on row must keep thinking and relax the pin,
  // because disabling would 400 the whole turn.
  it("disables thinking for a pinned tool choice when the model allows it", () => {
    const payload = patchMoonshotPayload({
      modelId: UNCURATED_MODEL,
      thinkingType: "enabled",
      payload: { tool_choice: { ...PINNED_TOOL_CHOICE } },
    });
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload.tool_choice).toEqual(PINNED_TOOL_CHOICE);
  });

  it.each(ALWAYS_ON_MODELS)(
    "relaxes a pinned tool choice instead of disabling always-on %s",
    (modelId) => {
      const payload = patchMoonshotPayload({
        modelId,
        thinkingType: "enabled",
        payload: { tool_choice: { ...PINNED_TOOL_CHOICE } },
      });
      expect(payload.thinking).toEqual({ type: "enabled" });
      expect(payload.tool_choice).toBe("auto");
    },
  );

  it("relaxes tool_choice=required on every model, thinking untouched", () => {
    for (const modelId of [UNCURATED_MODEL, "kimi-k2.7-code"]) {
      const payload = patchMoonshotPayload({
        modelId,
        thinkingType: "enabled",
        payload: { tool_choice: "required" },
      });
      expect(payload.tool_choice).toBe("auto");
      expect(payload.thinking).toEqual({ type: "enabled" });
    }
  });

  it("leaves compatible tool choices alone", () => {
    for (const toolChoice of ["auto", "none", undefined]) {
      const payload = patchMoonshotPayload({
        modelId: "kimi-k2.7-code",
        thinkingType: "enabled",
        payload: toolChoice === undefined ? {} : { tool_choice: toolChoice },
      });
      expect(payload.thinking).toEqual({ type: "enabled" });
      expect(payload.tool_choice).toBe(toolChoice);
    }
  });

  // The Ollama Cloud Kimi variants reach this wrapper under their own provider
  // id, where the Kimi API catalogue rows do not apply.
  it("treats an uncurated provider/model pair as unknown, not always-on", () => {
    const payload = patchMoonshotPayload({
      modelId: "kimi-k2.7:cloud",
      provider: "ollama",
      thinkingType: "disabled",
    });
    expect(payload.thinking).toEqual({ type: "disabled" });
  });
});

describe("resolveMoonshotThinkingType", () => {
  it("maps the think level, with configured thinking winning", () => {
    expect(
      resolveMoonshotThinkingType({ configuredThinking: undefined, thinkingLevel: "off" }),
    ).toBe("disabled");
    expect(
      resolveMoonshotThinkingType({ configuredThinking: undefined, thinkingLevel: "adaptive" }),
    ).toBe("enabled");
    expect(
      resolveMoonshotThinkingType({ configuredThinking: undefined, thinkingLevel: "high" }),
    ).toBe("enabled");
    expect(resolveMoonshotThinkingType({ configuredThinking: false, thinkingLevel: "high" })).toBe(
      "disabled",
    );
    expect(resolveMoonshotThinkingType({ configuredThinking: { type: "enabled" } })).toBe(
      "enabled",
    );
    expect(resolveMoonshotThinkingType({ configuredThinking: undefined })).toBeUndefined();
  });
});
