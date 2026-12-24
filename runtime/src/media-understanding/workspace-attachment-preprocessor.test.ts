import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));

import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { withChatFoldersOf } from "../agents/sandbox/chat-upload-cleanup.js";
import { chatUploadFolderName } from "../agents/sandbox/chat-uploads.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../infra/operator-card-facts.js";
import { SqliteAudioTranscriptCheckpointStore } from "./audio-transcript-checkpoints.js";
import {
  AUDIO_TRANSCRIPT_INLINE_MAX_BYTES,
  completeWorkspaceAttachmentPreparation,
  failWorkspaceAttachmentPreparation,
  NATIVE_IMAGE_ATTACHMENT_MAX_BYTES,
  prepareWorkspaceAttachmentInput,
  resolveWorkspaceAttachmentReference,
  WorkspaceAttachmentPreparationError,
  type WorkspaceAttachmentPreprocessorDependencies,
  type WorkspaceAttachmentReference,
} from "./workspace-attachment-preprocessor.js";

const hasFfmpeg =
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

let testRoot: string;
let workspaceRoot: string;
const databases: DatabaseSync[] = [];

beforeEach(async () => {
  testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-audio-reference-test-"));
  workspaceRoot = path.join(testRoot, "workspace");
  await fs.mkdir(workspaceRoot);
});

