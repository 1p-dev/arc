import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createZaiEffortWrapper } from "./zai-stream-wrappers.js";

function patchZaiPayload(params: {
  modelId: string;
  thinkingLevel?: string;
  payload?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload = params.payload ?? {};
  const underlying: StreamFn = (model, _context, options) => {
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createZaiEffortWrapper(underlying, params.thinkingLevel);
  void wrapped(
    {
      api: "openai-completions",
      provider: "zai",
      id: params.modelId,
    } as Model<"openai-completions">,
    { messages: [] } as Context,
    {},
  );
  return payload;
}

describe("zai effort wrapper", () => {
  it("sends reasoning_effort tiers on glm-5.2", () => {
    expect(patchZaiPayload({ modelId: "glm-5.2", thinkingLevel: "max" }).reasoning_effort).toBe(
      "max",
    );
    expect(patchZaiPayload({ modelId: "glm-5.2", thinkingLevel: "high" }).reasoning_effort).toBe(
      "high",
    );
    // xhigh snaps up to max; medium snaps to high.
    expect(patchZaiPayload({ modelId: "glm-5.2", thinkingLevel: "xhigh" }).reasoning_effort).toBe(
      "max",
    );
    expect(patchZaiPayload({ modelId: "glm-5.2", thinkingLevel: "medium" }).reasoning_effort).toBe(
      "high",
    );
  });

  it("omits the param for adaptive and off (enable_thinking handles off)", () => {
    expect(
      patchZaiPayload({
        modelId: "glm-5.2",
        thinkingLevel: "adaptive",
        payload: { reasoning_effort: "high" },
      }).reasoning_effort,
    ).toBeUndefined();
    expect(
      patchZaiPayload({ modelId: "glm-5.2", thinkingLevel: "off" }).reasoning_effort,
    ).toBeUndefined();
  });

  it("leaves binary GLMs and uncurated ids untouched", () => {
    expect(
      patchZaiPayload({ modelId: "glm-5", thinkingLevel: "high" }).reasoning_effort,
    ).toBeUndefined();
    expect(
      patchZaiPayload({ modelId: "glm-4.7", thinkingLevel: "max" }).reasoning_effort,
    ).toBeUndefined();
    expect(
      patchZaiPayload({ modelId: "glm-9-future", thinkingLevel: "high" }).reasoning_effort,
    ).toBeUndefined();
  });
});
