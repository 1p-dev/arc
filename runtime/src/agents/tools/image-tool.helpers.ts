import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { PlayerOneConfig } from "../../config/config.js";
import { mediaKindOrder } from "../../media-understanding/media-kind.js";
import { extractAssistantText } from "../pi-embedded-utils.js";
import { ToolInputError } from "./common.js";
import { type ToolModelConfig } from "./model-config.helpers.js";

export type ImageModelConfig = ToolModelConfig;

export function decodeDataUrl(dataUrl: string): {
  buffer: Buffer;
  mimeType: string;
  kind: "image";
} {
  const trimmed = dataUrl.trim();
  const match = /^data:([^;,]+);base64,([a-z0-9+/=\r\n]+)$/i.exec(trimmed);
  if (!match) {
    throw new ToolInputError("Invalid data URL (expected base64 data: URL).");
  }
  const mimeType = (match[1] ?? "").trim().toLowerCase();
  if (!mimeType.startsWith("image/")) {
    throw new ToolInputError(`Unsupported data URL type: ${mimeType || "unknown"}`);
  }
  const b64 = (match[2] ?? "").trim();
  const buffer = Buffer.from(b64, "base64");
  if (buffer.length === 0) {
    throw new ToolInputError("Invalid data URL: empty payload.");
  }
  return { buffer, mimeType, kind: "image" };
}

export function coerceImageAssistantText(params: {
  message: AssistantMessage;
  provider: string;
  model: string;
}): string {
  const stop = params.message.stopReason;
  const errorMessage = params.message.errorMessage?.trim();
  if (stop === "error" || stop === "aborted") {
    throw new Error(
      errorMessage
        ? `Image model failed (${params.provider}/${params.model}): ${errorMessage}`
        : `Image model failed (${params.provider}/${params.model})`,
    );
  }
  if (errorMessage) {
    throw new Error(`Image model failed (${params.provider}/${params.model}): ${errorMessage}`);
  }
  const text = extractAssistantText(params.message);
  if (text.trim()) {
    return text.trim();
  }
  throw new Error(`Image model returned no text (${params.provider}/${params.model}).`);
}

/**
 * The image models the operator chose: the rows they placed in the Vision
 * tab's Images routable list (media-understanding/media-kind.ts) that can serve
 * now, in their order. Empty when none was placed, which is the catalogue's
 * default order, not a choice. The one-pick setting this read
 * (`agents.defaults.imageModel`) was read into the list once, at the upgrade.
 */
export function coerceImageModelConfig(cfg?: PlayerOneConfig, agentDir?: string): ImageModelConfig {
  const order = mediaKindOrder("image-description", { cfg: cfg ?? {}, ...(agentDir ? { agentDir } : {}) });
  const placed = new Set(order.routable.filter((state) => state.placed).map((state) => state.row.key));
  const [primary, ...fallbacks] = order.candidates.map((row) => row.key).filter((key) => placed.has(key));
  return primary ? { primary, ...(fallbacks.length > 0 ? { fallbacks } : {}) } : {};
}

/** Every image model that can serve now, in the Images routable list's order. */
export function listedImageModelConfig(cfg?: PlayerOneConfig, agentDir?: string): ImageModelConfig {
  const [primary, ...fallbacks] = mediaKindOrder("image-description", {
    cfg: cfg ?? {},
    ...(agentDir ? { agentDir } : {}),
  }).candidates.map((row) => row.key);
  return primary ? { primary, ...(fallbacks.length > 0 ? { fallbacks } : {}) } : {};
}

export function resolveProviderVisionModelFromConfig(params: {
  cfg?: PlayerOneConfig;
  provider: string;
}): string | null {
  const providerCfg = params.cfg?.models?.providers?.[params.provider] as unknown as
    | { models?: Array<{ id?: string; input?: string[] }> }
    | undefined;
  const models = providerCfg?.models ?? [];
  const picked = models.find((m) => Boolean((m?.id ?? "").trim()) && m.input?.includes("image"));
  const id = (picked?.id ?? "").trim();
  return id ? `${params.provider}/${id}` : null;
}
