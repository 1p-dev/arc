import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";

const hoisted = vi.hoisted(() => ({
  completeMock: vi.fn(),
  ensurePlayerOneModelsJsonMock: vi.fn(async () => {}),
  getApiKeyForModelMock: vi.fn(async () => ({
    apiKey: "oauth-test", // pragma: allowlist secret
    source: "test",
    mode: "oauth",
  })),
  resolveApiKeyForProviderMock: vi.fn(async () => ({
    apiKey: "oauth-test", // pragma: allowlist secret
    source: "test",
    mode: "oauth",
  })),
  requireApiKeyMock: vi.fn((auth: { apiKey?: string }) => auth.apiKey ?? ""),
  setRuntimeApiKeyMock: vi.fn(),
  discoverModelsMock: vi.fn(),
}));
const {
  completeMock,
  ensurePlayerOneModelsJsonMock,
  getApiKeyForModelMock,
  resolveApiKeyForProviderMock,
  requireApiKeyMock,
  setRuntimeApiKeyMock,
  discoverModelsMock,
} = hoisted;

vi.mock("../agents/pi-api-registry.js", () => {
  return {
    complete: completeMock,
  };
});

vi.mock("../agents/models-config.js", () => ({
  ensurePlayerOneModelsJson: ensurePlayerOneModelsJsonMock,
}));

vi.mock("../agents/model-auth.js", () => ({
  getApiKeyForModel: getApiKeyForModelMock,
  resolveApiKeyForProvider: resolveApiKeyForProviderMock,
  requireApiKey: requireApiKeyMock,
  requireApiKeyUnlessAwsSdk: requireApiKeyMock,
}));

vi.mock("../agents/pi-model-discovery-runtime.js", () => ({
  discoverAuthStorage: () => ({
    setRuntimeApiKey: setRuntimeApiKeyMock,
  }),
  discoverModels: discoverModelsMock,
}));

let describeImageWithModel: typeof import("./image.js").describeImageWithModel;

