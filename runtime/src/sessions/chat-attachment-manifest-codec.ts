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

export function appendAttachmentManifestToText(text: string, refs: readonly ChatAttachmentManifestRef[]): string {
  if (refs.length === 0) {
    return text;
  }
  const manifest = `${CHAT_ATTACHMENT_MANIFEST_START}${JSON.stringify(refs)}${CHAT_ATTACHMENT_MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifestFromText(text: string): {
  text: string;
  attachments: ChatAttachmentManifestRef[];
} {
  const attachments: ChatAttachmentManifestRef[] = [];
  let remaining = text;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START);
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END);
    if (start === -1 || end === -1 || end < start) {
      break;
    }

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

  if (attachments.length === 0) {
    return { text, attachments: [] };
  }
  return { text: remaining, attachments };
}
