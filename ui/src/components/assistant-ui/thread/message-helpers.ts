// Pure extractors and shape types for message content parts.

import type { MessageState } from "@assistant-ui/react";

/** Extract copyable plain text from a message's content parts. */
export function extractMessageText(content: readonly { type: string; text?: string; [key: string]: unknown }[]): string {
  return content
    .filter((p): p is { type: string; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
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
