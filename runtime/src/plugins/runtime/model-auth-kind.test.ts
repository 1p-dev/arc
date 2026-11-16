import { describe, expect, it, vi } from "vitest";

// A plugin's model key is an account Player One picks by itself, for a chat
// model, so the pick names its kind (the routing experience, lane 2): an
// account kept out of chat is taken only when its provider has no other.

const mocks = vi.hoisted(() => ({
  getApiKeyForModel: vi.fn(async () => ({ apiKey: "plugin-test-key", source: "test", mode: "api-key" })), // secret-scan-ok
  resolveApiKeyForProvider: vi.fn(async () => ({ apiKey: "plugin-test-key", source: "test", mode: "api-key" })), // secret-scan-ok
}));

vi.mock("./runtime-model-auth.runtime.js", () => ({
  getApiKeyForModel: mocks.getApiKeyForModel,
  resolveApiKeyForProvider: mocks.resolveApiKeyForProvider,
}));

const { createPluginRuntime } = await import("./index.js");

describe("a plugin's model key", () => {
  it("names chat as the kind of every account it picks, and passes nothing else the plugin did not give", async () => {
    const runtime = createPluginRuntime();
    const model = { provider: "openai", id: "gpt-test" } as Parameters<
      typeof runtime.modelAuth.getApiKeyForModel
    >[0]["model"];
    await runtime.modelAuth.getApiKeyForModel({ model });
    await runtime.modelAuth.resolveApiKeyForProvider({ provider: "openai" });
    expect(mocks.getApiKeyForModel).toHaveBeenCalledWith({ model, cfg: undefined, routableFor: "chat" });
    expect(mocks.resolveApiKeyForProvider).toHaveBeenCalledWith({
      provider: "openai",
      cfg: undefined,
      routableFor: "chat",
    });
  });
});
