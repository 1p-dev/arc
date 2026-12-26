import * as fs from "node:fs";
import * as nodePath from "node:path";
import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import {
  describeImageGenerationGeometrySupport,
  findImageGenerationCapabilityIssue,
  IMAGE_GENERATION_MAX_COUNT,
  IMAGE_GENERATION_MAX_INPUT_IMAGES,
  type ImageGenerationRequestShape,
} from "../../image-generation/capabilities.js";
import { imageGenerationKindOrder } from "../../image-generation/image-kind.js";
import {
  discoverCustomImageModels,
  isKnownNonImageProvider,
  isOpenAiCompatibleImageConnection,
  isRouterParentImageProvider,
} from "../../image-generation/openai-compatible-provider.js";
import { getImageGenerationProvider } from "../../image-generation/provider-registry.js";
import {
  generateImage,
  isImageGenerationProviderConnected,
  listRuntimeImageGenerationProviders,
  resolveImageGenerationSelectionPlan,
  type ImageGenerationSelectionPlan,
} from "../../image-generation/runtime.js";
import type {
  ImageGenerationProvider,
  ImageGenerationResolution,
  ImageGenerationSourceImage,
} from "../../image-generation/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getImageMetadata } from "../../media/image-ops.js";
import { saveMediaBuffer } from "../../media/store.js";
import { loadWebMedia } from "../../media/web-media.js";
import { resolveGeneratedMediaDestination } from "../../sessions/generated-media-destination.js";
import { resolveUserPath } from "../../utils.js";
import { decideOneCallModel } from "../one-call-model.js";
import { describeKindPoolLack } from "../routing/kind-pool-refusal.js";
import { ToolInputError, readNumberParam, readStringParam } from "./common.js";
import { decodeDataUrl } from "./image-tool.helpers.js";
import { createProtectedMediaSourceReadFile, resolveMediaToolLocalRoots } from "./media-tool-shared.js";
import { type ToolModelConfig } from "./model-config.helpers.js";
import {
  resolveSandboxedBridgeMediaPath,
  type AnyAgentTool,
  type SandboxFsBridge,
  type ToolFsPolicy,
} from "./tool-runtime.helpers.js";

const log = createSubsystemLogger("agents/image-generate");

const DEFAULT_COUNT = 1;
const MAX_COUNT = IMAGE_GENERATION_MAX_COUNT;
const MAX_INPUT_IMAGES = IMAGE_GENERATION_MAX_INPUT_IMAGES;
const DEFAULT_RESOLUTION: ImageGenerationResolution = "1K";
const SUPPORTED_ASPECT_RATIOS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]);

const ImageGenerateToolSchema = Type.Object({
  action: Type.Optional(
    Type.String({
      description: 'Optional action: "generate" (default) or "list" to inspect available providers/models.',
    }),
  ),
  prompt: Type.Optional(Type.String({ description: "Image generation prompt." })),
  image: Type.Optional(
    Type.String({
      description: "Optional reference image path or URL for edit mode.",
    }),
  ),
  images: Type.Optional(
    Type.Array(Type.String(), {
      description: `Optional reference images for edit mode (up to ${MAX_INPUT_IMAGES}).`,
    }),
  ),
  model: Type.Optional(Type.String({ description: "Optional provider/model override, e.g. openai/gpt-image-2." })),
  filename: Type.Optional(
    Type.String({
      description:
        "Optional output filename hint. Arc preserves the basename and saves under its managed media directory.",
    }),
  ),
  size: Type.Optional(
    Type.String({
      description:
        'Optional size hint like 1024x1024, 1536x1024, or 1024x1536. Provider-dependent: openai (and OpenAI-compatible custom endpoints) takes size for a new image, not when editing a reference image, and does NOT take aspectRatio; google and fal accept size in both; openai-codex, xai and openrouter do NOT take size. Leave it out where it is not taken. Run action="list" for each provider\'s options.',
    }),
  ),
  aspectRatio: Type.Optional(
    Type.String({
      description:
        "Optional aspect ratio hint: 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, or 21:9. Provider-dependent: google, xai, fal and openrouter accept aspectRatio; openai does NOT (use size instead, e.g. 3:2 -> 1536x1024). With no model pinned, a connected provider that supports the requested parameters is selected automatically.",
    }),
  ),
  resolution: Type.Optional(
    Type.String({
      description:
        "Optional resolution hint: 1K, 2K, or 4K. Provider-dependent: google, xai, fal and openrouter accept it; openai does NOT.",
    }),
  ),
  count: Type.Optional(
    Type.Number({
      description: `Optional number of images to request (1-${MAX_COUNT}).`,
      minimum: 1,
      maximum: MAX_COUNT,
    }),
  ),
  allowFallback: Type.Optional(
    Type.Boolean({
      description:
        "Default false. When you pin a `model` and it is unavailable, not keyed, or broken, the failure is REPORTED so you (and the user) know the chosen model didn't work -- it is NOT silently swapped for the configured default. Set true ONLY when you explicitly want to allow falling back to the configured default image model (or, when nothing configured is usable, another connected provider) if your pinned model fails.",
    }),
  ),
});

