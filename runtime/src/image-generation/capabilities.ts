import type {
  ImageGenerationGeometryCapabilities,
  ImageGenerationProvider,
  ImageGenerationResolution,
} from "./types.js";

export const IMAGE_GENERATION_MAX_COUNT = 4;
export const IMAGE_GENERATION_MAX_INPUT_IMAGES = 5;

/**
 * The geometry/count/edit shape of a generation request, independent of any
 * provider. `resolution` includes an inferred resolution for edit flows, not
 * only caller-requested values, matching the historical validation semantics.
 */
export type ImageGenerationRequestShape = {
  count: number;
  inputImageCount: number;
  size?: string;
  aspectRatio?: string;
  resolution?: ImageGenerationResolution;
};

/**
 * Effective geometry constraints for a provider/model pair. A model listed in
 * `capabilities.geometryByModel` (exact id match) overrides the provider-wide
 * geometry field-by-field; any other model uses the provider-wide geometry
 * unchanged.
 */
export function resolveImageGenerationGeometry(
  provider: ImageGenerationProvider,
  model?: string,
): ImageGenerationGeometryCapabilities | undefined {
  const base = provider.capabilities.geometry;
  const override = model ? provider.capabilities.geometryByModel?.[model] : undefined;
  if (!override) {
    return base;
  }
  return { ...base, ...override };
}

/**
 * The resolution to send to a serving provider/model. An explicit caller
 * resolution always passes through: capability validation runs before the
 * provider call, and an unsupported explicit value must fail loudly rather
 * than be silently dropped. An INFERRED resolution (derived from reference
 * images) is only a fidelity hint, so it is dropped whenever the serving
 * mode or model does not support it -- a hint must never fail a request the
 * caller never constrained (gemini-3.1-flash-lite-image rejected an inferred
 * 2K with an upstream HTTP 400 before this guard existed).
 */
export function resolveServableImageGenerationResolution(params: {
  provider: ImageGenerationProvider;
  model?: string;
  resolution?: ImageGenerationResolution;
  resolutionInferred?: boolean;
  inputImageCount: number;
}): ImageGenerationResolution | undefined {
  if (!params.resolution || !params.resolutionInferred) {
    return params.resolution;
  }
  const modeCaps =
    params.inputImageCount > 0
      ? params.provider.capabilities.edit
      : params.provider.capabilities.generate;
  if (!modeCaps.supportsResolution) {
    return undefined;
  }
  const resolutions = resolveImageGenerationGeometry(params.provider, params.model)?.resolutions;
  if ((resolutions?.length ?? 0) > 0 && !resolutions?.includes(params.resolution)) {
    return undefined;
  }
  return params.resolution;
}

/**
 * Returns the user-facing reason `provider` cannot serve `request`, or null
 * when the request fits its declared capabilities. Single source of truth for
 * both the image_generate tool's pre-flight parameter validation and the
 * runtime's candidate filtering, so the provider that validates is the
 * provider that serves. Pass `model` when the candidate model is known so
 * per-model geometry overrides apply.
 */
export function findImageGenerationCapabilityIssue(
  provider: ImageGenerationProvider,
  request: ImageGenerationRequestShape,
  model?: string,
): string | null {
  const isEdit = request.inputImageCount > 0;
  const modeCaps = isEdit ? provider.capabilities.edit : provider.capabilities.generate;
  const geometry = resolveImageGenerationGeometry(provider, model);
  const mode = isEdit ? "edit" : "generate";
  // Edit-enabled must be checked BEFORE maxCount: edit-disabled providers
  // declare edit.maxCount 0, and count(1) > 0 would otherwise produce the
  // nonsense "edit supports at most 0 output images" instead of the real
  // "does not support reference-image edits".
  if (isEdit && !provider.capabilities.edit.enabled) {
    return `${provider.id} does not support reference-image edits.`;
  }
  const maxCount = modeCaps.maxCount ?? IMAGE_GENERATION_MAX_COUNT;
  if (request.count > maxCount) {
    return `${provider.id} ${mode} supports at most ${maxCount} output image${maxCount === 1 ? "" : "s"}.`;
  }

  if (isEdit) {
    const maxInputImages =
      provider.capabilities.edit.maxInputImages ?? IMAGE_GENERATION_MAX_INPUT_IMAGES;
    if (request.inputImageCount > maxInputImages) {
      return `${provider.id} edit supports at most ${maxInputImages} reference image${maxInputImages === 1 ? "" : "s"}.`;
    }
  }

  if (request.size) {
    if (!modeCaps.supportsSize) {
      return `${provider.id} ${mode} does not support size overrides.`;
    }
    if ((geometry?.sizes?.length ?? 0) > 0 && !geometry?.sizes?.includes(request.size)) {
      return `${provider.id} ${mode} size must be one of ${geometry?.sizes?.join(", ")}.`;
    }
  }

  if (request.aspectRatio) {
    if (!modeCaps.supportsAspectRatio) {
      return `${provider.id} ${mode} does not support aspectRatio overrides.`;
    }
    if (
      (geometry?.aspectRatios?.length ?? 0) > 0 &&
      !geometry?.aspectRatios?.includes(request.aspectRatio)
    ) {
      return `${provider.id} ${mode} aspectRatio must be one of ${geometry?.aspectRatios?.join(", ")}.`;
    }
  }

  if (request.resolution) {
    if (!modeCaps.supportsResolution) {
      return `${provider.id} ${mode} does not support resolution overrides.`;
    }
    if (
      (geometry?.resolutions?.length ?? 0) > 0 &&
      !geometry?.resolutions?.includes(request.resolution)
    ) {
      return `${provider.id} ${mode} resolution must be one of ${geometry?.resolutions?.join("/")}.`;
    }
  }

  return null;
}

/**
 * Human-readable summary of which geometry overrides a provider accepts for
 * the request's mode, used in "no provider supports these parameters" errors
 * so the caller can adjust (e.g. swap aspectRatio for a size the provider
 * lists) instead of guessing.
 */
export function describeImageGenerationGeometrySupport(
  provider: ImageGenerationProvider,
  request: Pick<ImageGenerationRequestShape, "inputImageCount">,
): string {
  const isEdit = request.inputImageCount > 0;
  const modeCaps = isEdit ? provider.capabilities.edit : provider.capabilities.generate;
  const geometry = provider.capabilities.geometry;
  if (isEdit && !provider.capabilities.edit.enabled) {
    return "no reference-image edits";
  }
  const parts: string[] = [];
  if (modeCaps.supportsSize) {
    const sizes = geometry?.sizes?.length ? ` (${geometry.sizes.join(", ")})` : "";
    parts.push(`size${sizes}`);
  }
  if (modeCaps.supportsAspectRatio) {
    const ratios = geometry?.aspectRatios?.length ? ` (${geometry.aspectRatios.join(", ")})` : "";
    parts.push(`aspectRatio${ratios}`);
  }
  if (modeCaps.supportsResolution) {
    const resolutions = geometry?.resolutions?.length ? ` (${geometry.resolutions.join("/")})` : "";
    parts.push(`resolution${resolutions}`);
  }
  return parts.length > 0 ? parts.join("; ") : "no size/aspectRatio/resolution overrides";
}
