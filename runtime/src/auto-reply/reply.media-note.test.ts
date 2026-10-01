import "./reply.directive.directive-behavior.e2e-mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import type { EasyConfig } from "../config/config.js";
import { getMediaDir } from "../media/store.js";
import { extractAttachmentManifestFromText } from "../sessions/chat-attachment-manifest-codec.js";
import { resolveInboundMediaDestination } from "../sessions/generated-media-destination.js";
import type { InboundSystemEntry } from "../sessions/system-entry.js";
import { buildInboundMediaNote, INBOUND_MEDIA_REPLY_HINT, INBOUND_MEDIA_WITHOUT_CAPTION_BODY } from "./media-note.js";
import { DEFAULT_TEST_MODEL_CATALOG, loadModelCatalog } from "./reply.directive.directive-behavior.e2e-harness.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";
import { getReplyFromConfig } from "./reply.js";
import { seedReplyRouting } from "./reply.test-harness.js";

vi.mock("../sessions/generated-media-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/generated-media-destination.js")>()),
  resolveInboundMediaDestination: vi.fn(() => null),
}));

function makeResult(text: string) {
  return {
    payloads: [{ text }],
    meta: {
      durationMs: 5,
      agentMeta: { sessionId: "s", provider: "p", model: "m" },
    },
  };
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(
    async (home) => {
      runEmbeddedPiAgentMock.mockReset();
      vi.mocked(loadModelCatalog).mockResolvedValue(DEFAULT_TEST_MODEL_CATALOG);
      return await fn(home);
    },
    {
      env: {
        EASY_BUNDLED_SKILLS_DIR: (home) => path.join(home, "bundled-skills"),
      },
      prefix: "easy-media-note-",
    },
  );
}

function makeCfg(home: string) {
  // The router's default chain names the model (no platform default exists).
  seedReplyRouting(home);
  return {
    agents: {
      defaults: {
        workspace: path.join(home, "openclaw"),
      },
    },
    channels: { whatsapp: { allowFrom: ["*"] } },
    session: { store: path.join(home, "sessions.json") },
  } as unknown as EasyConfig;
}

type SeenRun = { prompt?: string; inboundSystemEntries?: InboundSystemEntry[] };

async function captureRun(
  home: string,
  ctx: Record<string, unknown>,
  options: { workspace: boolean },
): Promise<SeenRun> {
  let seen: SeenRun = {};
  runEmbeddedPiAgentMock.mockImplementation(async (params: SeenRun) => {
    seen = { prompt: params.prompt, inboundSystemEntries: params.inboundSystemEntries };
    return makeResult("ok");
  });
  const workspaceDir = path.join(home, "chat-workspace");
  await fs.mkdir(workspaceDir, { recursive: true });
  vi.mocked(resolveInboundMediaDestination).mockReturnValue(
    options.workspace
      ? {
          workspaceDir,
          workspaceId: "ws-main",
          dir: path.join(workspaceDir, "media", "inbound"),
          relativeDir: "media/inbound",
        }
      : null,
  );
  const res = await getReplyFromConfig({ From: "+1001", To: "+2000", ...ctx }, {}, makeCfg(home));
  expect(Array.isArray(res) ? res[0]?.text : res?.text).toBe("ok");
  return seen;
}

