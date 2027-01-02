/**
 * The attachment manifest's text codec, and nothing else.
 *
 * The manifest is a marker-delimited JSON blob embedded in a chat message's
 * text, so encoding and decoding it is pure string work. It lives apart from
 * `chat-attachment-manifest.ts` for the same reason `chat-append-session.ts`
 * does: that module reaches the Workspace layer and the media runtime, and a
 * caller that only needs to know what a message says must not drag either. The
 * server-side auto-titler is such a caller -- it reads message text on the
 * gateway's run-end path and would otherwise pull the whole attachment stack
 * behind it.
 *
 * Bodies verbatim from `chat-attachment-manifest.ts`, which re-exports these so
 * existing callers see one module.
 */

export type ChatAttachmentManifestRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
};

const CHAT_ATTACHMENT_MANIFEST_START = "<chat-attachments>";
const CHAT_ATTACHMENT_MANIFEST_END = "</chat-attachments>";
const CHAT_ATTACHMENT_MANIFEST_MARKER_RE = /<(\/?)(chat-attachments)>/gi;

/** Turn any leftover manifest tag (stray, unclosed, or differently cased) into plain text so no reader parses it. */
export function neutralizeAttachmentManifestMarkers(text: string): string {
  return text.replace(CHAT_ATTACHMENT_MANIFEST_MARKER_RE, "[$1$2]");
}

export function appendAttachmentManifestToText(text: string, refs: readonly ChatAttachmentManifestRef[]): string {
  if (refs.length === 0) {
    return text;
  }
  // Escape angle brackets inside the JSON payload so a file name or path can never close or open a manifest tag.
  const json = JSON.stringify(refs).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  const manifest = `${CHAT_ATTACHMENT_MANIFEST_START}${json}${CHAT_ATTACHMENT_MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifestFromText(text: string): {
  text: string;
  attachments: ChatAttachmentManifestRef[];
} {
  const attachments: ChatAttachmentManifestRef[] = [];
  let remaining = text;
  let stripped = false;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START);
    if (start === -1) {
      break;
    }
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END, start + CHAT_ATTACHMENT_MANIFEST_START.length);
    if (end === -1) {
      break;
    }
    stripped = true;

    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + CHAT_ATTACHMENT_MANIFEST_END.length).replace(/^\s+/, "");
    const body = remaining.slice(start + CHAT_ATTACHMENT_MANIFEST_START.length, end).trim();
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const ref = item as Partial<ChatAttachmentManifestRef>;
          if (
            typeof ref.workspaceId === "string" &&
            typeof ref.path === "string" &&
            typeof ref.fileName === "string" &&
            typeof ref.mimeType === "string" &&
            typeof ref.size === "number"
          ) {
            attachments.push({
              workspaceId: ref.workspaceId,
              path: ref.path,
              fileName: ref.fileName,
              mimeType: ref.mimeType,
              size: ref.size,
              ...(ref.origin === "voice-recorder" ? { origin: ref.origin } : {}),
            });
          }
        }
      }
    } catch {
      // Ignore malformed manifests and keep parsing remaining text.
    }
    remaining = [before, after].filter(Boolean).join("\n\n");
  }

  if (!stripped) {
    return { text, attachments: [] };
  }
  return { text: remaining, attachments };
}

/** A recording made with the microphone: the one kind of file whose words are the message, so it is transcribed. */
export function isVoiceRecording(ref: ChatAttachmentManifestRef): boolean {
  return ref.mimeType.startsWith("audio/") && ref.origin === "voice-recorder";
}

/** The files a message names in its text and beside it, each once, in that order. */
export function mergeAttachmentManifestRefs(
  fromText: readonly ChatAttachmentManifestRef[],
  fromAttachments: readonly ChatAttachmentManifestRef[],
): ChatAttachmentManifestRef[] {
  const seen = new Set<string>();
  const out: ChatAttachmentManifestRef[] = [];
  for (const ref of [...fromText, ...fromAttachments]) {
    const key = `${ref.workspaceId}:${ref.path}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      workspaceId: ref.workspaceId,
      path: ref.path,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      size: ref.size,
      ...(ref.origin === "voice-recorder" ? { origin: "voice-recorder" as const } : {}),
    });
  }
  return out;
}

/** A message's words without any manifest tags, and every file it names, in its text or beside it. */
export function liftAttachmentManifest(
  message: string,
  attachments: readonly ChatAttachmentManifestRef[] = [],
): { text: string; attachments: ChatAttachmentManifestRef[] } {
  const typed = extractAttachmentManifestFromText(message);
  return {
    text: neutralizeAttachmentManifestMarkers(typed.text),
    attachments: mergeAttachmentManifestRefs(typed.attachments, attachments),
  };
}

