import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";

// Only the credential lookup is faked: the key rule (requireApiKeyUnlessAwsSdk)
// is the real one, so a media tool on the host's own AWS credentials is proven
// to send no key, rather than refuse the call for want of one.
const getApiKeyForModel = vi.hoisted(() => vi.fn());
vi.mock("../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-auth.js")>()),
  getApiKeyForModel,
}));

const { resolveModelRuntimeApiKey } = await import("./media-tool-shared.js");

const bedrock = {
  id: "global.anthropic.claude-opus-5-5",
  name: "Claude Opus 5.5",
  provider: "amazon-bedrock",
  api: "bedrock-converse-stream",
  baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
} as unknown as Model<Api>;

afterEach(() => {
  getApiKeyForModel.mockReset();
});

describe("resolveModelRuntimeApiKey", () => {
  it("returns no key, and sets none, where the host's AWS credentials sign the call", async () => {
    getApiKeyForModel.mockResolvedValue({ source: "aws-sdk default chain", mode: "aws-sdk" });
    const setRuntimeApiKey = vi.fn();
    await expect(
      resolveModelRuntimeApiKey({
        kind: "pdf-reading",
        model: bedrock,
        cfg: undefined,
        agentDir: "/nonexistent",
        authStorage: { setRuntimeApiKey },
      }),
    ).resolves.toBeUndefined();
    expect(setRuntimeApiKey).not.toHaveBeenCalled();
  });

  it("sets and returns a connected key", async () => {
    getApiKeyForModel.mockResolvedValue({ apiKey: "fixture-bedrock-key", source: "profile", mode: "api-key" }); // secret-scan-ok: fake fixture
    const setRuntimeApiKey = vi.fn();
    await expect(
      resolveModelRuntimeApiKey({
        kind: "pdf-reading",
        model: bedrock,
        cfg: undefined,
        agentDir: "/nonexistent",
        authStorage: { setRuntimeApiKey },
      }),
    ).resolves.toBe("fixture-bedrock-key");
    expect(setRuntimeApiKey).toHaveBeenCalledWith("amazon-bedrock", "fixture-bedrock-key");
  });

  it("still refuses a provider that needs a key when none resolves", async () => {
    getApiKeyForModel.mockResolvedValue({ source: "none", mode: "api-key" });
    await expect(
      resolveModelRuntimeApiKey({
        kind: "pdf-reading",
        model: { ...bedrock, provider: "openai", api: "openai-responses" } as Model<Api>,
        cfg: undefined,
        agentDir: "/nonexistent",
        authStorage: { setRuntimeApiKey: vi.fn() },
      }),
    ).rejects.toThrow("No API key resolved");
  });
});
