import { type InboundMediaNoteAttachment, parseStoredInboundMediaNote } from "../auto-reply/media-note.js";
import { extractInboundSenderLabel, stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { easyStatePath, isWithin } from "../canon/paths.js";
import { extractOriginalFilename } from "../media/store.js";
import { stripEnvelope, stripMessageIdHints } from "../shared/chat-envelope.js";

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
): { content: unknown[]; changed: boolean } {
  let changed = false;
  const next = content.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const entry = item as Record<string, unknown>;
    if (entry.type !== "text" || typeof entry.text !== "string") {
      return item;
    }
    const inboundStripped = stripInboundMetadata(entry.text);
    const stripped = stripUserEnvelope ? stripMessageIdHints(stripEnvelope(inboundStripped)) : inboundStripped;
    if (stripped === entry.text) {
      return item;
    }
    changed = true;
    return {
      ...entry,
      text: stripped,
    };
  });
  return { content: next, changed };
}

function storedNoteMediaBlock(attachment: InboundMediaNoteAttachment): Record<string, unknown> | null {
  // Only a file the channels saved into the media store's inbound folder: the
  // one place the note ever named, and the only one the reader may be pointed
  // at. Compared as written (no filesystem), in either spelling of the root;
  // the media route that serves it checks containment again on every request.
  if (!isWithin(easyStatePath("media", "inbound"), attachment.path, { realpath: false })) {
    return null;
  }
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
 * Each file becomes a media block naming its media-store path (`mediaPath`);
 * the UI signs that path through the media route to draw it. The row's own
 * inline image blocks are the model's copy of the same files and give way to
 * those blocks, as inline media gives way to a manifest's. Only a person's row
 * qualifies: a typed entry, a teammate's or a peer's message carries
 * provenance and is left alone.
 */
function projectStoredInboundMediaNote(entry: Record<string, unknown>): Record<string, unknown> | null {
  if (entry.provenance !== undefined) {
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
  if (!parsed) {
    return null;
  }
  const next: unknown[] = [];
  for (const [index, block] of blocks.entries()) {
    if (index === textIndex) {
      if (parsed.caption) {
        next.push({ ...textBlock, text: parsed.caption });
      }
      continue;
    }
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
      continue;
    }
    next.push(block);
  }
  for (const attachment of parsed.attachments) {
    const media = storedNoteMediaBlock(attachment);
    if (media) {
      next.push(media);
    }
  }
  return { ...entry, content: next };
}

export function stripEnvelopeFromMessage(message: unknown): unknown {
  if (!message || typeof message !== "object") {
    return message;
  }
  const projected =
    (message as { role?: unknown }).role === "user"
      ? projectStoredInboundMediaNote(message as Record<string, unknown>)
      : null;
  const entry = projected ?? (message as Record<string, unknown>);
  const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
  const stripUserEnvelope = role === "user";

  let changed = false;
  const next: Record<string, unknown> = { ...entry };
  const senderLabel = stripUserEnvelope ? extractMessageSenderLabel(entry) : null;
  if (senderLabel && entry.senderLabel !== senderLabel) {
    next.senderLabel = senderLabel;
    changed = true;
  }

  if (typeof entry.content === "string") {
    const inboundStripped = stripInboundMetadata(entry.content);
    const stripped = stripUserEnvelope ? stripMessageIdHints(stripEnvelope(inboundStripped)) : inboundStripped;
    if (stripped !== entry.content) {
      next.content = stripped;
      changed = true;
    }
  } else if (Array.isArray(entry.content)) {
    const updated = stripEnvelopeFromContentWithRole(entry.content, stripUserEnvelope);
    if (updated.changed) {
      next.content = updated.content;
      changed = true;
    }
  } else if (typeof entry.text === "string") {
    const inboundStripped = stripInboundMetadata(entry.text);
    const stripped = stripUserEnvelope ? stripMessageIdHints(stripEnvelope(inboundStripped)) : inboundStripped;
    if (stripped !== entry.text) {
      next.text = stripped;
      changed = true;
    }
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
