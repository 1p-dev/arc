import path from "node:path";
import { isKnownToolName } from "../agents/tools/registry/mcp-catalogue.js";
import { normalizeRouterToolNamesInArgs } from "../agents/tools/registry/tool-name-alias.js";
import { type InboundMediaNoteAttachment, parseStoredInboundMediaNote } from "../auto-reply/media-note.js";
import { extractInboundSenderLabel, stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { playerOneStatePath, isSamePath } from "../canon/paths.js";
import { extractMediaUserText } from "../media-understanding/format.js";
import { readTrailingFileContextBlocks } from "../media/file-context.js";
import { extractOriginalFilename, isSavedMediaId } from "../media/store.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../sessions/generated-media-destination.js";
import { readInboundMediaNoteCutover } from "../sessions/inbound-media-note-cutover.js";
import {
  extractLargeTranscriptReferenceFromText,
  type LargeTranscriptReference,
} from "../sessions/large-transcript-reference-strip.js";
import { stripEnvelope, stripMessageIdHints } from "../shared/chat-envelope.js";
import { stripTelephonyPinTag } from "../voice/telephony/spoken-stream.js";

export { stripEnvelope };

function extractMessageSenderLabel(entry: Record<string, unknown>): string | null {
  if (typeof entry.senderLabel === "string" && entry.senderLabel.trim()) {
    return entry.senderLabel.trim();
  }
  if (typeof entry.content === "string") {
    return extractInboundSenderLabel(entry.content);
  }
  if (Array.isArray(entry.content)) {
    for (const item of entry.content) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const text = (item as { text?: unknown }).text;
      if (typeof text !== "string") {
        continue;
      }
      const senderLabel = extractInboundSenderLabel(text);
      if (senderLabel) {
        return senderLabel;
      }
    }
  }
  if (typeof entry.text === "string") {
    return extractInboundSenderLabel(entry.text);
  }
  return null;
}

function stripEnvelopeFromContentWithRole(
  content: unknown[],
  stripUserEnvelope: boolean,
  stripPinTag: boolean,
  message: Record<string, unknown>,
): { content: unknown[]; changed: boolean; audioTranscript?: LargeTranscriptReference } {
  let changed = false;
  let audioTranscript: LargeTranscriptReference | undefined;
  const next: unknown[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") {
      next.push(item);
      continue;
    }
    const entry = item as Record<string, unknown>;
    if (stripPinTag && (entry.type === "toolCall" || entry.type === "tool_use") && typeof entry.name === "string") {
      const argKey = entry.type === "toolCall" ? "arguments" : "input";
      const updated = normalizeRouterToolNamesInArgs(entry.name, entry[argKey], isKnownToolName);
      if (updated !== entry[argKey]) {
        changed = true;
        next.push({ ...entry, [argKey]: updated });
        continue;
      }
    }
    if (entry.type !== "text" || typeof entry.text !== "string") {
      next.push(item);
      continue;
    }
    const inboundStripped = stripInboundMetadata(entry.text);
    const envelopeStripped = stripUserEnvelope
      ? stripMessageIdHints(stripEnvelope(inboundStripped))
      : stripPinTag
        ? stripTelephonyPinTag(inboundStripped)
        : inboundStripped;
    const largeTranscript = stripUserEnvelope
      ? extractLargeTranscriptReferenceFromText(message, envelopeStripped)
      : { text: envelopeStripped };
    const stripped = largeTranscript.text;
    if (largeTranscript.transcript) {
      audioTranscript ??= largeTranscript.transcript;
    }
    if (stripped === entry.text) {
      next.push(item);
      continue;
    }
    changed = true;
    if (largeTranscript.transcript && stripped === "" && content.length > 1) {
      continue;
    }
    next.push({
      ...entry,
      text: stripped,
    });
  }
  return { content: next, changed, ...(audioTranscript ? { audioTranscript } : {}) };
}