afterEach(async () => {
  for (const db of databases.splice(0)) {
    db.close();
  }
  await fs.rm(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

async function writeWorkspaceFile(relativePath: string, content: string | Buffer): Promise<number> {
  const filePath = path.join(workspaceRoot, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  return (await fs.stat(filePath)).size;
}

async function createSparseWorkspaceFile(relativePath: string, size: number): Promise<void> {
  const filePath = path.join(workspaceRoot, relativePath);
  const handle = await fs.open(filePath, "w");
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

function reference(relativePath: string, size: number, mimeType: string): WorkspaceAttachmentReference {
  return {
    workspaceId: "workspace-1",
    path: relativePath,
    fileName: path.basename(relativePath),
    mimeType,
    size,
  };
}

function createCheckpointStore(): SqliteAudioTranscriptCheckpointStore {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return new SqliteAudioTranscriptCheckpointStore(db);
}

function dependencies(
  overrides: Partial<WorkspaceAttachmentPreprocessorDependencies> = {},
): Partial<WorkspaceAttachmentPreprocessorDependencies> {
  return {
    resolveAuthorizedWorkspaceRoot: () => workspaceRoot,
    probeAudio: async () => ({ durationMs: 60_000 }),
    transcribeAudio: async ({ filePath }) => ({ text: path.basename(filePath) }),
    checkpointStore: createCheckpointStore(),
    ...overrides,
  };
}

describe("resolveWorkspaceAttachmentReference", () => {
  it("rejects traversal and changed recorded size", async () => {
    await writeWorkspaceFile("inside.txt", "inside");
    await expect(
      resolveWorkspaceAttachmentReference({
        workspaceRoot,
        reference: reference("../outside.txt", 1, "text/plain"),
      }),
    ).rejects.toMatchObject({ code: "workspace_escape" });
    await expect(
      resolveWorkspaceAttachmentReference({
        workspaceRoot,
        reference: reference("inside.txt", 999, "text/plain"),
      }),
    ).rejects.toMatchObject({ code: "source_changed" });
  });

  it("rejects a symlink that resolves outside the agent workspace", async () => {
    const outsideRoot = path.join(testRoot, "outside");
    await fs.mkdir(outsideRoot);
    await fs.writeFile(path.join(outsideRoot, "audio.wav"), "outside");
    await fs.symlink(
      outsideRoot,
      path.join(workspaceRoot, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      resolveWorkspaceAttachmentReference({
        workspaceRoot,
        reference: reference("linked/audio.wav", 7, "audio/wav"),
      }),
    ).rejects.toMatchObject({ code: "workspace_escape" });
  });
});

describe("prepareWorkspaceAttachmentInput", () => {
  it("anchors default resolution to the workspace configured for the session agent", async () => {
    const size = await writeWorkspaceFile("agent.wav", "agent audio");
    const transcribeAudio = vi.fn(async () => ({ text: "agent transcript" }));

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-agent-root",
      sessionKey: "agent:test:main",
      message: "",
      attachments: [reference("agent.wav", size, "audio/wav")],
      cfg: { agents: { list: [{ id: "test", workspace: workspaceRoot }] } },
      dependencies: {
        probeAudio: async () => ({ durationMs: 1_000 }),
        transcribeAudio,
        checkpointStore: createCheckpointStore(),
      },
    });

    expect(result).toMatchObject({ agentId: "test", message: "agent transcript" });
    const canonicalFile = await fs.realpath(path.join(workspaceRoot, "agent.wav"));
    expect(transcribeAudio).toHaveBeenCalledWith(expect.objectContaining({ filePath: canonicalFile }));
  });

  it("uses direct transcription at 20 MiB and segments one byte above it", async () => {
    const threshold = 20 * 1024 * 1024;
    await createSparseWorkspaceFile("direct.m4a", threshold);
    await createSparseWorkspaceFile("long.m4a", threshold + 1);
    const createAudioSegment = vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await fs.writeFile(outputPath, "segment");
    });
    const transcribeAudio = vi.fn(async ({ filePath }: { filePath: string }) => ({
      text: path.basename(filePath) === "direct.m4a" ? "direct" : "long",
    }));

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-threshold",
      sessionKey: "agent:test:main",
      message: "",
      attachments: [reference("direct.m4a", threshold, "audio/mp4"), reference("long.m4a", threshold + 1, "audio/mp4")],
      cfg: {},
      dependencies: dependencies({
        fingerprintAudio: async () => "threshold-source",
        createAudioSegment,
        transcribeAudio,
        createScratchDir: async () => await fs.mkdtemp(path.join(testRoot, "threshold-scratch-")),
        removeScratchDir: async (directory) => {
          await fs.rm(directory, { recursive: true, force: true });
        },
      }),
    });

    expect(result.message).toBe("direct\n\nlong");
    expect(createAudioSegment).toHaveBeenCalledOnce();
    expect(transcribeAudio).toHaveBeenCalledTimes(2);
    const canonicalDirectFile = await fs.realpath(path.join(workspaceRoot, "direct.m4a"));
    expect(transcribeAudio.mock.calls[0]?.[0]).toMatchObject({
      filePath: canonicalDirectFile,
      mime: "audio/mp4",
    });
    expect(transcribeAudio.mock.calls[1]?.[0]).toMatchObject({ mime: "audio/flac" });
  });

  it("transcribes audio in attachment order and returns bounded image bytes", async () => {
    const firstSize = await writeWorkspaceFile("first.wav", "first audio");
    const imageSize = await writeWorkspaceFile("photo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const secondSize = await writeWorkspaceFile("second.wav", "second audio");
    const transcribeAudio = vi.fn(async ({ filePath }: { filePath: string }) => ({
      text: path.basename(filePath) === "first.wav" ? "first transcript" : "second transcript",
    }));

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-order",
      sessionKey: "agent:test:main",
      message: "original message",
      attachments: [
        reference("first.wav", firstSize, "audio/wav"),
        reference("photo.png", imageSize, "image/png"),
        reference("second.wav", secondSize, "audio/wav"),
      ],
      cfg: {},
      dependencies: dependencies({ transcribeAudio }),
    });

    expect(result).toEqual({
      agentId: "test",
      message: "first transcript\n\nsecond transcript\n\noriginal message",
      attachments: [
        {
          type: "image",
          mimeType: "image/png",
          fileName: "photo.png",
          content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
        },
      ],
    });
    expect(transcribeAudio).toHaveBeenCalledTimes(2);
  });

  it("saves transcripts over 10 KiB and returns a typed system hand-off", async () => {
    const size = await writeWorkspaceFile("interview.m4a", "audio");
    const transcript = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-large-transcript",
      sessionKey: "agent:test:main",
      message: "Summarise the main claims.",
      attachments: [reference("interview.m4a", size, "audio/mp4")],
      cfg: { agents: { list: [{ id: "test", workspace: workspaceRoot }] } },
      dependencies: dependencies({
        transcribeAudio: async () => ({ text: transcript }),
      }),
    });

    const relativePath = "attachments/transcripts/audio-transcript-delivery-large-transcript.txt";
    expect(result.message).toBe("Summarise the main claims.");
    expect(result.systemEntry).toMatchObject({
      type: "audio-transcript-ready",
      severity: "info",
      data: {
        source: "audio-transcript",
        path: relativePath,
        bytes: Buffer.byteLength(transcript, "utf8"),
        audioCount: 1,
      },
    });
    expect(result.savedTranscript).toEqual({ relativePath, bytes: Buffer.byteLength(transcript, "utf8") });
    expect(result.systemEntry?.text).toContain("Summarise the main claims.");
    expect(result.systemEntry?.text).toContain(`\`${relativePath}\``);
    expect(result.systemEntry?.text).toContain("`summarise_file`");
    expect(result.systemEntry?.text).not.toContain(transcript.slice(0, 100));
    expect(Buffer.byteLength(result.systemEntry?.text ?? "", "utf8")).toBeLessThan(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES);
    expect((await fs.readFile(path.join(workspaceRoot, ...relativePath.split("/")), "utf8")).trimEnd()).toBe(
      transcript,
    );
  });

  it("saves a jailed agent's long transcript in the chat's own folder, where its run can read it", async () => {
    // Chat folders are named under the instance identity's key.
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(testRoot, "state"));
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    const sessionKey = "agent:jailbot:main";
    const size = await writeWorkspaceFile("interview.m4a", "audio");
    const transcript = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-jailed-transcript",
      sessionKey,
      message: "Summarise the main claims.",
      attachments: [reference("interview.m4a", size, "audio/mp4")],
      cfg: { agents: { list: [{ id: "jailbot", workspace: workspaceRoot }] } },
      dependencies: dependencies({ transcribeAudio: async () => ({ text: transcript }) }),
    });

    // Under the chat's operator subfolder: never evicted, never counted (cleanup review).
    const relativePath = `media/inbound/${chatUploadFolderName(sessionKey)}/operator/transcripts/audio-transcript-delivery-jailed-transcript.txt`;
    expect(result.systemEntry?.data).toMatchObject({ path: relativePath });
    expect(result.systemEntry?.text).toContain(`\`${relativePath}\``);
    expect((await fs.readFile(path.join(workspaceRoot, ...relativePath.split("/")), "utf8")).trimEnd()).toBe(
      transcript,
    );
    await expect(fs.stat(path.join(workspaceRoot, "attachments"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes a jailed agent's long transcript only in its workspace's chat-folder turn", async () => {
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(testRoot, "state"));
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    const sessionKey = "agent:jailbot:main";
    const size = await writeWorkspaceFile("interview.m4a", "audio");
    const transcript = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);
    const folder = path.join(workspaceRoot, "media", "inbound", chatUploadFolderName(sessionKey)!);
    let release!: () => void;
    // An eviction or a deleted chat's folders going, under way in the agent's workspace.
    const held = withChatFoldersOf(workspaceRoot, async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    const preparing = prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-jailed-transcript-turn",
      sessionKey,
      message: "Summarise the main claims.",
      attachments: [reference("interview.m4a", size, "audio/mp4")],
      cfg: { agents: { list: [{ id: "jailbot", workspace: workspaceRoot }] } },
      dependencies: dependencies({ transcribeAudio: async () => ({ text: transcript }) }),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(fs.stat(folder)).rejects.toMatchObject({ code: "ENOENT" });
    release();
    await held;
    expect((await preparing).systemEntry?.data).toMatchObject({ source: "audio-transcript" });
    expect((await fs.readdir(path.join(folder, "operator", "transcripts"))).length).toBe(1);
  });

  it("never writes a jailed agent's long transcript through a linked chat folder", async () => {
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(testRoot, "state"));
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    const sessionKey = "agent:jailbot:main";
    const size = await writeWorkspaceFile("interview.m4a", "audio");
    const transcript = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);
    const elsewhere = path.join(testRoot, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.mkdir(path.join(workspaceRoot, "media"));
    await fs.symlink(elsewhere, path.join(workspaceRoot, "media", "inbound"));

    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-jailed-transcript-linked",
        sessionKey,
        message: "Summarise the main claims.",
        attachments: [reference("interview.m4a", size, "audio/mp4")],
        cfg: { agents: { list: [{ id: "jailbot", workspace: workspaceRoot }] } },
        dependencies: dependencies({ transcribeAudio: async () => ({ text: transcript }) }),
      }),
    ).rejects.toMatchObject({ code: "transcript_persist_failed" });
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it("keeps large audio transcripts on the ordinary prompt path when the turn includes an image", async () => {
    const audioSize = await writeWorkspaceFile("interview.m4a", "audio");
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const imageSize = await writeWorkspaceFile("photo.png", image);
    const transcript = "é".repeat(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES / 2 + 1);

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-large-transcript-with-image",
      sessionKey: "agent:test:main",
      message: "Compare the recording with the image.",
      attachments: [reference("interview.m4a", audioSize, "audio/mp4"), reference("photo.png", imageSize, "image/png")],
      cfg: { agents: { list: [{ id: "test", workspace: workspaceRoot }] } },
      dependencies: dependencies({
        transcribeAudio: async () => ({ text: transcript }),
      }),
    });

    expect(result.systemEntry).toBeUndefined();
    expect(result.message).toContain("Compare the recording with the image.");
    expect(result.message).toContain(
      "attachments/transcripts/audio-transcript-delivery-large-transcript-with-image.txt",
    );
    expect(result.message).not.toContain(transcript.slice(0, 100));
    expect(result.attachments).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        fileName: "photo.png",
        content: image.toString("base64"),
      },
    ]);
  });

  it("rejects malformed audio before provider work", async () => {
    const size = await writeWorkspaceFile("broken.wav", "not audio");
    const transcribeAudio = vi.fn(async () => ({ text: "should not run" }));

    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-malformed",
        sessionKey: "agent:test:main",
        message: "",
        attachments: [reference("broken.wav", size, "audio/wav")],
        cfg: {},
        dependencies: dependencies({
          probeAudio: async () => {
            throw new Error("ffprobe failed");
          },
          transcribeAudio,
        }),
      }),
    ).rejects.toMatchObject({ code: "malformed_audio" });
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("delivers an image too large to inline as a workspace path instead of failing", async () => {
    // Over the inline limit: the agent still gets the message and the manifest
    // path, it just gets no native block for this one, and nothing is read into
    // memory. Send what can be sent.
    const hugeSize = NATIVE_IMAGE_ATTACHMENT_MAX_BYTES + 1;
    await createSparseWorkspaceFile("huge.png", hugeSize);
    const transcribeAudio = vi.fn(async () => ({ text: "should not run" }));

    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-huge-image",
      sessionKey: "agent:test:main",
      message: "have a look at this",
      attachments: [reference("huge.png", hugeSize, "image/png")],
      cfg: {},
      dependencies: dependencies({ transcribeAudio }),
    });

    expect(result.message).toBe("have a look at this");
    expect(result.attachments).toEqual([]);
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("enforces the four-gigabyte and twelve-hour source limits before transcription", async () => {
    const transcribeAudio = vi.fn(async () => ({ text: "should not run" }));
    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-oversize",
        sessionKey: "agent:test:main",
        message: "",
        attachments: [reference("too-large.m4a", 4_000_000_001, "audio/mp4")],
        cfg: {},
        dependencies: dependencies({ transcribeAudio }),
      }),
    ).rejects.toMatchObject({ code: "source_too_large" });

    const size = await writeWorkspaceFile("too-long.m4a", "audio");
    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-overduration",
        sessionKey: "agent:test:main",
        message: "",
        attachments: [reference("too-long.m4a", size, "audio/mp4")],
        cfg: {},
        dependencies: dependencies({
          probeAudio: async () => ({ durationMs: 12 * 60 * 60_000 + 1 }),
          transcribeAudio,
        }),
      }),
    ).rejects.toMatchObject({ code: "audio_too_long" });
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("hands the duration limit to the probe, so a measured recording is capped by it", async () => {
    const size = await writeWorkspaceFile("voice.webm", "voice");
    const probeAudio = vi.fn(async (_params: { filePath: string; maxDurationMs?: number }) => ({ durationMs: 4_565 }));
    await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-limit-to-probe",
      sessionKey: "agent:test:main",
      message: "",
      attachments: [{ ...reference("voice.webm", size, "audio/webm;codecs=opus"), origin: "voice-recorder" }],
      cfg: {},
      dependencies: dependencies({ probeAudio }),
    });
    expect(probeAudio).toHaveBeenCalledWith(expect.objectContaining({ maxDurationMs: 12 * 60 * 60_000 }));
  });

  // The queued voice note that failed live on 16 Dec 2026: a Chromium
  // MediaRecorder WebM states no duration. Real file, real ffprobe and FFmpeg.
  it.skipIf(!hasFfmpeg)("transcribes a real Chromium recording that states no duration", async () => {
    const fixture = await fs.readFile(
      fileURLToPath(new URL("./test-fixtures/chromium-recording-no-duration.webm", import.meta.url)),
    );
    const size = await writeWorkspaceFile("attachments/recording.webm", fixture);
    const { probeAudio: _defaultProbe, ...withRealProbe } = dependencies({
      transcribeAudio: async () => ({ text: "voice note transcript" }),
    });
    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-chromium-webm",
      sessionKey: "agent:test:main",
      message: "",
      attachments: [
        { ...reference("attachments/recording.webm", size, "audio/webm;codecs=opus"), origin: "voice-recorder" },
      ],
      cfg: {},
      dependencies: withRealProbe,
    });
    expect(result.message).toBe("voice note transcript");
  });

  it("reuses completed long-audio chunks after a failed attempt", async () => {
    const sourceSize = 20 * 1024 * 1024 + 1;
    await createSparseWorkspaceFile("long.m4a", sourceSize);
    const checkpointStore = createCheckpointStore();
    const firstTranscribe = vi
      .fn()
      .mockResolvedValueOnce({ text: "opening shared phrase" })
      .mockRejectedValueOnce(new Error("provider unavailable"));
    const firstCreateSegment = vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await fs.writeFile(outputPath, "segment");
    });
    const shared = {
      resolveAuthorizedWorkspaceRoot: () => workspaceRoot,
      probeAudio: async () => ({ durationMs: 601_000 }),
      fingerprintAudio: async () => "stable-source",
      checkpointStore,
      createScratchDir: async () => await fs.mkdtemp(path.join(testRoot, "scratch-")),
      removeScratchDir: async (directory: string) => {
        await fs.rm(directory, { recursive: true, force: true });
      },
    } satisfies Partial<WorkspaceAttachmentPreprocessorDependencies>;

    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-resume",
        sessionKey: "agent:test:main",
        message: "original",
        attachments: [reference("long.m4a", sourceSize, "audio/mp4")],
        cfg: {},
        dependencies: {
          ...shared,
          transcribeAudio: firstTranscribe,
          createAudioSegment: firstCreateSegment,
        },
      }),
    ).rejects.toThrow("provider unavailable");

    const resumedTranscribe = vi.fn(async () => ({ text: "Shared phrase continues" }));
    const resumedCreateSegment = vi.fn(async ({ outputPath }: { outputPath: string }) => {
      await fs.writeFile(outputPath, "segment");
    });
    const result = await prepareWorkspaceAttachmentInput({
      deliveryId: "delivery-resume",
      sessionKey: "agent:test:main",
      message: "original",
      attachments: [reference("long.m4a", sourceSize, "audio/mp4")],
      cfg: {},
      dependencies: {
        ...shared,
        transcribeAudio: resumedTranscribe,
        createAudioSegment: resumedCreateSegment,
      },
    });

    expect(result.message).toBe("opening shared phrase continues\n\noriginal");
    expect(resumedCreateSegment).toHaveBeenCalledOnce();
    expect(resumedTranscribe).toHaveBeenCalledOnce();
    await completeWorkspaceAttachmentPreparation({
      deliveryId: "delivery-resume",
      checkpointStore,
    });
    expect(
      checkpointStore.getCompletedSegment({
        deliveryId: "delivery-resume",
        attachmentIndex: 0,
        sourceFingerprint: "stable-source",
        segmentIndex: 0,
      }),
    ).toBeUndefined();
  });

  it("stops between provider calls and removes scratch on cancellation", async () => {
    const sourceSize = 20 * 1024 * 1024 + 1;
    await createSparseWorkspaceFile("cancel.m4a", sourceSize);
    const controller = new AbortController();
    let scratchDir = "";
    const checkpointStore = createCheckpointStore();
    const transcribeAudio = vi.fn(async () => {
      controller.abort();
      return { text: "first segment" };
    });

    await expect(
      prepareWorkspaceAttachmentInput({
        deliveryId: "delivery-cancel",
        sessionKey: "agent:test:main",
        message: "",
        attachments: [reference("cancel.m4a", sourceSize, "audio/mp4")],
        cfg: {},
        signal: controller.signal,
        dependencies: dependencies({
          checkpointStore,
          probeAudio: async () => ({ durationMs: 601_000 }),
          fingerprintAudio: async () => "cancel-source",
          createScratchDir: async () => {
            scratchDir = await fs.mkdtemp(path.join(testRoot, "cancel-scratch-"));
            return scratchDir;
          },
          removeScratchDir: async (directory) => {
            await fs.rm(directory, { recursive: true, force: true });
          },
          createAudioSegment: async ({ outputPath }) => {
            await fs.writeFile(outputPath, "segment");
          },
          transcribeAudio,
        }),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(transcribeAudio).toHaveBeenCalledOnce();
    await expect(fs.stat(scratchDir)).rejects.toMatchObject({ code: "ENOENT" });
    await failWorkspaceAttachmentPreparation({
      deliveryId: "delivery-cancel",
      checkpointStore,
    });
  });
});

describe("prepareWorkspaceAttachmentInput: the operator's language", () => {
  afterEach(() => {
    resetOperatorCardFactsForTests();
  });

  async function languagesSent(params: {
    sessionKey: string;
    origin?: "voice-recorder";
    size?: number;
  }): Promise<unknown[]> {
    const size = params.size ?? (await writeWorkspaceFile("recording.webm", "voice note"));
    const transcribeAudio = vi.fn(async (_params: Record<string, unknown>) => ({ text: "Hello." }));
    await prepareWorkspaceAttachmentInput({
      deliveryId: `delivery-language-${Math.random()}`,
      sessionKey: params.sessionKey,
      message: "",
      attachments: [
        {
          ...reference("recording.webm", size, "audio/webm"),
          ...(params.origin ? { origin: params.origin } : {}),
        },
      ],
      cfg: {},
      dependencies: dependencies({ transcribeAudio: transcribeAudio as never }),
    });
    return transcribeAudio.mock.calls.map(([call]) => ("language" in call ? call.language : "(none)"));
  }

  it("hands a voice note the card's language as the provider's hint", async () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    expect(await languagesSent({ sessionKey: "agent:test:main", origin: "voice-recorder" })).toEqual(["mt"]);
  });

  it("sends no language while the card has none, so the provider detects it as before", async () => {
    registerOperatorCardFacts(() => ({}));
    expect(await languagesSent({ sessionKey: "agent:test:main", origin: "voice-recorder" })).toEqual(["(none)"]);
  });

  it("leaves an uploaded audio file and a sandboxed agent's voice note to detection", async () => {
    registerOperatorCardFacts(() => ({ language: "mt" }));
    // An uploaded recording can be anybody speaking anything; a hint in the
    // operator's language would make the provider translate it.
    expect(await languagesSent({ sessionKey: "agent:test:main" })).toEqual(["(none)"]);
    expect(await languagesSent({ sessionKey: "agent:jailbot:main", origin: "voice-recorder" })).toEqual(["(none)"]);
  });
});

describe("WorkspaceAttachmentPreparationError", () => {
  it("keeps a stable machine-readable code", () => {
    expect(new WorkspaceAttachmentPreparationError("source_changed", "changed")).toMatchObject({
      name: "WorkspaceAttachmentPreparationError",
      code: "source_changed",
    });
  });
});
