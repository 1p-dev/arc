// Pure extractors and shape types for message content parts.

import type { MessageState } from "@assistant-ui/react";
import { SAY_BLOCK_CLOSE, SAY_BLOCK_OPEN } from "./parsing";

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
const COPY_CODE_TOKEN_RE = /\[\[player-one-copy-code:(\d+)\]\]/g;

function protectCopyCode(
  text: string,
  pattern: RegExp,
  protectedCode: string[],
): string {
  return text.replace(pattern, (code) => {
    const token = `[[player-one-copy-code:${protectedCode.length}]]`; // secret-scan-ok -- internal placeholder, not a credential
    protectedCode.push(code);
    return token;
  });
}

/** Remove rich-media HTML which renders as a player rather than message text,
 * and the say markers around spoken words, which render as the voice quote.
 * Markdown code spans and fences remain byte-for-byte copyable. */
export function toCopyableMessageText(text: string): string {
  if (!COPY_MEDIA_MARKUP_RE.test(text) && !text.includes(SAY_BLOCK_OPEN)) return text;

  const protectedCode: string[] = [];
  let copyText = protectCopyCode(text, TILDE_CODE_FENCE_RE, protectedCode);
  copyText = protectCopyCode(copyText, BACKTICK_CODE_RE, protectedCode)
    .replace(COPY_MEDIA_ELEMENT_RE, "")
    .replace(COPY_MEDIA_TAG_RE, "")
    .replaceAll(SAY_BLOCK_OPEN, "")
    .replaceAll(SAY_BLOCK_CLOSE, "")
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

/**
 * What a media part OWNS, for use as its React identity.
 *
 * A picture's ordinal in the message is not its own: a reply that drives a
 * browser grows an assistant row and a tool result per step, and anything added,
 * dropped or regrouped ahead of a settled screenshot shifts every ordinal after
 * it. Keyed on the ordinal, the picture unmounts and remounts, reloads and
 * replays its fade-in -- the blink the operator reported on 2026-09-17.
 *
 * The workspace reference comes first because it survives re-signing: the same
 * capture is served under a fresh `expires`/`sig` after the signing window
 * rolls, and only the reference stays put. A long source (a base64 data URL) is
 * reduced to a stable digest so the key stays cheap to compare.
 */
export function mediaPartIdentity(part: UserContentPart): string {
  if (part.workspaceId && part.path) return `ws:${part.workspaceId}:${part.path}`;
  const source =
    (typeof part.image === "string" && part.image) ||
    (typeof part.data === "string" && part.data) ||
    (typeof part.url === "string" && part.url) ||
    "";
  if (source) {
    return source.length <= 128
      ? `src:${source}`
      : `src:${source.length}:${source.slice(0, 48)}:${source.slice(-16)}`;
  }
  return part.filename ? `name:${part.filename}` : "";
}

/** Numbers repeats of the same identity so two copies of one picture in a
 *  message still get distinct keys, the way generated audio players do. */
export function makeMediaKeyer(): (part: UserContentPart, fallback: string) => string {
  const occurrences = new Map<string, number>();
  return (part, fallback) => {
    const identity = mediaPartIdentity(part);
    if (!identity) return fallback;
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return occurrence === 0 ? identity : `${identity}#${occurrence}`;
  };
}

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

/** Exact entries represented by the card or by system dividers folded onto it,
 * ahead of it or after it. */
export function getCardEntryLocators(message: { metadata?: { custom?: unknown } }): MessageEntryLocator[] {
  const direct = getEntryLocators(message);
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const timeline = [
    ...(Array.isArray(custom?.timelineBefore) ? custom.timelineBefore : []),
    ...(Array.isArray(custom?.timelineAfter) ? custom.timelineAfter : []),
  ];
  const folded = timeline.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const nested = (entry as Record<string, unknown>).custom;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) return [];
    return readEntryLocators((nested as Record<string, unknown>).entryLocators);
  });
  return [...direct, ...folded];
}
