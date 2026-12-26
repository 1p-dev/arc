import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { getApiKeyForModel, requireApiKeyUnlessAwsSdk } from "../agents/model-auth.js";
import { normalizeModelRef } from "../agents/model-selection.js";
import { ensurePlayerOneModelsJson } from "../agents/models-config.js";
import { complete } from "../agents/pi-api-registry.js";
import { withStreamRoutingKind } from "../agents/providers/outbound-transport.js";
import { withStreamAuthProfileId } from "../agents/providers/served-model-capture.js";
import { prepareModelForSimpleCompletion } from "../agents/simple-completion-transport.js";
import { coerceImageAssistantText } from "../agents/tools/image-assistant-text.js";
import type {
  ImageDescriptionRequest,
  ImageDescriptionResult,
  ImagesDescriptionRequest,
  ImagesDescriptionResult,
} from "./types.js";

let piModelDiscoveryRuntimePromise: Promise<typeof import("../agents/pi-model-discovery-runtime.js")> | null = null;

function loadPiModelDiscoveryRuntime() {
  piModelDiscoveryRuntimePromise ??= import("../agents/pi-model-discovery-runtime.js");
  return piModelDiscoveryRuntimePromise;
}

function resolveImageToolMaxTokens(modelMaxTokens: number | undefined, requestedMaxTokens = 4096) {
  if (typeof modelMaxTokens !== "number" || !Number.isFinite(modelMaxTokens) || modelMaxTokens <= 0) {
    return requestedMaxTokens;
  }
  return Math.min(requestedMaxTokens, modelMaxTokens);
}

async function resolveImageRuntime(params: {
  cfg: ImageDescriptionRequest["cfg"];
  agentDir: string;
  provider: string;
  model: string;
  profile?: string;
  preferredProfile?: string;
  onPurpose?: boolean;
  allowed?: boolean;
}): Promise<{ apiKey: string | undefined; model: Model<Api>; profileId: string | undefined }> {
  await ensurePlayerOneModelsJson(params.cfg, params.agentDir);
  const { discoverAuthStorage, discoverModels } = await loadPiModelDiscoveryRuntime();
  const authStorage = discoverAuthStorage(params.agentDir);
  const modelRegistry = await discoverModels(authStorage, params.agentDir);
  const resolvedRef = normalizeModelRef(params.provider, params.model);
  const model = modelRegistry.find(resolvedRef.provider, resolvedRef.model) as Model<Api> | null;
  if (!model) {
    throw new Error(`Unknown model: ${resolvedRef.provider}/${resolvedRef.model}`);
  }
  if (!model.input?.includes("image")) {
    throw new Error(`Model does not support images: ${params.provider}/${params.model}`);
  }
  // The account is chosen for describing images: one kept out of the kind is passed over while another may serve,
  // and a model Player One chose by itself never runs on one (the key pick refuses; `onPurpose` lifts that).
  const apiKeyInfo = await getApiKeyForModel({
    model,
    cfg: params.cfg,
    agentDir: params.agentDir,
    profileId: params.profile,
    preferredProfile: params.preferredProfile,
    routableFor: "image-description",
    // A model the operator allowed, which the list chose, takes a kept-out account only if it cannot bill.
    use: params.onPurpose ? "on-purpose" : params.allowed ? "allowed" : "automatic",
  });
  // Amazon Bedrock on the host's own AWS credentials sends no key: pi-ai signs
  // the request itself.
  const apiKey = requireApiKeyUnlessAwsSdk(apiKeyInfo, model.provider); // secret-scan-ok: resolved credential, no literal
  if (apiKey) {
    authStorage.setRuntimeApiKey(model.provider, apiKey);
  }
  // Amazon Bedrock: the region pin and the row's request shape
  // (simple-completion-transport.ts).
  const sendModel =
    model.api === "bedrock-converse-stream" ? prepareModelForSimpleCompletion({ model, cfg: params.cfg }) : model;
  return { apiKey, model: sendModel, profileId: apiKeyInfo.profileId };
}

function buildImageContext(prompt: string, images: Array<{ buffer: Buffer; mime?: string }>): Context {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          ...images.map((image) => ({
            type: "image" as const,
            data: image.buffer.toString("base64"),
            mimeType: image.mime ?? "image/jpeg",
          })),
        ],
        timestamp: Date.now(),
      },
    ],
  };
}

export async function describeImagesWithModel(params: ImagesDescriptionRequest): Promise<ImagesDescriptionResult> {
  const prompt = params.prompt ?? "Describe the image.";
  const { apiKey, model, profileId } = await resolveImageRuntime(params);

  const context = buildImageContext(prompt, params.images);
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : undefined;
  const timeout =
    timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;
  const timeoutError = () => {
    const seconds = timeoutMs !== undefined ? Math.max(1, Math.round(timeoutMs / 1000)) : 0;
    return new Error(`Image model timed out after ${seconds}s (${model.provider}/${model.id}).`);
  };
  let message: Awaited<ReturnType<typeof complete>>;
  try {
    message = await complete(
      model,
      context,
      withStreamRoutingKind(
        withStreamAuthProfileId(
          {
            apiKey,
            maxTokens: resolveImageToolMaxTokens(model.maxTokens, params.maxTokens ?? 512), // secret-scan-ok: output token cap
            signal: controller.signal,
          },
          profileId,
        ),
        "image-description",
      ),
    );
  } catch (error) {
    if (timedOut) {
      throw timeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (timedOut && (message.stopReason === "aborted" || message.stopReason === "error")) {
    throw timeoutError();
  }
  params.onFinishedCall?.({ model, message, ...(profileId ? { profileId } : {}) });
  const text = coerceImageAssistantText({
    message,
    provider: model.provider,
    model: model.id,
  });
  return { text, model: model.id };
}

export async function describeImageWithModel(params: ImageDescriptionRequest): Promise<ImageDescriptionResult> {
  return await describeImagesWithModel({
    images: [
      {
        buffer: params.buffer,
        fileName: params.fileName,
        mime: params.mime,
      },
    ],
    model: params.model,
    provider: params.provider,
    prompt: params.prompt,
    maxTokens: params.maxTokens,
    timeoutMs: params.timeoutMs,
    profile: params.profile,
    preferredProfile: params.preferredProfile,
    ...(params.onPurpose ? { onPurpose: true } : {}),
    ...(params.allowed ? { allowed: true } : {}),
    ...(params.onFinishedCall ? { onFinishedCall: params.onFinishedCall } : {}),
    agentDir: params.agentDir,
    cfg: params.cfg,
  });
}
