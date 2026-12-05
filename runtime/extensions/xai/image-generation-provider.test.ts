import { afterEach, describe, expect, it, vi } from "vitest";
import { buildXaiImageGenerationProvider } from "./image-generation-provider.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "ascii");

describe("xAI image-generation provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("declares generate and edit capabilities up to 5 reference images", () => {
    const provider = buildXaiImageGenerationProvider();

    expect(provider.id).toBe("xai");
    expect(provider.supportsVirtualTransport).toBe(true);
    expect(provider.capabilities).toEqual({
      generate: {
        maxCount: 4,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: {
        enabled: true,
        maxCount: 4,
        maxInputImages: 5,
        supportsSize: false,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      geometry: {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        resolutions: ["1K", "2K"],
      },
    });
  });

  it("keeps text-to-image generation on /images/generations with aspect_ratio, resolution, and count", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            b64_json: PNG_BYTES.toString("base64"),
            revised_prompt: "a refined cat",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildXaiImageGenerationProvider();
    const result = await provider.generateImage({
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
      provider: "xai",
      model: "grok-imagine-image-2.0",
      prompt: "draw a cat",
      cfg: {},
      aspectRatio: "16:9",
      resolution: "2K",
      count: 2,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.x.ai/v1/images/generations");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer xai-test-key",
      "Content-Type": "application/json",
    });
    const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsed).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "draw a cat",
      n: 2,
      response_format: "b64_json",
      aspect_ratio: "16:9",
      resolution: "2k",
    });
    expect(parsed).not.toHaveProperty("image");
    expect(parsed).not.toHaveProperty("images");

    expect(result).toEqual({
      images: [
        {
          buffer: PNG_BYTES,
          mimeType: "image/png",
          fileName: "image-1.png",
          revisedPrompt: "a refined cat",
        },
      ],
      model: "grok-imagine-image-2.0",
    });
  });

  it("routes single reference-photo edit to /images/edits using the image field", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            b64_json: JPEG_BYTES.toString("base64"),
            revised_prompt: "pencil sketch portrait",
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const refPhoto = Buffer.from("source-photo-bytes");
    const provider = buildXaiImageGenerationProvider();
    const result = await provider.generateImage({
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
      provider: "xai",
      model: "grok-imagine-image-2.0",
      prompt: "Render this photo as a pencil sketch",
      cfg: {},
      aspectRatio: "3:2",
      resolution: "2K",
      count: 3,
      inputImages: [{ buffer: refPhoto, mimeType: "image/jpeg" }],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.x.ai/v1/images/edits");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer xai-test-key",
      "Content-Type": "application/json",
    });
    const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsed).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "Render this photo as a pencil sketch",
      n: 3,
      response_format: "b64_json",
      image: {
        url: `data:image/jpeg;base64,${refPhoto.toString("base64")}`,
        type: "image_url",
      },
      aspect_ratio: "3:2",
      resolution: "2k",
    });
    expect(parsed).not.toHaveProperty("images");

    expect(result).toEqual({
      images: [
        {
          buffer: JPEG_BYTES,
          mimeType: "image/jpeg",
          fileName: "image-1.jpg",
          revisedPrompt: "pencil sketch portrait",
        },
      ],
      model: "grok-imagine-image-2.0",
    });
  });

  it("omits aspect_ratio and resolution on edit when not requested so xAI preserves the input ratio", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ b64_json: PNG_BYTES.toString("base64") }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildXaiImageGenerationProvider();
    await provider.generateImage({
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
      provider: "xai",
      model: "grok-imagine-image",
      prompt: "Make the sky sunset orange",
      cfg: {},
      inputImages: [{ buffer: Buffer.from("img-1"), mimeType: "image/png" }],
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsed).toEqual({
      model: "grok-imagine-image",
      prompt: "Make the sky sunset orange",
      n: 1,
      response_format: "b64_json",
      image: {
        url: `data:image/png;base64,${Buffer.from("img-1").toString("base64")}`,
        type: "image_url",
      },
    });
    expect(parsed).not.toHaveProperty("aspect_ratio");
    expect(parsed).not.toHaveProperty("resolution");
  });

  it("routes multi-reference edits (up to 5 photos) to /images/edits using the images array in order", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ b64_json: WEBP_BYTES.toString("base64") }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const inputs = [
      { buffer: Buffer.from("ref-0"), mimeType: "image/jpeg" },
      { buffer: Buffer.from("ref-1"), mimeType: "image/png" },
      { buffer: Buffer.from("ref-2"), mimeType: "image/webp" },
      { buffer: Buffer.from("ref-3"), mimeType: "image/jpeg" },
      { buffer: Buffer.from("ref-4"), mimeType: "image/png" },
    ];

    const provider = buildXaiImageGenerationProvider();
    const result = await provider.generateImage({
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
      provider: "xai",
      model: "grok-imagine-image-2.0",
      prompt: "Combine all five subjects into one studio group portrait",
      cfg: {},
      aspectRatio: "4:3",
      resolution: "1K",
      count: 6,
      inputImages: inputs,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.x.ai/v1/images/edits");
    const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(parsed).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "Combine all five subjects into one studio group portrait",
      n: 4,
      response_format: "b64_json",
      images: inputs.map((img) => ({
        url: `data:${img.mimeType};base64,${img.buffer.toString("base64")}`,
        type: "image_url",
      })),
      aspect_ratio: "4:3",
      resolution: "1k",
    });
    expect(parsed).not.toHaveProperty("image");

    expect(result.images).toEqual([
      {
        buffer: WEBP_BYTES,
        mimeType: "image/webp",
        fileName: "image-1.webp",
      },
    ]);
  });

  it("refuses more than 5 reference images cleanly without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildXaiImageGenerationProvider();
    const sixInputs = Array.from({ length: 6 }, (_, i) => ({
      buffer: Buffer.from(`ref-${i}`),
      mimeType: "image/png",
    }));

    await expect(
      provider.generateImage({
        connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
        provider: "xai",
        model: "grok-imagine-image-2.0",
        prompt: "Combine all six",
        cfg: {},
        inputImages: sixInputs,
      }),
    ).rejects.toThrow("xAI image editing supports at most 5 reference images (got 6)");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("decodes PNG, JPEG, WebP, and declared mime_type entries while skipping empty slots", async () => {
    const rawUnknown = Buffer.from("synthetic-avif-bytes");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { url: "https://example.invalid/no-b64" },
          { b64_json: PNG_BYTES.toString("base64") },
          { b64_json: JPEG_BYTES.toString("base64") },
          { b64_json: WEBP_BYTES.toString("base64") },
          { b64_json: rawUnknown.toString("base64"), mime_type: "image/avif" },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildXaiImageGenerationProvider();
    const result = await provider.generateImage({
      connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
      provider: "xai",
      model: "grok-imagine-image-2.0",
      prompt: "edit variants",
      cfg: {},
      inputImages: [{ buffer: Buffer.from("ref"), mimeType: "image/png" }],
    });

    expect(result.images).toEqual([
      { buffer: PNG_BYTES, mimeType: "image/png", fileName: "image-1.png" },
      { buffer: JPEG_BYTES, mimeType: "image/jpeg", fileName: "image-2.jpg" },
      { buffer: WEBP_BYTES, mimeType: "image/webp", fileName: "image-3.webp" },
      { buffer: rawUnknown, mimeType: "image/avif", fileName: "image-4.avif" },
    ]);
  });

  it("surfaces upstream HTTP errors clearly for both edit and generation requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => "invalid image payload",
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: "Bad Gateway",
        text: async () => "",
      });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildXaiImageGenerationProvider();

    await expect(
      provider.generateImage({
        connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
        provider: "xai",
        model: "grok-imagine-image-2.0",
        prompt: "edit",
        cfg: {},
        inputImages: [{ buffer: Buffer.from("ref"), mimeType: "image/png" }],
      }),
    ).rejects.toThrow("xAI image edit failed (400): invalid image payload");

    await expect(
      provider.generateImage({
        connection: { apiKey: "xai-test-key" }, // secret-scan-ok: inert fixture
        provider: "xai",
        model: "grok-imagine-image-2.0",
        prompt: "generate",
        cfg: {},
      }),
    ).rejects.toThrow("xAI image generation failed (502): Bad Gateway");
  });

  it("honours connection baseUrl, wireModelId, and custom fetch on /images/edits and fails closed with no connection", async () => {
    const customFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ b64_json: PNG_BYTES.toString("base64") }],
      }),
    }) as unknown as typeof fetch;

    const provider = buildXaiImageGenerationProvider();
    const result = await provider.generateImage({
      connection: {
        apiKey: "xai-virtual-key", // secret-scan-ok: inert fixture
        baseUrl: "https://router.connection.test/v1/",
        wireModelId: "a3/grok-imagine-image-2.0",
        fetch: customFetch,
      },
      provider: "xai",
      model: "grok-imagine-image-2.0",
      prompt: "edit via router",
      cfg: {},
      inputImages: [{ buffer: Buffer.from("ref"), mimeType: "image/png" }],
    });

    const [url, init] = (customFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://router.connection.test/v1/images/edits");
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "a3/grok-imagine-image-2.0",
    });
    expect(result.model).toBe("grok-imagine-image-2.0");

    await expect(
      provider.generateImage({
        provider: "xai",
        model: "grok-imagine-image-2.0",
        prompt: "edit without connection",
        cfg: {},
        inputImages: [{ buffer: Buffer.from("ref"), mimeType: "image/png" }],
      }),
    ).rejects.toThrow(/has no connection/);
  });
});
