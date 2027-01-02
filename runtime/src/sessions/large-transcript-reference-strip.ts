import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { extractAttachmentManifestFromText, isVoiceRecording } from "./chat-attachment-manifest-codec.js";
import { normalizeInputProvenance } from "./input-provenance.js";

/** Matches `AUDIO_TRANSCRIPT_INLINE_MAX_BYTES` in `media-understanding/workspace-attachment-preprocessor.ts`. */
const AUDIO_TRANSCRIPT_INLINE_MAX_BYTES = 10 * 1024;

/**
 * Exact workspace-relative path written by `persistLargeAudioTranscript`:
 * - `attachments/transcripts/audio-transcript-<safeId>.txt`, or
 * - `media/inbound/<32-hex-chat-folder>/operator/transcripts/audio-transcript-<safeId>.txt`
 */
const LARGE_TRANSCRIPT_PATH_SOURCE =
  "(?:attachments/transcripts|media/inbound/[0-9a-f]{32}/operator/transcripts)/audio-transcript-[A-Za-z0-9_-]{1,80}\\.txt";

const LARGE_TRANSCRIPT_PATH_RE = new RegExp(`^${LARGE_TRANSCRIPT_PATH_SOURCE}$`);

const USE_WITH_TYPED = "Use that file as the source for this request.";
const USE_WITHOUT_TYPED = "The transcript is this message: read it and respond to it.";
const LARGE_TRANSCRIPT_MARKER = "The attached audio transcript is saved at `";

/**
 * Exact two-paragraph trailer appended by `buildLargeTranscriptReferenceMessage`
 * (`media-understanding/workspace-attachment-preprocessor.ts`), anchored to the end of the text.
 */
const LARGE_TRANSCRIPT_TRAILER_RE = new RegExp(
  `(?:^|\\r?\\n\\r?\\n)The attached audio transcript is saved at \`(${LARGE_TRANSCRIPT_PATH_SOURCE})\` ` +
    `\\((\\d{1,3}(?:,\\d{3})+|\\d+) UTF-8 bytes\\)\\.\\r?\\n\\r?\\n` +
    `(${USE_WITH_TYPED.replace(/\./g, "\\.")}|${USE_WITHOUT_TYPED.replace(/\./g, "\\.")}) ` +
    `For a summary or analysis, use \`summarise_file\` with the path instead of loading the whole transcript into this chat\\.[ \\t]*$`,
);

const TRAILING_MANIFEST_END_RE = /<\/chat-attachments>[ \t]*$/;

