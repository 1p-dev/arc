import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { createXaiEffortWrapper, createXaiFastModeWrapper } from "./xai-stream-wrappers.js";

function captureWrappedModelId(params: { modelId: string; fastMode: boolean }): string {
  let capturedModelId = "";
  const baseStreamFn: StreamFn = (model) => {
    capturedModelId = model.id;
    return {} as ReturnType<StreamFn>;
  };

  const wrapped = createXaiFastModeWrapper(baseStreamFn, params.fastMode);
  void wrapped(
    {
      api: "openai-completions",
      provider: "xai",
      id: params.modelId,
    } as Model<"openai-completions">,
    { messages: [] } as Context,
    {},
  );

  return capturedModelId;
}

describe("xai fast mode wrapper", () => {
  it("rewrites Grok 3 models to fast variants", () => {
    expect(captureWrappedModelId({ modelId: "grok-3", fastMode: true })).toBe("grok-3-fast");
    expect(captureWrappedModelId({ modelId: "grok-3-mini", fastMode: true })).toBe(
      "grok-3-mini-fast",
    );
  });

  it("leaves unsupported or disabled models unchanged", () => {
    expect(captureWrappedModelId({ modelId: "grok-3-fast", fastMode: true })).toBe("grok-3-fast");
    expect(captureWrappedModelId({ modelId: "grok-3", fastMode: false })).toBe("grok-3");
  });
});

function patchXaiPayload(params: {
  modelId: string;
  thinkingLevel?: string;
  payload?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload = params.payload ?? {};
  const underlying: StreamFn = (model, _context, options) => {
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createXaiEffortWrapper(underlying, params.thinkingLevel);
  void wrapped(
    {
      api: "openai-completions",
      provider: "xai",
      id: params.modelId,
    } as Model<"openai-completions">,
    { messages: [] } as Context,
    {},
  );
  return payload;
}

describe("xai effort wrapper", () => {
  it("sends reasoning_effort per level on grok-4.3", () => {
    expect(patchXaiPayload({ modelId: "grok-4.3", thinkingLevel: "high" }).reasoning_effort).toBe(
      "high",
    );
    expect(patchXaiPayload({ modelId: "grok-4.3", thinkingLevel: "off" }).reasoning_effort).toBe(
      "none",
    );
    // xhigh/max clamp to the model's ceiling; minimal never crosses into off.
    expect(patchXaiPayload({ modelId: "grok-4.3", thinkingLevel: "max" }).reasoning_effort).toBe(
      "high",
    );
    expect(
      patchXaiPayload({ modelId: "grok-4.3", thinkingLevel: "minimal" }).reasoning_effort,
    ).toBe("low");
  });

  it("defaults to the catalogue default when no level is set", () => {
    expect(patchXaiPayload({ modelId: "grok-4.3" }).reasoning_effort).toBe("low");
  });

  it("never sends the param to always-on grok-build (and strips strays)", () => {
    const payload = patchXaiPayload({
      modelId: "grok-build-0.1",
      thinkingLevel: "high",
      payload: { reasoning_effort: "high" },
    });
    expect(payload.reasoning_effort).toBeUndefined();
  });

  it("leaves uncurated xai ids untouched", () => {
    const payload = patchXaiPayload({ modelId: "grok-9-mystery", thinkingLevel: "high" });
    expect(payload.reasoning_effort).toBeUndefined();
  });
});
