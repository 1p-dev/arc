import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CHUNK 09 SERIES B PIN -- the four `chat-attachments.ts` exports nothing drove.
 *
 * `ensureAppendableSession` and `requireChatAttachmentRefsAccess` already have
 * suites (`chat-append-session-version.test.ts`, `chat-attachment-access.test.ts`).
 * The manifest codec and the audio transcription pass had none, and the codec is
 * the wire format the UI writes and the runtime reads back: the `<chat-attachments>`
 * block is what carries an upload from the composer to the transcript, to the
 * session-index title stripper, and to the 30 KiB inline-text cap. Its shape is a
 * contract in three places, so it is pinned here before it moves.
 *
 * `workspaceGet` and `transcribeAudioFileWithProvider` are doubled AT THE RUNTIME
 * MODULE so the doubles survive the move, and so is who transcribes
 * (`transcriptionChain`, the voice resolver's Transcription list, which the three recorder paths ask); `resolveAgentDir` was doubled at the
 * seam before the move (`agent-runtime` is one of the seven subpaths the tests
 * lane aliases to `runtime/dist`, so a source double would not have bitten) and
 * is re-aimed at `agents/agent-scope.ts` here, which is what the runtime module
 * imports.
 */

const mocks = vi.hoisted(() => ({
  workspaceGet: vi.fn(async (_id: string) => undefined as { localPath?: string } | undefined),
  transcribeAudioFileWithProvider: vi.fn(async () => ({ text: "" }) as { text?: string }),
  resolveAgentDir: vi.fn(() => "/agents/ada"),
  // A fixture provider as the Transcription list's answer: the order a recording is tried in.
  transcriptionChain: vi.fn(() => [{ provider: "player-one-fixture-am" }] as Array<{ provider: string; model?: string }>),
  // Whether the chat's account pool is why; recording-pool-refusal.test.ts in the runtime drives the real answers.
  emptyChainPoolRefusal: vi.fn((_cfg: unknown) => undefined as string | undefined),
  failedTranscriptionPoolRefusal: vi.fn((_error: unknown) => undefined as string | undefined),
}));

vi.mock("../../runtime/src/media-understanding/recording-pool-refusal.js", () => ({
  emptyChainPoolRefusal: mocks.emptyChainPoolRefusal,
  failedTranscriptionPoolRefusal: mocks.failedTranscriptionPoolRefusal,
}));

vi.mock("../../runtime/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: mocks.workspaceGet,
}));

vi.mock("../../runtime/src/media-understanding/runtime.js", () => ({
  transcribeAudioFileWithProvider: mocks.transcribeAudioFileWithProvider,
}));

vi.mock("../../runtime/src/voice/resolver/transcription.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  transcriptionChain: mocks.transcriptionChain,
}));

vi.mock("../../runtime/src/agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentDir: mocks.resolveAgentDir,
}));

// Who is sandboxed, without reading this machine's agent list.
vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));

import {
  registerOperatorCardFacts,
  resetOperatorCardFactsForTests,
} from "../../runtime/src/infra/operator-card-facts.js";

import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs,
} from "../../runtime/src/sessions/chat-attachment-manifest.js";

function ref(overrides: Partial<ChatAttachmentManifestRef> = {}): ChatAttachmentManifestRef {
  return {
    workspaceId: "ws-1",
    path: "media/uploads/note.png",
    fileName: "note.png",
    mimeType: "image/png",
    size: 1234,
    ...overrides,
  };
}

