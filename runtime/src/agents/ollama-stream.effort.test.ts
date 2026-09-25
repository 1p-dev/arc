import { describe, expect, it } from "vitest";
import { resolveOllamaThink } from "./ollama-stream.js";

const m = (id: string) => ({ provider: "cloud-ollama", id });

describe("resolveOllamaThink", () => {
  it("maps levels onto DeepSeek V4's native modes", () => {
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "off")).toBe(false);
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "low")).toBe("low");
    expect(resolveOllamaThink(m("deepseek-v4.1-flash"), "low")).toBe("low");
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "high")).toBe("high");
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "max")).toBe("max");
    // medium/xhigh clamp onto the nearest native mode.
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "medium")).toBe("high");
    expect(resolveOllamaThink(m("deepseek-v4-pro"), "xhigh")).toBe("max");
  });

  it("sends booleans to binary-thinking models (level strings would 400)", () => {
    expect(resolveOllamaThink(m("qwen3.5:397b"), "high")).toBe(true);
    expect(resolveOllamaThink(m("qwen3.5:397b"), "max")).toBe(true);
    expect(resolveOllamaThink(m("qwen3.5:397b"), "off")).toBe(false);
    // A second binary row, so this is not qwen-specific. Was kimi-k2.6
    // until it was uncurated on 2026-08-16, then glm-5.1 until GLM-5.3
    // superseded it on 2026-09-24.
    expect(resolveOllamaThink(m("gemma4:31b"), "medium")).toBe(true);
  });

  it("supports GLM 5.3's low/high/max tiers, and runs off at low (Ollama takes no false for it)", () => {
    expect(resolveOllamaThink(m("glm-5.3"), "max")).toBe("max");
    expect(resolveOllamaThink(m("glm-5.3"), "high")).toBe("high");
    expect(resolveOllamaThink(m("glm-5.3"), "low")).toBe("low");
    expect(resolveOllamaThink(m("glm-5.3"), "off")).toBe("low");
  });

  it("omits the field for always-on, non-reasoning, adaptive, and unset levels", () => {
    // kimi-k2.7-code: always thinks; think:false errors upstream.
    expect(resolveOllamaThink(m("kimi-k2.7-code"), "off")).toBeUndefined();
    // qwen3-coder: non-reasoning; any truthy think 400s locally.
    expect(resolveOllamaThink(m("qwen3-coder:480b"), "high")).toBeUndefined();
    // adaptive / no level: let the provider default drive.
    expect(resolveOllamaThink(m("minimax-m3"), "adaptive")).toBeUndefined();
    expect(resolveOllamaThink(m("deepseek-v4-pro"), undefined)).toBeUndefined();
    // Uncurated models keep today's behavior (no field).
    expect(resolveOllamaThink(m("some-local-model"), "high")).toBeUndefined();
  });
});
