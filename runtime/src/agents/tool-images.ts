import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { canonicalizeBase64 } from "../media/base64.js";
import {
  buildImageResizeSideGrid,
  getImageMetadata,
  IMAGE_REDUCE_QUALITY_STEPS,
  resizeToJpeg,
} from "../media/image-ops.js";
import {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_MAX_DIMENSION_PX,
  fitImageSize,
  type ImageSanitizationLimits,
  imageSizeFits,
} from "./image-sanitization.js";

type ToolContentBlock = AgentToolResult<unknown>["content"][number];
type ImageContentBlock = Extract<ToolContentBlock, { type: "image" }>;
type TextContentBlock = Extract<ToolContentBlock, { type: "text" }>;

// Every image block is held to the turn's model's limits (`model-image-limits.ts`): one already within them
// passes through untouched, and a larger one is shrunk to the largest size that fits and says so beside itself.
// The fallbacks below apply when a caller passes no limits. Images over 5MB are rejected by several providers,
// and an over-size image is otherwise shrunk by the model itself, whose coordinates then match nothing.
const MAX_IMAGE_DIMENSION_PX = DEFAULT_IMAGE_MAX_DIMENSION_PX;
const MAX_IMAGE_BYTES = DEFAULT_IMAGE_MAX_BYTES;
const log = createSubsystemLogger("agents/tool-images");

function isImageBlock(block: unknown): block is ImageContentBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  const rec = block as Record<string, unknown>;
  return rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string";
}

function isTextBlock(block: unknown): block is TextContentBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  const rec = block as Record<string, unknown>;
  return rec.type === "text" && typeof rec.text === "string";
}

function inferMimeTypeFromBase64(base64: string): string | undefined {
  const trimmed = base64.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith("/9j/")) {
    return "image/jpeg";
  }
  if (trimmed.startsWith("iVBOR")) {
    return "image/png";
  }
  if (trimmed.startsWith("R0lGOD")) {
    return "image/gif";
  }
  return undefined;
}

