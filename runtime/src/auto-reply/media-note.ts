import type { InboundSystemEntry } from "../sessions/system-entry.js";
import type { InboundMediaNotReceived, MsgContext } from "./templating.js";

/**
 * The inbound media note: the runtime's own, model-only description of the
 * files on one inbound channel message. This module is the one owner of its
 * wording and grammar, in both directions: it writes the note, and it reads
 * back the copies that older transcripts stored inside the sender's message.
 *
 * Until 2026-10-01 `get-reply-run.ts` prefixed the note and the reply hint to
 * the message body, so the transcript stored them as the sender's words and the
 * web chat showed them in the sender's bubble instead of the picture. The note
 * now travels as an `inbound-media` system entry written just before the turn,
 * and the files ride the message itself as its `<chat-attachments>` manifest.
 */

/**
 * The reply hint as it was stored at the head of a sender's message until
 * 2026-10-01, kept byte for byte so `parseStoredInboundMediaNote` can recognise
 * those rows. New entries carry `INBOUND_MEDIA_SEND_BACK_HINT` instead.
 */
export const INBOUND_MEDIA_REPLY_HINT =
  "To send an image back, prefer the message tool (media/path/filePath). If you must inline, use MEDIA:https://example.com/image.jpg (spaces ok, quote if needed) or a safe relative path like MEDIA:./image.jpg. Avoid absolute paths (MEDIA:/...) and ~ paths — they are blocked for security. Keep caption in the text body.";

/**
 * How to send media back, told with a message's files. Scoped to sending
 * because the old hint, set right after the inbound file's absolute path, read
 * as "this path is blocked" and a model went looking for the file elsewhere
 * (mai, 2026-10-02). The rules themselves are unchanged.
 */
export const INBOUND_MEDIA_SEND_BACK_HINT =
  "Sending media back: to put an image or file in your reply, prefer the message tool (media/path/filePath). If you must inline it, write MEDIA:https://example.com/image.jpg (spaces ok, quote if needed) or a safe relative path like MEDIA:./image.jpg. In a MEDIA: line, absolute paths (MEDIA:/...) and ~ paths are blocked for security. This applies only to what you send; the files above are yours to read at the paths given. Keep the caption in the text body.";

/**
 * The body the runtime gives a media message that carries no caption and no
 * manifest to stand in for one: a turn needs some text. A message whose files
 * made it into a manifest no longer needs it, since the manifest is the text.
 */
export const INBOUND_MEDIA_WITHOUT_CAPTION_BODY = "[User sent media without caption]";

export const INBOUND_MEDIA_ENTRY_TYPE = "inbound-media" as const;

function formatMediaAttachedLine(params: {
  path: string;
  url?: string;
  type?: string;
  index?: number;
  total?: number;
}): string {
  const prefix =
    typeof params.index === "number" && typeof params.total === "number"
      ? `[media attached ${params.index}/${params.total}: `
      : "[media attached: ";
  const typePart = params.type?.trim() ? ` (${params.type.trim()})` : "";
  const urlRaw = params.url?.trim();
  const urlPart = urlRaw ? ` | ${urlRaw}` : "";
  return `${prefix}${params.path}${typePart}${urlPart}]`;
}

// Common audio file extensions for transcription detection
const AUDIO_EXTENSIONS = new Set([
  ".ogg",
  ".opus",
  ".mp3",
  ".m4a",
  ".wav",
  ".webm",
  ".flac",
  ".aac",
  ".wma",
  ".aiff",
  ".alac",
  ".oga",
]);