/**
 * Whether an image provider can generate now: its connection serves (the
 * provider access seam), or for the ChatGPT sign-in adapter its sign-in. A key
 * in the environment or the config never counts (plan one-provider-connection,
 * phase 5).
 */
function isConnected(provider: ImageGenerationProvider, cfg: PlayerOneConfig | undefined, agentDir?: string): boolean {
  return isImageGenerationProviderConnected({ provider, cfg, agentDir });
}

/**
 * The image-generation models that can serve now, in the Image Models routable
 * list's order (image-generation/image-kind.ts): the one order for the kind,
 * whatever the chat model is. Null when none can.
 */
export function resolveImageGenerationModelConfigForTool(params: {
  cfg?: PlayerOneConfig;
  agentDir?: string;
}): ToolModelConfig | null {
  const cfg = params.cfg ?? loadConfig();
  const [primary, ...fallbacks] = imageGenerationKindOrder({ cfg, agentDir: params.agentDir }).candidates.map(
    (row) => row.key,
  );
  return primary ? { primary, ...(fallbacks.length > 0 ? { fallbacks } : {}) } : null;
}

function resolveAction(args: Record<string, unknown>): "generate" | "list" {
  const raw = readStringParam(args, "action");
  if (!raw) {
    return "generate";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "generate" || normalized === "list") {
    return normalized;
  }
  throw new ToolInputError('action must be "generate" or "list"');
}

function resolveRequestedCount(args: Record<string, unknown>): number {
  const count = readNumberParam(args, "count", { integer: true });
  if (count === undefined) {
    return DEFAULT_COUNT;
  }
  if (count < 1 || count > MAX_COUNT) {
    throw new ToolInputError(`count must be between 1 and ${MAX_COUNT}`);
  }
  return count;
}

function normalizeResolution(raw: string | undefined): ImageGenerationResolution | undefined {
  const normalized = raw?.trim().toUpperCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "1K" || normalized === "2K" || normalized === "4K") {
    return normalized;
  }
  throw new ToolInputError("resolution must be one of 1K, 2K, or 4K");
}

function normalizeAspectRatio(raw: string | undefined): string | undefined {
  const normalized = raw?.trim();
  if (!normalized) {
    return undefined;
  }
  if (SUPPORTED_ASPECT_RATIOS.has(normalized)) {
    return normalized;
  }
  throw new ToolInputError("aspectRatio must be one of 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, or 21:9");
}

function normalizeReferenceImages(args: Record<string, unknown>): string[] {
  const imageCandidates: string[] = [];
  if (typeof args.image === "string") {
    imageCandidates.push(args.image);
  }
  if (Array.isArray(args.images)) {
    imageCandidates.push(...args.images.filter((value): value is string => typeof value === "string"));
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const candidate of imageCandidates) {
    const trimmed = candidate.trim();
    const dedupe = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
    if (!dedupe || seen.has(dedupe)) {
      continue;
    }
    seen.add(dedupe);
    normalized.push(trimmed);
  }
  if (normalized.length > MAX_INPUT_IMAGES) {
    throw new ToolInputError(
      `Too many reference images: ${normalized.length} provided, maximum is ${MAX_INPUT_IMAGES}.`,
    );
  }
  return normalized;
}

function parseImageGenerationModelRef(raw: string | undefined): { provider: string; model: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    return null;
  }
  return {
    provider: trimmed.slice(0, slashIndex).trim(),
    model: trimmed.slice(slashIndex + 1).trim(),
  };
}

function throwOnImageGenerationCapabilityIssue(
  provider: ImageGenerationProvider,
  request: ImageGenerationRequestShape,
  model?: string,
): void {
  const issue = findImageGenerationCapabilityIssue(provider, request, model);
  if (issue) {
    throw new ToolInputError(issue);
  }
}

/**
 * Error for "some provider is connected, but none supports these parameters".
 * Leads with a connected provider's exact capability issue, then says what the
 * connected providers DO support so the caller can adjust (e.g. swap
 * aspectRatio for a size on openai) or connect a capable provider.
 */
