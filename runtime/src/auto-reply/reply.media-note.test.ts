import "./reply.directive.directive-behavior.e2e-mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import type { PlayerOneConfig } from "../config/config.js";
import { peekAcceptPending, setAcceptPendingAnnouncer } from "../gateway/accept-pending.js";
import { getMediaDir } from "../media/store.js";
import {
  appendAttachmentManifestToText,
  extractAttachmentManifestFromText,
} from "../sessions/chat-attachment-manifest-codec.js";
import { resolveInboundMediaDestination } from "../sessions/generated-media-destination.js";
import type { InboundSystemEntry } from "../sessions/system-entry.js";
import {
  INBOUND_MEDIA_REPLY_HINT,
  INBOUND_MEDIA_SEND_BACK_HINT,
  INBOUND_MEDIA_WITHOUT_CAPTION_BODY,
} from "./media-note.js";
import { DEFAULT_TEST_MODEL_CATALOG, loadModelCatalog } from "./reply.directive.directive-behavior.e2e-harness.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";
import { getReplyFromConfig } from "./reply.js";
import { seedReplyRouting } from "./reply.test-harness.js";

vi.mock("../sessions/generated-media-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/generated-media-destination.js")>()),
  resolveInboundMediaDestination: vi.fn(() => null),
}));

// The web chat's own voice-note step. Mocked at its module, so a channel voice
// note that reaches it proves it took the web chat's path.
const webVoiceNoteStep = vi.hoisted(() => vi.fn());
vi.mock("../gateway/server-methods/agent-audio-transcription.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/server-methods/agent-audio-transcription.js")>()),
  transcribeAudioAttachments: webVoiceNoteStep,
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
        PLAYER_ONE_BUNDLED_SKILLS_DIR: (home) => path.join(home, "bundled-skills"),
      },
      prefix: "player-one-media-note-",
    },
  );
}

function makeCfg(home: string) {
  // The router's default chain names the model (no platform default exists).
  seedReplyRouting(home);
  return {
    agents: {
      defaults: {
        workspace: path.join(home, "player-one"),
      },
    },
    channels: { whatsapp: { allowFrom: ["*"] } },
    session: { store: path.join(home, "sessions.json") },
  } as unknown as PlayerOneConfig;
}

type SeenRun = { prompt?: string; inboundSystemEntries?: InboundSystemEntry[]; inboundSystemContext?: string };