function isAudioPath(path: string | undefined): boolean {
  if (!path) {
    return false;
  }
  const lower = path.toLowerCase();
  for (const ext of AUDIO_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

export type InboundMediaNoteEntry = {
  path: string;
  type?: string;
  url?: string;
  /** The file's position in `MediaPaths` as the channel supplied it. */
  index: number;
};

/**
 * The files the note names: every inbound file except those the media
 * understanding pass already turned into text (a transcribed voice note, a
 * described image), which the model reads as words instead. The same list is
 * what the message's manifest carries, so the model is told about exactly the
 * files it was always told about.
 */
export function resolveInboundMediaNoteEntries(ctx: MsgContext): InboundMediaNoteEntry[] {
  // Attachment indices follow MediaPaths/MediaUrls ordering as supplied by the channel.
  const suppressed = new Set<number>();
  const transcribedAudioIndices = new Set<number>();
  if (Array.isArray(ctx.MediaUnderstanding)) {
    for (const output of ctx.MediaUnderstanding) {
      suppressed.add(output.attachmentIndex);
      if (output.kind === "audio.transcription") {
        transcribedAudioIndices.add(output.attachmentIndex);
      }
    }
  }
  if (Array.isArray(ctx.MediaUnderstandingDecisions)) {
    for (const decision of ctx.MediaUnderstandingDecisions) {
      if (decision.outcome !== "success") {
        continue;
      }
      for (const attachment of decision.attachments) {
        if (attachment.chosen?.outcome === "success") {
          suppressed.add(attachment.attachmentIndex);
          if (decision.capability === "audio") {
            transcribedAudioIndices.add(attachment.attachmentIndex);
          }
        }
      }
    }
  }
  // A voice note transcribed by the web chat's voice-note step is the sender's
  // words, and a web voice note carries no note either.
  const voiceNotes = new Set(ctx.TranscribedVoiceNoteIndexes ?? []);
  const pathsFromArray = Array.isArray(ctx.MediaPaths) ? ctx.MediaPaths : undefined;
  const paths =
    pathsFromArray && pathsFromArray.length > 0 ? pathsFromArray : ctx.MediaPath?.trim() ? [ctx.MediaPath.trim()] : [];
  if (paths.length === 0) {
    return [];
  }

  const urls = Array.isArray(ctx.MediaUrls) && ctx.MediaUrls.length === paths.length ? ctx.MediaUrls : undefined;
  const types = Array.isArray(ctx.MediaTypes) && ctx.MediaTypes.length === paths.length ? ctx.MediaTypes : undefined;
  const hasTranscript = Boolean(ctx.Transcript?.trim());
  // Transcript alone does not identify an attachment index; only use it as a fallback
  // when there is a single attachment to avoid stripping unrelated audio files.
  const canStripSingleAttachmentByTranscript = hasTranscript && paths.length === 1;

  const entries = paths
    .map((entry, index) => ({
      path: entry ?? "",
      type: types?.[index] ?? ctx.MediaType,
      url: urls?.[index] ?? ctx.MediaUrl,
      index,
    }))
    .filter((entry) => {
      if (suppressed.has(entry.index) || voiceNotes.has(entry.index)) {
        return false;
      }
      // Strip audio attachments when transcription succeeded - the transcript is already
      // available in the context, raw audio binary would only waste tokens (issue #4197)
      // Note: Only trust MIME type from per-entry types array, not fallback ctx.MediaType
      // which could misclassify non-audio attachments (greptile review feedback)
      const hasPerEntryType = types !== undefined;
      const isAudioByMime = hasPerEntryType && entry.type?.toLowerCase().startsWith("audio/");
      const isAudioEntry = isAudioPath(entry.path) || isAudioByMime;
      if (!isAudioEntry) {
        return true;
      }
      if (transcribedAudioIndices.has(entry.index) || (canStripSingleAttachmentByTranscript && entry.index === 0)) {
        return false;
      }
      return true;
    });
  return entries;
}

export function buildInboundMediaNote(ctx: MsgContext, exclude?: ReadonlySet<number>): string | undefined {
  const entries = resolveInboundMediaNoteEntries(ctx).filter((entry) => !exclude?.has(entry.index));
  if (entries.length === 0) {
    return undefined;
  }
  if (entries.length === 1) {
    return formatMediaAttachedLine({
      path: entries[0]?.path ?? "",
      type: entries[0]?.type,
      url: entries[0]?.url,
    });
  }

  const count = entries.length;
  const lines: string[] = [`[media attached: ${count} files]`];
  for (const [idx, entry] of entries.entries()) {
    lines.push(
      formatMediaAttachedLine({
        path: entry.path,
        index: idx + 1,
        total: count,
        type: entry.type,
        url: entry.url,
      }),
    );
  }
  return lines.join("\n");
}

/** A file of the message that reached the chat's workspace, with its position in `MediaPaths`. */
export type InboundMediaWorkspaceFile<
  Ref extends { path: string; fileName: string } = { path: string; fileName: string },
> = {
  ref: Ref;
  index: number;
};

const IMAGE_FILE_RE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;

/**
 * One line per file the channel could not bring in, so the model knows the
 * sender sent something it cannot see rather than reading a placeholder as
 * their words. The name is the sender's, so it is quoted, kept to one line
 * and cut short.
 */
export function buildInboundMediaNotReceivedLines(entries: readonly InboundMediaNotReceived[] | undefined): string[] {
  return (entries ?? []).map((entry) => {
    const name = entry.fileName
      // oxlint-disable-next-line no-control-regex -- a line break or control character in the name is what this removes.
      ?.replace(/[\u0000-\u001f"[\]]+/g, " ")
      .trim()
      .slice(0, 120);
    const what = name ? `"${name}"` : "a file";
    const why =
      entry.reason === "too-large"
        ? entry.limitBytes
          ? `larger than the ${Math.max(1, Math.round(entry.limitBytes / (1024 * 1024)))} MB limit`
          : "larger than the limit"
        : "the download failed";
    return `[media not received: ${what} (${why})]`;
  });
}

/**
 * The message's typed entry: where each of its files is, how to send media
 * back, the files the channel could not bring in, then what the media
 * understanding pass made of the files, or undefined when there is nothing to
 * say.
 *
 * Each file is named once, at the one path the model should use. A file that
 * reached the chat's workspace (`workspaceFiles`, the message's manifest) is
 * named by its workspace path, as a web upload's is, a path the file tools
 * resolve against the workspace as written ("report.pdf is at
 * media/inbound/report---<id>.pdf"). Only a file that did not reach the
 * workspace keeps the inbound media note's line with its media-store path.
 * Until 2026-10-02 the note named the media-store copy of every file beside
 * the manifest's workspace copy, and a model guessed between them (mai).
 *
 * The media-store paths of the message's pictures still travel, in the
 * entry's `data` and never in its text, so the runner can put them in front of
 * a vision model (`inboundImagePaths`, `pi-embedded-runner/run/images.ts`).
 */
export function buildInboundMediaSystemEntry(
  ctx: MsgContext,
  workspaceFiles: readonly InboundMediaWorkspaceFile[] = [],
): InboundSystemEntry | undefined {
  const noted = resolveInboundMediaNoteEntries(ctx);
  const inWorkspace = new Map(workspaceFiles.map((file) => [file.index, file.ref] as const));
  const located = noted.flatMap((entry) => {
    const ref = inWorkspace.get(entry.index);
    return ref ? [`${ref.fileName} is at ${ref.path}`] : [];
  });
  const note = buildInboundMediaNote(ctx, new Set(inWorkspace.keys()));
  const files = [
    located.length > 0 ? `Files sent with this message:\n${located.map((line) => `- ${line}`).join("\n")}` : undefined,
    note,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  // What the media understanding pass made of the files (image and video
  // descriptions, a document's text), which used to follow the sender's words
  // in the same message, follows here instead.
  const understood = ctx.InboundMediaContext?.trim();
  // Files the channel could not bring in, after the ones it did.
  const notReceived = buildInboundMediaNotReceivedLines(ctx.MediaNotReceived).join("\n");
  const text = [
    files || undefined,
    files ? INBOUND_MEDIA_SEND_BACK_HINT : undefined,
    notReceived || undefined,
    understood,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  if (!text) {
    return undefined;
  }
  const imagePaths = noted
    .filter((entry) => entry.type?.toLowerCase().startsWith("image/") || IMAGE_FILE_RE.test(entry.path))
    .map((entry) => entry.path);
  // Exact file paths the door placed on this message (workspace copy where one was written, else the
  // media-store path), so the outside-turn dispatch gate can allow `read` on this message's own files alone.
  const attachmentPaths = [
    ...new Set(
      noted
        .map((entry) => inWorkspace.get(entry.index)?.path ?? entry.path)
        .filter((filePath): filePath is string => typeof filePath === "string" && filePath.trim().length > 0),
    ),
  ];
  const data: Record<string, unknown> = {
    ...(imagePaths.length > 0 ? { imagePaths } : {}),
    ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
  };
  return {
    type: INBOUND_MEDIA_ENTRY_TYPE,
    text,
    ...(Object.keys(data).length > 0 ? { data } : {}),
    idempotencyKey: INBOUND_MEDIA_ENTRY_TYPE,
  };
}

/**
 * Extract the exact door-recorded inbound attachment paths from this turn's `inboundSystemEntries`.
 * Only reads `type === "inbound-media"` entries built by the door; ignores untrusted message text.
 */
export function inboundAttachmentPaths(entries?: readonly InboundSystemEntry[]): string[] {
  if (!entries?.length) {
    return [];
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.type !== INBOUND_MEDIA_ENTRY_TYPE) {
      continue;
    }
    const raw = entry.data?.attachmentPaths;
    if (!Array.isArray(raw)) {
      continue;
    }
    for (const item of raw) {
      if (typeof item === "string" && item.trim().length > 0) {
        paths.push(item.trim());
      }
    }
  }
  return [...new Set(paths)];
}

export type InboundMediaNoteAttachment = {
  path: string;
  mimeType?: string;
  /** The ` | url` part, when the note carried one. */
  url?: string;
};

const NOTE_COUNT_HEADER_RE = /^\[media attached: (\d+) files\]$/;
const NOTE_SINGLE_RE = /^\[media attached: (.+)\]$/;
const NOTE_INDEXED_RE = /^\[media attached (\d+)\/(\d+): (.+)\]$/;
// `path`, then ` (type)` and ` | url`, each optional, exactly as
// `formatMediaAttachedLine` writes them. The path is matched lazily so a path
// with brackets or spaces of its own still leaves the type to the last group.
const NOTE_ENTRY_RE = /^(.+?)(?: \(([^()]+)\))?(?: \| (.*))?$/;

function parseNoteEntry(body: string): InboundMediaNoteAttachment | null {
  const match = NOTE_ENTRY_RE.exec(body);
  const path = match?.[1]?.trim();
  if (!path) {
    return null;
  }
  const mimeType = match?.[2]?.trim();
  const url = match?.[3]?.trim();
  return { path, ...(mimeType ? { mimeType } : {}), ...(url ? { url } : {}) };
}

/**
 * Read back a note that an older transcript stored at the head of the sender's
 * message, so a reader can show that message as what it was: the caption and
 * the files. Returns null unless the text opens with the note EXACTLY as
 * `buildInboundMediaNote` wrote it, followed by `INBOUND_MEDIA_REPLY_HINT` on
 * its own line, which is the only shape `get-reply-run.ts` ever stored.
 *
 * This is not gating on the operator's language. The note and the hint are the
 * runtime's own serialisation, written by this module in a fixed grammar that
 * never varies with the language anybody writes in, and the hint is compared
 * whole, never searched for a phrase. `pi-embedded-runner/run/images.ts` reads
 * the same grammar to load the pictures for the model. No structured marker
 * exists on those rows to key on instead: they are plain user rows whose only
 * evidence of the note is the note.
 *
 * `caption` is what the sender actually wrote, with the runtime's
 * no-caption stand-in removed when that stand-in is all there is.
 */
export function parseStoredInboundMediaNote(
  text: string,
): { attachments: InboundMediaNoteAttachment[]; caption: string } | null {
  if (!text.startsWith("[media attached")) {
    return null;
  }
  const lines = text.split("\n");
  const attachments: InboundMediaNoteAttachment[] = [];
  let next = 0;
  const header = NOTE_COUNT_HEADER_RE.exec(lines[0] ?? "");
  if (header) {
    const count = Number(header[1]);
    if (!Number.isSafeInteger(count) || count < 2) {
      return null;
    }
    for (let index = 1; index <= count; index++) {
      const match = NOTE_INDEXED_RE.exec(lines[index] ?? "");
      if (!match || Number(match[1]) !== index || Number(match[2]) !== count) {
        return null;
      }
      const entry = parseNoteEntry(match[3] ?? "");
      if (!entry) {
        return null;
      }
      attachments.push(entry);
    }
    next = count + 1;
  } else {
    const match = NOTE_SINGLE_RE.exec(lines[0] ?? "");
    const entry = match ? parseNoteEntry(match[1] ?? "") : null;
    if (!entry) {
      return null;
    }
    attachments.push(entry);
    next = 1;
  }
  if (lines[next] !== INBOUND_MEDIA_REPLY_HINT) {
    return null;
  }
  const rest = lines
    .slice(next + 1)
    .join("\n")
    .trim();
  return {
    attachments,
    caption: rest === INBOUND_MEDIA_WITHOUT_CAPTION_BODY ? "" : rest,
  };
}