/** Title or preview shown for a message that is nothing but its attachments. */
export const ATTACHMENT_ONLY_TITLE = "Attached file";
const ATTACHMENT_MANIFEST_RE = /<chat-attachments>[\s\S]*?<\/chat-attachments>/g;
/** An opener with no closing tag, which is what truncation leaves behind. */
const ATTACHMENT_MANIFEST_OPENER_RE = /<chat-attachments>[\s\S]*$/;

function parseStrictAttachmentManifestRefs(body: string): ChatAttachmentManifestRef[] {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [];
    }
    const refs: ChatAttachmentManifestRef[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return [];
      }
      const ref = item as Partial<ChatAttachmentManifestRef>;
      if (
        typeof ref.workspaceId !== "string" ||
        typeof ref.path !== "string" ||
        typeof ref.fileName !== "string" ||
        typeof ref.mimeType !== "string" ||
        typeof ref.size !== "number"
      ) {
        return [];
      }
      refs.push({
        workspaceId: ref.workspaceId,
        path: ref.path,
        fileName: ref.fileName,
        mimeType: ref.mimeType,
        size: ref.size,
        ...(ref.origin === "voice-recorder" ? { origin: ref.origin } : {}),
      });
    }
    return refs;
  } catch {
    return [];
  }
}

/**
 * Remove only well-formed `<chat-attachments>[...]</chat-attachments>` blocks
 * whose JSON body holds a non-empty array of valid attachment references.
 *
 * Literal prose mentioning `<chat-attachments>` (unclosed tags, empty arrays,
 * or non-manifest text between tags) stays untouched, even when followed by a
 * real trailing attachment manifest.
 */
export function stripValidAttachmentManifests(text: string): { text: string; stripped: boolean } {
  if (!text.includes(CHAT_ATTACHMENT_MANIFEST_START)) {
    return { text, stripped: false };
  }
  let remaining = text;
  let searchFrom = 0;
  let stripped = false;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START, searchFrom);
    if (start === -1) {
      break;
    }
    const afterStart = start + CHAT_ATTACHMENT_MANIFEST_START.length;
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END, afterStart);
    if (end === -1) {
      break;
    }
    // A valid manifest escapes `<` in JSON, so a nested opener before `</chat-attachments>`
    // means the first opener was literal prose; jump straight to the inner opener.
    const nestedStart = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START, afterStart);
    if (nestedStart !== -1 && nestedStart < end) {
      searchFrom = nestedStart;
      continue;
    }
    const body = remaining.slice(afterStart, end).trim();
    if (parseStrictAttachmentManifestRefs(body).length === 0) {
      searchFrom = end + CHAT_ATTACHMENT_MANIFEST_END.length;
      continue;
    }
    stripped = true;
    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + CHAT_ATTACHMENT_MANIFEST_END.length).replace(/^\s+/, "");
    remaining = [before, after].filter(Boolean).join("\n\n");
    searchFrom = before.length;
  }

  return { text: stripped ? remaining : text, stripped };
}

/**
 * Strip valid `<chat-attachments>` manifests from an untruncated message for
 * display (previews, terminal chat), returning `"Attached file"` when a real
 * attachment manifest was the entire message.
 */
export function displayTextWithoutAttachmentManifests(text: string): string {
  const result = stripValidAttachmentManifests(text);
  if (!result.stripped) {
    return text;
  }
  const trimmed = result.text.trim();
  return trimmed || ATTACHMENT_ONLY_TITLE;
}

/**
 * Remove every attachment manifest from message text, whole or truncated.
 *
 * Shared by titles and previews so the two cannot drift apart.
 */
export function stripAttachmentManifest(text: string): string {
  return text.replace(ATTACHMENT_MANIFEST_RE, " ").replace(ATTACHMENT_MANIFEST_OPENER_RE, " ");
}

/**
 * Strip the `<chat-attachments>` manifest before a title or preview is derived
 * from message text.
 *
 * The manifest is transport, not something anybody wants to read in a list.
 * Left in, it became the title or preview itself, and when truncated the
 * closing tag was cut off too, so a paired-tag strip could no longer match it.
 *
 * Sending a file with no words is an ordinary case, so an attachment-only
 * message gets a short label of its own rather than an empty string.
 */
export function titleTextFromMessage(text: string): string {
  const stripped = stripAttachmentManifest(text).trim();
  if (stripped) {
    return stripped;
  }
  return text.includes(CHAT_ATTACHMENT_MANIFEST_START) ? ATTACHMENT_ONLY_TITLE : "";
}
