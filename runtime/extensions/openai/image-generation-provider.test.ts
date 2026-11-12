import { listSupersededModels } from "player-one/plugin-sdk/curated-models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { buildOpenAIImageGenerationProvider } from "./image-generation-provider.js";

describe("OpenAI image-generation provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("generates PNG buffers from the OpenAI Images API", async () => {
    // A requested image model goes out as the catalogue's current id: a superseded
    // one as its successor. Both are found in the catalogue by what they are.
    const entry = listSupersededModels().find(
      (candidate) =>
        candidate.provider === "openai" &&
        realCatalogue.successorOf(`${candidate.provider}/${candidate.id}`)?.row.capabilities?.image === "native",
    );
    if (!entry) {
      throw new Error("no superseded openai image id");
    }
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            b64_json: Buffer.from("png-data").toString("base64"),
            revised_prompt: "revised",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildOpenAIImageGenerationProvider();
    const result = await provider.generateImage({
      connection: { apiKey: "sk-test" }, // secret-scan-ok: inert fixture
      provider: "openai",
      model: entry.id,
      prompt: "draw a cat",
      // An inline key and endpoint in the config are never used: the connection's are.
      cfg: {
        models: { providers: { openai: { baseUrl: "https://inline.example/v1", apiKey: "sk-inline", models: [] } } },
      }, // secret-scan-ok: inert fixture
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/images/generations",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer sk-test" }),
        body: JSON.stringify({
          model: entry.successor,
          prompt: "draw a cat",
          n: 1,
          size: "1024x1024",
        }),
      }),
    );
    expect(result).toEqual({
      images: [
        {
          buffer: Buffer.from("png-data"),
          mimeType: "image/png",
          fileName: "image-1.png",
          revisedPrompt: "revised",
        },
      ],
      model: entry.successor,
    });
  });

  it("rejects reference-image edits for now", async () => {
    const provider = buildOpenAIImageGenerationProvider();

    await expect(
      provider.generateImage({
        provider: "openai",
        model: "gpt-image-1",
        prompt: "Edit this image",
        cfg: {},
        inputImages: [{ buffer: Buffer.from("x"), mimeType: "image/png" }],
      }),
    ).rejects.toThrow("does not support reference-image edits");
  });

  it("calls the connection's endpoint, and refuses with no connection rather than reading a key itself", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ b64_json: Buffer.from("png-data").toString("base64") }] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = buildOpenAIImageGenerationProvider();
    await provider.generateImage({
      connection: { apiKey: "sk-test", baseUrl: "https://proxy.connection.test/v1/" }, // secret-scan-ok: inert fixture
      provider: "openai",
      model: "gpt-image-1",
      prompt: "draw a cat",
      cfg: {},
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://proxy.connection.test/v1/images/generations");

    fetchMock.mockClear();
    await expect(
      provider.generateImage({ provider: "openai", model: "gpt-image-1", prompt: "draw a cat", cfg: {} }),
    ).rejects.toThrow(/has no connection/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
