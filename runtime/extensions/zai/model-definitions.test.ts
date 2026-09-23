import { describe, expect, it } from "vitest";
import { buildZaiModelDefinition, ZAI_DEFAULT_COST, ZAI_DEFAULT_MODEL_ID } from "./model-definitions.js";

describe("zai model definitions", () => {
  it("derives the default GLM-5.3 definition from the curated catalogue", () => {
    expect(ZAI_DEFAULT_MODEL_ID).toBe("glm-5.3");
    expect(buildZaiModelDefinition({ id: ZAI_DEFAULT_MODEL_ID })).toMatchObject({
      id: "glm-5.3",
      reasoning: true,
      input: ["text"],
      contextWindow: 1_310_720,
      maxTokens: 131_072,
      cost: ZAI_DEFAULT_COST,
      recommended: true,
      capabilities: {
        agentic: "native",
        vision: "unsupported",
        coding: "native",
      },
    });
    expect(ZAI_DEFAULT_COST).toEqual({
      input: 1.4,
      output: 4.4,
      cacheRead: 0.26,
      cacheWrite: 0,
    });
  });

  it("publishes newer GLM 4.5/4.6 family metadata from Pi", () => {
    expect(buildZaiModelDefinition({ id: "glm-4.6v" })).toMatchObject({
      id: "glm-4.6v",
      input: ["text", "image"],
      contextWindow: 128000,
      maxTokens: 32768,
      cost: { input: 0.3, output: 0.9, cacheRead: 0, cacheWrite: 0 },
    });
    expect(buildZaiModelDefinition({ id: "glm-4.5-air" })).toMatchObject({
      id: "glm-4.5-air",
      input: ["text"],
      contextWindow: 131072,
      maxTokens: 98304,
      cost: { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
    });
  });

  it("keeps legacy GLM metadata available for explicit model ids", () => {
    expect(buildZaiModelDefinition({ id: "glm-4.7-flash" })).toMatchObject({
      id: "glm-4.7-flash",
      cost: { input: 0.07, output: 0.4, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens: 131072,
    });
    expect(buildZaiModelDefinition({ id: "glm-4.7-flashx" })).toMatchObject({
      id: "glm-4.7-flashx",
      cost: { input: 0.06, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens: 128000,
    });
  });

  it("uses curated metadata for the flash tier", () => {
    expect(buildZaiModelDefinition({ id: "glm-5.3-flash" })).toMatchObject({
      id: "glm-5.3-flash",
      input: ["text", "image"],
      contextWindow: 1_310_720,
      maxTokens: 131_072,
      cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
    });
  });

  it("still prices a superseded GLM id named explicitly", () => {
    expect(buildZaiModelDefinition({ id: "glm-5" })).toMatchObject({
      id: "glm-5",
      contextWindow: 202_800,
      maxTokens: 131_072,
      cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
    });
    expect(buildZaiModelDefinition({ id: "glm-5.1" })).toMatchObject({
      id: "glm-5.1",
      contextWindow: 202_800,
      maxTokens: 131_072,
      cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
    });
  });
});
