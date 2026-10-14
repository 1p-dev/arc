import type { Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const createAnthropicVertexStreamFnForModel = vi.hoisted(() => vi.fn());
const ensureCustomApiRegistered = vi.hoisted(() => vi.fn());
const createConfiguredOllamaStreamFn = vi.hoisted(() => vi.fn());

vi.mock("./anthropic-vertex-stream.js", () => ({
  createAnthropicVertexStreamFnForModel,
}));

vi.mock("./custom-api-registry.js", () => ({
  ensureCustomApiRegistered,
}));

vi.mock("./ollama-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ollama-stream.js")>()),
  createConfiguredOllamaStreamFn,
}));

import { prepareModelForSimpleCompletion } from "./simple-completion-transport.js";

describe("prepareModelForSimpleCompletion", () => {
  beforeEach(() => {
    createAnthropicVertexStreamFnForModel.mockReset();
    ensureCustomApiRegistered.mockReset();
    createConfiguredOllamaStreamFn.mockReset();
    createAnthropicVertexStreamFnForModel.mockReturnValue("vertex-stream");
    createConfiguredOllamaStreamFn.mockReturnValue("ollama-stream");
  });

  const ollamaModel: Model<"ollama"> = {
    id: "llama3",
    name: "Llama 3",
    api: "ollama",
    provider: "ollama",
    baseUrl: "http://localhost:11434",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 4096,
    headers: {},
  };

  it("registers the configured Ollama transport under its own api for the provider, URL and level", () => {
    const cfg: PlayerOneConfig = {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://remote-ollama:11434",
            models: [],
          },
        },
      },
    };

    const result = prepareModelForSimpleCompletion({
      model: ollamaModel,
      cfg,
    });

    const api = "player-one-ollama-simple:ollama:http%3A%2F%2Fremote-ollama%3A11434:default";
    expect(createConfiguredOllamaStreamFn).toHaveBeenCalledWith({
      model: ollamaModel,
      providerBaseUrl: "http://remote-ollama:11434",
    });
    expect(ensureCustomApiRegistered).toHaveBeenCalledWith(api, "ollama-stream");
    expect(result).toEqual({ ...ollamaModel, api });
  });

  it("fixes the level into the Ollama transport, one registration per level and base URL", () => {
    const off = prepareModelForSimpleCompletion({ model: ollamaModel, thinking: "off" });
    const max = prepareModelForSimpleCompletion({ model: ollamaModel, thinking: "max" });
    const elsewhere = prepareModelForSimpleCompletion({
      model: { ...ollamaModel, baseUrl: "https://ollama.com" },
      thinking: "off",
    });

    expect(createConfiguredOllamaStreamFn).toHaveBeenNthCalledWith(1, {
      model: ollamaModel,
      providerBaseUrl: undefined,
      thinkingLevel: "off",
    });
    expect(createConfiguredOllamaStreamFn).toHaveBeenNthCalledWith(2, {
      model: ollamaModel,
      providerBaseUrl: undefined,
      thinkingLevel: "max",
    });
    expect([off.api, max.api, elsewhere.api]).toEqual([
      "player-one-ollama-simple:ollama:http%3A%2F%2Flocalhost%3A11434:off",
      "player-one-ollama-simple:ollama:http%3A%2F%2Flocalhost%3A11434:max",
      "player-one-ollama-simple:ollama:https%3A%2F%2Follama.com:off",
    ]);
    expect(ensureCustomApiRegistered.mock.calls.map(([registered]) => registered)).toEqual([
      off.api,
      max.api,
      elsewhere.api,
    ]);
  });

  it("uses a custom api alias for Anthropic Vertex simple completions", () => {
    const model: Model<"anthropic-messages"> = {
      id: "claude-sonnet",
      name: "Claude Sonnet",
      api: "anthropic-messages",
      provider: "anthropic-vertex",
      baseUrl: "https://us-central1-aiplatform.googleapis.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens: 8192,
    };

    const result = prepareModelForSimpleCompletion({ model });

    expect(createAnthropicVertexStreamFnForModel).toHaveBeenCalledWith(model);
    expect(ensureCustomApiRegistered).toHaveBeenCalledWith(
      "player-one-anthropic-vertex-simple:https%3A%2F%2Fus-central1-aiplatform.googleapis.com",
      "vertex-stream",
    );
    expect(result).toEqual({
      ...model,
      api: "player-one-anthropic-vertex-simple:https%3A%2F%2Fus-central1-aiplatform.googleapis.com",
    });
  });
});