/**
 * A MIME type as the runtime wrote it. The note carries the channel's content
 * type verbatim (`formatMediaAttachedLine`), which is the media store's
 * detected type: a type and subtype, and sometimes parameters, as a Telegram
 * voice note's `audio/ogg; codecs=opus` (file-type's own spelling). So: one
 * type token, a slash, one subtype token, then any number of `;` parameters,
 * each `name=value` with a token or a quoted token as the value. No spaces
 * except the one after a `;`, so a parameter cannot carry a sentence.
 */
const MIME_NAME = "[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*";
const MIME_PARAM_WORD = "[A-Za-z0-9!#$%&'*+.^_`|~-]+";
const MIME_TYPE_RE = new RegExp(
  `^${MIME_NAME}\\/${MIME_NAME}(?:; ?${MIME_PARAM_WORD}=(?:${MIME_PARAM_WORD}|"${MIME_PARAM_WORD}"))*$`,
);

/**
 * Is this note line exactly what the runtime wrote for a file a channel saved:
 * a media-store file name directly in the store's `inbound` folder, a MIME type
 * token, and a URL that is the same path (the only URL channels on the shared
 * pipeline ever gave it)? Compared as written.
 * Anything else is somebody's text, and the row is shown as stored.
 */
function isRuntimeWrittenNoteEntry(attachment: InboundMediaNoteAttachment): boolean {
  const filePath = attachment.path;
  if (!path.isAbsolute(filePath) || path.normalize(filePath) !== filePath) {
    return false;
  }
  if (!isSamePath(playerOneStatePath("media", "inbound"), path.dirname(filePath), { realpath: false })) {
    return false;
  }
  if (!isSavedMediaId(path.basename(filePath))) {
    return false;
  }
  if (attachment.mimeType !== undefined && !MIME_TYPE_RE.test(attachment.mimeType)) {
    return false;
  }
  return attachment.url === undefined || attachment.url === filePath;
}

function storedNoteMediaBlock(attachment: InboundMediaNoteAttachment): Record<string, unknown> {
  const mimeType = attachment.mimeType;
  const type = mimeType?.startsWith("image/") ? "image" : mimeType?.startsWith("audio/") ? "audio" : "file";
  return {
    type,
    mediaPath: attachment.path,
    fileName: extractOriginalFilename(attachment.path),
    ...(mimeType ? { mimeType } : {}),
  };
}

/**
 * Show a message an older runtime stored with its inbound media note in front
 * as what the sender sent: the caption, then the files.
 *
 * Until 2026-10-01 the note (`[media attached: ...]` and the reply hint) was
 * written into the sender's own message, so the web chat showed it in their
 * bubble instead of the picture. New messages carry the note as a typed entry
 * and their files as a manifest; rows already on disk are read here, on the
 * way out, and never rewritten: the transcript is append-only and the model
 * replays it as it was. `parseStoredInboundMediaNote` owns the grammar and
 * explains why reading it is not gating on English.
 *
 * An outside sender can type the note's shape, and reading theirs back would
 * hide their words from the operator while the model reads them all. So a row
 * is read back only when all of these hold, and is otherwise shown as stored:
 * it is a person's row (no provenance: a typed entry, a teammate's or a peer's
 * message is left alone); it was stored before this instance's cut-over
 * (`inbound-media-note-cutover.ts`), after which no row carries the note; and
 * every note line is exactly what the runtime wrote for a media-store file
 * (`isRuntimeWrittenNoteEntry`).
 *
 * Each file becomes a media block naming its media-store path (`mediaPath`);
 * the UI signs that path through the media route to draw it. The row's own
 * inline image blocks are the model's copy of the same files and give way to
 * those blocks, as inline media gives way to a manifest's.
 */
