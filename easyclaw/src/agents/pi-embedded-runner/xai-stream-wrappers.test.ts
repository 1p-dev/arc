import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, ProviderHeaders } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { curatedEffortSpec } from "../../catalog/curated-models.js";
import {
  createXaiEffortWrapper,
  createXaiFastModeWrapper,
  createXaiPromptCacheAffinityWrapper,
} from "./xai-stream-wrappers.js";

function captureWrappedHeaders(params: {
  api?: "openai-completions" | "openai-responses";
  provider?: string;
  sessionId?: string;
  headers?: Record<string, string>;
  modelHeaders?: Record<string, string>;
}): ProviderHeaders | undefined {
  let capturedHeaders: ProviderHeaders | undefined;
  const baseStreamFn: StreamFn = (_model, _context, options) => {
    capturedHeaders = options?.headers;
    return {} as ReturnType<StreamFn>;
  };

  const wrapped = createXaiPromptCacheAffinityWrapper(baseStreamFn);
  void wrapped(
    {
      api: params.api ?? "openai-completions",
      provider: params.provider ?? "xai",
      id: "grok-4.5",
      headers: params.modelHeaders,
    } as Model<"openai-completions">,
    { messages: [] } as Context,
    {
      sessionId: params.sessionId,
      headers: params.headers,
    },
  );

  return capturedHeaders;
}

describe("xai prompt cache affinity wrapper", () => {
  it("sets the stable session header while preserving caller headers", () => {
    expect(
      captureWrappedHeaders({
        sessionId: " session-123 ",
        headers: {
          "X-Custom": "1",
        },
      }),
    ).toEqual({
      "X-Custom": "1",
      "x-grok-conv-id": "session-123",
    });
  });

  it("preserves an explicit conversation ID case-insensitively", () => {
    expect(
      captureWrappedHeaders({
        sessionId: "session-123",
        headers: {
          "X-Custom": "1",
          "X-Grok-Conv-Id": "application-session",
        },
      }),
    ).toEqual({
      "X-Custom": "1",
      "X-Grok-Conv-Id": "application-session",
    });

    expect(
      captureWrappedHeaders({
        sessionId: "session-123",
        modelHeaders: { "X-Grok-Conv-Id": "configured-session" },
        headers: { "X-Custom": "1" },
      }),
    ).toEqual({ "X-Custom": "1" });
  });

  it("does not add the header without an xAI Chat Completions session", () => {
    expect(captureWrappedHeaders({ headers: { "X-Custom": "1" } })).toEqual({
      "X-Custom": "1",
    });
    expect(
      captureWrappedHeaders({
        provider: "openai",
        sessionId: "session-123",
        headers: { "X-Custom": "1" },
      }),
    ).toEqual({ "X-Custom": "1" });
    expect(
      captureWrappedHeaders({
        api: "openai-responses",
        sessionId: "session-123",
        headers: { "X-Custom": "1" },
      }),
    ).toEqual({ "X-Custom": "1" });
  });
});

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
  // grok-4.3 was removed from the catalogue; grok-4.6 is the adjustable row now,
  // and no xai row still offers an "off"/"none" effort level, so that case is
  // gone rather than moved.
  it("sends reasoning_effort per level on grok-4.6", () => {
    expect(patchXaiPayload({ modelId: "grok-4.6", thinkingLevel: "high" }).reasoning_effort).toBe(
      "high",
    );
    // xhigh/max clamp to the model's ceiling; minimal never crosses into off.
    expect(patchXaiPayload({ modelId: "grok-4.6", thinkingLevel: "max" }).reasoning_effort).toBe(
      "high",
    );
    expect(
      patchXaiPayload({ modelId: "grok-4.6", thinkingLevel: "minimal" }).reasoning_effort,
    ).toBe("low");
  });

  // #189: a non-reasoning Grok has the derived spec levels ["off"] -- no
  // reasoning surface at all. Sending reasoning_effort (even "none") makes xAI
  // reject the request with 400 "does not support parameter reasoningEffort".
  // The Providers > Test probe runs at thinkingLevel "off", so it hit this
  // every time.
  it("never sends reasoning_effort to a non-reasoning Grok variant", () => {
    const nonReasoning = "grok-4.20-0309-non-reasoning";
    for (const level of [undefined, "off", "low", "high", "max"]) {
      const payload = patchXaiPayload({ modelId: nonReasoning, thinkingLevel: level });
      expect(payload).not.toHaveProperty("reasoning_effort");
    }
  });

  it("strips a reasoning_effort an upstream layer already set on a non-reasoning Grok", () => {
    const payload = patchXaiPayload({
      modelId: "grok-4.20-0309-non-reasoning",
      thinkingLevel: "off",
      payload: { reasoning_effort: "none" },
    });
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  // Siblings are unaffected -- the fix keys on the model's own effort surface,
  // never on an id substring. The 4.20 REASONING variant is always-on adaptive
  // (levels ["adaptive"]), so it correctly sends no param either; the model
  // that must still receive one is a genuinely adjustable row like grok-4.6.
  it("leaves the other Grok variants' payloads unchanged", () => {
    expect(
      patchXaiPayload({ modelId: "grok-4.20-0309-reasoning", thinkingLevel: "high" }),
    ).not.toHaveProperty("reasoning_effort");
    expect(patchXaiPayload({ modelId: "grok-4.6", thinkingLevel: "high" }).reasoning_effort).toBe(
      "high",
    );
  });

  it("defaults to the catalogue default when no level is set", () => {
    // Reads the catalogue rather than naming a level: which rung a family starts
    // at is a product decision, and the claim here is that the wrapper carries
    // WHATEVER the catalogue says onto the wire.
    expect(patchXaiPayload({ modelId: "grok-4.6" }).reasoning_effort).toBe(
      curatedEffortSpec("xai", "grok-4.6")?.default,
    );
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
