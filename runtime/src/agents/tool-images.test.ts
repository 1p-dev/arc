import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { CLAUDE_HIGH_RES_IMAGE_LIMITS, CLAUDE_STANDARD_IMAGE_LIMITS } from "./model-image-limits.js";
import { sanitizeContentBlocksImages, sanitizeImageBlocks } from "./tool-images.js";

describe("tool image sanitizing", () => {
  const getImageBlock = (
    blocks: Awaited<ReturnType<typeof sanitizeContentBlocksImages>>,
  ): (typeof blocks)[number] & { type: "image"; data: string; mimeType?: string } => {
    const image = blocks.find((block) => block.type === "image");
    if (!image || image.type !== "image") {
      throw new Error("expected image block");
    }
    return image;
  };

  const createWidePng = async () => {
    const width = 2600;
    const height = 400;
    const raw = Buffer.alloc(width * height * 3, 0x7f);
    return sharp(raw, {
      raw: { width, height, channels: 3 },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
  };

  it("shrinks oversized images to <=5MB", async () => {
    const width = 2800;
    const height = 2800;
    const raw = Buffer.alloc(width * height * 3, 0xff);
    const bigPng = await sharp(raw, {
      raw: { width, height, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(bigPng.byteLength).toBeGreaterThan(5 * 1024 * 1024);

    const blocks = [
      {
        type: "image" as const,
        data: bigPng.toString("base64"),
        mimeType: "image/png",
      },
    ];

    const out = await sanitizeContentBlocksImages(blocks, "test");
    const image = getImageBlock(out);
    const size = Buffer.from(image.data, "base64").byteLength;
    expect(size).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(image.mimeType).toBe("image/jpeg");
  }, 20_000);

  it("sanitizes image arrays and reports drops", async () => {
    const png = await createWidePng();

    const images = [{ type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }];
    const { images: out, dropped } = await sanitizeImageBlocks(images, "test");
    expect(dropped).toBe(0);
    expect(out.length).toBe(1);
    const meta = await sharp(Buffer.from(out[0].data, "base64")).metadata();
    expect(meta.width).toBeLessThanOrEqual(1200);
    expect(meta.height).toBeLessThanOrEqual(1200);
  }, 20_000);

  it("shrinks images that exceed max dimension even if size is small", async () => {
    const png = await createWidePng();

    const blocks = [
      {
        type: "image" as const,
        data: png.toString("base64"),
        mimeType: "image/png",
      },
    ];

    const out = await sanitizeContentBlocksImages(blocks, "test");
    const image = getImageBlock(out);
    const meta = await sharp(Buffer.from(image.data, "base64")).metadata();
    expect(meta.width).toBeLessThanOrEqual(1200);
    expect(meta.height).toBeLessThanOrEqual(1200);
    expect(image.mimeType).toBe("image/jpeg");
  }, 20_000);

  it("corrects mismatched jpeg mimeType", async () => {
    const jpeg = await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .jpeg()
      .toBuffer();

    const blocks = [
      {
        type: "image" as const,
        data: jpeg.toString("base64"),
        mimeType: "image/png",
      },
    ];

    const out = await sanitizeContentBlocksImages(blocks, "test");
    const image = getImageBlock(out);
    expect(image.mimeType).toBe("image/jpeg");
  });

  it("drops malformed image base64 payloads", async () => {
    const blocks = [
      {
        type: "image" as const,
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2N4j8AAAAASUVORK5CYII=" onerror="alert(1)',
        mimeType: "image/png",
      },
    ];

    const out = await sanitizeContentBlocksImages(blocks, "test");
    expect(out).toEqual([
      {
        type: "text",
        text: "[test] omitted image payload: invalid base64",
      },
    ]);
  });
});

describe("tool images held to the model's limits", () => {
  const paintWindow = async () =>
    await sharp({ create: { width: 1669, height: 893, channels: 3, background: { r: 240, g: 240, b: 240 } } })
      .png()
      .toBuffer();

  it("passes an image already within the model's limits through untouched", async () => {
    const png = (await paintWindow()).toString("base64");
    const blocks = [
      { type: "text" as const, text: "Captured window 921452 at 1669x893." },
      { type: "image" as const, data: png, mimeType: "image/png" },
    ];

    const out = await sanitizeContentBlocksImages(blocks, "test", CLAUDE_HIGH_RES_IMAGE_LIMITS);

    expect(out).toEqual(blocks);
  });

  it("shrinks an image over them and says beside it what the model sees and at what scale", async () => {
    const png = (await paintWindow()).toString("base64");

    const out = await sanitizeContentBlocksImages(
      [{ type: "image" as const, data: png, mimeType: "image/png" }],
      "test",
      CLAUDE_STANDARD_IMAGE_LIMITS,
    );

    const image = out[0] as { type: "image"; data: string; mimeType: string };
    const meta = await sharp(Buffer.from(image.data, "base64")).metadata();
    expect(image.mimeType).toBe("image/jpeg");
    // 1669 x 893 fits 1568 patches at 1512 x 809 (54 x 29); at the long edge alone, 1568 px, it would be 1680.
    expect(meta.width).toBe(1512);
    expect(meta.height).toBeGreaterThanOrEqual(808);
    expect(meta.height).toBeLessThanOrEqual(809);
    const down = String(Number((893 / (meta.height ?? 1)).toFixed(3)));
    expect(out[1]).toEqual({
      type: "text",
      text: `Player One shrank this image to fit this model: you see 1512 x ${meta.height} px, from 1669 x 893, so 1 px here is 1.104 px of the original across and ${down} down. Any size or point stated for the original scales by that.`,
    });
  });

  it("measures a photo turned upright by its EXIF orientation from its upright size", async () => {
    // Stored 400 x 300 with orientation 6, so it is 300 x 400 upright, and comes out 150 x 200.
    const photo = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 9, g: 9, b: 9 } } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const out = await sanitizeContentBlocksImages(
      [{ type: "image" as const, data: photo.toString("base64"), mimeType: "image/jpeg" }],
      "test",
      { maxDimensionPx: 200 },
    );

    expect(out[1]).toEqual({
      type: "text",
      text: "Player One shrank this image to fit this model: you see 150 x 200 px, from 300 x 400, so 1 px here is 2 px of the original across and 2 down. Any size or point stated for the original scales by that.",
    });
  });
});