function projectStoredInboundMediaNote(entry: Record<string, unknown>): Record<string, unknown> | null {
  if (entry.provenance !== undefined || typeof entry.timestamp !== "number") {
    return null;
  }
  const content = entry.content;
  const blocks: unknown[] =
    typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return null;
  }
  const textBlock = blocks[textIndex] as Record<string, unknown> & { text: string };
  const parsed = parseStoredInboundMediaNote(textBlock.text.trimStart());
  if (!parsed || !parsed.attachments.every(isRuntimeWrittenNoteEntry)) {
    return null;
  }
  const cutover = readInboundMediaNoteCutover();
  if (cutover === undefined || entry.timestamp >= cutover) {
    return null;
  }
  const caption = storedSenderWords(
    parsed.caption,
    new Set(parsed.attachments.map((attachment) => path.basename(attachment.path))),
    entry.timestamp,
  );
  const next: unknown[] = [];
  for (const [index, block] of blocks.entries()) {
    if (index === textIndex) {
      if (caption) {
        next.push({ ...textBlock, text: caption });
      }
      continue;
    }
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
      continue;
    }
    next.push(block);
  }
  next.push(...parsed.attachments.map(storedNoteMediaBlock));
  return { ...entry, content: next };
}

/**
 * The sender's words in a row this runtime wrote, without what it appended to
 * them before the context cut-over (`inbound-media-note-cutover.ts`): the
 * media understanding pass's `<file>` blocks with a document's text, each
 * naming one of the row's own files (`ownFiles`, by stored file name), and the
 * channel placeholder (`<media:document>`) a message that is only a file
 * carried. A block that names any other file, or a row stored after the
 * cut-over, keeps its text as stored.
 */
function storedSenderWords(text: string, ownFiles: ReadonlySet<string>, timestamp: number): string {
  const cutover = readInboundMediaNoteCutover("context");
  if (cutover === undefined || timestamp >= cutover) {
    return text;
  }
  let words = text;
  const trailing = readTrailingFileContextBlocks(words);
  if (
    trailing?.blocks.every(
      (block) => ownFiles.has(block.name) && (block.mimeType === undefined || MIME_TYPE_RE.test(block.mimeType)),
    )
  ) {
    words = trailing.before;
  }
  // The pass wrote the channel's `Body`, which opens with the channel's
  // envelope (`stripEnvelope`, the reader the display already uses) before
  // the placeholder; read past it so the placeholder is seen for what it is.
  return extractMediaUserText(stripEnvelope(words)) ?? "";
}

/**
 * A transcribed channel voice note stored before the voice cut-over: the
 * runtime wrote the transcript, then the channel's `Body` when the sender
 * wrote no words, which is the channel's envelope and its placeholder
 * (`[Telegram <sender> ...] <media:audio>`), then the manifest. That last
 * paragraph is dropped; the transcript stays as the message, as a web voice
 * note's does. Only when the row's manifest holds a voice recording the
 * runtime transcribed (origin `voice-recorder`, audio), and only when the
 * paragraph is exactly an envelope (`stripEnvelope` removes one) followed by
 * nothing but a placeholder. Anything else is the sender's text and stays.
 */
function storedVoiceNoteWords(text: string, hasTranscribedVoiceNote: boolean, timestamp: number): string {
  const cutover = readInboundMediaNoteCutover("voice");
  if (!hasTranscribedVoiceNote || cutover === undefined || timestamp >= cutover) {
    return text;
  }
  const split = text.lastIndexOf("\n\n");
  if (split <= 0) {
    return text;
  }
  const last = text.slice(split + 2);
  const opened = stripEnvelope(last);
  if (opened === last || extractMediaUserText(opened) !== undefined) {
    return text;
  }
  return text.slice(0, split).trimEnd();
}

const TRAILING_MANIFEST_RE = /<chat-attachments>([\s\S]*?)<\/chat-attachments>\s*$/;

/**
 * Show a message stored after the note's cut-over as what the sender sent.
 * Such a row already carries its files as a manifest the runtime wrote (every
 * entry a file it put in the chat's `media/inbound/`), but may have kept, in
 * front of it, the text the media understanding pass extracted from a
 * document and the channel's envelope and placeholder (`storedSenderWords`,
 * before the context cut-over), or, after a voice note's transcript, the
 * channel's envelope and placeholder (`storedVoiceNoteWords`, before the voice
 * cut-over). Those go; the manifest stays, and the UI draws the files from it
 * as for any message.
 */
