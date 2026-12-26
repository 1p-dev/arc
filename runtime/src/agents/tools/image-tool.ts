import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { mediaKindOrder } from "../../media-understanding/media-kind.js";
import { getMediaUnderstandingProvider } from "../../media-understanding/provider-registry.js";
import { buildProviderRegistry } from "../../media-understanding/runner.js";
import { loadWebMedia } from "../../media/web-media.js";
import { resolveWorkspaceRelativeMediaPath } from "../../media/workspace-relative-path.js";
import type { MediaUnderstandingProvider } from "../../plugin-sdk/media-understanding.js";
import { resolveUserPath } from "../../utils.js";
import { imageCallReporter } from "../media-read-usage.js";
import { decideOneCallModel } from "../one-call-model.js";
import { describeKindPoolLack, namedPoolKeepsKindOut } from "../routing/kind-pool-refusal.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import { errorResult, ToolInputError } from "./common.js";
import {
  coerceImageAssistantText,
  coerceImageModelConfig,
  decodeDataUrl,
  listedImageModelConfig,
  type ImageModelConfig,
  resolveProviderVisionModelFromConfig,
} from "./image-tool.helpers.js";
import {
  applyImageModelConfigDefaults,
  buildLocalMediaPathErrorResult,
  describeMediaToolLocalRoots,
  buildTextToolResult,
  createProtectedMediaSourceReadFile,
  allowedRowsOf,
  resolveMediaToolLocalRoots,
  resolvePromptAndModelOverride,
} from "./media-tool-shared.js";
import {
  buildToolModelConfigFromCandidates,
  hasToolModelConfig,
  resolveDefaultModelRef,
} from "./model-config.helpers.js";
import { PlatformRefusalError } from "./tool-refusal.js";
import {
  resolveSandboxedBridgeMediaPath,
  runWithImageModelFallback,
  type AnyAgentTool,
  type SandboxedBridgeMediaPathConfig,
  type SandboxFsBridge,
  type ToolFsPolicy,
} from "./tool-runtime.helpers.js";

const DEFAULT_PROMPT = "Describe the image.";
const DEFAULT_MAX_IMAGES = 20;
const SINGLE_IMAGE_TIMEOUT_MS = 30_000;
const EXTRA_IMAGE_TIMEOUT_MS = 15_000;
const MAX_MULTI_IMAGE_TIMEOUT_MS = 180_000;

function resolveImagePromptTimeoutMs(imageCount: number): number {
  if (imageCount <= 1) {
    return SINGLE_IMAGE_TIMEOUT_MS;
  }
  return Math.min(MAX_MULTI_IMAGE_TIMEOUT_MS, SINGLE_IMAGE_TIMEOUT_MS + (imageCount - 1) * EXTRA_IMAGE_TIMEOUT_MS);
}

const imageToolProviderDeps = {
  buildProviderRegistry,
  getMediaUnderstandingProvider,
};

export const __testing = {
  decodeDataUrl,
  coerceImageAssistantText,
  resolveImageToolMaxTokens,
  resolveImagePromptTimeoutMs,
  setProviderDepsForTest(overrides?: {
    buildProviderRegistry?: typeof buildProviderRegistry;
    getMediaUnderstandingProvider?: typeof getMediaUnderstandingProvider;
  }) {
    imageToolProviderDeps.buildProviderRegistry = overrides?.buildProviderRegistry ?? buildProviderRegistry;
    imageToolProviderDeps.getMediaUnderstandingProvider =
      overrides?.getMediaUnderstandingProvider ?? getMediaUnderstandingProvider;
  },
} as const;

function resolveImageToolMaxTokens(modelMaxTokens: number | undefined, requestedMaxTokens = 4096) {
  if (typeof modelMaxTokens !== "number" || !Number.isFinite(modelMaxTokens) || modelMaxTokens <= 0) {
    return requestedMaxTokens;
  }
  return Math.min(requestedMaxTokens, modelMaxTokens);
}

/**
 * Resolve the effective image model config for the `image` tool: the models the
 * Vision tab's Images routable list holds that can serve now, in its order
 * (media-understanding/media-kind.ts), the one order for describing an image.
 * With the list unable to serve, a vision model a custom provider of the chat
 * model declares in the config is the last resort.
 */
