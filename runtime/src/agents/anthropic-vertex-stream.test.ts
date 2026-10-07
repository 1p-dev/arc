import type { Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const streamAnthropicMock = vi.fn<(model: unknown, context: unknown, options: unknown) => symbol>(() =>
    Symbol("anthropic-vertex-stream"),
  );
  const anthropicVertexCtorMock = vi.fn();

  return {
    streamAnthropicMock,
    anthropicVertexCtorMock,
  };
});

vi.mock("./pi-api-registry.js", () => {
  return {
    streamAnthropic: (model: unknown, context: unknown, options: unknown) =>
      hoisted.streamAnthropicMock(model, context, options),
  };
});

vi.mock("@anthropic-ai/vertex-sdk", () => ({
  AnthropicVertex: vi.fn(function MockAnthropicVertex(options: unknown) {
    hoisted.anthropicVertexCtorMock(options);
    return { options };
  }),
}));

import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { curatedEffortSpec } from "../catalog/curated-models.js";
import { resolveAnthropicVertexRegion, resolveAnthropicVertexRegionFromBaseUrl } from "./anthropic-vertex-provider.js";
import { createAnthropicVertexStreamFn, createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";

/** A Vertex row's id, for the cases that exercise plumbing rather than a model's facts. */
const vertexModelId = () => realCatalogue.recommended("anthropic-vertex").id;

function makeModel(params: { id: string; maxTokens?: number; provider?: string }): Model<"anthropic-messages"> {
  return {
    id: params.id,
    api: "anthropic-messages",
    provider: params.provider ?? "anthropic-vertex",
    ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
  } as Model<"anthropic-messages">;
}

describe("createAnthropicVertexStreamFn", () => {
  beforeEach(() => {
    hoisted.streamAnthropicMock.mockClear();
    hoisted.anthropicVertexCtorMock.mockClear();
  });

  it("omits projectId when ADC credentials are used without an explicit project", () => {
    const streamFn = createAnthropicVertexStreamFn(undefined, "global");

    void streamFn(makeModel({ id: vertexModelId(), maxTokens: 128000 }), { messages: [] }, {});

    expect(hoisted.anthropicVertexCtorMock).toHaveBeenCalledWith({
      region: "global",
    });
  });

  it("passes an explicit baseURL through to the Vertex client", () => {
    const streamFn = createAnthropicVertexStreamFn(
      "vertex-project",
      "us-east5",
      "https://proxy.example.test/vertex/v1",
    );

    void streamFn(makeModel({ id: vertexModelId(), maxTokens: 128000 }), { messages: [] }, {});

    expect(hoisted.anthropicVertexCtorMock).toHaveBeenCalledWith({
      projectId: "vertex-project",
      region: "us-east5",
      baseURL: "https://proxy.example.test/vertex/v1",
    });
  });

  it("defaults maxTokens to the model limit instead of the old 32000 cap", () => {
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5");
    const model = makeModel({ id: vertexModelId(), maxTokens: 128000 });

    void streamFn(model, { messages: [] }, {});

    expect(hoisted.streamAnthropicMock).toHaveBeenCalledWith(
      model,
      { messages: [] },
      expect.objectContaining({
        maxTokens: 128000,
      }),
    );
  });

  it("clamps explicit maxTokens to the selected model limit", () => {
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5");
    const model = makeModel({ id: vertexModelId(), maxTokens: 128000 });

    void streamFn(model, { messages: [] }, { maxTokens: 999999 });

    expect(hoisted.streamAnthropicMock).toHaveBeenCalledWith(
      model,
      { messages: [] },
      expect.objectContaining({
        maxTokens: 128000,
      }),
    );
  });

  it("sends an adaptive row its effort level, clamped to the levels the row accepts", () => {
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5");
    const row = realCatalogue.where(
      "an adaptive anthropic-vertex row that takes xhigh and not minimal",
      (candidate) =>
        candidate.provider === "anthropic-vertex" &&
        candidate.effort?.adaptive === true &&
        candidate.effort.levels.includes("xhigh") &&
        !candidate.effort.levels.includes("minimal"),
    );
    const model = makeModel({ id: row.id, maxTokens: 64000 });

    void streamFn(model, { messages: [] }, { reasoning: "xhigh" });
    expect(hoisted.streamAnthropicMock).toHaveBeenLastCalledWith(
      model,
      { messages: [] },
      expect.objectContaining({ thinkingEnabled: true, effort: "xhigh" }),
    );

    // minimal is not one of the row's levels, so it clamps up to the lowest one.
    void streamFn(model, { messages: [] }, { reasoning: "minimal" });
    expect(hoisted.streamAnthropicMock).toHaveBeenLastCalledWith(
      model,
      { messages: [] },
      expect.objectContaining({ thinkingEnabled: true, effort: curatedEffortSpec(row.provider, row.id)?.levels[0] }),
    );
  });

  it("omits maxTokens when neither the model nor request provide a finite limit", () => {
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5");
    const model = makeModel({ id: vertexModelId() });

    void streamFn(model, { messages: [] }, { maxTokens: Number.NaN });

    expect(hoisted.streamAnthropicMock).toHaveBeenCalledWith(
      model,
      { messages: [] },
      expect.not.objectContaining({
        maxTokens: expect.anything(),
      }),
    );
  });
});

// No shipped Vertex row is budget-era any more, so the row without adaptive thinking is the fixture's.
describe("createAnthropicVertexStreamFn on a row without adaptive thinking", () => {
  useFixtureCatalogue();
  beforeEach(() => {
    hoisted.streamAnthropicMock.mockClear();
    hoisted.anthropicVertexCtorMock.mockClear();
  });

  it("gives a row without adaptive thinking a thinking budget, not an effort level", () => {
    const streamFn = createAnthropicVertexStreamFn("vertex-project", "us-east5");
    const row = fixtureModel("shape-budget");
    const model = makeModel({ id: row.id, provider: row.provider, maxTokens: 64000 });

    void streamFn(model, { messages: [] }, { reasoning: "high" });
    const options = hoisted.streamAnthropicMock.mock.lastCall?.[2] as {
      effort?: unknown;
      thinkingBudgetTokens?: unknown;
    };
    expect(options).toMatchObject({ thinkingEnabled: true, thinkingBudgetTokens: 10000 });
    expect(options.effort).toBeUndefined();
  });
});

describe("resolveAnthropicVertexRegionFromBaseUrl", () => {
  it("accepts well-formed regional env values", () => {
    expect(
      resolveAnthropicVertexRegion({
        GOOGLE_CLOUD_LOCATION: "us-east1",
      } as NodeJS.ProcessEnv),
    ).toBe("us-east1");
  });

  it("falls back to the default region for malformed env values", () => {
    expect(
      resolveAnthropicVertexRegion({
        GOOGLE_CLOUD_LOCATION: "us-central1.attacker.example",
      } as NodeJS.ProcessEnv),
    ).toBe("global");
  });

  it("parses regional Vertex endpoints", () => {
    expect(resolveAnthropicVertexRegionFromBaseUrl("https://europe-west4-aiplatform.googleapis.com")).toBe(
      "europe-west4",
    );
  });

  it("treats the global Vertex endpoint as global", () => {
    expect(resolveAnthropicVertexRegionFromBaseUrl("https://aiplatform.googleapis.com")).toBe("global");
  });
});

describe("createAnthropicVertexStreamFnForModel", () => {
  beforeEach(() => {
    hoisted.anthropicVertexCtorMock.mockClear();
  });

  it("derives project and region from the model and env", () => {
    const streamFn = createAnthropicVertexStreamFnForModel(
      { baseUrl: "https://europe-west4-aiplatform.googleapis.com" },
      { GOOGLE_CLOUD_PROJECT_ID: "vertex-project" } as NodeJS.ProcessEnv,
    );

    void streamFn(makeModel({ id: vertexModelId(), maxTokens: 64000 }), { messages: [] }, {});

    expect(hoisted.anthropicVertexCtorMock).toHaveBeenCalledWith({
      projectId: "vertex-project",
      region: "europe-west4",
      baseURL: "https://europe-west4-aiplatform.googleapis.com/v1",
    });
  });

  it("preserves explicit custom provider base URLs", () => {
    const streamFn = createAnthropicVertexStreamFnForModel({ baseUrl: "https://proxy.example.test/custom-root/v1" }, {
      GOOGLE_CLOUD_PROJECT_ID: "vertex-project",
    } as NodeJS.ProcessEnv);

    void streamFn(makeModel({ id: vertexModelId(), maxTokens: 64000 }), { messages: [] }, {});

    expect(hoisted.anthropicVertexCtorMock).toHaveBeenCalledWith({
      projectId: "vertex-project",
      region: "global",
      baseURL: "https://proxy.example.test/custom-root/v1",
    });
  });

  it("adds /v1 for path-prefixed custom provider base URLs", () => {
    const streamFn = createAnthropicVertexStreamFnForModel({ baseUrl: "https://proxy.example.test/custom-root" }, {
      GOOGLE_CLOUD_PROJECT_ID: "vertex-project",
    } as NodeJS.ProcessEnv);

    void streamFn(makeModel({ id: vertexModelId(), maxTokens: 64000 }), { messages: [] }, {});

    expect(hoisted.anthropicVertexCtorMock).toHaveBeenCalledWith({
      projectId: "vertex-project",
      region: "global",
      baseURL: "https://proxy.example.test/custom-root/v1",
    });
  });
});