async function captureRun(
  home: string,
  ctx: Record<string, unknown>,
  options: { workspace: boolean },
): Promise<SeenRun> {
  let seen: SeenRun = {};
  runEmbeddedPiAgentMock.mockImplementation(async (params: SeenRun) => {
    seen = {
      prompt: params.prompt,
      inboundSystemEntries: params.inboundSystemEntries,
      inboundSystemContext: params.inboundSystemContext,
    };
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

async function inboundPhoto(name: string, ext = "jpg", bytes = "jpeg-bytes"): Promise<string> {
  const dir = path.join(getMediaDir(), "inbound");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}---6f1c2d3e-0000-4000-8000-000000000001.${ext}`);
  await fs.writeFile(file, bytes);
  return file;
}

describe("an inbound channel photo, as the transcript stores it", () => {
  it("stores the caption and the photo as the message, and the note as a typed entry before it", async () => {
    await withTempHome(async (home) => {
      const photo = await inboundPhoto("file_133");
      const ctx = { Body: "look at this", MediaPath: photo, MediaType: "image/jpeg", MediaUrl: photo };

      const seen = await captureRun(home, ctx, { workspace: true });

      // The model is told where the photo is, once, at the path its file tools
      // open as written, and how to send media back ...
      expect(seen.inboundSystemEntries).toEqual([
        {
          type: "inbound-media",
          text: `Files sent with this message:\n- file_133.jpg is at media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg\n\n${INBOUND_MEDIA_SEND_BACK_HINT}`,
          data: {
            imagePaths: [photo],
            attachmentPaths: ["media/inbound/file_133---6f1c2d3e-0000-4000-8000-000000000001.jpg"],
          },
          idempotencyKey: "inbound-media",
        },
      ]);
      expect(seen.inboundSystemEntries?.[0]?.text).not.toContain(photo);
      // ... and the sender's message is what they sent: the caption and the file.
      expect(seen.prompt).not.toContain("[media attached");
      expect(seen.prompt).not.toContain(INBOUND_MEDIA_REPLY_HINT);
      expect(seen.prompt).not.toContain(INBOUND_MEDIA_SEND_BACK_HINT);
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
        [
          "Files sent with this message:",
          "- album_1.jpg is at media/inbound/album_1---6f1c2d3e-0000-4000-8000-000000000001.jpg",
          "- album_2.jpg is at media/inbound/album_2---6f1c2d3e-0000-4000-8000-000000000001.jpg",
          "",
          INBOUND_MEDIA_SEND_BACK_HINT,
        ].join("\n"),
      ]);
      expect(seen.inboundSystemEntries?.[0]?.data).toEqual({
        imagePaths: [first, second],
        attachmentPaths: [
          "media/inbound/album_1---6f1c2d3e-0000-4000-8000-000000000001.jpg",
          "media/inbound/album_2---6f1c2d3e-0000-4000-8000-000000000001.jpg",
        ],
      });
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

describe("an inbound channel file that did not arrive, as the transcript stores the message", () => {
  it("stores the media stand-in as the message and names the missing file in the typed entry", async () => {
    await withTempHome(async (home) => {
      const ctx = {
        Body: "",
        MediaNotReceived: [{ fileName: "huge.pdf", reason: "too-large", limitBytes: 20 * 1024 * 1024 }],
      };

      const seen = await captureRun(home, ctx, { workspace: true });

      expect(seen.prompt).toBe(INBOUND_MEDIA_WITHOUT_CAPTION_BODY);
      expect(seen.inboundSystemEntries?.find((entry) => entry.type === "inbound-media")?.text).toBe(
        '[media not received: "huge.pdf" (larger than the 20 MB limit)]',
      );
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

describe("an inbound channel document, as the transcript stores it", () => {
  it("stores the caption and the PDF as the message, and its text as the typed entry", async () => {
    await withTempHome(async (home) => {
      const pdf = await inboundPhoto("report", "pdf", "%PDF-1.7");
      const fileBlock = '<file name="report.pdf" mime="application/pdf">\nquarterly figures\n</file>';
      // As the media understanding pass leaves an inbound turn's context.
      const ctx = {
        Body: "<media:document>",
        MediaPath: pdf,
        MediaType: "application/pdf",
        InboundMediaContext: fileBlock,
      };

      const seen = await captureRun(home, ctx, { workspace: true });

      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      // Nothing but the file: no extracted text, no channel placeholder.
      expect(message.text).toBe("");
      expect(message.attachments.map((ref) => [ref.fileName, ref.mimeType])).toEqual([
        ["report.pdf", "application/pdf"],
      ]);
      expect(seen.prompt).not.toContain("quarterly figures");
      expect(seen.prompt).not.toContain("<media:document>");
      // The model reads the note and the document's text, as it did in the message.
      expect(seen.inboundSystemEntries?.map((entry) => entry.text)).toEqual([
        `Files sent with this message:\n- report.pdf is at media/inbound/report---6f1c2d3e-0000-4000-8000-000000000001.pdf\n\n${INBOUND_MEDIA_SEND_BACK_HINT}\n\n${fileBlock}`,
      ]);
      expect(seen.inboundSystemEntries?.[0]?.text).not.toContain(pdf);
    });
  });
});

describe("an inbound channel voice note, as the transcript stores it", () => {
  const transcript = "remind me to call the bank";

  async function voiceRun(
    home: string,
    body: string,
    result: Record<string, unknown>,
    fields: Record<string, unknown> = {},
  ) {
    const voice = await inboundPhoto("voice", "ogg", "ogg-bytes");
    webVoiceNoteStep.mockReset();
    webVoiceNoteStep.mockResolvedValue({ nonAudioAttachments: [], ...result });
    runEmbeddedPiAgentMock.mockReset();
    const seen = await captureRun(
      home,
      { Body: body, MediaPath: voice, MediaType: "audio/ogg; codecs=opus", ...fields },
      { workspace: true },
    );
    return { seen, voice };
  }

  // As Telegram builds a message: `Body` with its envelope for the model's
  // context, `BodyForAgent` and the command fields with only what was sent.
  const ENVELOPE = "[Telegram Ada Lovelace (@ada) id:4242 +2h Fri 2026-10-02 09:41 GMT+2]";
  const telegram = (words: string) => ({
    Body: `${ENVELOPE} ${words}`,
    BodyForAgent: words,
    RawBody: words,
    CommandBody: words,
    Provider: "telegram",
    Surface: "telegram",
    SenderName: "Ada Lovelace",
    SenderUsername: "ada",
  });

  it("stores a Telegram voice note as a web voice note is, without the channel's envelope or placeholder", async () => {
    await withTempHome(async (home) => {
      const fields = telegram("<media:audio>");
      const { seen } = await voiceRun(home, fields.Body, { message: transcript }, fields);

      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(seen.prompt).toBe(appendAttachmentManifestToText(transcript, message.attachments));
      expect(seen.prompt).not.toContain("[Telegram");
      expect(seen.prompt).not.toContain("media:audio");
    });
  });

  it("keeps a Telegram voice note's caption, and only its caption, after the transcript", async () => {
    await withTempHome(async (home) => {
      const fields = telegram("listen to this");
      const { seen } = await voiceRun(home, fields.Body, { message: transcript }, fields);

      expect(extractAttachmentManifestFromText(seen.prompt ?? "").text).toBe(`${transcript}\n\nlisten to this`);
    });
  });

  it("gives the model the sender as it does for a Telegram text message, which is unchanged", async () => {
    await withTempHome(async (home) => {
      const text = await captureRun(home, telegram("hello there"), { workspace: true });
      expect(text.prompt).toBe("hello there");

      const fields = telegram("<media:audio>");
      const { seen } = await voiceRun(home, fields.Body, { message: transcript }, fields);
      // The sender reaches the model through the request's inbound context,
      // for the voice note exactly as for the text message.
      expect(text.inboundSystemContext).toContain("Ada Lovelace");
      expect(seen.inboundSystemContext).toContain("Ada Lovelace");
    });
  });

  it("is transcribed by the web chat's voice-note step before the turn, and stored as a web voice note is", async () => {
    await withTempHome(async (home) => {
      const { seen } = await voiceRun(home, "<media:audio>", { message: transcript });

      // The web chat's step, with the recording as a voice recording in the chat's workspace.
      expect(webVoiceNoteStep).toHaveBeenCalledTimes(1);
      const call = webVoiceNoteStep.mock.calls[0]?.[0] as {
        attachments: Array<Record<string, unknown>>;
        workspaceRoot?: string;
        sessionKey?: string;
      };
      expect(call.attachments).toEqual([
        expect.objectContaining({
          mimeType: "audio/ogg",
          path: "media/inbound/voice---6f1c2d3e-0000-4000-8000-000000000001.ogg",
          origin: "voice-recorder",
        }),
      ]);
      expect(call.workspaceRoot).toBe(path.join(home, "chat-workspace"));
      // Transcribed first; the turn starts with the transcript already in the message.
      expect(webVoiceNoteStep.mock.invocationCallOrder[0]).toBeLessThan(
        runEmbeddedPiAgentMock.mock.invocationCallOrder[0] ?? 0,
      );

      // A web voice note's message: the transcript, then the recording's manifest.
      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(message.attachments).toEqual([
        expect.objectContaining({ fileName: "voice.ogg", origin: "voice-recorder" }),
      ]);
      expect(seen.prompt).toBe(appendAttachmentManifestToText(transcript, message.attachments));
      // No note: a web voice note has none.
      expect(seen.inboundSystemEntries).toBeUndefined();
    });
  });

  it("keeps a caption after the transcript", async () => {
    await withTempHome(async (home) => {
      const { seen } = await voiceRun(home, "listen to this", { message: transcript });

      expect(extractAttachmentManifestFromText(seen.prompt ?? "").text).toBe(`${transcript}\n\nlisten to this`);
    });
  });

  it("stays an ordinary audio file the note names when it cannot be transcribed", async () => {
    await withTempHome(async (home) => {
      const { seen, voice } = await voiceRun(home, "<media:audio>", { message: "", voiceTranscriptionFailed: true });

      const message = extractAttachmentManifestFromText(seen.prompt ?? "");
      expect(message.text).toBe("");
      expect(message.attachments).toEqual([expect.objectContaining({ fileName: "voice.ogg" })]);
      expect(message.attachments[0]?.origin).toBeUndefined();
      expect(seen.inboundSystemEntries?.[0]?.text).toContain(
        "voice.ogg is at media/inbound/voice---6f1c2d3e-0000-4000-8000-000000000001.ogg",
      );
      expect(seen.inboundSystemEntries?.[0]?.text).not.toContain(voice);
    });
  });
});

describe("a channel message's session shows as working from the moment it is accepted", () => {
  async function acceptedRun(home: string, step: () => Promise<Record<string, unknown>>) {
    const heard: Array<{ runId: string; phase: string }> = [];
    setAcceptPendingAnnouncer(({ runId, phase }) => heard.push({ runId, phase }));
    const voice = await inboundPhoto("voice", "ogg", "ogg-bytes");
    let markerWhilePreparing: string | undefined;
    let markerWhenRunStarts: string | undefined;
    let runIdOfRun: string | undefined;
    webVoiceNoteStep.mockReset();
    webVoiceNoteStep.mockImplementation(async (params: { sessionKey: string }) => {
      markerWhilePreparing = peekAcceptPending(params.sessionKey)?.runId;
      return await step();
    });
    runEmbeddedPiAgentMock.mockReset();
    runEmbeddedPiAgentMock.mockImplementation(async (params: { runId?: string; sessionKey?: string }) => {
      runIdOfRun = params.runId;
      markerWhenRunStarts = params.sessionKey ? peekAcceptPending(params.sessionKey)?.runId : undefined;
      return makeResult("ok");
    });
    const workspaceDir = path.join(home, "chat-workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    vi.mocked(resolveInboundMediaDestination).mockReturnValue({
      workspaceDir,
      workspaceId: "ws-main",
      dir: path.join(workspaceDir, "media", "inbound"),
      relativeDir: "media/inbound",
    });
    const outcome = await getReplyFromConfig(
      { From: "+1001", To: "+2000", Body: "<media:audio>", MediaPath: voice, MediaType: "audio/ogg" },
      {},
      makeCfg(home),
    ).then(
      () => "replied",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    setAcceptPendingAnnouncer(null);
    return { heard, outcome, markerWhilePreparing, markerWhenRunStarts, runIdOfRun };
  }

  it("is marked before its voice note is transcribed, and its run carries the same id", async () => {
    await withTempHome(async (home) => {
      const run = await acceptedRun(home, async () => ({ message: "hello", nonAudioAttachments: [] }));

      expect(run.outcome).toBe("replied");
      const accepted = run.heard[0];
      expect(accepted?.phase).toBe("accepted");
      // Busy while the voice note was transcribed, before any run existed ...
      expect(run.markerWhilePreparing).toBe(accepted?.runId);
      // ... and the run took the same id, so its own start carries the state on.
      expect(run.runIdOfRun).toBe(accepted?.runId);
      expect(run.markerWhenRunStarts).toBe(accepted?.runId);
      // With no gateway here nothing cleared it at the run's start, so the
      // message settles it when it is done with: never left on.
      expect(run.heard.map((event) => event.phase)).toEqual(["accepted", "settled"]);
    });
  });

  it("is cleared when the preparation fails", async () => {
    await withTempHome(async (home) => {
      const run = await acceptedRun(home, async () => {
        throw new Error("transcriber unreachable");
      });

      expect(run.outcome).toBe("transcriber unreachable");
      expect(run.runIdOfRun).toBeUndefined();
      expect(run.heard.map((event) => event.phase)).toEqual(["accepted", "settled"]);
      expect(run.heard[0]?.runId).toBe(run.heard[1]?.runId);
    });
  });
});
