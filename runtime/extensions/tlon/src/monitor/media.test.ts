import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchRemoteMedia = vi.hoisted(() => vi.fn());
const saveMediaBuffer = vi.hoisted(() => vi.fn());
const fetchWithSsrFGuard = vi.hoisted(() => vi.fn());

vi.mock("player-one/plugin-sdk/media-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/media-runtime")>();
  return {
    ...actual,
    fetchRemoteMedia: (...args: unknown[]) => fetchRemoteMedia(...args),
    saveMediaBuffer: (...args: unknown[]) => saveMediaBuffer(...args),
  };
});

vi.mock("player-one/plugin-sdk/infra-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/infra-runtime")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (...args: unknown[]) => fetchWithSsrFGuard(...args),
  };
});

const { downloadMedia, downloadMessageImages } = await import("./media.js");

beforeEach(() => {
  fetchRemoteMedia.mockReset();
  saveMediaBuffer.mockReset();
  fetchWithSsrFGuard.mockReset();
});

describe("tlon inbound media isolation", () => {
  it("saves downloaded images through the gateway media store rather than a shared workspace folder", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    fetchRemoteMedia.mockResolvedValue({
      buffer: pngBytes,
      contentType: "image/png",
      fileName: "photo.png",
    });
    const customSave = vi.fn().mockResolvedValue({
      id: "saved-1.png",
      path: "/state/media/inbound/saved-1.png",
      size: pngBytes.length,
      contentType: "image/png",
    });

    const attachments = await downloadMessageImages(
      [{ block: { image: { src: "https://media.example.test/photo.png" } } }],
      { saveMedia: customSave },
    );

    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://media.example.test/photo.png" }),
    );
    expect(customSave).toHaveBeenCalledWith(pngBytes, "image/png", "inbound", expect.any(Number), "photo.png");
    expect(attachments).toEqual([{ path: "/state/media/inbound/saved-1.png", contentType: "image/png" }]);
  });

  it("defaults to the SDK saveMediaBuffer and rejects non-http(s) URLs", async () => {
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff]);
    fetchRemoteMedia.mockResolvedValue({
      buffer: jpgBytes,
      contentType: "image/jpeg",
      fileName: "pic.jpg",
    });
    saveMediaBuffer.mockResolvedValue({
      id: "saved-2.jpg",
      path: "/state/media/inbound/saved-2.jpg",
      size: jpgBytes.length,
      contentType: "image/jpeg",
    });

    expect(await downloadMedia("file:///etc/passwd")).toBeNull();
    expect(fetchRemoteMedia).not.toHaveBeenCalled();

    const downloaded = await downloadMedia("https://media.example.test/pic.jpg");
    expect(saveMediaBuffer).toHaveBeenCalledWith(jpgBytes, "image/jpeg", "inbound", expect.any(Number), "pic.jpg");
    expect(downloaded).toEqual({
      localPath: "/state/media/inbound/saved-2.jpg",
      contentType: "image/jpeg",
      originalUrl: "https://media.example.test/pic.jpg",
    });
  });

  it("passes typed media fields via buildTlonInboundMediaPayload and never inlines [media attached:] or a hardcoded shared dir", () => {
    const monitorSource = fs.readFileSync(path.join(import.meta.dirname, "index.ts"), "utf8");
    const mediaSource = fs.readFileSync(path.join(import.meta.dirname, "media.ts"), "utf8");
    expect(monitorSource).not.toContain("[media attached:");
    expect(monitorSource).toContain("buildTlonInboundMediaPayload");
    expect(mediaSource).not.toContain('".1p", "workspace", "media", "inbound"');
  });
});