describe("describeImageWithModel", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("../agents/pi-api-registry.js", () => {
      return {
        complete: completeMock,
      };
    });
    vi.doMock("../agents/models-config.js", () => ({
      ensurePlayerOneModelsJson: ensurePlayerOneModelsJsonMock,
    }));
    vi.doMock("../agents/model-auth.js", () => ({
      getApiKeyForModel: getApiKeyForModelMock,
      resolveApiKeyForProvider: resolveApiKeyForProviderMock,
      requireApiKey: requireApiKeyMock,
      requireApiKeyUnlessAwsSdk: requireApiKeyMock,
    }));
    vi.doMock("../agents/pi-model-discovery-runtime.js", () => ({
      discoverAuthStorage: () => ({
        setRuntimeApiKey: setRuntimeApiKeyMock,
      }),
      discoverModels: discoverModelsMock,
    }));
    ({ describeImageWithModel } = await import("./image.js"));
    vi.clearAllMocks();
  });

  it("describes a MiniMax image with MiniMax's own image model, through the generic completion", async () => {
    const image = realCatalogue.where("the MiniMax Token Plan's image-description default", (row) =>
      Boolean(row.provider === "minimax-portal" && row.defaultFor?.includes("image-description")),
    );
    discoverModelsMock.mockReturnValue({
      find: vi.fn(() => ({
        provider: image.provider,
        id: image.id,
        input: image.row.input,
        baseUrl: "https://api.minimax.io/anthropic",
      })),
    });
    completeMock.mockResolvedValue({
      role: "assistant",
      api: "anthropic-messages",
      provider: image.provider,
      model: image.id,
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "portal ok" }],
    });

    const result = await describeImageWithModel({
      cfg: {},
      agentDir: "/tmp/player-one-agent",
      provider: image.provider,
      model: image.id,
      buffer: Buffer.from("png-bytes"),
      fileName: "image.png",
      mime: "image/png",
      prompt: "Describe the image.",
      timeoutMs: 1000,
    });

    expect(result).toEqual({ text: "portal ok", model: image.id });
    expect(ensurePlayerOneModelsJsonMock).toHaveBeenCalled();
    expect(setRuntimeApiKeyMock).toHaveBeenCalledWith(image.provider, "oauth-test");
    expect(completeMock).toHaveBeenCalledOnce();
  });

  it("normalizes deprecated google flash ids before lookup and keeps profile auth selection", async () => {
    const findMock = vi.fn((provider: string, modelId: string) => {
      expect(provider).toBe("google");
      expect(modelId).toBe("gemini-3-flash-preview");
      return {
        provider: "google",
        id: "gemini-3-flash-preview",
        input: ["text", "image"],
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      };
    });
    discoverModelsMock.mockReturnValue({ find: findMock });
    completeMock.mockResolvedValue({
      role: "assistant",
      api: "google-generative-ai",
      provider: "google",
      model: "gemini-3-flash-preview",
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "flash ok" }],
    });

    const result = await describeImageWithModel({
      cfg: {},
      agentDir: "/tmp/player-one-agent",
      provider: "google",
      model: "gemini-3.1-flash-preview",
      profile: "google:default",
      buffer: Buffer.from("png-bytes"),
      fileName: "image.png",
      mime: "image/png",
      prompt: "Describe the image.",
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      text: "flash ok",
      model: "gemini-3-flash-preview",
    });
    expect(findMock).toHaveBeenCalledOnce();
    expect(getApiKeyForModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "google:default",
      }),
    );
    expect(setRuntimeApiKeyMock).toHaveBeenCalledWith("google", "oauth-test");
  });

  it("normalizes shut-down gemini 3.1 flash-lite preview ids before lookup and keeps profile auth selection", async () => {
    const findMock = vi.fn((provider: string, modelId: string) => {
      expect(provider).toBe("google");
      expect(modelId).toBe("gemini-3.1-flash-lite");
      return {
        provider: "google",
        id: "gemini-3.1-flash-lite",
        input: ["text", "image"],
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      };
    });
    discoverModelsMock.mockReturnValue({ find: findMock });
    completeMock.mockResolvedValue({
      role: "assistant",
      api: "google-generative-ai",
      provider: "google",
      model: "gemini-3.1-flash-lite",
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "flash lite ok" }],
    });

    const result = await describeImageWithModel({
      cfg: {},
      agentDir: "/tmp/player-one-agent",
      provider: "google",
      model: "gemini-3.1-flash-lite-preview",
      profile: "google:default",
      buffer: Buffer.from("png-bytes"),
      fileName: "image.png",
      mime: "image/png",
      prompt: "Describe the image.",
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      text: "flash lite ok",
      model: "gemini-3.1-flash-lite",
    });
    expect(findMock).toHaveBeenCalledOnce();
    expect(getApiKeyForModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "google:default",
      }),
    );
    expect(setRuntimeApiKeyMock).toHaveBeenCalledWith("google", "oauth-test");
  });

  it("reports a clear timeout message when the image request aborts on timeoutMs", async () => {
    discoverModelsMock.mockReturnValue({
      find: vi.fn(() => ({
        provider: "google",
        id: "gemini-3-flash-preview",
        input: ["text", "image"],
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      })),
    });
    completeMock.mockImplementation(
      (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          options.signal?.addEventListener("abort", () => {
            resolve({
              role: "assistant",
              api: "google-generative-ai",
              provider: "google",
              model: "gemini-3-flash-preview",
              stopReason: "aborted",
              errorMessage: "Request was aborted.",
              timestamp: Date.now(),
              content: [],
            });
          });
        }),
    );

    await expect(
      describeImageWithModel({
        cfg: {},
        agentDir: "/tmp/player-one-agent",
        provider: "google",
        model: "gemini-3-flash-preview",
        buffer: Buffer.from("png-bytes"),
        fileName: "image.png",
        mime: "image/png",
        prompt: "Describe the image.",
        timeoutMs: 25,
      }),
    ).rejects.toThrow(/timed out after/i);
  });
});