function buildUnsupportedParamsMessage(params: {
  selection: ImageGenerationSelectionPlan;
  cfg: PlayerOneConfig;
  request: ImageGenerationRequestShape;
}): string {
  const { selection } = params;
  const connected = new Set(selection.connectedProviders);
  const issues = selection.excluded.filter((entry) => entry.reason === "unsupported-params");
  const lead = issues.find((entry) => connected.has(entry.provider)) ?? issues[0];
  const supportSummaries = selection.connectedProviders
    .map((providerId) => {
      const provider = getImageGenerationProvider(providerId, params.cfg);
      return provider
        ? `${providerId} supports ${describeImageGenerationGeometrySupport(provider, params.request)}`
        : undefined;
    })
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, 4);
  // When the SELECTED model was the thing excluded, lead with the remedy that
  // keeps the user's choice. The generic wording below lists what other
  // providers support, which an agent reads as a menu: given "your model can't
  // do 16:9" plus "google can", it switches provider and the user silently
  // stops receiving the model they picked. Observed on mai 2026-08-14 -- the
  // runtime correctly refused to swap, then the agent swapped anyway and the
  // operator had to ask for GPT by name. Alternatives stay, but demoted and
  // explicitly conditioned on the geometry actually mattering.
  const blocked = selection.blockedSelection;
  if (blocked) {
    return [
      blocked.detail,
      `${blocked.provider}/${blocked.model} is the image model the user selected, so this request was NOT sent to another provider.`,
      `PREFERRED: retry without that parameter to honour their choice.`,
      `Only use a different model if the user specifically wants that geometry -- and then say which model you used instead and why, or ask them first.`,
      ...(supportSummaries.length > 0
        ? [`If they do want it, these connected providers support it: ${supportSummaries.join("; ")}.`]
        : []),
    ].join(" ");
  }
  return [
    lead?.detail ?? "No connected image provider supports the requested parameters.",
    ...(supportSummaries.length > 0 ? [`Connected providers: ${supportSummaries.join("; ")}.`] : []),
    'Adjust the parameters, pin a capable `model`, or connect a capable provider with the `providers` tool (see action="list").',
  ].join(" ");
}

type ImageGenerateSandboxConfig = {
  root: string;
  bridge: SandboxFsBridge;
};

async function loadReferenceImages(params: {
  imageInputs: string[];
  maxBytes?: number;
  localRoots: string[];
  agentDir?: string;
  sandboxConfig: { root: string; bridge: SandboxFsBridge; workspaceOnly: boolean } | null;
}): Promise<
  Array<{
    sourceImage: ImageGenerationSourceImage;
    resolvedImage: string;
    rewrittenFrom?: string;
  }>