function projectStoredManifestRow(entry: Record<string, unknown>): Record<string, unknown> | null {
  if (entry.provenance !== undefined || typeof entry.timestamp !== "number") {
    return null;
  }
  const content = entry.content;
  const blocks: unknown[] =
    typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return null;
  }
  const textBlock = blocks[textIndex] as Record<string, unknown> & { text: string };
  const manifest = TRAILING_MANIFEST_RE.exec(textBlock.text);
  if (!manifest) {
    return null;
  }
  const files = new Set<string>();
  let hasTranscribedVoiceNote = false;
  try {
    const refs = JSON.parse(manifest[1] ?? "") as unknown;
    if (!Array.isArray(refs) || refs.length === 0) {
      return null;
    }
    for (const ref of refs) {
      const {
        path: refPath,
        origin,
        mimeType,
      } = (ref ?? {}) as { path?: unknown; origin?: unknown; mimeType?: unknown };
      if (
        typeof refPath !== "string" ||
        path.posix.dirname(refPath) !== INBOUND_MEDIA_RELATIVE_DIR ||
        !isSavedMediaId(path.posix.basename(refPath))
      ) {
        return null;
      }
      files.add(path.posix.basename(refPath));
      hasTranscribedVoiceNote ||=
        origin === "voice-recorder" && typeof mimeType === "string" && mimeType.startsWith("audio/");
    }
  } catch {
    return null;
  }
  const stored = textBlock.text.slice(0, manifest.index).trimEnd();
  const words = storedVoiceNoteWords(
    storedSenderWords(stored, files, entry.timestamp),
    hasTranscribedVoiceNote,
    entry.timestamp,
  );
  if (words === stored) {
    return null;
  }
  const text = words ? `${words}\n\n${manifest[0].trim()}` : manifest[0].trim();
  const next = blocks.map((block, index) => (index === textIndex ? { ...textBlock, text } : block));
  return { ...entry, content: next };
}

/**
 * The queued system events an older runtime wrote at the head of a person's
 * message: one or more lines, each starting `System: ` exactly as the runtime
 * spelled it (an inbound `System:` is rewritten to `System (untrusted):`
 * before it is stored), then a blank line, then what the person sent.
 */
const STORED_SYSTEM_EVENTS_PREFIX_RE = /^(?:System: [^\n]*\n)*System: [^\n]*\n\n(?=\S)/;

/**
 * Show a message an older runtime stored with the queued system events in
 * front of it as what the person sent.
 *
 * Until 2026-10-02 the turn's drained system events (a reaction, a setting
 * changed, and on Teams, Slack and Mattermost a copy of the message itself)
 * were prefixed to the message as `System: [time] ...` lines, so the web chat
 * drew the whole row as a system card with the person's words gone. New turns
 * carry them as a typed `system-events` entry before the message. Rows on disk
 * are read here, on the way out, and never rewritten; the model replays them
 * as stored. Like the media note's read-back, only a person's row (no
 * provenance) stored before this instance's `system-events` cut-over is read,
 * and only when its head is exactly the runtime's block; anything else shows
 * as stored. A model switch in such a row needs nothing from it: the switch
 * divider is drawn from the transcript's own `model_change` record.
 */
function projectStoredSystemEventsPrefix(entry: Record<string, unknown>): Record<string, unknown> | null {
  if (entry.provenance !== undefined || typeof entry.timestamp !== "number") {
    return null;
  }
  const content = entry.content;
  const blocks: unknown[] =
    typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const textIndex = blocks.findIndex(
    (block) =>
      !!block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  );
  if (textIndex === -1) {
    return null;
  }
  const textBlock = blocks[textIndex] as Record<string, unknown> & { text: string };
  const prefix = STORED_SYSTEM_EVENTS_PREFIX_RE.exec(textBlock.text);
  if (!prefix) {
    return null;
  }
  const cutover = readInboundMediaNoteCutover("system-events");
  if (cutover === undefined || entry.timestamp >= cutover) {
    return null;
  }
  const words = textBlock.text.slice(prefix[0].length);
  if (typeof content === "string") {
    return { ...entry, content: words };
  }
  return {
    ...entry,
    content: blocks.map((block, index) => (index === textIndex ? { ...textBlock, text: words } : block)),
  };
}

