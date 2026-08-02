// Pure extractors and shape types for message content parts.

import type { MessageState } from "@assistant-ui/react";

/** Extract raw text from a message's content parts in transcript order. */
export function extractMessageText(content: readonly { type: string; text?: string; [key: string]: unknown }[]): string {
  return content
    .filter((p): p is { type: string; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

const COPY_MEDIA_MARKUP_RE = /<\/?(?:audio|video|iframe|source|track)\b/i;
const COPY_MEDIA_ELEMENT_RE = /<(audio|video|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const COPY_MEDIA_TAG_RE = /<\/?(?:audio|video|iframe|source|track)\b[^>]*>/gi;
const TILDE_CODE_FENCE_RE = /~{3,}[\s\S]*?~{3,}/g;
const BACKTICK_CODE_RE = /(`+)[\s\S]*?\1/g;
const COPY_CODE_TOKEN_RE = /\[\[easy-copy-code:(\d+)\]\]/g;

function protectCopyCode(
  text: string,
  pattern: RegExp,
  protectedCode: string[],
): string {
  return text.replace(pattern, (code) => {
    const token = `[[easy-copy-code:${protectedCode.length}]]`; // secret-scan-ok -- internal placeholder, not a credential
    protectedCode.push(code);
    return token;
  });
}

/** Remove rich-media HTML which renders as a player rather than message text.
 * Markdown code spans and fences remain byte-for-byte copyable. */
export function toCopyableMessageText(text: string): string {
  if (!COPY_MEDIA_MARKUP_RE.test(text)) return text;

  const protectedCode: string[] = [];
  let copyText = protectCopyCode(text, TILDE_CODE_FENCE_RE, protectedCode);
  copyText = protectCopyCode(copyText, BACKTICK_CODE_RE, protectedCode)
    .replace(COPY_MEDIA_ELEMENT_RE, "")
    .replace(COPY_MEDIA_TAG_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return copyText.replace(COPY_CODE_TOKEN_RE, (_token, index: string) => (
    protectedCode[Number(index)] ?? ""
  ));
}

export type UserContentPart = {
  type: string;
  text?: string;
  image?: string;
  data?: string;
  filename?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
  url?: string;
  [key: string]: unknown;
};

export type UserFileContentPart = {
  type: "file";
  data: string;
  filename?: string;
  mimeType: string;
  workspaceId?: string;
  path?: string;
  size?: number;
};

export type UserImageContentPart = {
  type: "image";
  image: string;
  filename?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
};

export type FileCardShape = "standalone" | "top" | "middle" | "bottom";

export function extractFileParts(content: readonly UserContentPart[]): UserFileContentPart[] {
  return content.filter((part): part is UserFileContentPart =>
    part.type === "file" &&
    typeof part.data === "string" &&
    typeof part.mimeType === "string" &&
    !part.mimeType.startsWith("image/"),
  );
}

export function extractImageParts(content: readonly UserContentPart[]): UserImageContentPart[] {
  return content.flatMap((part) => {
    if (part.type === "image" && typeof part.image === "string") {
      return [{
        type: "image" as const,
        image: part.image,
        filename: part.filename,
        mimeType: part.mimeType,
        workspaceId: part.workspaceId,
        path: part.path,
      }];
    }
    if (
      part.type === "file" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string" &&
      part.mimeType.startsWith("image/")
    ) {
      return [{
        type: "image" as const,
        image: part.data,
        filename: part.filename,
        mimeType: part.mimeType,
        workspaceId: part.workspaceId,
        path: part.path,
      }];
    }
    return [];
  });
}

export function getFileCardShape(index: number, total: number, attachedToText: boolean): FileCardShape {
  if (total <= 1) return attachedToText ? "bottom" : "standalone";
  if (index === total - 1) return "bottom";
  if (index === 0 && !attachedToText) return "top";
  return "middle";
}

export function getUserContentParts(content: MessageState["content"]): ReadonlyArray<UserContentPart> {
  return Array.isArray(content) ? (content as ReadonlyArray<UserContentPart>) : [];
}

/** Extract audio URLs from message content parts. */
export function extractAudioParts(content: ReadonlyArray<{ type?: string; url?: string }>): string[] {
  return content
    .filter((p): p is { type: "audio"; url: string } => p.type === "audio" && typeof p.url === "string")
    .map((p) => p.url);
}

/** Extract the transcript seq numbers from a message's custom metadata. */
export function getTranscriptSeqs(message: { metadata?: { custom?: unknown } }): number[] {
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const seqs = custom?.transcriptSeqs;
  return Array.isArray(seqs) ? (seqs as number[]) : [];
}

export type MessageEntryLocator = {
  entryId: string;
  entryTs?: number;
  turnNo?: number;
};

function readEntryLocators(value: unknown): MessageEntryLocator[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate): MessageEntryLocator[] => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const record = candidate as Record<string, unknown>;
    const entryId = typeof record.entryId === "string" ? record.entryId.trim() : "";
    if (!entryId) return [];
    const entryTs =
      typeof record.entryTs === "number" &&
      Number.isSafeInteger(record.entryTs) &&
      record.entryTs >= 0
        ? record.entryTs
        : undefined;
    const turnNo =
      typeof record.turnNo === "number" && Number.isSafeInteger(record.turnNo) && record.turnNo > 0
        ? record.turnNo
        : undefined;
    return [{
      entryId,
      ...(entryTs === undefined ? {} : { entryTs }),
      ...(turnNo === undefined ? {} : { turnNo }),
    }];
  });
}

/** Exact transcript entries represented directly by this rendered card. */
export function getEntryLocators(message: { metadata?: { custom?: unknown } }): MessageEntryLocator[] {
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  return readEntryLocators(custom?.entryLocators);
}

/** Exact entries represented by the card or by system dividers folded onto it. */
export function getCardEntryLocators(message: { metadata?: { custom?: unknown } }): MessageEntryLocator[] {
  const direct = getEntryLocators(message);
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const timeline = Array.isArray(custom?.timelineAfter) ? custom.timelineAfter : [];
  const folded = timeline.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const nested = (entry as Record<string, unknown>).custom;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) return [];
    return readEntryLocators((nested as Record<string, unknown>).entryLocators);
  });
  return [...direct, ...folded];
}
