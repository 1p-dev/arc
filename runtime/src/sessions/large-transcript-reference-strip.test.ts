import { describe, expect, it } from "vitest";
import { buildLargeTranscriptReferenceMessage } from "../media-understanding/workspace-attachment-preprocessor.js";
import { appendAttachmentManifestToText } from "./chat-attachment-manifest-codec.js";
import {
  extractLargeTranscriptReferenceFromText,
  formatAudioTranscriptReferenceLine,
  readAudioTranscriptReference,
  stripLargeTranscriptReferenceFromText,
} from "./large-transcript-reference-strip.js";

const VOICE_REF = {
  workspaceId: "ws-main",
  path: "voice/long-note.webm",
  fileName: "long-note.webm",
  mimeType: "audio/webm",
  size: 48_000,
  origin: "voice-recorder" as const,
};

const PAPERCLIP_AUDIO_REF = {
  workspaceId: "ws-main",
  path: "uploads/clip.mp3",
  fileName: "clip.mp3",
  mimeType: "audio/mpeg",
  size: 12_000,
};

const PHOTO_REF = {
  workspaceId: "ws-main",
  path: "uploads/receipt.png",
  fileName: "receipt.png",
  mimeType: "image/png",
  size: 24_000,
};

const PDF_REF = {
  workspaceId: "ws-main",
  path: "uploads/notes.pdf",
  fileName: "notes.pdf",
  mimeType: "application/pdf",
  size: 16_000,
};

const PATH = "attachments/transcripts/audio-transcript-delivery-42.txt";
const JAILED_PATH =
  "media/inbound/0123456789abcdef0123456789abcdef/operator/transcripts/audio-transcript-delivery-42.txt";

