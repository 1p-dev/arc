import { describe, expect, it } from "vitest";
import { realCatalogue, type ModelHandle } from "../../../test/helpers/models.js";
import type { CuratedModel } from "../../catalog/catalogue-format.js";
import { curatedModelParams } from "../../catalog/curated-models.js";
import {
  LONGEST_PROMPT_CACHE_LIFETIME_MS,
  resolvePromptCacheLifetime,
  type PromptCacheRoute,
} from "./prompt-cache-lifetime.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function ttlOf(value: unknown): unknown {
  return value && typeof value === "object" ? (value as { ttl?: unknown }).ttl : undefined;
}

function row(description: string, predicate: (row: CuratedModel) => boolean): ModelHandle {
  return realCatalogue.where(description, predicate);
}

/** The route of a catalogue row, its request params the row's own merged with the operator's, as resolveExtraParams merges them. */
function routeOf(model: ModelHandle, operator: Record<string, unknown> = {}): PromptCacheRoute {
  const params = { ...curatedModelParams(model.provider, model.id), ...operator };
  return {
    provider: model.provider,
    modelId: model.id,
    api: model.row.api ?? "",
    requestParams: Object.keys(params).length > 0 ? params : undefined,
  };
}

function uncurated(provider: string, modelId: string, api: string, requestParams?: Record<string, unknown>) {
  return resolvePromptCacheLifetime({ provider, modelId, api, requestParams });
}