function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function parseMediaPathFromText(text: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("MEDIA:")) {
      continue;
    }
    const raw = trimmed.slice("MEDIA:".length).trim();
    if (!raw) {
      continue;
    }
    const backtickWrapped = raw.match(/^`([^`]+)`$/u);
    return (backtickWrapped?.[1] ?? raw).trim();
  }
  return undefined;
}

function fileNameFromPathLike(pathLike: string): string | undefined {
  const value = pathLike.trim();
  if (!value) {
    return undefined;
  }

  try {
    const url = new URL(value);
    const candidate = url.pathname.split("/").filter(Boolean).at(-1);
    return candidate && candidate.length > 0 ? candidate : undefined;
  } catch {
    // Not a URL; continue with path-like parsing.
  }

  const normalized = value.replaceAll("\\", "/");
  const candidate = normalized.split("/").filter(Boolean).at(-1);
  return candidate && candidate.length > 0 ? candidate : undefined;
}

function inferImageFileName(params: {
  block: ImageContentBlock;
  label?: string;
  mediaPathHint?: string;
}): string | undefined {
  const rec = params.block as unknown as Record<string, unknown>;
  const explicitKeys = ["fileName", "filename", "path", "url"] as const;
  for (const key of explicitKeys) {
    const raw = rec[key];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    const candidate = fileNameFromPathLike(raw);
    if (candidate) {
      return candidate;
    }
  }

  if (typeof rec.name === "string" && rec.name.trim().length > 0) {
    return rec.name.trim();
  }

  if (params.mediaPathHint) {
    const candidate = fileNameFromPathLike(params.mediaPathHint);
    if (candidate) {
      return candidate;
    }
  }

  if (typeof params.label === "string" && params.label.startsWith("read:")) {
    const candidate = fileNameFromPathLike(params.label.slice("read:".length));
    if (candidate) {
      return candidate;
    }
  }

  return undefined;
}

/** How many bytes `n` bytes take as base64: what a provider counts against its image limit. */
function base64Length(n: number): number {
  return Math.ceil(n / 3) * 4;
}

/** An image held to a model's limits: what it was, what it is now, and whether that changed anything. */
export type FittedImage = {
  base64: string;
  mimeType: string;
  /** True when it was re-encoded, to a smaller size or only fewer bytes. */
  resized: boolean;
  /** The size it was given at, when it could be read. */
  sourceWidth?: number;
  sourceHeight?: number;
  /** The size it has now, when it could be read. */
  width?: number;
  height?: number;
};

/**
 * Holds one base64 image to the limits: untouched when it already fits them, otherwise a JPEG at the largest size
 * that fits, as little compressed as the byte limit allows. Throws when no size and quality brings it under the
 * byte limit.
 */
export async function fitImageBase64ToLimits(params: {
  base64: string;
  mimeType: string;
  limits?: ImageSanitizationLimits;
  label?: string;
  fileName?: string;
}): Promise<FittedImage> {
  const limits = params.limits ?? {};
  const maxDimensionPx = Math.max(limits.maxDimensionPx ?? MAX_IMAGE_DIMENSION_PX, 1);
  const maxBytes = Math.max(limits.maxBytes ?? MAX_IMAGE_BYTES, 1);
  const geometry: ImageSanitizationLimits = { ...limits, maxDimensionPx };
  const buf = Buffer.from(params.base64, "base64");
  const meta = await getImageMetadata(buf);
  const width = meta?.width;
  const height = meta?.height;
  const overBytes = base64Length(buf.byteLength) > maxBytes;
  const hasDimensions = typeof width === "number" && typeof height === "number";
  const overDimensions = hasDimensions && !imageSizeFits({ width, height }, geometry);
  if (hasDimensions && !overBytes && !overDimensions) {
    return {
      base64: params.base64,
      mimeType: params.mimeType,
      resized: false,
      sourceWidth: width,
      sourceHeight: height,
      width,
      height,
    };
  }

  // The largest long side the geometry allows for this image; without its size, the long-edge bound.
  const fitted = hasDimensions ? fitImageSize({ width, height }, geometry) : undefined;
  const sideStart = fitted ? Math.max(fitted.width, fitted.height) : maxDimensionPx;
  const sideGrid = buildImageResizeSideGrid(sideStart, sideStart);

  let smallest: { buffer: Buffer; size: number } | null = null;
  for (const side of sideGrid) {
    for (const quality of IMAGE_REDUCE_QUALITY_STEPS) {
      const out = await resizeToJpeg({
        buffer: buf,
        maxSide: side,
        quality,
        withoutEnlargement: true,
      });
      if (!smallest || out.byteLength < smallest.size) {
        smallest = { buffer: out, size: out.byteLength };
      }
      if (base64Length(out.byteLength) <= maxBytes) {
        const sourcePixels = hasDimensions ? `${width}x${height}px` : "unknown";
        const sourceWithFile = params.fileName ? `${params.fileName} ${sourcePixels}` : sourcePixels;
        const byteReductionPct =
          buf.byteLength > 0 ? Number((((buf.byteLength - out.byteLength) / buf.byteLength) * 100).toFixed(1)) : 0;
        const outMeta = await getImageMetadata(out);
        // A photo turned upright by its EXIF orientation comes out with its sides swapped; the size it was made
        // from is then the turned one, or the note's scale would mix the two axes.
        const turned =
          hasDimensions && outMeta && width !== height && outMeta.width > outMeta.height !== width > height;
        const source = hasDimensions ? (turned ? { width: height, height: width } : { width, height }) : undefined;
        log.info(
          `Image resized to fit limits: ${sourceWithFile} ${formatBytesShort(buf.byteLength)} -> ${formatBytesShort(out.byteLength)} (-${byteReductionPct}%)`,
          {
            label: params.label,
            fileName: params.fileName,
            sourceMimeType: params.mimeType,
            sourceWidth: width,
            sourceHeight: height,
            sourceBytes: buf.byteLength,
            maxBytes,
            maxDimensionPx,
            maxPixels: limits.maxPixels,
            triggerOverBytes: overBytes,
            triggerOverDimensions: overDimensions,
            outputMimeType: "image/jpeg",
            outputBytes: out.byteLength,
            outputQuality: quality,
            outputMaxSide: side,
            outputWidth: outMeta?.width,
            outputHeight: outMeta?.height,
            byteReductionPct,
          },
        );
        return {
          base64: out.toString("base64"),
          mimeType: "image/jpeg",
          resized: true,
          ...(source ? { sourceWidth: source.width, sourceHeight: source.height } : {}),
          ...(outMeta ? { width: outMeta.width, height: outMeta.height } : {}),
        };
      }
    }
  }

  const best = smallest?.buffer ?? buf;
  const maxMb = (maxBytes / (1024 * 1024)).toFixed(0);
  const gotMb = (best.byteLength / (1024 * 1024)).toFixed(2);
  const sourcePixels = hasDimensions ? `${width}x${height}px` : "unknown";
  const sourceWithFile = params.fileName ? `${params.fileName} ${sourcePixels}` : sourcePixels;
  log.warn(
    `Image resize failed to fit limits: ${sourceWithFile} best=${formatBytesShort(best.byteLength)} limit=${formatBytesShort(maxBytes)}`,
    {
      label: params.label,
      fileName: params.fileName,
      sourceMimeType: params.mimeType,
      sourceWidth: width,
      sourceHeight: height,
      sourceBytes: buf.byteLength,
      maxDimensionPx,
      maxBytes,
      smallestCandidateBytes: best.byteLength,
      triggerOverBytes: overBytes,
      triggerOverDimensions: overDimensions,
    },
  );
  throw new Error(`Image could not be reduced below ${maxMb}MB (got ${gotMb}MB)`);
}

/** The scale from an image as shown to the one it was made from, to three places: 1669 / 1200 is 1.391. */
function scaleText(source: number, shown: number): string {
  return String(Number((source / shown).toFixed(3)));
}

/**
 * The line that stands beside an image Player One shrank, so that any size or point the tool stated for the
 * original is read at the right scale. Undefined when the size did not change (fewer bytes only) or is unknown.
 */
export function shrunkImageNote(fitted: FittedImage): string | undefined {
  const { sourceWidth, sourceHeight, width, height } = fitted;
  if (
    !fitted.resized ||
    sourceWidth === undefined ||
    sourceHeight === undefined ||
    width === undefined ||
    height === undefined ||
    (sourceWidth === width && sourceHeight === height)
  ) {
    return undefined;
  }
  return `Player One shrank this image to fit this model: you see ${width} x ${height} px, from ${sourceWidth} x ${sourceHeight}, so 1 px here is ${scaleText(sourceWidth, width)} px of the original across and ${scaleText(sourceHeight, height)} down. Any size or point stated for the original scales by that.`;
}

export async function sanitizeContentBlocksImages(
  blocks: ToolContentBlock[],
  label: string,
  opts: ImageSanitizationLimits = {},
): Promise<ToolContentBlock[]> {
  const out: ToolContentBlock[] = [];
  let mediaPathHint: string | undefined;

  for (const block of blocks) {
    if (isTextBlock(block)) {
      const mediaPath = parseMediaPathFromText(block.text);
      if (mediaPath) {
        mediaPathHint = mediaPath;
      }
    }

    if (!isImageBlock(block)) {
      out.push(block);
      continue;
    }

    const data = block.data.trim();
    if (!data) {
      out.push({
        type: "text",
        text: `[${label}] omitted empty image payload`,
      } satisfies TextContentBlock);
      continue;
    }
    const canonicalData = canonicalizeBase64(data);
    if (!canonicalData) {
      out.push({
        type: "text",
        text: `[${label}] omitted image payload: invalid base64`,
      } satisfies TextContentBlock);
      continue;
    }

    try {
      const inferredMimeType = inferMimeTypeFromBase64(canonicalData);
      const mimeType = inferredMimeType ?? block.mimeType;
      const fileName = inferImageFileName({ block, label, mediaPathHint });
      const fitted = await fitImageBase64ToLimits({
        base64: canonicalData,
        mimeType,
        limits: opts,
        label,
        fileName,
      });
      out.push({
        ...block,
        data: fitted.base64,
        mimeType: fitted.resized ? fitted.mimeType : mimeType,
      });
      // A shrunk image says so beside itself: the tool's own text still states the size it was made at.
      const note = shrunkImageNote(fitted);
      if (note) {
        out.push({ type: "text", text: note } satisfies TextContentBlock);
      }
    } catch (err) {
      out.push({
        type: "text",
        text: `[${label}] omitted image payload: ${String(err)}`,
      } satisfies TextContentBlock);
    }
  }

  return out;
}

export async function sanitizeImageBlocks(
  images: ImageContent[],
  label: string,
  opts: ImageSanitizationLimits = {},
): Promise<{ images: ImageContent[]; dropped: number }> {
  if (images.length === 0) {
    return { images, dropped: 0 };
  }
  const sanitized = await sanitizeContentBlocksImages(images as ToolContentBlock[], label, opts);
  const next = sanitized.filter(isImageBlock);
  return { images: next, dropped: Math.max(0, images.length - next.length) };
}

export async function sanitizeToolResultImages(
  result: AgentToolResult<unknown>,
  label: string,
  opts: ImageSanitizationLimits = {},
): Promise<AgentToolResult<unknown>> {
  const content = Array.isArray(result.content) ? result.content : [];
  if (!content.some((b) => isImageBlock(b) || isTextBlock(b))) {
    return result;
  }

  const next = await sanitizeContentBlocksImages(content, label, opts);
  return { ...result, content: next };
}
