import type { PlayerOneConfig } from "../../config/config.js";
import { mediaKindOrder } from "../../media-understanding/media-kind.js";
import { everyPieceMatches } from "../../media/base64.js";
import { isDelegatedManualOnly } from "../providers/discovered-model-metadata.js";
import { ToolInputError } from "./common.js";
import { coerceImageAssistantText } from "./image-assistant-text.js";
import { type ToolModelConfig } from "./model-config.helpers.js";

export { coerceImageAssistantText };

export type ImageModelConfig = ToolModelConfig;

export function decodeDataUrl(dataUrl: string): {
  buffer: Buffer;
  mimeType: string;
  kind: "image";
} {
  const trimmed = dataUrl.trim();
  const match = /^data:([^;,]+);base64,/i.exec(trimmed);
  const body = trimmed.slice(match?.[0].length ?? 0);
  if (!match || !everyPieceMatches(body, /^[a-z0-9+/=\r\n]+$/i)) {
    throw new ToolInputError("Invalid data URL (expected base64 data: URL).");
  }
  const mimeType = (match[1] ?? "").trim().toLowerCase();
  if (!mimeType.startsWith("image/")) {
    throw new ToolInputError(`Unsupported data URL type: ${mimeType || "unknown"}`);
  }
  const b64 = body.trim();
  const buffer = Buffer.from(b64, "base64");
  if (buffer.length === 0) {
    throw new ToolInputError("Invalid data URL: empty payload.");
  }
  return { buffer, mimeType, kind: "image" };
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

/**
 * The first image-capable model `provider` declares in the config, as `provider/model`. Player One picks this one by
 * itself, so a model the catalogue marks `manualOnly` is passed over, as Auto and the router pass it over.
 * `includeManualOnly` counts those too, for a list that offers the model to be chosen by hand.
 */
export function resolveProviderVisionModelFromConfig(params: {
  cfg?: PlayerOneConfig;
  provider: string;
  includeManualOnly?: boolean;
}): string | null {
  const { cfg, provider } = params;
  const providerCfg = cfg?.models?.providers?.[provider] as unknown as
    | { models?: Array<{ id?: string; input?: string[] }> }
    | undefined;
  for (const model of providerCfg?.models ?? []) {
    const id = (model?.id ?? "").trim();
    if (!id || !model.input?.includes("image")) {
      continue;
    }
    if (params.includeManualOnly || !isDelegatedManualOnly({ provider, modelId: id, cfg })) {
      return `${provider}/${id}`;
    }
  }
  return null;
}