async function inboundPhoto(name: string): Promise<string> {
  const dir = path.join(getMediaDir(), "inbound");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}---6f1c2d3e-0000-4000-8000-000000000001.jpg`);
  await fs.writeFile(file, "jpeg-bytes");
  return file;
}

describe("an inbound channel photo, as the transcript stores it", () => {
  it("stores the caption and the photo as the message, and the note as a typed entry before it", async () => {
    await withTempHome(async (home) => {
      const photo = await inboundPhoto("file_133");
      const ctx = { Body: "look at this", MediaPath: photo, MediaType: "image/jpeg", MediaUrl: photo };

      const seen = await captureRun(home, ctx, { workspace: true });

      const note = buildInboundMediaNote(ctx) as string;
      // The model still gets the note and the hint, word for word ...
      expect(seen.inboundSystemEntries).toEqual([
        { type: "inbound-media", text: `${note}\n${INBOUND_MEDIA_REPLY_HINT}`, idempotencyKey: "inbound-media" },
      ]);
      // ... but the sender's message is what they sent: the caption and the file.
      expect(seen.prompt).not.toContain("[media attached");
      expect(seen.prompt).not.toContain(INBOUND_MEDIA_REPLY_HINT);
      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(message.text).toBe("look at this");
      expect(message.attachments).toEqual([
        {
          workspaceId: "ws-main",
          path: "media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg",
          fileName: "file_133.jpg",
          mimeType: "image/jpeg",
          size: "jpeg-bytes".length,
        },
      ]);
      // Together they say what the old single message said.
      expect(`${seen.inboundSystemEntries?.[0]?.text}\n${message.text}`).toBe(
        [note, INBOUND_MEDIA_REPLY_HINT, "look at this"].join("\n"),
      );
    });
  });

  it("stores a photo sent without a caption as the photo alone, with no stand-in text", async () => {
    await withTempHome(async (home) => {
      const photo = await inboundPhoto("file_134");

      const seen = await captureRun(home, { Body: "", MediaPath: photo, MediaType: "image/jpeg" }, { workspace: true });

      expect(seen.prompt).not.toContain(INBOUND_MEDIA_WITHOUT_CAPTION_BODY);
      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(message.text).toBe("");
      expect(message.attachments.map((ref) => ref.fileName)).toEqual(["file_134.jpg"]);
      expect(seen.inboundSystemEntries?.[0]?.type).toBe("inbound-media");
    });
  });

  it("stores every photo of an album, in order, under one note", async () => {
    await withTempHome(async (home) => {
      const first = await inboundPhoto("album_1");
      const second = await inboundPhoto("album_2");
      const ctx = {
        Body: "both",
        MediaPaths: [first, second],
        MediaTypes: ["image/jpeg", "image/jpeg"],
        MediaUrls: [first, second],
      };

      const seen = await captureRun(home, ctx, { workspace: true });

      expect(seen.inboundSystemEntries?.map((entry) => entry.text)).toEqual([
        `${buildInboundMediaNote(ctx)}\n${INBOUND_MEDIA_REPLY_HINT}`,
      ]);
      expect(seen.inboundSystemEntries?.[0]?.text).toContain("[media attached: 2 files]");
      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(message.text).toBe("both");
      expect(message.attachments.map((ref) => ref.fileName)).toEqual(["album_1.jpg", "album_2.jpg"]);
    });
  });

  it("keeps the stand-in when the file could not reach a workspace, and still keeps the note out", async () => {
    await withTempHome(async (home) => {
      const photo = await inboundPhoto("file_135");

      const seen = await captureRun(
        home,
        { Body: "", MediaPath: photo, MediaType: "image/jpeg" },
        { workspace: false },
      );

      expect(seen.prompt).toBe(INBOUND_MEDIA_WITHOUT_CAPTION_BODY);
      expect(seen.inboundSystemEntries?.[0]?.text.startsWith("[media attached: ")).toBe(true);
    });
  });
});

describe("getReplyFromConfig media note plumbing", () => {
  it("includes all MediaPaths in the note the model receives", async () => {
    await withTempHome(async (home) => {
      let seenPrompt: string | undefined;
      runEmbeddedPiAgentMock.mockImplementation(async (params: { inboundSystemEntries?: InboundSystemEntry[] }) => {
        seenPrompt = params.inboundSystemEntries?.map((entry) => entry.text).join("\n");
        return makeResult("ok");
      });

      const cfg = makeCfg(home);
      const res = await getReplyFromConfig(
        {
          Body: "hello",
          From: "+1001",
          To: "+2000",
          MediaPaths: ["/tmp/a.png", "/tmp/b.png"],
          MediaUrls: ["/tmp/a.png", "/tmp/b.png"],
        },
        {},
        cfg,
      );

      const text = Array.isArray(res) ? res[0]?.text : res?.text;
      expect(text).toBe("ok");
      expect(seenPrompt).toBeTruthy();
      expect(seenPrompt).toContain("[media attached: 2 files]");
      const idxA = seenPrompt?.indexOf("[media attached 1/2: /tmp/a.png");
      const idxB = seenPrompt?.indexOf("[media attached 2/2: /tmp/b.png");
      expect(typeof idxA).toBe("number");
      expect(typeof idxB).toBe("number");
      expect((idxA ?? -1) >= 0).toBe(true);
      expect((idxB ?? -1) >= 0).toBe(true);
      expect((idxA ?? 0) < (idxB ?? 0)).toBe(true);
    });
  });
});
