import { isImageGenerationRefusal } from "player-one/plugin-sdk/image-generation-core";
import * as providerAuth from "player-one/plugin-sdk/provider-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { buildGoogleImageGenerationProvider } from "./image-generation-provider.js";

describe("Google image-generation provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("generates image buffers from the Gemini generateContent API", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key",
      source: "env",
      mode: "api-key",
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                { text: "generated" },
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from("png-data").toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildGoogleImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "google",
      model: "gemini-3.1-flash-image",
      prompt: "draw a cat",
      cfg: {},
      size: "1536x1024",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: "draw a cat" }],
            },
          ],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: {
              aspectRatio: "3:2",
              imageSize: "2K",
            },
          },
        }),
      }),
    );
    expect(result).toEqual({
      images: [
        {
          buffer: Buffer.from("png-data"),
          mimeType: "image/png",
          fileName: "image-1.png",
        },
      ],
      model: "gemini-3.1-flash-image",
    });
  });

  it("accepts OAuth JSON auth and inline_data responses", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: JSON.stringify({ token: "oauth-token" }),
      source: "profile",
      mode: "token",
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  inline_data: {
                    mime_type: "image/jpeg",
                    data: Buffer.from("jpg-data").toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildGoogleImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "google",
      model: "gemini-3.1-flash-image",
      prompt: "draw a dog",
      cfg: {},
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.any(Headers),
      }),
    );
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer oauth-token");
    expect(result).toEqual({
      images: [
        {
          buffer: Buffer.from("jpg-data"),
          mimeType: "image/jpeg",
          fileName: "image-1.jpg",
        },
      ],
      model: "gemini-3.1-flash-image",
    });
  });

  it("sends reference images and explicit resolution for edit flows", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key",
      source: "env",
      mode: "api-key",
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from("png-data").toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildGoogleImageGenerationProvider();
    await provider.generateImage({
      provider: "google",
      model: "gemini-3-pro-image",
      prompt: "Change only the sky to a sunset.",
      cfg: {},
      resolution: "4K",
      inputImages: [
        {
          buffer: Buffer.from("reference-bytes"),
          mimeType: "image/png",
          fileName: "reference.png",
        },
      ],
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from("reference-bytes").toString("base64"),
                  },
                },
                { text: "Change only the sky to a sunset." },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: {
              imageSize: "4K",
            },
          },
        }),
      }),
    );
  });

  it("forwards explicit aspect ratio without forcing a default when size is omitted", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key",
      source: "env",
      mode: "api-key",
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from("png-data").toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildGoogleImageGenerationProvider();
    await provider.generateImage({
      provider: "google",
      model: "gemini-3-pro-image",
      prompt: "portrait photo",
      cfg: {},
      aspectRatio: "9:16",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image:generateContent",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: "portrait photo" }],
            },
          ],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: {
              aspectRatio: "9:16",
            },
          },
        }),
      }),
    );
  });

  it("offers each image row its own narrower geometry, from the catalogue", () => {
    // The lite image model's 1K / 1024x1024 cap (verified live 2026-08-14) is
    // catalogue data on its row (imageGeometry); the row is found by that fact.
    const narrowed = realCatalogue.where(
      "a google image row with its own geometry",
      (row) => row.provider === "google" && row.imageGeometry !== undefined,
    );
    const provider = buildGoogleImageGenerationProvider();
    expect(provider.capabilities.geometryByModel?.[narrowed.id]).toEqual(narrowed.row.imageGeometry);
  });

  /** A JPEG of `bytes` bytes: a real start-of-image marker, then filler. */
  const jpegOf = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(bytes - 4, 7)]);

  it("reads Nano Banana 2.1's image after its text part, through signatures of the size Google sends", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key", // secret-scan-ok: a fixture, not a key
      source: "env",
      mode: "api-key",
    });
    // The reply mai's probe recorded for gemini-nano-banana-2.1 on generateContent (2026-11-12, call A): a text part
    // and then the image, each carrying a thought signature, at the sizes Google sent (about 2.5 M characters in all).
    const image = jpegOf(439_661);
    const body = JSON.stringify({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              { text: "Here is a small red bicycle against a white wall.", thoughtSignature: "s".repeat(769_680) },
              {
                inlineData: { mimeType: "image/jpeg", data: image.toString("base64") },
                thoughtSignature: "t".repeat(1_199_100),
              },
            ],
          },
        },
      ],
      usageMetadata: { thoughtsTokenCount: 959 },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })),
    );

    const result = await buildGoogleImageGenerationProvider().generateImage({
      provider: "google",
      model: "gemini-nano-banana-2.1",
      prompt: "A small red bicycle leaning against a white wall, flat illustration.",
      cfg: {},
    });

    expect(result.model).toBe("gemini-nano-banana-2.1");
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ mimeType: "image/jpeg", fileName: "image-1.jpg" });
    expect(result.images[0]?.buffer.equals(image)).toBe(true);
  });

  it("says why a successful reply held no image: finish reason, part kinds and the text written instead", async () => {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key", // secret-scan-ok: a fixture, not a key
      source: "env",
      mode: "api-key",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  parts: [
                    { text: "Planning the layout.", thought: true },
                    { text: "I can describe the scene, but which colour should the bicycle be?" },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await expect(
      buildGoogleImageGenerationProvider().generateImage({
        provider: "google",
        model: "gemini-nano-banana-2.1",
        prompt: "a bicycle",
        cfg: {},
      }),
    ).rejects.toThrow(
      'Google image generation response missing image data (gemini-nano-banana-2.1: 1 candidate; finishReason STOP; parts: thought, text; text: "I can describe the scene, but which colour should the bicycle be?")',
    );
  });

  /** A provider whose one reply is `reply`, with a test key. */
  function replying(reply: unknown) {
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: "google-test-key", // secret-scan-ok: a fixture, not a key
      source: "env",
      mode: "api-key",
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } }),
        ),
    );
    return buildGoogleImageGenerationProvider();
  }

  it("marks a prompt Google declined to draw as a refusal, with Google's own reason and detail", async () => {
    // mai, 2026-11-12: "a small plain red circle on a white background" on gemini-nano-banana-2.1 came back 200 with
    // this candidate, in generateContent with and without IMAGE only.
    const provider = replying({
      candidates: [
        {
          finishReason: "IMAGE_RECITATION",
          finishMessage: "The image closely resembles existing content.",
          content: {},
        },
      ],
    });
    const failure = await provider
      .generateImage({ provider: "google", model: "gemini-nano-banana-2.1", prompt: "a red circle", cfg: {} })
      .catch((error: unknown) => error);
    expect(isImageGenerationRefusal(failure)).toBe(true);
    expect(failure).toMatchObject({
      reason: "IMAGE_RECITATION",
      message:
        "Google declined to draw this prompt with gemini-nano-banana-2.1 (IMAGE_RECITATION: The image closely resembles existing content.). Reword the prompt, or choose another image model.",
    });
  });

  it("marks a blocked prompt as a refusal too", async () => {
    const provider = replying({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    const failure = await provider
      .generateImage({ provider: "google", model: "gemini-3.1-flash-image", prompt: "x", cfg: {} })
      .catch((error: unknown) => error);
    expect(isImageGenerationRefusal(failure)).toBe(true);
    expect(failure).toMatchObject({ reason: "PROHIBITED_CONTENT" });
    expect((failure as Error).message).toContain("(prompt blocked: PROHIBITED_CONTENT)");
  });

  it("does not call a reply with no image a refusal when Google gave no refusal reason", async () => {
    const provider = replying({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "..." }] } }] });
    const failure = await provider
      .generateImage({ provider: "google", model: "gemini-nano-banana-2.1", prompt: "x", cfg: {} })
      .catch((error: unknown) => error);
    expect(isImageGenerationRefusal(failure)).toBe(false);
    expect((failure as Error).message).toContain("finishReason MAX_TOKENS");
  });

  describe("a server error from Google", () => {
    const imageReply = () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { inlineData: { mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]).toString("base64") } },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const errorReply = (status: number) =>
      new Response(
        JSON.stringify({ error: { code: status, message: "Internal error encountered.", status: "INTERNAL" } }),
        {
          status,
          headers: { "Content-Type": "application/json" },
        },
      );

    function withReplies(...replies: Response[]) {
      vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
        apiKey: "google-test-key", // secret-scan-ok: a fixture, not a key
        source: "env",
        mode: "api-key",
      });
      const fetchMock = vi.fn();
      for (const reply of replies) {
        fetchMock.mockResolvedValueOnce(reply);
      }
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    const draw = () =>
      buildGoogleImageGenerationProvider().generateImage({
        provider: "google",
        model: "gemini-nano-banana-2.1",
        prompt: "A cartoon fox reading a book under a tree",
        cfg: {},
      });

    it("retries a 500 once, with the same request, and returns the image the retry draws", async () => {
      // mai, 2026-11-12: 500 INTERNAL after 14 s, then the same request drew.
      const fetchMock = withReplies(errorReply(500), imageReply());

      const result = await draw();

      expect(result.images).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [first, second] = fetchMock.mock.calls as Array<[string, RequestInit]>;
      expect(second[0]).toBe(first[0]);
      expect(second[1].body).toBe(first[1].body);
    });

    it("gives up after the one retry, with Google's error", async () => {
      const fetchMock = withReplies(errorReply(503), errorReply(503));

      await expect(draw()).rejects.toThrow("Google image generation failed (HTTP 503)");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not retry a rate limit", async () => {
      const fetchMock = withReplies(errorReply(429));

      await expect(draw()).rejects.toThrow("Google image generation failed (HTTP 429)");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