describe("stripLargeTranscriptReferenceFromText", () => {
  it("strips the agent instructions from a webchat long recording with typed words", () => {
    const base = appendAttachmentManifestToText("What did I promise for Tuesday?", [VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: PATH,
      transcriptBytes: 12_345,
    });
    expect(stripLargeTranscriptReferenceFromText({ role: "user", content: stored }, stored)).toBe(base);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, provenance: { kind: "external_user", sourceChannel: "webchat" } },
        stored,
      ),
    ).toBe(base);
  });

  it("strips the agent instructions from a wordless webchat long recording and jailed transcript paths", () => {
    const base = appendAttachmentManifestToText("", [VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: JAILED_PATH,
      transcriptBytes: 10_242,
    });
    expect(stripLargeTranscriptReferenceFromText({ role: "user", content: stored }, stored)).toBe(base);
  });

  it("strips the agent instructions from an Inbox reply with a picture and long recording", () => {
    const base = appendAttachmentManifestToText("Compare the recording with the photo.", [PHOTO_REF, VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: PATH,
      transcriptBytes: 15_000,
    });
    const inboxMsg = {
      role: "user",
      content: [
        { type: "text", text: stored },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
      provenance: { kind: "external_user", sourceChannel: "in-app", origin: "operator", passedOn: true },
    };
    expect(stripLargeTranscriptReferenceFromText(inboxMsg, stored)).toBe(base);
  });

  it("strips the agent instructions from a pre-manifest Inbox reply carrying a native image block", () => {
    const withWords = buildLargeTranscriptReferenceMessage({
      userMessage: "Check the numbers on the whiteboard.",
      relativePath: PATH,
      transcriptBytes: 18_500,
    });
    const wordless = buildLargeTranscriptReferenceMessage({
      userMessage: "",
      relativePath: PATH,
      transcriptBytes: 18_500,
    });
    const inboxRow = (text: string) => ({
      role: "user",
      content: [
        { type: "text", text },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
      provenance: { kind: "external_user", sourceChannel: "in-app", origin: "operator", passedOn: true },
    });

    expect(stripLargeTranscriptReferenceFromText(inboxRow(withWords), withWords)).toBe(
      "Check the numbers on the whiteboard.",
    );
    expect(stripLargeTranscriptReferenceFromText(inboxRow(wordless), wordless)).toBe("");
  });

  it("keeps the exact words when a person types or pastes them without a recorded voice manifest", () => {
    const pastedStandalone = buildLargeTranscriptReferenceMessage({
      userMessage: "",
      relativePath: PATH,
      transcriptBytes: 12_345,
    });
    const pastedWithLead = buildLargeTranscriptReferenceMessage({
      userMessage: "Why did my chat show this?",
      relativePath: PATH,
      transcriptBytes: 12_345,
    });
    const pastedBeforeRecording = appendAttachmentManifestToText(pastedStandalone, [VOICE_REF]);
    const pastedAfterPdf = buildLargeTranscriptReferenceMessage({
      userMessage: appendAttachmentManifestToText("See note", [PDF_REF]),
      relativePath: PATH,
      transcriptBytes: 12_345,
    });
    const pastedAfterPaperclipAudio = buildLargeTranscriptReferenceMessage({
      userMessage: appendAttachmentManifestToText("See clip", [PAPERCLIP_AUDIO_REF]),
      relativePath: PATH,
      transcriptBytes: 12_345,
    });

    for (const sample of [
      pastedStandalone,
      pastedWithLead,
      pastedBeforeRecording,
      pastedAfterPdf,
      pastedAfterPaperclipAudio,
    ]) {
      expect(stripLargeTranscriptReferenceFromText({ role: "user", content: sample }, sample)).toBe(sample);
    }
  });

  it("preserves a person's pasted copy of the instructions when they also send a real long recording", () => {
    const pastedCaption = buildLargeTranscriptReferenceMessage({
      userMessage: "Bug quote",
      relativePath: PATH,
      transcriptBytes: 11_000,
    });
    const base = appendAttachmentManifestToText(pastedCaption, [VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: "attachments/transcripts/audio-transcript-real-99.txt",
      transcriptBytes: 14_000,
    });
    expect(stripLargeTranscriptReferenceFromText({ role: "user", content: stored }, stored)).toBe(base);
  });

  it("refuses to strip non-operator provenance, system entries, assistant rows, small byte counts, or unknown paths", () => {
    const base = appendAttachmentManifestToText("Review this", [VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: PATH,
      transcriptBytes: 12_345,
    });

    expect(stripLargeTranscriptReferenceFromText({ role: "assistant", content: stored }, stored)).toBe(stored);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, provenance: { kind: "inter_session", sourceSessionKey: "agent:a:main" } },
        stored,
      ),
    ).toBe(stored);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, provenance: { kind: "remote_peer" } },
        stored,
      ),
    ).toBe(stored);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, provenance: { kind: "external_user", sourceChannel: "telegram" } },
        stored,
      ),
    ).toBe(stored);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, playerOneSystem: { type: "audio-transcript-ready", data: {} } },
        stored,
      ),
    ).toBe(stored);
    expect(
      stripLargeTranscriptReferenceFromText(
        { role: "user", content: stored, teamChat: { direction: "incoming" } },
        stored,
      ),
    ).toBe(stored);

    const tooSmall = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: PATH,
      transcriptBytes: 10_240,
    });
    expect(stripLargeTranscriptReferenceFromText({ role: "user", content: tooSmall }, tooSmall)).toBe(tooSmall);

    const otherPath = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: "notes/audio-transcript-custom.txt",
      transcriptBytes: 12_345,
    });
    expect(stripLargeTranscriptReferenceFromText({ role: "user", content: otherPath }, otherPath)).toBe(otherPath);
  });

  it("extracts and validates transcript coordinates for agent readers and rejects forged metadata", () => {
    const base = appendAttachmentManifestToText("Check the recording.", [VOICE_REF]);
    const stored = buildLargeTranscriptReferenceMessage({
      userMessage: base,
      relativePath: PATH,
      transcriptBytes: 12_345,
    });
    expect(extractLargeTranscriptReferenceFromText({ role: "user", content: stored }, stored)).toEqual({
      text: base,
      transcript: { path: PATH, bytes: 12_345 },
    });

    const validRef = readAudioTranscriptReference({
      role: "user",
      __playerOne: { seq: 1, audioTranscript: { path: JAILED_PATH, bytes: 10_242 } },
    });
    expect(validRef).toEqual({ path: JAILED_PATH, bytes: 10_242 });
    expect(formatAudioTranscriptReferenceLine(validRef!)).toBe(
      `The attached audio transcript is saved at \`${JAILED_PATH}\` (10,242 UTF-8 bytes).`,
    );

    expect(
      readAudioTranscriptReference({
        role: "user",
        __playerOne: { audioTranscript: { path: "notes/custom.txt", bytes: 12_345 } },
      }),
    ).toBeUndefined();
    expect(
      readAudioTranscriptReference({
        role: "user",
        __playerOne: { audioTranscript: { path: PATH, bytes: 10_240 } },
      }),
    ).toBeUndefined();
  });
});