export function stripEnvelopeFromMessage(message: unknown): unknown {
  if (!message || typeof message !== "object") {
    return message;
  }
  const unprefixed =
    (message as { role?: unknown }).role === "user"
      ? projectStoredSystemEventsPrefix(message as Record<string, unknown>)
      : null;
  const source = (unprefixed ?? message) as Record<string, unknown>;
  const projected =
    (message as { role?: unknown }).role === "user"
      ? (projectStoredInboundMediaNote(source) ?? projectStoredManifestRow(source) ?? unprefixed)
      : null;
  const entry = projected ?? (message as Record<string, unknown>);
  const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
  const stripUserEnvelope = role === "user";
  const stripPinTag = role === "assistant";

  let changed = false;
  const next: Record<string, unknown> = { ...entry };
  const senderLabel = stripUserEnvelope ? extractMessageSenderLabel(entry) : null;
  if (senderLabel && entry.senderLabel !== senderLabel) {
    next.senderLabel = senderLabel;
    changed = true;
  }

  let audioTranscript: LargeTranscriptReference | undefined;
  if (typeof entry.content === "string") {
    const inboundStripped = stripInboundMetadata(entry.content);
    const envelopeStripped = stripUserEnvelope
      ? stripMessageIdHints(stripEnvelope(inboundStripped))
      : stripPinTag
        ? stripTelephonyPinTag(inboundStripped)
        : inboundStripped;
    const largeTranscript = stripUserEnvelope
      ? extractLargeTranscriptReferenceFromText(entry, envelopeStripped)
      : { text: envelopeStripped };
    audioTranscript = largeTranscript.transcript;
    if (largeTranscript.text !== entry.content) {
      next.content = largeTranscript.text;
      changed = true;
    }
  } else if (Array.isArray(entry.content)) {
    const updated = stripEnvelopeFromContentWithRole(entry.content, stripUserEnvelope, stripPinTag, entry);
    audioTranscript = updated.audioTranscript;
    if (updated.changed) {
      next.content = updated.content;
      changed = true;
    }
  } else if (typeof entry.text === "string") {
    const inboundStripped = stripInboundMetadata(entry.text);
    const envelopeStripped = stripUserEnvelope
      ? stripMessageIdHints(stripEnvelope(inboundStripped))
      : stripPinTag
        ? stripTelephonyPinTag(inboundStripped)
        : inboundStripped;
    const largeTranscript = stripUserEnvelope
      ? extractLargeTranscriptReferenceFromText(entry, envelopeStripped)
      : { text: envelopeStripped };
    audioTranscript = largeTranscript.transcript;
    if (largeTranscript.text !== entry.text) {
      next.text = largeTranscript.text;
      changed = true;
    }
  }

  if (audioTranscript) {
    const existingMeta =
      next.__playerOne && typeof next.__playerOne === "object" && !Array.isArray(next.__playerOne)
        ? (next.__playerOne as Record<string, unknown>)
        : {};
    next.__playerOne = {
      ...existingMeta,
      audioTranscript,
    };
    changed = true;
  }

  return changed ? next : (projected ?? message);
}

export function stripEnvelopeFromMessages(messages: unknown[]): unknown[] {
  if (messages.length === 0) {
    return messages;
  }
  let changed = false;
  const next = messages.map((message) => {
    const stripped = stripEnvelopeFromMessage(message);
    if (stripped !== message) {
      changed = true;
    }
    return stripped;
  });
  return changed ? next : messages;
}
