import fs from "node:fs/promises";
import path from "node:path";
import { imageCallReporter } from "../agents/media-read-usage.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getMediaUnderstandingProvider } from "./provider-registry.js";
import { runProviderEntry } from "./runner.entries.js";
import {
  buildProviderRegistry,
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  runCapability,
  type ActiveMediaModel,
} from "./runner.js";
import type { MediaUnderstandingCapability, MediaUnderstandingOutput } from "./types.js";

const KIND_BY_CAPABILITY: Record<MediaUnderstandingCapability, MediaUnderstandingOutput["kind"]> = {
  audio: "audio.transcription",
  image: "image.description",
  video: "video.description",
};

export type RunMediaUnderstandingFileParams = {
  capability: MediaUnderstandingCapability;
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  activeModel?: ActiveMediaModel;
};

export type RunMediaUnderstandingFileResult = {
  text: string | undefined;
  provider?: string;
  model?: string;
  output?: MediaUnderstandingOutput;
};

function buildFileContext(params: { filePath: string; mime?: string }): MsgContext {
  return {
    MediaPath: params.filePath,
    MediaType: params.mime,
  };
}

export async function runMediaUnderstandingFile(
  params: RunMediaUnderstandingFileParams,
): Promise<RunMediaUnderstandingFileResult> {
  const ctx = buildFileContext(params);
  const attachments = normalizeMediaAttachments(ctx);
  if (attachments.length === 0) {
    return { text: undefined };
  }

  const providerRegistry = buildProviderRegistry(undefined, params.cfg);
  const cache = createMediaAttachmentCache(attachments, {
    localPathRoots: [path.dirname(params.filePath)],
  });

  try {
    const result = await runCapability({
      capability: params.capability,
      cfg: params.cfg,
      ctx,
      attachments: cache,
      media: attachments,
      agentDir: params.agentDir,
      providerRegistry,
      config: params.cfg.tools?.media?.[params.capability],
      activeModel: params.activeModel,
    });
    const output = result.outputs.find((entry) => entry.kind === KIND_BY_CAPABILITY[params.capability]);
    const text = output?.text?.trim();
    return {
      text: text || undefined,
      provider: output?.provider,
      model: output?.model,
      output,
    };
  } finally {
    await cache.cleanup();
  }
}

export async function describeImageFile(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  activeModel?: ActiveMediaModel;
}): Promise<RunMediaUnderstandingFileResult> {
  return await runMediaUnderstandingFile({ ...params, capability: "image" });
}

export async function describeImageFileWithModel(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  provider: string;
  model: string;
  prompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  /**
   * The caller named the model: an account kept out of the kind may serve it. Absent: chosen by itself (a sticker's
   * model from the Images list), so a kept-out account never does.
   */
  onPurpose?: boolean;
  /** The operator allowed the model for describing images: a kept-out account serves it only if it cannot bill. */
  allowed?: boolean;
}) {
  const timeoutMs = params.timeoutMs ?? 30_000;
  const providerRegistry = buildProviderRegistry(undefined, params.cfg);
  const provider = getMediaUnderstandingProvider(params.provider, providerRegistry);
  if (!provider?.describeImage) {
    throw new Error(`Provider does not support image analysis: ${params.provider}`);
  }
  const buffer = await fs.readFile(params.filePath);
  return await provider.describeImage({
    buffer,
    fileName: path.basename(params.filePath),
    mime: params.mime,
    provider: params.provider,
    model: params.model,
    prompt: params.prompt,
    maxTokens: params.maxTokens,
    timeoutMs,
    ...(params.onPurpose ? { onPurpose: true } : {}),
    ...(params.allowed ? { allowed: true } : {}),
    onFinishedCall: imageCallReporter({ agentDir: params.agentDir }),
    cfg: params.cfg,
    agentDir: params.agentDir ?? "",
  });
}

export async function describeVideoFile(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  activeModel?: ActiveMediaModel;
}): Promise<RunMediaUnderstandingFileResult> {
  return await runMediaUnderstandingFile({ ...params, capability: "video" });
}

export async function transcribeAudioFile(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  activeModel?: ActiveMediaModel;
}): Promise<{ text: string | undefined }> {
  const result = await runMediaUnderstandingFile({ ...params, capability: "audio" });
  return { text: result.text };
}

/**
 * Transcribe one file through exactly one provider. Unlike the general media
 * helper, this does not auto-detect local CLIs or try another provider. It is
 * intended for product paths with a defined speech-to-text provider contract.
 *
 * `language` is the provider's language hint (ISO 639-1). A voice-note route
 * passes the operator's (`operatorLanguageForTurn`); without one the
 * configured `tools.media.audio.language` applies, and without that the
 * provider detects the language itself.
 */
export async function transcribeAudioFileWithProvider(params: {
  filePath: string;
  cfg: PlayerOneConfig;
  agentDir?: string;
  mime?: string;
  provider: string;
  model?: string;
  language?: string;
  /** The caller named the provider on purpose: an account kept out of the kind may serve it. Absent: chosen by itself. */
  onPurpose?: boolean;
  /** The operator allowed this row for transcription (`RecordingTranscriber.allowed`): a kept-out account serves it only if it cannot bill. */
  allowed?: boolean;
}): Promise<RunMediaUnderstandingFileResult> {
  const ctx = buildFileContext(params);
  const attachments = normalizeMediaAttachments(ctx);
  if (attachments.length === 0) {
    return { text: undefined };
  }

  const providerRegistry = buildProviderRegistry(undefined, params.cfg);
  const cache = createMediaAttachmentCache(attachments, {
    localPathRoots: [path.dirname(params.filePath)],
  });

  try {
    const output = await runProviderEntry({
      capability: "audio",
      entry: {
        type: "provider",
        provider: params.provider,
        model: params.model,
        ...(params.language ? { language: params.language } : {}),
      },
      cfg: params.cfg,
      ctx,
      attachmentIndex: 0,
      cache,
      agentDir: params.agentDir,
      providerRegistry,
      config: params.cfg.tools?.media?.audio,
      onPurpose: params.onPurpose === true,
      allowed: params.allowed === true,
    });
    const text = output?.text?.trim();
    return {
      text: text || undefined,
      provider: output?.provider,
      model: output?.model,
      output: output ?? undefined,
    };
  } finally {
    await cache.cleanup();
  }
}