export function resolveImageModelConfigForTool(params: {
  cfg?: PlayerOneConfig;
  agentDir: string;
}): ImageModelConfig | null {
  // Note: We intentionally do NOT gate based on primarySupportsImages here.
  // Even when the primary model supports images, we keep the tool available
  // because images are auto-injected into prompts (see attempt.ts detectAndLoadPromptImages).
  // The tool description is adjusted via modelHasVision to discourage redundant usage.
  const listed = listedImageModelConfig(params.cfg, params.agentDir);
  if (hasToolModelConfig(listed)) {
    return listed;
  }
  const primary = resolveDefaultModelRef(params.cfg);
  const providerVisionFromConfig = primary
    ? resolveProviderVisionModelFromConfig({ cfg: params.cfg, provider: primary.provider })
    : undefined;
  return buildToolModelConfigFromCandidates({
    explicit: {},
    agentDir: params.agentDir,
    candidates: [providerVisionFromConfig],
  });
}

function pickMaxBytes(cfg?: PlayerOneConfig, maxBytesMb?: number): number | undefined {
  if (typeof maxBytesMb === "number" && Number.isFinite(maxBytesMb) && maxBytesMb > 0) {
    return Math.floor(maxBytesMb * 1024 * 1024);
  }
  const configured = cfg?.agents?.defaults?.mediaMaxMb;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured * 1024 * 1024);
  }
  return undefined;
}

type ImageSandboxConfig = {
  root: string;
  bridge: SandboxFsBridge;
};

async function runImagePrompt(params: {
  cfg?: PlayerOneConfig;
  agentDir: string;
  /** The calling session is sandboxed: the sentences that name resting accounts name their stand-ins. */
  sandboxed?: boolean;
  /** The list's models, or none when the call names its model: a named model has nothing behind it. */
  imageModelConfig: ImageModelConfig;
  modelOverride?: string;
  prompt: string;
  images: Array<{ buffer: Buffer; mimeType: string }>;
  sessionKey?: string;
}): Promise<{
  text: string;
  provider: string;
  model: string;
  attempts: Array<{ provider: string; model: string; error: string }>;
}> {
  const effectiveCfg = applyImageModelConfigDefaults(params.cfg, params.imageModelConfig);
  const providerCfg: PlayerOneConfig = effectiveCfg ?? {};
  const providerRegistry = imageToolProviderDeps.buildProviderRegistry(undefined, providerCfg);

  const onFinishedCall = imageCallReporter({ agentDir: params.agentDir, sessionKey: params.sessionKey });

  const result = await runWithImageModelFallback({
    cfg: effectiveCfg,
    modelOverride: params.modelOverride,
    agentDir: params.agentDir,
    // The kind the description provider's key pick names (media-understanding's image.ts).
    kind: "image-description",
    ...(params.sandboxed ? { sandboxed: true } : {}),
    // The model the call named is chosen on purpose; one the operator allowed runs on a key kept out of describing
    // images only if it cannot bill; the list's other rows never run on one.
    onPurpose: allowedRowsOf(mediaKindOrder("image-description", { cfg: params.cfg ?? {}, agentDir: params.agentDir })),
    listNow: () => {
      const { primary, fallbacks = [] } = listedImageModelConfig(params.cfg, params.agentDir);
      return primary ? [primary, ...fallbacks] : [];
    },
    run: async (provider, modelId, attempt) => {
      const chosenOnPurpose = attempt.onPurpose;
      const imageProvider = imageToolProviderDeps.getMediaUnderstandingProvider(
        provider,
        providerRegistry as Map<string, MediaUnderstandingProvider>,
      );
      if (!imageProvider) {
        throw new Error(`No media-understanding provider registered for ${provider}`);
      }
      if (params.images.length > 1 && imageProvider.describeImages) {
        const described = await imageProvider.describeImages({
          images: params.images.map((image, index) => ({
            buffer: image.buffer,
            fileName: `image-${index + 1}`,
            mime: image.mimeType,
          })),
          provider,
          model: modelId,
          prompt: params.prompt,
          maxTokens: resolveImageToolMaxTokens(undefined),
          timeoutMs: resolveImagePromptTimeoutMs(params.images.length),
          cfg: providerCfg,
          agentDir: params.agentDir,
          ...(chosenOnPurpose ? { onPurpose: true } : {}),
          ...(attempt.allowed ? { allowed: true } : {}),
          onFinishedCall,
        });
        return { text: described.text, provider, model: described.model ?? modelId };
      }
      if (!imageProvider.describeImage) {
        throw new Error(`Provider does not support image analysis: ${provider}`);
      }
      if (params.images.length === 1) {
        const image = params.images[0];
        const described = await imageProvider.describeImage({
          buffer: image.buffer,
          fileName: "image-1",
          mime: image.mimeType,
          provider,
          model: modelId,
          prompt: params.prompt,
          maxTokens: resolveImageToolMaxTokens(undefined),
          timeoutMs: 30_000,
          cfg: providerCfg,
          agentDir: params.agentDir,
          ...(chosenOnPurpose ? { onPurpose: true } : {}),
          ...(attempt.allowed ? { allowed: true } : {}),
          onFinishedCall,
        });
        return { text: described.text, provider, model: described.model ?? modelId };
      }

      const parts: string[] = [];
      for (const [index, image] of params.images.entries()) {
        const described = await imageProvider.describeImage({
          buffer: image.buffer,
          fileName: `image-${index + 1}`,
          mime: image.mimeType,
          provider,
          model: modelId,
          prompt: `${params.prompt}\n\nDescribe image ${index + 1} of ${params.images.length}.`,
          maxTokens: resolveImageToolMaxTokens(undefined),
          timeoutMs: 30_000,
          cfg: providerCfg,
          agentDir: params.agentDir,
          ...(chosenOnPurpose ? { onPurpose: true } : {}),
          ...(attempt.allowed ? { allowed: true } : {}),
          onFinishedCall,
        });
        parts.push(`Image ${index + 1}:\n${described.text.trim()}`);
      }
      return {
        text: parts.join("\n\n").trim(),
        provider,
        model: modelId,
      };
    },
  });

  return {
    text: result.result.text,
    provider: result.result.provider,
    model: result.result.model,
    attempts: result.attempts.map((attempt) => ({
      provider: attempt.provider,
      model: attempt.model,
      error: attempt.error,
    })),
  };
}

