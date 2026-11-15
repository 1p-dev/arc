/**
 * How big an image may be for the model a turn runs on.
 *
 * A model shrinks a larger image itself, and its coordinates are then in the shrunk image's pixels, which nobody
 * told the agent. So an image is held to what the model reads natively, and no tighter: an image already within
 * that passes through untouched (2026-11-15, the Paint chat where a 1669 x 893 window reached Opus 5.5 as a 1200 x
 * 641 JPEG while the tool's text still said 1568 x 838, and every turn spent seconds redoing the scale).
 *
 * - Claude reads images in 28 px patches. From Claude 4.7 on (Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5,
 *   every Fable and Mythos) it takes a 2576 px long edge and 4784 patches (about 3.75 megapixels), and its
 *   coordinates map one to one onto the image's pixels. Older Claude models take 1568 px and 1568 patches.
 *   Source: platform.claude.com/docs/en/build-with-claude/vision, "Resolution and token cost", read 2026-11-15.
 * - OpenAI's GPT models fit an image inside 2048 x 2048 before anything else.
 * - Gemini takes up to 3072 px on a side.
 * - Anything else keeps the old 1200 px bound, which no provider has refused.
 *
 * The generation comes from the catalogue row's `family` where we hold a row, else from the model id, which every
 * provider spells with the Claude name in it (`claude-opus-4-7`, `anthropic.claude-sonnet-5`, `claude-opus-4.7`).
 * `agents.defaults.imageMaxDimensionPx`, when set, still caps the long edge.
 */

import { curatedModelFamily } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_IMAGE_MAX_DIMENSION_PX, type ImageSanitizationLimits } from "./image-sanitization.js";

/** The model a turn runs on, as far as the caller knows it. */
export type ImageModelRef = { provider?: string; id?: string; api?: string };

const CLAUDE_PATCH_PX = 28;

/** Claude 4.7 and later: 2576 px on the long edge and 4784 patches (2576 x 1456 at most). */
export const CLAUDE_HIGH_RES_IMAGE_LIMITS = {
  maxDimensionPx: 2576,
  maxPixels: 4784 * CLAUDE_PATCH_PX * CLAUDE_PATCH_PX,
  patchPx: CLAUDE_PATCH_PX,
} as const satisfies ImageSanitizationLimits;

/** Claude before 4.7: 1568 px on the long edge and 1568 patches. */
export const CLAUDE_STANDARD_IMAGE_LIMITS = {
  maxDimensionPx: 1568,
  maxPixels: 1568 * CLAUDE_PATCH_PX * CLAUDE_PATCH_PX,
  patchPx: CLAUDE_PATCH_PX,
} as const satisfies ImageSanitizationLimits;

const OPENAI_IMAGE_LIMITS = { maxDimensionPx: 2048 } as const satisfies ImageSanitizationLimits;
const GEMINI_IMAGE_LIMITS = { maxDimensionPx: 3072 } as const satisfies ImageSanitizationLimits;
const UNKNOWN_MODEL_IMAGE_LIMITS = {
  maxDimensionPx: DEFAULT_IMAGE_MAX_DIMENSION_PX,
} as const satisfies ImageSanitizationLimits;

/** `claude-opus-4-7`, `claude-sonnet-5`, `claude-fable-5.2`; and the older `claude-3-7-sonnet`. */
const CLAUDE_NAMED_FIRST = /claude-(opus|sonnet|haiku|fable|mythos)(?:-(\d+)(?:[.-](\d{1,2})(?!\d))?)?/i;
const CLAUDE_VERSION_FIRST = /claude-(\d+)(?:[.-](\d)(?!\d))?-(opus|sonnet|haiku)/i;

/** Whether a Claude family or id is of the 4.7 generation or later, or undefined when it names no Claude model. */
export function claudeTakesHighResImages(name: string): boolean | undefined {
  const named = CLAUDE_NAMED_FIRST.exec(name);
  if (named) {
    const tier = named[1].toLowerCase();
    if (tier === "fable" || tier === "mythos") {
      return true;
    }
    if (named[2] === undefined) {
      return undefined;
    }
    const major = Number(named[2]);
    const minor = named[3] === undefined ? 0 : Number(named[3]);
    return major > 4 || (major === 4 && minor >= 7);
  }
  return CLAUDE_VERSION_FIRST.test(name) ? false : undefined;
}

/** The image bounds of the model a turn runs on: its native limits, or the old default when it is unknown. */
export function resolveModelImageLimits(model?: ImageModelRef): ImageSanitizationLimits {
  const provider = model?.provider?.trim() ?? "";
  const id = model?.id?.trim() ?? "";
  if (!id) {
    return { ...UNKNOWN_MODEL_IMAGE_LIMITS };
  }
  const row = provider ? curatedModelFamily(provider, id) : undefined;
  const highRes = (row?.family ? claudeTakesHighResImages(row.family) : undefined) ?? claudeTakesHighResImages(id);
  if (highRes !== undefined) {
    return { ...(highRes ? CLAUDE_HIGH_RES_IMAGE_LIMITS : CLAUDE_STANDARD_IMAGE_LIMITS) };
  }
  const lowerId = id.toLowerCase();
  if (/(^|\/)gemini/.test(lowerId)) {
    return { ...GEMINI_IMAGE_LIMITS };
  }
  if (/(^|\/)(gpt-|chatgpt|o\d)/.test(lowerId)) {
    return { ...OPENAI_IMAGE_LIMITS };
  }
  return { ...UNKNOWN_MODEL_IMAGE_LIMITS };
}

/**
 * The bounds tool results and history images are held to on this turn: the model's own, with the configured
 * `agents.defaults.imageMaxDimensionPx` capping the long edge when an operator set one.
 */
export function resolveImageSanitizationLimits(cfg?: PlayerOneConfig, model?: ImageModelRef): ImageSanitizationLimits {
  const limits = resolveModelImageLimits(model);
  const configured = cfg?.agents?.defaults?.imageMaxDimensionPx;
  if (typeof configured !== "number" || !Number.isFinite(configured)) {
    return limits;
  }
  return { ...limits, maxDimensionPx: Math.max(1, Math.floor(configured)) };
}