> {
  const readSourceFile = createProtectedMediaSourceReadFile({
    localRoots: params.localRoots,
    agentDir: params.agentDir,
    sandbox: params.sandboxConfig,
    maxBytes: params.maxBytes,
  });
  const loaded: Array<{
    sourceImage: ImageGenerationSourceImage;
    resolvedImage: string;
    rewrittenFrom?: string;
  }> = [];

  for (const imageRawInput of params.imageInputs) {
    const trimmed = imageRawInput.trim();
    const imageRaw = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
    if (!imageRaw) {
      throw new ToolInputError("image required (empty string in array)");
    }
    const looksLikeWindowsDrivePath = /^[a-zA-Z]:[\\/]/.test(imageRaw);
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(imageRaw);
    const isFileUrl = /^file:/i.test(imageRaw);
    const isHttpUrl = /^https?:\/\//i.test(imageRaw);
    const isDataUrl = /^data:/i.test(imageRaw);
    // `workspace://` is a real scheme elsewhere in Player One (Workspace tools return
    // those links, and the image/pdf analysis tools advertise them), so an agent
    // reasonably passes one here. Reference images are read straight off local
    // disk and the workspaceId -> directory map lives in the plugin's workspace
    // registry, which this tool cannot see -- resolving it here would mean
    // guessing which workspace an id names, and a wrong guess silently reads a
    // different workspace's file. So it stays rejected, but say exactly how to
    // convert it instead of dead-ending on "unsupported" (observed on mai
    // 2026-08-14: the agent had to `find` the file on disk to get unstuck).
    if (/^workspace:\/\//i.test(imageRaw)) {
      throw new ToolInputError(
        `image_generate reference images must be real filesystem paths, not workspace:// links (got ${imageRawInput}). Resolve it first: the path after the workspace id is relative to that workspace's directory, so \`workspace://<id>/media/generated/pic.png\` is \`<workspace-dir>/media/generated/pic.png\` on disk. Use a Workspace tool (or the path a previous image_generate returned, which is already absolute) and pass that.`,
      );
    }
    if (hasScheme && !looksLikeWindowsDrivePath && !isFileUrl && !isHttpUrl && !isDataUrl) {
      throw new ToolInputError(
        `Unsupported image reference: ${imageRawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
      );
    }
    if (params.sandboxConfig && isHttpUrl) {
      throw new ToolInputError("Sandboxed image_generate does not allow remote URLs.");
    }

    const resolvedImage = (() => {
      if (params.sandboxConfig) {
        return imageRaw;
      }
      if (imageRaw.startsWith("~")) {
        return resolveUserPath(imageRaw);
      }
      return imageRaw;
    })();

    const resolvedPathInfo: { resolved: string; rewrittenFrom?: string } = isDataUrl
      ? { resolved: "" }
      : params.sandboxConfig
        ? await resolveSandboxedBridgeMediaPath({
            sandbox: params.sandboxConfig,
            mediaPath: resolvedImage,
            inboundFallbackDir: "media/inbound",
          })
        : {
            resolved: resolvedImage.startsWith("file://") ? resolvedImage.slice("file://".length) : resolvedImage,
          };
    const resolvedPath = isDataUrl ? null : resolvedPathInfo.resolved;

    const media = isDataUrl
      ? decodeDataUrl(resolvedImage)
      : params.sandboxConfig
        ? await loadWebMedia(resolvedPath ?? resolvedImage, {
            maxBytes: params.maxBytes,
            sandboxValidated: true,
            readFile: readSourceFile,
          })
        : await loadWebMedia(resolvedPath ?? resolvedImage, {
            maxBytes: params.maxBytes,
            localRoots: params.localRoots,
            readFile: readSourceFile,
          });
    if (media.kind !== "image") {
      throw new ToolInputError(`Unsupported media type: ${media.kind}`);
    }

    const mimeType =
      ("contentType" in media && media.contentType) || ("mimeType" in media && media.mimeType) || "image/png";

    loaded.push({
      sourceImage: {
        buffer: media.buffer,
        mimeType,
      },
      resolvedImage,
      ...(resolvedPathInfo.rewrittenFrom ? { rewrittenFrom: resolvedPathInfo.rewrittenFrom } : {}),
    });
  }

  return loaded;
}

async function inferResolutionFromInputImages(
  images: ImageGenerationSourceImage[],
): Promise<ImageGenerationResolution> {
  let maxDimension = 0;
  for (const image of images) {
    const meta = await getImageMetadata(image.buffer);
    const dimension = Math.max(meta?.width ?? 0, meta?.height ?? 0);
    maxDimension = Math.max(maxDimension, dimension);
  }
  if (maxDimension >= 3000) {
    return "4K";
  }
  if (maxDimension >= 1500) {
    return "2K";
  }
  return DEFAULT_RESOLUTION;
}

/**
 * Result returned by action="generate" when no image-generation provider/model
 * is configured. Lists the available providers and points the agent at the
 * `providers` tool to connect one, so it can enable image generation rather than
 * looping on a missing tool (#91).
 */
function buildImageGenerationUnconfiguredResult(cfg: PlayerOneConfig) {
  const providers = listRuntimeImageGenerationProviders({ config: cfg });
  const ids = providers.map((provider) => provider.id).join(", ");
  const text =
    "Image generation is not configured: no image-generation provider is connected yet. " +
    (ids
      ? `Connect one of these (${ids}) on the Accounts page (Admin → Accounts & Pools), or with the \`providers\` tool -- the user enters the key in a secure prompt, then \`providers\` action=connect provider=<id>. It applies live. `
      : "Connect an image-generation provider on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool. ") +
    "A key in the environment or the config is never used: do NOT write one there via site_admin, and do not restart the gateway to pick it up. " +
    'Run this tool with action="list" for provider + model details. ' +
    "Tell the user a provider needs connecting; do not retry image_generate until one is.";
  return {
    content: [{ type: "text" as const, text }],
    details: {
      unconfigured: true,
      providers: providers.map((provider) => ({ id: provider.id })),
    },
  };
}

export function createImageGenerateTool(options?: {
  config?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  sandbox?: ImageGenerateSandboxConfig;
  fsPolicy?: ToolFsPolicy;
  /** The session this tool set belongs to, so a generated file can be staged
   *  where the chat will keep it rather than somewhere it is moved from. */
  sessionKey?: string;
  agentId?: string;
  /** The run calling, so the one-call gate can read the operator's words in it (agents/one-call-model.ts). */
  runId?: string;
}): AnyAgentTool {
  const cfg = options?.config ?? loadConfig();
  // Attach image_generate UNCONDITIONALLY. Returning null when no provider/model
  // resolved (the old behaviour) dropped the tool from the runtime set while the
  // plugin still advertised it as loadable via tools_load: the model loaded it,
  // called it, hit "Tool not available" at dispatch, and looped re-loading it
  // forever (#91). Keeping it callable lets action="list" report the providers
  // and the auth vars to set, and lets action="generate" return a clear, actionable
  // "configure a provider" message instead of vanishing.
  const effectiveCfg = cfg;
  const localRoots = resolveMediaToolLocalRoots(options?.workspaceDir, {
    workspaceOnly: options?.fsPolicy?.workspaceOnly === true,
    sessionKey: options?.sessionKey,
    agentId: options?.agentId,
    config: options?.config,
    sandboxed: Boolean(options?.sandbox),
  });
  const sandboxConfig =
    options?.sandbox && options.sandbox.root.trim()
      ? {
          root: options.sandbox.root.trim(),
          bridge: options.sandbox.bridge,
          workspaceOnly: options.fsPolicy?.workspaceOnly === true,
        }
      : null;

  return {
    label: "Image Generation",
    name: "image_generate",
    description:
      'Generate new images or edit reference images with the first model in the Images routable list that can serve, and the next when it fails; the operator orders that list under Admin → Routing & Models → Other Uses → Images. The provider must be connected on the Accounts page (Admin → Accounts & Pools); a key in the environment or the config is never used. Parameter support varies by provider (openai takes size for a new image, not for an edit; openai-codex takes no size, aspectRatio or resolution; google/xai/fal/openrouter take aspectRatio and resolution); with no `model` pinned, a connected provider that supports the requested parameters is selected automatically. Use action="list" to inspect available providers, models, capabilities, and which are connected. Generated images are delivered automatically from the tool result as MEDIA paths.',
    parameters: ImageGenerateToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = resolveAction(params);
      if (action === "list") {
        const providers = listRuntimeImageGenerationProviders({ config: effectiveCfg }).map((provider) => ({
          id: provider.id,
          ...(provider.label ? { label: provider.label } : {}),
          ...(provider.defaultModel ? { defaultModel: provider.defaultModel } : {}),
          models: provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []),
          connected: isConnected(provider, effectiveCfg, options?.agentDir),
          capabilities: provider.capabilities,
        }));
        const lines = providers.flatMap((provider) => {
          const caps: string[] = [];
          if (provider.capabilities.edit.enabled) {
            const maxRefs = provider.capabilities.edit.maxInputImages;
            caps.push(
              `editing${typeof maxRefs === "number" ? ` up to ${maxRefs} ref${maxRefs === 1 ? "" : "s"}` : ""}`,
            );
          }
          if ((provider.capabilities.geometry?.resolutions?.length ?? 0) > 0) {
            caps.push(`resolutions ${provider.capabilities.geometry?.resolutions?.join("/")}`);
          }
          if ((provider.capabilities.geometry?.sizes?.length ?? 0) > 0) {
            caps.push(`sizes ${provider.capabilities.geometry?.sizes?.join(", ")}`);
          }
          if ((provider.capabilities.geometry?.aspectRatios?.length ?? 0) > 0) {
            caps.push(`aspect ratios ${provider.capabilities.geometry?.aspectRatios?.join(", ")}`);
          }
          const modelLine = provider.models.length > 0 ? `models: ${provider.models.join(", ")}` : "models: unknown";
          return [
            `${provider.id}${provider.defaultModel ? ` (default ${provider.defaultModel})` : ""} -- ${provider.connected ? "connected" : "not connected"}`,
            `  ${modelLine}`,
            ...(provider.connected
              ? []
              : [
                  `  to connect: ${provider.id} on the Accounts page (Admin → Accounts & Pools), or with the \`providers\` tool`,
                ]),
            ...(caps.length > 0 ? [`  capabilities: ${caps.join("; ")}`] : []),
          ];
        });
        // Lead with which built-in providers can actually generate RIGHT NOW (their
        // connection, made on Admin → Accounts, can serve) so the agent pins
        // a usable one instead of a provider that is not connected.
        const configuredIds = providers.filter((provider) => provider.connected).map((p) => p.id);
        const unconfiguredIds = providers.filter((provider) => !provider.connected).map((p) => p.id);
        lines.unshift(
          configuredIds.length > 0
            ? `Only "connected" providers can generate now (${configuredIds.join(", ")}).` +
                (unconfiguredIds.length > 0 ? ` These are "not connected": ${unconfiguredIds.join(", ")}.` : "") +
                ` Pin a model only from a connected provider, or omit "model" to auto-pick one.`
            : `No built-in providers are "connected" yet (not connected: ${unconfiguredIds.join(", ")}). ` +
                `Connect one on the Accounts page, or with the \`providers\` tool (the user enters the key, then action=connect provider=<id>); do not keep retrying providers that are not connected.`,
        );
        // Custom OpenAI-compatible connections (a baseUrl we have no built-in
        // adapter for): discover their LIVE model list via GET {baseUrl}/models,
        // in PARALLEL. Surface only the connections that actually expose image
        // models; collapse the chat-only / unreachable ones into a single summary
        // line so they don't drown the list.
        const builtInIds = new Set(providers.map((provider) => provider.id));
        const cfgProviders = (effectiveCfg?.models?.providers ?? {}) as Record<
          string,
          { baseUrl?: string; api?: string } | undefined
        >;
        // Only OpenAI-compatible custom connections speak the OpenAI Images API
        // (shared predicate with the registry fallback; skips ollama-native /
        // anthropic / etc.).
        // A built-in embedding, search or transcription provider is not a custom image connection either,
        // and router parents (e.g. cliproxy) expose their accounts under their real upstream providers.
        const customIds = Object.keys(cfgProviders).filter(
          (id) =>
            !builtInIds.has(id) &&
            !isKnownNonImageProvider(id) &&
            !isRouterParentImageProvider(id) &&
            isOpenAiCompatibleImageConnection(cfgProviders[id]),
        );
        const discoveries = await Promise.all(
          customIds.map(async (id) => ({
            id,
            discovered: await discoverCustomImageModels({
              providerId: id,
              cfg: effectiveCfg,
              agentDir: options?.agentDir,
            }),
          })),
        );
        const customDetails: Array<Record<string, unknown>> = [];
        const skipped: string[] = [];
        for (const { id, discovered } of discoveries) {
          if (discovered.imageModels.length > 0) {
            lines.push(
              `${id} (custom OpenAI-compatible @ ${discovered.baseUrl})`,
              `  image models: ${discovered.imageModels.join(", ")}`,
              `  use: model "${id}/<model-id>"`,
            );
            customDetails.push({
              id,
              baseUrl: discovered.baseUrl,
              imageModels: discovered.imageModels,
              custom: true,
            });
          } else {
            skipped.push(discovered.error ? `${id} (${discovered.error.slice(0, 50)})` : id);
            customDetails.push({
              id,
              baseUrl: discovered.baseUrl,
              imageModels: [],
              custom: true,
              ...(discovered.error ? { error: discovered.error } : {}),
            });
          }
        }
        if (skipped.length > 0) {
          lines.push(
            `${skipped.length} other custom connection(s) with no image models / not OpenAI-Images-compatible: ${skipped.join(", ")}`,
          );
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { providers: [...providers, ...customDetails] },
        };
      }

      // action defaults to "generate": with no provider/model resolved this tool
      // cannot produce an image. Return a clear, terminal, actionable result (NOT a
      // thrown error) so the model stops and relays the fix to the user instead of
      // looping on tools_load (#91).
      const model = readStringParam(params, "model");
      if (model && !parseImageGenerationModelRef(model)) {
        throw new ToolInputError('model must be "provider/model", for example "openai/gpt-image-2"; see action="list"');
      }
      // A model the agent names for this call goes through the one-call gate (agents/one-call-model.ts), before any
      // provider is called: one used only when picked asks first, one held for the operator's OK waits for the
      // account's yes, and one turned off is refused.
      const gate = model
        ? await decideOneCallModel({
            kind: "image-generation",
            named: model,
            order: imageGenerationKindOrder({ cfg: effectiveCfg, agentDir: options?.agentDir }),
            caller: { cfg: effectiveCfg, sessionKey: options?.sessionKey, runId: options?.runId },
          })
        : undefined;
      if (gate && !gate.go) {
        throw new ToolInputError(gate.message);
      }
      // Asked when the call runs, not when the tool is built: the lists and the connections change between the two.
      // A call that names its model is a choice on purpose, which works from the Not routable list too: only an
      // unnamed call needs a row of the routable list that can serve.
      if (!model && !resolveImageGenerationModelConfigForTool({ cfg: effectiveCfg, agentDir: options?.agentDir })) {
        const poolRefusal = describeKindPoolLack("image-generation", { agentDir: options?.agentDir });
        if (poolRefusal) {
          throw new ToolInputError(poolRefusal);
        }
        return buildImageGenerationUnconfiguredResult(effectiveCfg);
      }

      const prompt = readStringParam(params, "prompt", { required: true });
      const imageInputs = normalizeReferenceImages(params);
      const allowFallback = (params as { allowFallback?: unknown }).allowFallback === true;
      const filename = readStringParam(params, "filename");
      const size = readStringParam(params, "size");
      const aspectRatio = normalizeAspectRatio(readStringParam(params, "aspectRatio"));
      const explicitResolution = normalizeResolution(readStringParam(params, "resolution"));
      const count = resolveRequestedCount(params);
      const loadedReferenceImages = await loadReferenceImages({
        imageInputs,
        localRoots,
        agentDir: options?.agentDir,
        sandboxConfig,
      });
      const inputImages = loadedReferenceImages.map((entry) => entry.sourceImage);
      const resolution =
        explicitResolution ??
        (size ? undefined : inputImages.length > 0 ? await inferResolutionFromInputImages(inputImages) : undefined);
      const resolutionInferred = Boolean(resolution) && !explicitResolution;
      const request: ImageGenerationRequestShape = {
        count,
        inputImageCount: inputImages.length,
        ...(size ? { size } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(resolution ? { resolution } : {}),
      };
      // Inferred resolution (derived from reference images, not requested by
      // the caller) is passed to the serving provider but must not narrow the
      // candidate set -- a provider without resolution support stays eligible.
      const planRequest: ImageGenerationRequestShape = resolutionInferred
        ? {
            count,
            inputImageCount: inputImages.length,
            ...(size ? { size } : {}),
            ...(aspectRatio ? { aspectRatio } : {}),
          }
        : request;
      // Establish that a usable provider exists BEFORE validating
      // provider-specific parameter support: a caller must never have to fix a
      // parameter in order to discover a missing credential.
      const selection = resolveImageGenerationSelectionPlan({
        cfg: effectiveCfg,
        agentDir: options?.agentDir,
        modelOverride: model,
        allowFallback,
        request: planRequest,
      });
      if (selection.pinned) {
        // Pinned without fallback: parameters are validated only when the
        // pinned provider has a credential; otherwise skip straight to the
        // runtime so the credential problem (not a parameter) is the reported
        // failure, and the pinned model is never silently substituted.
        const pinnedRef = parseImageGenerationModelRef(model);
        const pinnedProvider = pinnedRef ? getImageGenerationProvider(pinnedRef.provider, effectiveCfg) : undefined;
        if (pinnedProvider && isConnected(pinnedProvider, effectiveCfg, options?.agentDir)) {
          // Validate planRequest, not request: an INFERRED resolution is not a
          // caller override, so it must not fail a pinned model that lacks
          // resolution support (the runtime drops the hint for that model).
          throwOnImageGenerationCapabilityIssue(pinnedProvider, planRequest, pinnedRef?.model);
        }
      } else if (selection.candidates.length === 0) {
        if (selection.connectedProviders.length === 0) {
          // No provider has a usable key: report the credential problem, never
          // a parameter error.
          return buildImageGenerationUnconfiguredResult(effectiveCfg);
        }
        throw new ToolInputError(buildUnsupportedParamsMessage({ selection, cfg: effectiveCfg, request: planRequest }));
      }

      const result = await generateImage({
        cfg: effectiveCfg,
        prompt,
        agentDir: options?.agentDir,
        modelOverride: model,
        allowFallback,
        size,
        aspectRatio,
        resolution,
        ...(resolutionInferred ? { resolutionInferred: true } : {}),
        count,
        inputImages,
      });

      const savedImages = await Promise.all(
        result.images.map((image) =>
          saveMediaBuffer(image.buffer, image.mimeType, "tool-image-generation", undefined, filename || image.fileName),
        ),
      );

      // Stage each file where the chat will keep it, BEFORE returning its path.
      //
      // The path this tool returns used to be a media-store path that the
      // before_message_write hook moved into `<workspace>/media/generated/`
      // when the next assistant message was written -- which is the very
      // message carrying the caller's next tool call, so a caller that read the
      // returned path in the same turn got ENOENT every time. Two agents hit it
      // in the v0.3.190 shakedown. The move itself is required: assistant media
      // rendering wants the file under the workspace before the assistant
      // message is persisted, or the manifest names a file the UI cannot rebuild
      // a URL for. Writing it there now satisfies that and leaves the hook
      // nothing to move, so the path stays true for the rest of the turn and
      // afterwards.
      //
      // Sandboxed runs keep the old placement: their workspace is a copy, and
      // staging into it would put the file somewhere the chat does not read.
      const destination = sandboxConfig
        ? null
        : resolveGeneratedMediaDestination({
            sessionKey: options?.sessionKey,
            agentId: options?.agentId,
            runtimeWorkspaceDir: options?.workspaceDir,
            config: effectiveCfg,
          });
      const stagedImages = savedImages.map((image) => {
        if (!destination) {
          return {
            ...image,
            workspaceId: undefined as string | undefined,
            workspacePath: undefined as string | undefined,
          };
        }
        const fileName = nodePath.basename(image.path);
        const target = nodePath.join(destination.dir, fileName);
        if (target === image.path) {
          return {
            ...image,
            workspaceId: destination.workspaceId,
            workspacePath: `${destination.relativeDir}/${fileName}`,
          };
        }
        try {
          fs.mkdirSync(destination.dir, { recursive: true });
          try {
            fs.renameSync(image.path, target);
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException)?.code !== "EXDEV") {
              throw renameErr;
            }
            fs.copyFileSync(image.path, target);
            fs.unlinkSync(image.path);
          }
          return {
            ...image,
            path: target,
            workspaceId: destination.workspaceId,
            workspacePath: `${destination.relativeDir}/${fileName}`,
          };
        } catch (err) {
          // Fail open to the media-store path, and SAY SO: a silent fallback
          // here is exactly what made the original defect invisible in the log.
          log.warn(
            `image_generate could not stage ${image.path} into ${destination.dir}: ${String(err)}; ` +
              "returning the media-store path, which the attachment hook will move when this reply is written",
          );
          return {
            ...image,
            workspaceId: undefined as string | undefined,
            workspacePath: undefined as string | undefined,
          };
        }
      });

      const revisedPrompts = result.images
        .map((image) => image.revisedPrompt?.trim())
        .filter((entry): entry is string => Boolean(entry));
      const lines = [
        `Generated ${stagedImages.length} image${stagedImages.length === 1 ? "" : "s"} with ${result.provider}/${result.model}.`,
        // The provider's notice goes in the text the model reads, straight after
        // the line naming the provider: a test image, or a parameter accepted but
        // not applied, is something the caller must not mistake for the real thing.
        ...(result.notice ? [result.notice] : []),
      ];
      // Name the files in the text the model actually reads, as DATA rather
      // than prose. `details` carries the same fields for the UI and for
      // /tools/invoke, but the model never sees `details`, and a shakedown
      // probe that needed a path, a mimeType and a size had to parse an
      // English sentence to get them. One JSON object per file, on its own
      // line, is readable by both.
      for (const image of stagedImages) {
        lines.push(
          `Saved: ${JSON.stringify({
            path: image.path,
            fileName: nodePath.basename(image.path),
            mimeType: image.contentType,
            size: image.size,
            ...(image.workspaceId ? { workspaceId: image.workspaceId } : {}),
            ...(image.workspacePath ? { workspacePath: image.workspacePath } : {}),
          })}`,
        );
      }
      if (stagedImages.length > 0) {
        // The path above is where the file IS and where it stays. It is
        // already under the workspace's media/generated/ directory, so the
        // attachment hook has nothing to move when this reply is written and
        // the caller can read it back in this turn or any later one. When no
        // workspace resolves (a sandboxed run, an unregistered workspace)
        // there is no workspaceId on the line and the file stays in the media
        // store, which the hook will move on the next assistant message --
        // the one case where the path is good for this turn only.
        lines.push(
          stagedImages.every((image) => image.workspaceId)
            ? "Those paths are final: the files are already in the workspace's media/generated/ directory and are attached to this chat when the reply is written. Read one back with the path exactly as given."
            : "A line with no workspaceId is a media-store path: the file is there for the rest of this turn, and is moved under the workspace's media/generated/ directory, under the same filename, when the next reply is written.",
        );
      }
      for (const revised of revisedPrompts) {
        lines.push(`Revised prompt: ${revised}`);
      }
      if (gate?.go && gate.warning) {
        lines.push(gate.warning);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          provider: result.provider,
          model: result.model,
          count: stagedImages.length,
          media: {
            mediaUrls: stagedImages.map((image) => image.path),
          },
          paths: stagedImages.map((image) => image.path),
          // Structured beside the prose, so a programmatic caller never parses
          // the sentence above (shakedown v0.3.190, media lane N2).
          files: stagedImages.map((image) => ({
            path: image.path,
            fileName: nodePath.basename(image.path),
            mimeType: image.contentType,
            size: image.size,
            ...(image.workspaceId ? { workspaceId: image.workspaceId } : {}),
            ...(image.workspacePath ? { workspacePath: image.workspacePath } : {}),
          })),
          ...(imageInputs.length === 1
            ? {
                image: loadedReferenceImages[0]?.resolvedImage,
                ...(loadedReferenceImages[0]?.rewrittenFrom
                  ? { rewrittenFrom: loadedReferenceImages[0].rewrittenFrom }
                  : {}),
              }
            : imageInputs.length > 1
              ? {
                  images: loadedReferenceImages.map((entry) => ({
                    image: entry.resolvedImage,
                    ...(entry.rewrittenFrom ? { rewrittenFrom: entry.rewrittenFrom } : {}),
                  })),
                }
              : {}),
          ...(resolution ? { resolution } : {}),
          ...(size ? { size } : {}),
          ...(aspectRatio ? { aspectRatio } : {}),
          ...(filename ? { filename } : {}),
          selection: {
            pinned: selection.pinned,
            candidates: selection.candidates.map((entry) => `${entry.provider}/${entry.model}`),
            ...(selection.excluded.length > 0
              ? {
                  excluded: selection.excluded.map((entry) => ({
                    ref: `${entry.provider}/${entry.model}`,
                    reason: entry.reason,
                    detail: entry.detail,
                  })),
                }
              : {}),
          },
          attempts: result.attempts,
          metadata: result.metadata,
          ...(result.notice ? { notice: result.notice } : {}),
          ...(revisedPrompts.length > 0 ? { revisedPrompts } : {}),
        },
      };
    },
  };
}
