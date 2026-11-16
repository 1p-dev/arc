import { beforeEach, describe, expect, it, vi } from "vitest";

// Frank, 2026-11-16: a one-off call naming a model outside the routing asks first. Each tool an agent names a model
// or a provider in, for one call, asks the one gate (agents/one-call-model.ts) once, with the kind and the name it was
// given, and a refusal reaches the agent as the tool's answer with nothing called. The gate's own table is in
// one-call-model.test.ts; here it is a stand-in that refuses.

const gate = vi.hoisted(() => ({
  calls: [] as Array<{ kind: string; named: string }>,
}));

vi.mock("./one-call-model.js", () => ({
  decideOneCallModel: async (params: { kind: string; named: string }) => {
    gate.calls.push({ kind: params.kind, named: params.named });
    return { go: false, message: `GATE refused ${params.named} for ${params.kind}` };
  },
}));
vi.mock("../image-generation/image-kind.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../image-generation/image-kind.js")>()),
  imageGenerationKindOrder: () => ({
    routable: [],
    notRoutable: [],
    off: [],
    customised: false,
    candidates: [],
    passedOver: [],
  }),
}));
vi.mock("../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../judge/service.js")>()),
  judgementKindOrder: () => ({
    routable: [],
    notRoutable: [],
    off: [],
    customised: false,
    candidates: [],
    passedOver: [],
  }),
  judge: vi.fn(async () => {
    throw new Error("the judge must not be called when the gate refuses");
  }),
}));

const { createImageGenerateTool } = await import("./tools/image-generate-tool.js");
const { createDecideTool } = await import("./tools/decide-tool.js");

beforeEach(() => {
  gate.calls = [];
});

describe("the tools an agent names a model in for one call", () => {
  it("image_generate asks the gate for making images before any provider, and throws its refusal", async () => {
    const tool = createImageGenerateTool({ config: {}, sessionKey: "agent:main:aa:1", runId: "r1" });
    await expect(
      tool.execute("call", { prompt: "a lighthouse", model: "xai/grok-imagine" }, undefined, undefined),
    ).rejects.toThrow("GATE refused xai/grok-imagine for image-generation");
    expect(gate.calls).toEqual([{ kind: "image-generation", named: "xai/grok-imagine" }]);
  });

  it("decide asks the gate for decisions when a model is named, and answers its refusal as a policy error", async () => {
    const tool = createDecideTool({ config: {}, sessionKey: "agent:main:aa:1", runId: "r1" });
    const result = (await tool.execute(
      "call",
      { state: "text", questions: { q: { kind: "boolean", question: "Is it?" } }, model: "openai/gpt-6" },
      undefined,
      undefined,
    )) as { details?: Record<string, unknown> };
    expect(JSON.stringify(result)).toContain("GATE refused openai/gpt-6 for judgement");
    expect(gate.calls).toEqual([{ kind: "judgement", named: "openai/gpt-6" }]);
  });

  it("decide asks nothing when no model is named", async () => {
    const tool = createDecideTool({ config: {} });
    await tool
      .execute(
        "call",
        { state: "text", questions: { q: { kind: "boolean", question: "Is it?" } } },
        undefined,
        undefined,
      )
      .catch(() => undefined);
    expect(gate.calls).toEqual([]);
  });
});