describe("appendAttachmentManifestToText", () => {
  it("returns the text untouched when there is nothing to attach", () => {
    expect(appendAttachmentManifestToText("hello", [])).toBe("hello");
  });

  it("joins the text and the manifest with one blank line", () => {
    const refs = [ref()];
    expect(appendAttachmentManifestToText("hello", refs)).toBe(
      `hello\n\n<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
    );
  });

  it("emits the manifest alone when the message is only whitespace", () => {
    const refs = [ref()];
    expect(appendAttachmentManifestToText("   \n ", refs)).toBe(
      `<chat-attachments>${JSON.stringify(refs)}</chat-attachments>`,
    );
  });
});

describe("extractAttachmentManifestFromText", () => {
  it("round-trips what appendAttachmentManifestToText wrote", () => {
    const refs = [ref(), ref({ path: "media/uploads/b.png", fileName: "b.png" })];
    expect(extractAttachmentManifestFromText(appendAttachmentManifestToText("hello", refs))).toEqual(
      { text: "hello", attachments: refs },
    );
  });

  it("returns the original text and no attachments when there is no manifest", () => {
    expect(extractAttachmentManifestFromText("just words")).toEqual({
      text: "just words",
      attachments: [],
    });
  });

  it("collects several blocks and rejoins the surrounding prose", () => {
    const a = ref({ fileName: "a.png", path: "a.png" });
    const b = ref({ fileName: "b.png", path: "b.png" });
    const text =
      `one\n\n<chat-attachments>${JSON.stringify([a])}</chat-attachments>\n\n` +
      `two\n\n<chat-attachments>${JSON.stringify([b])}</chat-attachments>`;
    expect(extractAttachmentManifestFromText(text)).toEqual({
      text: "one\n\ntwo",
      attachments: [a, b],
    });
  });

  it("drops an entry missing any of the six required fields, keeping its siblings", () => {
    const good = ref();
    const text = `hi\n\n<chat-attachments>${JSON.stringify([
      good,
      { workspaceId: "ws-1", path: "x", fileName: "x", mimeType: "image/png" },
      { ...good, size: "1234" },
    ])}</chat-attachments>`;
    expect(extractAttachmentManifestFromText(text).attachments).toEqual([good]);
  });

  it("keeps `origin` only for the voice recorder", () => {
    const voice = ref({ mimeType: "audio/webm", origin: "voice-recorder" });
    const other = ref({ fileName: "b.png", origin: "somewhere-else" as never });
    const text = `<chat-attachments>${JSON.stringify([voice, other])}</chat-attachments>`;
    const { attachments } = extractAttachmentManifestFromText(text);
    expect(attachments[0]).toHaveProperty("origin", "voice-recorder");
    expect(attachments[1]).not.toHaveProperty("origin");
  });

  it("strips a malformed manifest body rather than leaving raw manifest tags in the text", () => {
    // Malformed `<chat-attachments>` blocks are stripped so raw manifest tags
    // cannot survive into extracted text; the 30 KiB cap in
    // `inline-user-turn-limit.ts` validates JSON separately and still counts
    // malformed blocks toward the limit.
    const text = "hi\n\n<chat-attachments>{not json}</chat-attachments>";
    expect(extractAttachmentManifestFromText(text)).toEqual({ text: "hi", attachments: [] });
  });

  it("ignores a closing tag that precedes its opener", () => {
    const text = "</chat-attachments>trailing<chat-attachments>";
    expect(extractAttachmentManifestFromText(text)).toEqual({ text, attachments: [] });
  });
});

describe("buildAppendedTranscriptMessage", () => {
  it("carries the role, content and timestamp, marked as appended without a run", () => {
    expect(
      buildAppendedTranscriptMessage({ role: "user", message: "hi", timestamp: 1_700_000_000_000 }),
    ).toEqual({ role: "user", content: "hi", timestamp: 1_700_000_000_000, playerOneAppendedWithoutRun: true });
  });

  it("adds the idempotency key only when one is given", () => {
    expect(
      buildAppendedTranscriptMessage({
        role: "assistant",
        message: "hi",
        timestamp: 1,
        idempotencyKey: "k",
      }),
      // An assistant row takes pi's block shape (a bare string could not compact).
    ).toEqual({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 1, idempotencyKey: "k" });
    expect(
      buildAppendedTranscriptMessage({ role: "assistant", message: "hi", timestamp: 1 }),
    ).not.toHaveProperty("idempotencyKey");
  });
});

describe("transcribeAudioAttachmentRefs", () => {
  let root: string;
  const logger = { info: vi.fn(), warn: vi.fn() };

  function options(agentId = "ada") {
    return { config: {} as never, agentId, sessionKey: `agent:${agentId}:main`, logger };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "lane09b-attach-"));
    fs.mkdirSync(path.join(root, "media"), { recursive: true });
    fs.writeFileSync(path.join(root, "media", "note.webm"), "audio", "utf-8");
    logger.info.mockReset();
    logger.warn.mockReset();
    mocks.workspaceGet.mockReset();
    mocks.workspaceGet.mockResolvedValue({ localPath: root });
    mocks.transcribeAudioFileWithProvider.mockReset();
    mocks.transcribeAudioFileWithProvider.mockResolvedValue({ text: "hello there" });
    mocks.resolveAgentDir.mockClear();
    mocks.transcriptionChain.mockReset();
    mocks.transcriptionChain.mockReturnValue([{ provider: "player-one-fixture-am" }]);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    resetOperatorCardFactsForTests();
  });

  it("transcribes an audio reference with the provider the Transcription list names", async () => {
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm", fileName: "note.webm" });
    await expect(transcribeAudioAttachmentRefs([audio], options())).resolves.toEqual([
      "hello there",
    ]);
    expect(mocks.transcribeAudioFileWithProvider).toHaveBeenCalledWith({
      filePath: path.resolve(root, "media/note.webm"),
      cfg: {},
      agentDir: "/agents/ada",
      mime: "audio/webm",
      // No model: the media runner reads the provider's catalogue default.
      provider: "player-one-fixture-am",
    });
    expect(mocks.transcriptionChain).toHaveBeenCalledWith({});
    expect(logger.info).toHaveBeenCalledWith(
      "chat.appendMessage: transcribed audio attachment note.webm -> 11 chars",
    );
  });

  describe("the operator's language", () => {
    const voice = () =>
      ref({ mimeType: "audio/webm", path: "media/note.webm", fileName: "recording.webm", origin: "voice-recorder" });
    const upload = () => ref({ mimeType: "audio/webm", path: "media/note.webm", fileName: "meeting.webm" });
    const languagesSent = () =>
      mocks.transcribeAudioFileWithProvider.mock.calls.map((call) => {
        const params = (call as unknown[])[0] as Record<string, unknown>;
        return "language" in params ? params.language : "(none)";
      });

    it("hands a voice note the card's language as the provider's hint", async () => {
      registerOperatorCardFacts(() => ({ language: "mt" }));
      await transcribeAudioAttachmentRefs([voice()], options());
      expect(languagesSent()).toEqual(["mt"]);
    });

    it("sends no language while the card has none, so the provider detects it as before", async () => {
      registerOperatorCardFacts(() => ({}));
      await transcribeAudioAttachmentRefs([voice()], options());
      expect(languagesSent()).toEqual(["(none)"]);
    });

    it("leaves an uploaded audio file and a sandboxed agent's voice note to detection", async () => {
      registerOperatorCardFacts(() => ({ language: "mt" }));
      // An uploaded recording can be anybody speaking anything; a hint in the
      // operator's language would make the provider translate it.
      await transcribeAudioAttachmentRefs([upload(), voice()], options());
      expect(languagesSent()).toEqual(["(none)", "mt"]);
      mocks.transcribeAudioFileWithProvider.mockClear();
      await transcribeAudioAttachmentRefs([voice()], options("jailbot"));
      expect(languagesSent()).toEqual(["(none)"]);
    });
  });

  it("hands on the model the Transcription list names", async () => {
    mocks.transcriptionChain.mockReturnValue([{ provider: "player-one-fixture-am", model: "am-transcribe-file" }]);
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await transcribeAudioAttachmentRefs([audio], options());
    expect(mocks.transcribeAudioFileWithProvider).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "player-one-fixture-am", model: "am-transcribe-file" }),
    );
  });

  it("refuses, naming the Voice notes list, and transcribes nothing when no provider can", async () => {
    mocks.transcriptionChain.mockReturnValue([]);
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await expect(transcribeAudioAttachmentRefs([audio, audio], options())).resolves.toEqual([]);
    expect(mocks.transcribeAudioFileWithProvider).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Voice notes list"));
  });

  it("asks who transcribes once for many references, and not at all without audio", async () => {
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await transcribeAudioAttachmentRefs([audio, audio, audio], options());
    expect(mocks.transcriptionChain).toHaveBeenCalledTimes(1);
    mocks.transcriptionChain.mockClear();
    await transcribeAudioAttachmentRefs([ref()], options());
    expect(mocks.transcriptionChain).not.toHaveBeenCalled();
  });

  it("skips every non-audio reference without touching the provider", async () => {
    await expect(transcribeAudioAttachmentRefs([ref()], options())).resolves.toEqual([]);
    expect(mocks.workspaceGet).not.toHaveBeenCalled();
    expect(mocks.transcribeAudioFileWithProvider).not.toHaveBeenCalled();
  });

  it("refuses a path that escapes the workspace, and says so", async () => {
    const escape = ref({
      mimeType: "audio/webm",
      path: "../outside.webm",
      fileName: "outside.webm",
    });
    await expect(transcribeAudioAttachmentRefs([escape], options())).resolves.toEqual([]);
    expect(mocks.transcribeAudioFileWithProvider).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "chat.appendMessage: rejected out-of-workspace audio path (../outside.webm)",
    );
  });

  it("skips a reference whose workspace has no local path", async () => {
    mocks.workspaceGet.mockResolvedValue(undefined);
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await expect(transcribeAudioAttachmentRefs([audio], options())).resolves.toEqual([]);
    expect(mocks.transcribeAudioFileWithProvider).not.toHaveBeenCalled();
  });

  it("drops an empty transcript rather than pushing a blank turn", async () => {
    mocks.transcribeAudioFileWithProvider.mockResolvedValue({ text: "   " });
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await expect(transcribeAudioAttachmentRefs([audio], options())).resolves.toEqual([]);
  });

  it("warns and continues when the provider throws, so one bad clip is not the whole turn", async () => {
    mocks.transcribeAudioFileWithProvider
      .mockRejectedValueOnce(new Error("provider down"))
      .mockResolvedValueOnce({ text: "second" });
    const first = ref({ mimeType: "audio/webm", path: "media/note.webm", fileName: "a.webm" });
    const second = ref({ mimeType: "audio/webm", path: "media/note.webm", fileName: "b.webm" });
    await expect(transcribeAudioAttachmentRefs([first, second], options())).resolves.toEqual([
      "second",
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("chat.appendMessage: audio transcription error:"),
    );
  });

  it("reports the pool's refusal when no provider can transcribe, and when a clip fails for it", async () => {
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    const onPoolRefusal = vi.fn();
    mocks.transcriptionChain.mockReturnValueOnce([]);
    mocks.emptyChainPoolRefusal.mockReturnValueOnce("no account");
    await expect(transcribeAudioAttachmentRefs([audio], { ...options(), onPoolRefusal })).resolves.toEqual([]);
    expect(onPoolRefusal.mock.calls).toEqual([["no account"]]);

    onPoolRefusal.mockClear();
    const refused = new Error("refused for the pool");
    mocks.transcribeAudioFileWithProvider.mockRejectedValueOnce(refused);
    mocks.failedTranscriptionPoolRefusal.mockReturnValueOnce("switched off");
    await expect(transcribeAudioAttachmentRefs([audio], { ...options(), onPoolRefusal })).resolves.toEqual([]);
    expect(mocks.failedTranscriptionPoolRefusal).toHaveBeenLastCalledWith(refused);
    expect(onPoolRefusal.mock.calls).toEqual([["switched off"]]);

    onPoolRefusal.mockClear();
    mocks.transcribeAudioFileWithProvider.mockRejectedValueOnce(new Error("provider down"));
    await transcribeAudioAttachmentRefs([audio], { ...options(), onPoolRefusal });
    expect(onPoolRefusal).not.toHaveBeenCalled();
  });

  it("resolves the agent directory once for many references", async () => {
    const audio = ref({ mimeType: "audio/webm", path: "media/note.webm" });
    await transcribeAudioAttachmentRefs([audio, audio, audio], options());
    expect(mocks.resolveAgentDir).toHaveBeenCalledTimes(1);
    expect(mocks.transcribeAudioFileWithProvider).toHaveBeenCalledTimes(3);
  });
});
