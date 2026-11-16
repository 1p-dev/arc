import { describe, expect, it } from "vitest";
import { modelFamilyName } from "@/components/chat-settings/compaction/model-family";

/**
 * The name a person knows a model by, for the one line that says idle compaction is not available for it. The model's id is
 * read first (a gateway serves another vendor's models under its own provider), then the provider where the id says nothing.
 */

const family = (provider: string, model: string) => modelFamilyName({ provider, model });

describe("a model's familiar name", () => {
  it.each([
    ["openai-codex", "gpt-5.5", "GPT"],
    ["openai", "gpt-5.6-mini", "GPT"],
    ["openai", "o3", "GPT"],
    ["openai", "o4-mini", "GPT"],
    ["groq", "openai/gpt-oss-120b", "GPT"],
    ["google", "gemini-4-carbon", "Gemini"],
    ["google-vertex", "gemini-2.5-pro", "Gemini"],
    ["google", "gemma-3-27b", "Gemma"],
    ["xai", "grok-4", "Grok"],
    ["mistral", "mistral-large-latest", "Mistral"],
    ["mistral", "codestral-2501", "Mistral"],
    ["deepseek", "deepseek-chat", "DeepSeek"],
    ["moonshot", "kimi-k2", "Kimi"],
    ["kimi", "kimi-k3.1-pro", "Kimi"],
    ["zai", "glm-4.6", "GLM"],
    ["modelstudio", "qwen3-max", "Qwen"],
    ["minimax", "MiniMax-M2", "MiniMax"],
    ["xiaomi", "mimo-v2-flash", "MiMo"],
    ["volcengine-plan", "doubao-seed-1.6", "Doubao"],
    ["nvidia", "nvidia/llama-3.1-nemotron-70b", "Nemotron"],
    ["together", "meta-llama/Llama-3.3-70B", "Llama"],
  ])("names %s %s as %s", (provider, model, name) => {
    expect(family(provider, model)).toBe(name);
  });

  it("reads another vendor's model through a gateway by its id, not by the gateway", () => {
    expect(family("openrouter", "openai/gpt-5.5")).toBe("GPT");
    expect(family("openrouter", "google/gemini-4-argon")).toBe("Gemini");
    expect(family("openrouter", "x-ai/grok-4")).toBe("Grok");
    expect(family("openrouter", "z-ai/glm-4.6")).toBe("GLM");
    expect(family("openrouter", "deepseek/deepseek-chat")).toBe("DeepSeek");
    expect(family("openrouter", "moonshotai/kimi-k2")).toBe("Kimi");
    expect(family("opencode", "mistralai/mistral-medium")).toBe("Mistral");
  });

  it("falls back to the provider where the id says nothing", () => {
    expect(family("openai-codex", "default-model")).toBe("GPT");
    expect(family("google", "text-bison")).toBe("Gemini");
    expect(family("xai", "beta-1")).toBe("Grok");
    expect(family("zai", "air-1")).toBe("GLM");
  });

  it("has no name for a model nobody is told by, or for Claude, whose lifetime is known where it matters", () => {
    expect(family("test-provider", "small-model")).toBeNull();
    expect(family("perplexity", "sonar-pro")).toBeNull();
    expect(family("anthropic", "claude-sonnet-5-5")).toBeNull();
    // Not "Gemini" because the provider is Google's, nor "GPT" because a gateway is OpenAI-compatible.
    expect(family("google-vertex", "claude-sonnet-5-5")).toBeNull();
    expect(family("venice", "claude-fable-5-2")).toBeNull();
    expect(modelFamilyName(null)).toBeNull();
    expect(modelFamilyName(undefined)).toBeNull();
  });

  it("does not take a word that only contains a family's letters for it", () => {
    expect(family("test-provider", "protogpt-x")).toBeNull();
    expect(family("test-provider", "gloom-1")).toBeNull();
  });
});