export function createImageTool(options?: {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  sandbox?: ImageSandboxConfig;
  fsPolicy?: ToolFsPolicy;
  /** The session whose generated media this tool must be able to read back. */
  sessionKey?: string;
  agentId?: string;
  /** The run calling, so the one-call gate can read the operator's words in it (agents/one-call-model.ts). */
  runId?: string;
  /** If true, the model has native vision capability and images in the prompt are auto-injected */
  modelHasVision?: boolean;
}): AnyAgentTool | null {
  const agentDir = options?.agentDir?.trim();
  if (!agentDir) {
    const explicit = coerceImageModelConfig(options?.config, options?.agentDir);
    if (hasToolModelConfig(explicit)) {
      throw new Error("createImageTool requires agentDir when enabled");
    }
    return null;
  }
  // Offered only where a model can describe an image now; the list is asked again at each call. When the chat's own
  // account pool is why none can, it stays, so a call says why and how to fix that.
  if (
    !resolveImageModelConfigForTool({ cfg: options?.config, agentDir }) &&
    !namedPoolKeepsKindOut("image-description", agentDir)
  ) {
    return null;
  }

  const localRoots = resolveMediaToolLocalRoots(options?.workspaceDir, {
    workspaceOnly: options?.fsPolicy?.workspaceOnly === true,
    sessionKey: options?.sessionKey,
    agentId: options?.agentId,
    config: options?.config,
    sandboxed: Boolean(options?.sandbox),
  });

  // If model has native vision, images in the prompt are auto-injected
  // so this tool is only needed when image wasn't provided in the prompt
  const description =
    (options?.modelHasVision
      ? "Analyze one or more images with a vision model. Use image for a single path/URL, or images for multiple (up to 20). Only use this tool when images were NOT already provided in the user's message. Images mentioned in the prompt are automatically visible to you."
      : "Analyze one or more images with the configured image model (agents.defaults.imageModel). Use image for a single path/URL, or images for multiple (up to 20). Provide a prompt describing what to analyze.") +
    ` ${describeMediaToolLocalRoots(localRoots)}`;

  return {
    label: "Image",
    name: "image",
    description,
    parameters: Type.Object({
      prompt: Type.Optional(Type.String()),
      image: Type.Optional(Type.String({ description: "Single image path or URL." })),
      images: Type.Optional(
        Type.Array(Type.String(), {
          description: "Multiple image paths or URLs (up to maxImages, default 20).",
        }),
      ),
      model: Type.Optional(Type.String()),
      maxBytesMb: Type.Optional(Type.Number()),
      maxImages: Type.Optional(Type.Number()),
    }),
    execute: async (_toolCallId, args) => {
      const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};

      // MARK: - Normalize image + images input and dedupe while preserving order
      const imageCandidates: string[] = [];
      if (typeof record.image === "string") {
        imageCandidates.push(record.image);
      }
      if (Array.isArray(record.images)) {
        imageCandidates.push(...record.images.filter((v): v is string => typeof v === "string"));
      }

      const seenImages = new Set<string>();
      const imageInputs: string[] = [];
      for (const candidate of imageCandidates) {
        const trimmedCandidate = candidate.trim();
        const normalizedForDedupe = trimmedCandidate.startsWith("@")
          ? trimmedCandidate.slice(1).trim()
          : trimmedCandidate;
        if (!normalizedForDedupe || seenImages.has(normalizedForDedupe)) {
          continue;
        }
        seenImages.add(normalizedForDedupe);
        imageInputs.push(trimmedCandidate);
      }
      if (imageInputs.length === 0) {
        throw new ToolInputError("image required");
      }

      // MARK: - Enforce max images cap
      const maxImagesRaw = typeof record.maxImages === "number" ? record.maxImages : undefined;
      const maxImages =
        typeof maxImagesRaw === "number" && Number.isFinite(maxImagesRaw) && maxImagesRaw > 0
          ? Math.floor(maxImagesRaw)
          : DEFAULT_MAX_IMAGES;
      if (imageInputs.length > maxImages) {
        return {
          content: [
            {
              type: "text",
              text: `Too many images: ${imageInputs.length} provided, maximum is ${maxImages}. Please reduce the number of images.`,
            },
          ],
          details: { error: "too_many_images", count: imageInputs.length, max: maxImages },
        };
      }

      // A check that cannot tell reads as sandboxed (`sessionSandboxedOrUnknown`).
      const sandboxed =
        Boolean(options?.sandbox) ||
        (options?.sessionKey
          ? sessionSandboxedOrUnknown({ cfg: options.config, sessionKey: options.sessionKey })
          : false);
      const { prompt: promptRaw, modelOverride } = resolvePromptAndModelOverride(record, DEFAULT_PROMPT);
      // A model the agent names for this call goes through the one-call gate (agents/one-call-model.ts).
      const gate = modelOverride
        ? await decideOneCallModel({
            kind: "image-description",
            named: modelOverride,
            order: mediaKindOrder("image-description", { cfg: options?.config ?? {}, agentDir }),
            caller: { cfg: options?.config, sessionKey: options?.sessionKey, runId: options?.runId },
            ...(sandboxed ? { sandboxed: true } : {}),
          })
        : undefined;
      if (gate && !gate.go) {
        throw new PlatformRefusalError(gate.message);
      }
      const maxBytesMb = typeof record.maxBytesMb === "number" ? record.maxBytesMb : undefined;
      const maxBytes = pickMaxBytes(options?.config, maxBytesMb);

      const sandboxConfig: SandboxedBridgeMediaPathConfig | null =
        options?.sandbox && options?.sandbox.root.trim()
          ? {
              root: options.sandbox.root.trim(),
              bridge: options.sandbox.bridge,
              workspaceOnly: options.fsPolicy?.workspaceOnly === true,
            }
          : null;
      const readSourceFile = createProtectedMediaSourceReadFile({
        localRoots,
        agentDir,
        sandbox: sandboxConfig,
        maxBytes,
      });

      // MARK: - Load and resolve each image
      const loadedImages: Array<{
        buffer: Buffer;
        mimeType: string;
        resolvedImage: string;
        rewrittenFrom?: string;
      }> = [];

      for (const imageRawInput of imageInputs) {
        const trimmed = imageRawInput.trim();
        const imageRaw = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
        if (!imageRaw) {
          throw new ToolInputError("image required (empty string in array)");
        }

        // The tool accepts file paths, file/data URLs, or http(s) URLs. In some
        // agent/model contexts, images can be referenced as pseudo-URIs like
        // `image:0` (e.g. "first image in the prompt"). We don't have access to a
        // shared image registry here, so fail gracefully instead of attempting to
        // `fs.readFile("image:0")` and producing a noisy ENOENT.
        const looksLikeWindowsDrivePath = /^[a-zA-Z]:[\\/]/.test(imageRaw);
        const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(imageRaw);
        const isFileUrl = /^file:/i.test(imageRaw);
        const isHttpUrl = /^https?:\/\//i.test(imageRaw);
        const isDataUrl = /^data:/i.test(imageRaw);
        if (hasScheme && !looksLikeWindowsDrivePath && !isFileUrl && !isHttpUrl && !isDataUrl) {
          return {
            content: [
              {
                type: "text",
                text: `Unsupported image reference: ${imageRawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
              },
            ],
            details: {
              error: "unsupported_image_reference",
              image: imageRawInput,
            },
          };
        }

        if (sandboxConfig && isHttpUrl) {
          throw new PlatformRefusalError("Sandboxed image tool does not allow remote URLs.");
        }

        const resolvedImage = (() => {
          if (sandboxConfig) {
            return imageRaw;
          }
          if (imageRaw.startsWith("~")) {
            return resolveUserPath(imageRaw);
          }
          return resolveWorkspaceRelativeMediaPath(imageRaw, options?.workspaceDir);
        })();
        const resolvedPathInfo: { resolved: string; rewrittenFrom?: string } = isDataUrl
          ? { resolved: "" }
          : sandboxConfig
            ? await resolveSandboxedBridgeMediaPath({
                sandbox: sandboxConfig,
                mediaPath: resolvedImage,
                inboundFallbackDir: "media/inbound",
              })
            : {
                resolved: resolvedImage.startsWith("file://") ? resolvedImage.slice("file://".length) : resolvedImage,
              };
        const resolvedPath = isDataUrl ? null : resolvedPathInfo.resolved;

        let media: ReturnType<typeof decodeDataUrl> | Awaited<ReturnType<typeof loadWebMedia>>;
        try {
          media = isDataUrl
            ? decodeDataUrl(resolvedImage)
            : sandboxConfig
              ? await loadWebMedia(resolvedPath ?? resolvedImage, {
                  maxBytes,
                  sandboxValidated: true,
                  readFile: readSourceFile,
                })
              : await loadWebMedia(resolvedPath ?? resolvedImage, {
                  maxBytes,
                  localRoots,
                  readFile: readSourceFile,
                });
        } catch (error) {
          const pathError = buildLocalMediaPathErrorResult({
            error,
            mediaType: "image",
            reference: imageRawInput,
            localRoots,
            workspaceDir: options?.workspaceDir,
          });
          if (pathError) {
            return pathError;
          }
          throw error;
        }
        if (media.kind !== "image") {
          throw new ToolInputError(`Unsupported media type: ${media.kind}`);
        }

        const mimeType =
          ("contentType" in media && media.contentType) || ("mimeType" in media && media.mimeType) || "image/png";
        loadedImages.push({
          buffer: media.buffer,
          mimeType,
          resolvedImage,
          ...(resolvedPathInfo.rewrittenFrom ? { rewrittenFrom: resolvedPathInfo.rewrittenFrom } : {}),
        });
      }

      // MARK: - Run image prompt with all loaded images
      // A model the call names is the only one tried. Otherwise the Images list, as it is now.
      const imageModelConfig = modelOverride ? {} : resolveImageModelConfigForTool({ cfg: options?.config, agentDir });
      if (!imageModelConfig) {
        throw new PlatformRefusalError(
          describeKindPoolLack("image-description", { agentDir }) ??
            "No model can describe an image now: no row of the Images list (Routing & Models → Other Uses → Vision & PDFs) can serve. Connect a provider on the Accounts page, or name a model.",
        );
      }
      let result: Awaited<ReturnType<typeof runImagePrompt>>;
      try {
        result = await runImagePrompt({
          cfg: options?.config,
          agentDir,
          sandboxed,
          imageModelConfig,
          modelOverride,
          prompt: promptRaw,
          images: loadedImages.map((img) => ({ buffer: img.buffer, mimeType: img.mimeType })),
          ...(options?.sessionKey ? { sessionKey: options.sessionKey } : {}),
        });
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : String(error);
        return errorResult({
          message,
          kind: "transient",
          retriable: true,
          tool: "image",
          details: { code: "image_analysis_failed", imageCount: loadedImages.length },
        });
      }

      const imageDetails =
        loadedImages.length === 1
          ? {
              image: loadedImages[0].resolvedImage,
              ...(loadedImages[0].rewrittenFrom ? { rewrittenFrom: loadedImages[0].rewrittenFrom } : {}),
            }
          : {
              images: loadedImages.map((img) => ({
                image: img.resolvedImage,
                ...(img.rewrittenFrom ? { rewrittenFrom: img.rewrittenFrom } : {}),
              })),
            };

      return buildTextToolResult(
        result,
        gate?.go && gate.warning ? { ...imageDetails, warning: gate.warning } : imageDetails,
      );
    },
  };
}
