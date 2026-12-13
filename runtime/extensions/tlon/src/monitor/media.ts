import {
  buildAgentMediaPayload,
  fetchRemoteMedia,
  MEDIA_MAX_BYTES,
  saveMediaBuffer,
  type AgentMediaPayload,
} from "player-one/plugin-sdk/media-runtime";
import { getDefaultSsrFPolicy } from "../urbit/context.js";

export interface ExtractedImage {
  url: string;
  alt?: string;
}

export interface DownloadedMedia {
  localPath: string;
  contentType: string;
  originalUrl: string;
}

export type SaveMediaBufferFn = typeof saveMediaBuffer;

export interface DownloadMediaOptions {
  maxBytes?: number;
  saveMedia?: SaveMediaBufferFn;
}

/**
 * Extract image blocks from Tlon message content.
 * Returns array of image URLs found in the message.
 */
export function extractImageBlocks(content: unknown): ExtractedImage[] {
  if (!content || !Array.isArray(content)) {
    return [];
  }

  const images: ExtractedImage[] = [];

  for (const verse of content) {
    if (verse?.block?.image?.src) {
      images.push({
        url: verse.block.image.src,
        alt: verse.block.image.alt,
      });
    }
  }

  return images;
}

/**
 * Download a media file from URL into the gateway inbound media store so
 * downstream attachment import and sandbox media staging isolate it per agent
 * and per chat (never into a shared workspace folder).
 */
export async function downloadMedia(
  url: string,
  options?: DownloadMediaOptions,
): Promise<DownloadedMedia | null> {
  try {
    // Validate URL is http/https before fetching
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      console.warn(`[tlon-media] Rejected non-http(s) URL: ${url}`);
      return null;
    }

    const maxBytes = options?.maxBytes ?? MEDIA_MAX_BYTES;
    const saveMedia = options?.saveMedia ?? saveMediaBuffer;
    const fetched = await fetchRemoteMedia({
      url,
      maxBytes,
      ssrfPolicy: getDefaultSsrFPolicy(),
    });
    const saved = await saveMedia(
      fetched.buffer,
      fetched.contentType,
      "inbound",
      maxBytes,
      fetched.fileName,
    );

    return {
      localPath: saved.path,
      contentType: saved.contentType ?? fetched.contentType ?? "application/octet-stream",
      originalUrl: url,
    };
  } catch (error: any) {
    console.error(`[tlon-media] Error downloading ${url}: ${error?.message ?? String(error)}`);
    return null;
  }
}

/**
 * Download all images from a message into the gateway inbound media store and
 * return typed attachment metadata for `buildAgentMediaPayload`.
 */
export async function downloadMessageImages(
  content: unknown,
  options?: DownloadMediaOptions,
): Promise<Array<{ path: string; contentType: string }>> {
  const images = extractImageBlocks(content);
  if (images.length === 0) {
    return [];
  }

  const attachments: Array<{ path: string; contentType: string }> = [];

  for (const image of images) {
    const downloaded = await downloadMedia(image.url, options);
    if (downloaded) {
      attachments.push({
        path: downloaded.localPath,
        contentType: downloaded.contentType,
      });
    }
  }

  return attachments;
}

/**
 * Build typed inbound media context fields from downloaded Tlon attachments
 * without inlining `[media attached: ...]` markers into the message text.
 */
export function buildTlonInboundMediaPayload(
  attachments: Array<{ path: string; contentType?: string | null }>,
): AgentMediaPayload {
  return buildAgentMediaPayload(attachments);
}