describe("resolvePromptCacheLifetime", () => {
  describe("Anthropic direct", () => {
    const hourRow = () =>
      row(
        "an Anthropic row asking for a one-hour cache",
        (r) => r.provider === "anthropic" && ttlOf(r.params?.cache_control) === "1h",
      );

    it("gives a row the hour its own cache mark asks for", () => {
      expect(resolvePromptCacheLifetime(routeOf(hourRow()))).toBe(HOUR);
    });

    it("gives the operator's setting the lifetime pi-ai's marks carry, since it owns the mark", () => {
      expect(resolvePromptCacheLifetime(routeOf(hourRow(), { cacheRetention: "short" }))).toBe(5 * MINUTE);
      expect(resolvePromptCacheLifetime(routeOf(hourRow(), { cacheRetention: "long" }))).toBe(HOUR);
      expect(resolvePromptCacheLifetime(routeOf(hourRow(), { cacheControlTtl: "5m" }))).toBe(5 * MINUTE);
    });

    it("answers none when the operator switches caching off", () => {
      expect(resolvePromptCacheLifetime(routeOf(hourRow(), { cacheRetention: "none" }))).toBe("none");
    });

    it("gives a model with no mark of its own pi-ai's default of five minutes", () => {
      expect(uncurated("anthropic", "claude-not-in-the-catalogue", "anthropic-messages")).toBe(5 * MINUTE);
    });
  });

  describe("Claude on Vertex", () => {
    const vertexRow = () =>
      row(
        "a Vertex row asking for a one-hour cache",
        (r) => r.provider === "anthropic-vertex" && ttlOf(r.params?.cache_control) === "1h",
      );

    it("gives a row the hour its own cache mark asks for, which the native wrapper applies on Vertex too", () => {
      expect(resolvePromptCacheLifetime(routeOf(vertexRow()))).toBe(HOUR);
    });

    it("gives pi-ai's five minutes under an operator's generic setting, which turns the row's mark off and never reaches a Vertex request", () => {
      expect(resolvePromptCacheLifetime(routeOf(vertexRow(), { cacheRetention: "long" }))).toBe(5 * MINUTE);
    });
  });

  describe("Claude and other rows on Bedrock", () => {
    const cachePointTtl = (r: CuratedModel) => ttlOf(r.params?.cachePoint);

    it("gives a row the hour its cache points ask for", () => {
      const claude = row(
        "a Bedrock row with one-hour cache points",
        (r) => r.provider === "amazon-bedrock" && cachePointTtl(r) === "1h",
      );
      expect(resolvePromptCacheLifetime(routeOf(claude))).toBe(HOUR);
    });

    it("gives a row whose cache points name no lifetime five minutes", () => {
      const nova = row(
        "a Bedrock row with cache points and no ttl",
        (r) => r.provider === "amazon-bedrock" && r.params?.cachePoint !== undefined && cachePointTtl(r) === undefined,
      );
      expect(resolvePromptCacheLifetime(routeOf(nova))).toBe(5 * MINUTE);
    });

    it("answers none for a row with no cache points, since the wrapper removes them all", () => {
      const plain = row(
        "a Bedrock chat row with no cache points",
        (r) =>
          r.provider === "amazon-bedrock" && r.api === "bedrock-converse-stream" && r.params?.cachePoint === undefined,
      );
      expect(resolvePromptCacheLifetime(routeOf(plain))).toBe("none");
    });

    it("answers none when the operator switches caching off", () => {
      const claude = row(
        "a Bedrock row with one-hour cache points",
        (r) => r.provider === "amazon-bedrock" && cachePointTtl(r) === "1h",
      );
      expect(resolvePromptCacheLifetime(routeOf(claude, { cacheRetention: "none" }))).toBe("none");
    });

    it("answers unknown for an id the catalogue does not carry", () => {
      expect(uncurated("amazon-bedrock", "us.anthropic.claude-not-in-the-catalogue", "bedrock-converse-stream")).toBe(
        "unknown",
      );
    });
  });

  describe("OpenRouter", () => {
    it("gives its Claude rows the five minutes their marks ask for", () => {
      expect(uncurated("openrouter", "anthropic/claude-opus-5-5", "openai-completions")).toBe(5 * MINUTE);
    });

    it("answers unknown for every other upstream", () => {
      expect(uncurated("openrouter", "google/gemini-4-pro", "openai-completions")).toBe("unknown");
    });
  });

  describe("OpenAI direct", () => {
    const optionsRow = () =>
      row(
        "an OpenAI row that takes prompt_cache_options",
        (r) => r.provider === "openai" && r.compat?.supportsExplicitPromptCacheMode === true,
      );
    // Every current row takes the options, so an earlier model is one the catalogue no longer carries.
    const earlier = (requestParams?: Record<string, unknown>) =>
      uncurated("openai", "gpt-5.4", "openai-responses", requestParams);

    it("gives a model with cache options thirty minutes, whatever retention is asked for", () => {
      expect(resolvePromptCacheLifetime(routeOf(optionsRow()))).toBe(30 * MINUTE);
      expect(resolvePromptCacheLifetime(routeOf(optionsRow(), { cacheRetention: "long" }))).toBe(30 * MINUTE);
    });

    it("answers none for a model with cache options when the operator switches caching off", () => {
      expect(resolvePromptCacheLifetime(routeOf(optionsRow(), { cacheRetention: "none" }))).toBe("none");
    });

    it("gives an earlier model five minutes, and thirty with the extended retention", () => {
      expect(earlier()).toBe(5 * MINUTE);
      expect(earlier({ cacheRetention: "long" })).toBe(30 * MINUTE);
    });

    it("keeps five minutes on an earlier model when the operator asks for none, since its cache cannot be switched off", () => {
      expect(earlier({ cacheRetention: "none" })).toBe(5 * MINUTE);
    });
  });

  it("gives Groq's cached models two hours, and its other models none", () => {
    expect(uncurated("groq", "openai/gpt-oss-120b", "openai-completions")).toBe(2 * HOUR);
    expect(uncurated("groq", "llama-4-maverick", "openai-completions")).toBe("none");
  });

  it("answers no lifetime longer than the longest it names, Groq's two hours, which bounds idle's re-arm after a restart", () => {
    expect(LONGEST_PROMPT_CACHE_LIFETIME_MS).toBe(2 * HOUR);
    expect(uncurated("groq", "openai/gpt-oss-120b", "openai-completions")).toBe(LONGEST_PROMPT_CACHE_LIFETIME_MS);
  });

  it("gives Moonshot's open platform five minutes", () => {
    const moonshot = row("a Moonshot row", (r) => r.provider === "moonshot");
    expect(resolvePromptCacheLifetime(routeOf(moonshot))).toBe(5 * MINUTE);
  });

  it("answers none for Ollama's cloud, which has no cache", () => {
    const ollama = row("an Ollama cloud row", (r) => r.provider === "cloud-ollama");
    expect(resolvePromptCacheLifetime(routeOf(ollama))).toBe("none");
  });

  it("gives Azure OpenAI five minutes on every model, the low end both of its retention policies keep", () => {
    expect(uncurated("azure-openai-responses", "gpt-5.6-sol", "azure-openai-responses")).toBe(5 * MINUTE);
    expect(uncurated("azure-openai-responses", "gpt-4.1", "azure-openai-responses")).toBe(5 * MINUTE);
    // The adapter talks to Azure alone, whatever the operator named the provider.
    expect(uncurated("my-azure", "gpt-5.5", "azure-openai-responses")).toBe(5 * MINUTE);
  });

  it.each([
    ["google", "gemini-4-pro", "google-generative-ai"],
    ["google-vertex", "gemini-4-pro", "google-vertex"],
    ["xai", "grok-4.7", "openai-responses"],
    ["mistral", "mistral-large-3", "openai-completions"],
    ["mistral", "mistral-large-3", "mistral-conversations"],
    ["zai", "glm-5.3", "openai-completions"],
    ["deepseek", "deepseek-v4", "openai-completions"],
    ["openai-codex", "gpt-6-sol", "openai-codex-responses"],
    ["kimi", "k3", "anthropic-messages"],
  ])("answers unknown for %s, which publishes no lifetime", (provider, modelId, api) => {
    expect(uncurated(provider, modelId, api)).toBe("unknown");
  });

  it("answers unknown for a provider nobody has researched", () => {
    expect(uncurated("some-new-provider", "model-1", "openai-completions")).toBe("unknown");
  });

  it("answers unknown for a researched provider on a transport its figure was not read for", () => {
    expect(uncurated("openai", "gpt-6-sol", "openai-completions")).toBe("unknown");
    expect(uncurated("anthropic", "claude-opus-5-5", "openai-completions")).toBe("unknown");
  });

  describe("custom anthropic-messages endpoints serving curated Anthropic models (interim)", () => {
    it("reports the proven default five-minute lifetime, not an unproven one-hour TTL", () => {
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages")).toBe(5 * MINUTE);
      expect(uncurated("custom-router", "claude-opus-5-5", "anthropic-messages")).toBe(5 * MINUTE);
    });

    it("honors explicit cacheRetention / cacheControlTtl overrides (none -> unknown; short/5m/long/1h -> 5m)", () => {
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", { cacheRetention: "none" })).toBe(
        "unknown",
      );
      expect(
        uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", {
          cacheRetention: "none",
          cacheControlTtl: "1h",
        }),
      ).toBe("unknown");
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", { cacheRetention: "short" })).toBe(
        5 * MINUTE,
      );
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", { cacheControlTtl: "5m" })).toBe(
        5 * MINUTE,
      );
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", { cacheRetention: "long" })).toBe(
        5 * MINUTE,
      );
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "anthropic-messages", { cacheControlTtl: "1h" })).toBe(
        5 * MINUTE,
      );
    });

    it("still answers unknown for curated non-Anthropic providers, non-Anthropic model ids, or non-anthropic-messages transports", () => {
      expect(uncurated("opencode", "claude-opus-5-5", "anthropic-messages")).toBe("unknown");
      expect(uncurated("1p-provider", "claude-sonnet-5-5", "openai-completions")).toBe("unknown");
      expect(uncurated("1p-provider", "custom-non-claude-model", "anthropic-messages")).toBe("unknown");
    });
  });
});