export type LargeTranscriptReference = {
  path: string;
  bytes: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function hasImageContentBlock(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((block) => asRecord(block)?.type === "image");
}

function isEligibleRow(message: unknown): { eligible: false } | { eligible: true; isInAppInbox: boolean } {
  const record = asRecord(message);
  if (!record || record.role !== "user") {
    return { eligible: false };
  }
  if (
    asRecord(record.playerOneSystem ?? record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    asRecord(asRecord(record.__playerOne)?.system) ||
    asRecord(record.__playerOne)?.kind === "system" ||
    asRecord(record.teamChat)
  ) {
    return { eligible: false };
  }
  const provenance = normalizeInputProvenance(record.provenance);
  if (provenance === undefined) {
    return { eligible: true, isInAppInbox: false };
  }
  if (provenance.kind === "external_user" && provenance.sourceChannel === "webchat") {
    return { eligible: true, isInAppInbox: false };
  }
  if (provenance.kind === "external_user" && provenance.sourceChannel === "in-app") {
    return { eligible: true, isInAppInbox: true };
  }
  return { eligible: false };
}

/**
 * Remove the agent-facing reference trailer that `buildLargeTranscriptReferenceMessage`
 * appends when a voice recording's transcript exceeds 10 KiB and stays on a user row
 * (composer long recordings and image-bearing Inbox replies), returning the stripped
 * text together with the saved transcript's path and byte size when stripped.
 *
 * Stored transcripts and what the agent reads stay untouched; this runs only on read.
 * To preserve pasted or typed text, stripping is gated by the row's recorded role,
 * provenance, and attachment structure:
 * - webchat / Inbox rows carrying a `<chat-attachments>` manifest immediately before the
 *   trailer with a recorded audio attachment (a voice-recorder clip for webchat; any
 *   `audio/*` ref for in-app Inbox replies), or
 * - pre-manifest in-app Inbox rows that carry a native image content block alongside the
 *   exact trailer.
 *
 * A person who types or pastes the same sentences without that recorded attachment
 * structure — or as a caption before their recording's manifest — keeps their words.
 */
export function extractLargeTranscriptReferenceFromText(
  message: unknown,
  text: string,
): { text: string; transcript?: LargeTranscriptReference } {
  if (!text || !text.includes(LARGE_TRANSCRIPT_MARKER)) {
    return { text };
  }
  const eligibility = isEligibleRow(message);
  if (!eligibility.eligible) {
    return { text };
  }
  const match = LARGE_TRANSCRIPT_TRAILER_RE.exec(text);
  if (!match) {
    return { text };
  }
  const relativePath = match[1];
  const rawBytes = match[2];
  const bytes = Number(rawBytes.replace(/,/g, ""));
  if (!Number.isSafeInteger(bytes) || bytes <= AUDIO_TRANSCRIPT_INLINE_MAX_BYTES) {
    return { text };
  }
  if (bytes.toLocaleString("en-GB") !== rawBytes) {
    return { text };
  }
  const before = text.slice(0, match.index);
  const useLine = match[3];
  const extracted = extractAttachmentManifestFromText(before);
  const hasTypedWords = extracted.text.trim().length > 0;
  if (hasTypedWords ? useLine !== USE_WITH_TYPED : useLine !== USE_WITHOUT_TYPED) {
    return { text };
  }

  if (TRAILING_MANIFEST_END_RE.test(before)) {
    const hasRecordedAudio = eligibility.isInAppInbox
      ? extracted.attachments.some((ref) => ref.mimeType.startsWith("audio/"))
      : extracted.attachments.some(isVoiceRecording);
    return hasRecordedAudio ? { text: before, transcript: { path: relativePath, bytes } } : { text };
  }

  if (
    eligibility.isInAppInbox &&
    !before.includes("<chat-attachments>") &&
    hasImageContentBlock(asRecord(message)?.content)
  ) {
    return { text: before, transcript: { path: relativePath, bytes } };
  }

  return { text };
}

/** Convenience wrapper returning only the display text with any runtime transcript trailer removed. */
export function stripLargeTranscriptReferenceFromText(message: unknown, text: string): string {
  return extractLargeTranscriptReferenceFromText(message, text).text;
}

/**
 * Read the validated saved-transcript coordinates stored on `__playerOne.audioTranscript`
 * when `stripEnvelopeFromMessage` removed the trailer from display text, so agent history
 * readers still learn where the saved transcript lives and how large it is.
 */
export function readAudioTranscriptReference(message: unknown): LargeTranscriptReference | undefined {
  const record = asRecord(message);
  const meta = asRecord(record?.__playerOne);
  const raw = asRecord(meta?.audioTranscript);
  if (!raw || typeof raw.path !== "string" || typeof raw.bytes !== "number") {
    return undefined;
  }
  if (!LARGE_TRANSCRIPT_PATH_RE.test(raw.path)) {
    return undefined;
  }
  if (!Number.isSafeInteger(raw.bytes) || raw.bytes <= AUDIO_TRANSCRIPT_INLINE_MAX_BYTES) {
    return undefined;
  }
  return { path: raw.path, bytes: raw.bytes };
}

/** Single-line reference emitted to agent readers so they can still open or summarise the saved transcript. */
export function formatAudioTranscriptReferenceLine(ref: LargeTranscriptReference): string {
  return `The attached audio transcript is saved at \`${ref.path}\` (${ref.bytes.toLocaleString("en-GB")} UTF-8 bytes).`;
}
