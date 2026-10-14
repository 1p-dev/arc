import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "@grammyjs/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importInboundMediaAttachments } from "../../../../src/auto-reply/reply/inbound-media-attachments.js";
import type { PlayerOneConfig } from "../../../../src/config/config.js";
import { MEDIA_MAX_BYTES } from "../../../../src/media/store.js";
import { resolveTelegramInboundMediaMaxBytes } from "../inbound-media-limit.js";
import type { TelegramContext } from "./types.js";

// The download is faked; the save into the media store is the real one, so the
// limit Telegram admitted the file under is what the store remembers.
const fetchRemoteMedia = vi.fn();

vi.mock("player-one/plugin-sdk/media-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/media-runtime")>();
  return { ...actual, fetchRemoteMedia: (...args: unknown[]) => fetchRemoteMedia(...args) };
});

vi.mock("../sticker-cache.js", () => ({
  cacheSticker: () => {},
  getCachedSticker: () => null,
  getCacheStats: () => ({ count: 0 }),
  searchStickers: () => [],
  getAllCachedStickers: () => [],
  describeStickerImage: async () => null,
}));

const MB = 1024 * 1024;

function documentContext(fileSize: number): TelegramContext {
  return {
    message: {
      message_id: 7,
      date: 0,
      chat: { id: 1, type: "private" },
      document: { file_id: "d7", file_unique_id: "u7", file_name: "report.pdf", file_size: fileSize },
    } as unknown as Message,
    me: { id: 1, is_bot: true, first_name: "bot", username: "bot" } as unknown as TelegramContext["me"],
    getFile: vi.fn().mockResolvedValue({ file_path: "documents/file_7.pdf" }),
  };
}

describe("a Telegram document larger than the media store's default", () => {
  let root: string;
  let workspaceDir: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tg-inbound-copy-")));
    workspaceDir = path.join(root, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(root, "state"));
    fetchRemoteMedia.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("is admitted under Telegram's own limit and shows in the bubble", async () => {
    const size = 12 * MB;
    expect(size).toBeGreaterThan(MEDIA_MAX_BYTES);
    // Telegram's effective limit with nothing configured: its own default.
    const limit = resolveTelegramInboundMediaMaxBytes({});
    expect(limit).toBe(100 * MB);
    fetchRemoteMedia.mockResolvedValueOnce({
      buffer: Buffer.alloc(size, 7),
      contentType: "application/pdf",
      fileName: "file_7.pdf",
    });

    const { resolveMedia } = await import("./delivery.js");
    const media = await resolveMedia(documentContext(size), limit, "tok");
    expect(media?.path).toBeTruthy();

    const refs = await importInboundMediaAttachments({
      ctx: { MediaPath: media?.path, MediaType: media?.contentType, Provider: "telegram" },
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:1",
      workspaceDir,
      resolveDestination: () => ({
        workspaceDir,
        workspaceId: "ws-main",
        dir: path.join(workspaceDir, "media", "inbound"),
        relativeDir: "media/inbound",
      }),
    });

    expect(refs).toEqual([
      expect.objectContaining({ workspaceId: "ws-main", fileName: "report.pdf", mimeType: "application/pdf", size }),
    ]);
    const copied = await fs.stat(path.join(workspaceDir, refs[0].path));
    expect(copied.size).toBe(size);
  });
});
