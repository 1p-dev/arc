import { rmSync, statSync } from "node:fs";
import type { SimpleStreamOptions, TextContent } from "@earendil-works/pi-ai";
import { EdgeTTS } from "node-edge-tts";
import { parsePinnedModelOverride, resolvePayerAffinityProfiles } from "../agents/auth-profiles/payer-affinity.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import {
  createDirectProviderAccountFailureReporter,
  isAbortLikeError,
  toDirectProviderError,
} from "../agents/cooldown/provider-account-failure.js";
import { getApiKeyForModel, requireApiKeyUnlessAwsSdk } from "../agents/model-auth.js";
import {
  buildModelAliasIndex,
  jobAccount,
  resolveDefaultModelForAgent,
  resolveModelForJob,
  resolveModelRefFromString,
  type ModelRef,
  type ThinkLevel,
} from "../agents/model-selection.js";
import { completeSimple } from "../agents/pi-api-registry.js";
import { resolveModelAsync } from "../agents/pi-embedded-runner/model.js";
import { mapThinkingLevel } from "../agents/pi-embedded-runner/utils.js";
import { providerOffFailure } from "../agents/provider-off.js";
import { withStreamRoutingKind } from "../agents/providers/outbound-transport.js";
import { withStreamAuthProfileId } from "../agents/providers/served-model-capture.js";
import {
  resolveActivePoolForContext,
  type sessionRowPoolInput,
  type ResolvedPoolRef,
} from "../agents/routing/active-pool.js";
import { assertSessionPoolKnown, POOL_SETTINGS_UNREAD } from "../agents/routing/session-pool-known.js";
import { prepareModelForSimpleCompletion } from "../agents/simple-completion-transport.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import { speechVoiceSettingsToSend } from "../canon/voice-speech-models.js";
import { curatedKindDispatchId, curatedKindModel, curatedKindModels } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readSessionProjectIdStrict } from "../projects/pool-read.js";
import {
  OPENAI_REALTIME_TTS_MODEL,
  OPENAI_REALTIME_VOICE_FALLBACKS,
  openaiRealtimeTTS,
} from "./openai-realtime-tts.js";
import type {
  ResolvedTtsConfig,
  ResolvedTtsModelOverrides,
  TtsDirectiveOverrides,
  TtsDirectiveParseResult,
} from "./tts.js";

const DEFAULT_ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const TEMP_FILE_CLEANUP_DELAY_MS = 5 * 60 * 1000; // 5 minutes

export function isValidVoiceId(voiceId: string): boolean {
  return /^[a-zA-Z0-9]{10,40}$/.test(voiceId);
}

function normalizeElevenLabsBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return DEFAULT_ELEVENLABS_BASE_URL;
  }
  return trimmed.replace(/\/+$/, "");
}

function normalizeOpenAITtsBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return DEFAULT_OPENAI_BASE_URL;
  }
  return trimmed.replace(/\/+$/, "");
}

function trimToUndefined(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function requireInRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
}

function assertElevenLabsVoiceSettings(settings: ResolvedTtsConfig["elevenlabs"]["voiceSettings"]) {
  requireInRange(settings.stability, 0, 1, "stability");
  requireInRange(settings.similarityBoost, 0, 1, "similarityBoost");
  requireInRange(settings.style, 0, 1, "style");
  requireInRange(settings.speed, 0.5, 2, "speed");
}

function normalizeLanguageCode(code?: string): string | undefined {
  const trimmed = code?.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalized = trimmed.toLowerCase();
  if (!/^[a-z]{2}$/.test(normalized)) {
    throw new Error("languageCode must be a 2-letter ISO 639-1 code (e.g. en, de, fr)");
  }
  return normalized;
}

function normalizeApplyTextNormalization(mode?: string): "auto" | "on" | "off" | undefined {
  const trimmed = mode?.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalized = trimmed.toLowerCase();
  if (normalized === "auto" || normalized === "on" || normalized === "off") {
    return normalized;
  }
  throw new Error("applyTextNormalization must be one of: auto, on, off");
}

function normalizeSeed(seed?: number): number | undefined {
  if (seed == null) {
    return undefined;
  }
  const next = Math.floor(seed);
  if (!Number.isFinite(next) || next < 0 || next > 4_294_967_295) {
    throw new Error("seed must be between 0 and 4294967295");
  }
  return next;
}

function parseBooleanValue(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "0", "no", "off"].includes(normalized)) {
    return false;
  }
  return undefined;
}

function parseNumberValue(value: string): number | undefined {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseTtsDirectives(
  text: string,
  policy: ResolvedTtsModelOverrides,
  openaiBaseUrl?: string,
): TtsDirectiveParseResult {
  if (!policy.enabled) {
    return { cleanedText: text, overrides: {}, warnings: [], hasDirective: false };
  }

  const overrides: TtsDirectiveOverrides = {};
  const warnings: string[] = [];
  let cleanedText = text;
  let hasDirective = false;

  const blockRegex = /\[\[tts:text\]\]([\s\S]*?)\[\[\/tts:text\]\]/gi;
  cleanedText = cleanedText.replace(blockRegex, (_match, inner: string) => {
    hasDirective = true;
    if (policy.allowText && overrides.ttsText == null) {
      overrides.ttsText = inner.trim();
    }
    return "";
  });

  const directiveRegex = /\[\[tts:([^\]]+)\]\]/gi;
  cleanedText = cleanedText.replace(directiveRegex, (_match, body: string) => {
    hasDirective = true;
    const tokens = body.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const eqIndex = token.indexOf("=");
      if (eqIndex === -1) {
        continue;
      }
      const rawKey = token.slice(0, eqIndex).trim();
      const rawValue = token.slice(eqIndex + 1).trim();
      if (!rawKey || !rawValue) {
        continue;
      }
      const key = rawKey.toLowerCase();
      try {
        switch (key) {
          case "provider":
            if (!policy.allowProvider) {
              break;
            }
            {
              const providerId = rawValue.trim().toLowerCase();
              if (providerId) {
                overrides.provider = providerId;
              } else {
                warnings.push("invalid provider id");
              }
            }
            break;
          case "voice":
          case "openai_voice":
          case "openaivoice":
            if (!policy.allowVoice) {
              break;
            }
            if (isValidOpenAIVoice(rawValue, openaiBaseUrl)) {
              overrides.openai = { ...overrides.openai, voice: rawValue };
            } else {
              warnings.push(`invalid OpenAI voice "${rawValue}"`);
            }
            break;
          case "voiceid":
          case "voice_id":
          case "elevenlabs_voice":
          case "elevenlabsvoice":
            if (!policy.allowVoice) {
              break;
            }
            if (isValidVoiceId(rawValue)) {
              overrides.elevenlabs = { ...overrides.elevenlabs, voiceId: rawValue };
            } else {
              warnings.push(`invalid ElevenLabs voiceId "${rawValue}"`);
            }
            break;
          case "model":
          case "modelid":
          case "model_id":
          case "elevenlabs_model":
          case "elevenlabsmodel":
          case "openai_model":
          case "openaimodel":
            if (!policy.allowModelId) {
              break;
            }
            if (isValidOpenAIModel(rawValue, openaiBaseUrl)) {
              overrides.openai = { ...overrides.openai, model: rawValue };
            } else {
              overrides.elevenlabs = { ...overrides.elevenlabs, modelId: rawValue };
            }
            break;
          case "stability":
            if (!policy.allowVoiceSettings) {
              break;
            }
            {
              const value = parseNumberValue(rawValue);
              if (value == null) {
                warnings.push("invalid stability value");
                break;
              }
              requireInRange(value, 0, 1, "stability");
              overrides.elevenlabs = {
                ...overrides.elevenlabs,
                voiceSettings: { ...overrides.elevenlabs?.voiceSettings, stability: value },
              };
            }
            break;
          case "similarity":
          case "similarityboost":
          case "similarity_boost":
            if (!policy.allowVoiceSettings) {
              break;
            }
            {
              const value = parseNumberValue(rawValue);
              if (value == null) {
                warnings.push("invalid similarityBoost value");
                break;
              }
              requireInRange(value, 0, 1, "similarityBoost");
              overrides.elevenlabs = {
                ...overrides.elevenlabs,
                voiceSettings: { ...overrides.elevenlabs?.voiceSettings, similarityBoost: value },
              };
            }
            break;
          case "style":
            if (!policy.allowVoiceSettings) {
              break;
            }
            {
              const value = parseNumberValue(rawValue);
              if (value == null) {
                warnings.push("invalid style value");
                break;
              }
              requireInRange(value, 0, 1, "style");
              overrides.elevenlabs = {
                ...overrides.elevenlabs,
                voiceSettings: { ...overrides.elevenlabs?.voiceSettings, style: value },
              };
            }
            break;
          case "speed":
            if (!policy.allowVoiceSettings) {
              break;
            }
            {
              const value = parseNumberValue(rawValue);
              if (value == null) {
                warnings.push("invalid speed value");
                break;
              }
              requireInRange(value, 0.5, 2, "speed");
              overrides.elevenlabs = {
                ...overrides.elevenlabs,
                voiceSettings: { ...overrides.elevenlabs?.voiceSettings, speed: value },
              };
            }
            break;
          case "speakerboost":
          case "speaker_boost":
          case "usespeakerboost":
          case "use_speaker_boost":
            if (!policy.allowVoiceSettings) {
              break;
            }
            {
              const value = parseBooleanValue(rawValue);
              if (value == null) {
                warnings.push("invalid useSpeakerBoost value");
                break;
              }
              overrides.elevenlabs = {
                ...overrides.elevenlabs,
                voiceSettings: { ...overrides.elevenlabs?.voiceSettings, useSpeakerBoost: value },
              };
            }
            break;
          case "normalize":
          case "applytextnormalization":
          case "apply_text_normalization":
            if (!policy.allowNormalization) {
              break;
            }
            overrides.elevenlabs = {
              ...overrides.elevenlabs,
              applyTextNormalization: normalizeApplyTextNormalization(rawValue),
            };
            break;
          case "language":
          case "languagecode":
          case "language_code":
            if (!policy.allowNormalization) {
              break;
            }
            overrides.elevenlabs = {
              ...overrides.elevenlabs,
              languageCode: normalizeLanguageCode(rawValue),
            };
            break;
          case "seed":
            if (!policy.allowSeed) {
              break;
            }
            overrides.elevenlabs = {
              ...overrides.elevenlabs,
              seed: normalizeSeed(Number.parseInt(rawValue, 10)),
            };
            break;
          default:
            break;
        }
      } catch (err) {
        warnings.push((err as Error).message);
      }
    }
    return "";
  });

  return {
    cleanedText,
    ttsText: overrides.ttsText,
    hasDirective,
    overrides,
    warnings,
  };
}

/** The OpenAI speech models the model catalogue lists, read when asked. */
export function openaiTtsModels(): string[] {
  return curatedKindModels("speech", "openai").map((row) => row.id);
}

/**
 * Whether OpenAI's connection names an OpenAI-compatible endpoint of its own
 * (Kokoro, LocalAI): model and voice validation is then relaxed to allow
 * models OpenAI does not list. The endpoint is the connection's, never one
 * from the environment or the speech settings (plan one-provider-connection,
 * phase 6).
 */
export function isCustomOpenAIEndpoint(baseUrl?: string): boolean {
  return baseUrl != null && normalizeOpenAITtsBaseUrl(baseUrl) !== DEFAULT_OPENAI_BASE_URL;
}
/**
 * The voices an OpenAI speech model takes, from its catalogue row; with no
 * model, or one the catalogue does not list, every voice any OpenAI speech row
 * takes, in catalogue order.
 */
export function openaiTtsVoices(model?: string): string[] {
  const row = model ? curatedKindModel("speech", "openai", model) : undefined;
  if (row?.voices) {
    return [...row.voices];
  }
  return [...new Set(curatedKindModels("speech", "openai").flatMap((candidate) => candidate.voices ?? []))];
}

/** True when `model` is an OpenAI speech model the catalogue lists (any model, on a custom endpoint). */
export function isValidOpenAIModel(model: string, baseUrl?: string): boolean {
  // Allow any model when using custom endpoint (e.g., Kokoro, LocalAI)
  if (isCustomOpenAIEndpoint(baseUrl)) {
    return true;
  }
  return curatedKindModel("speech", "openai", model) !== undefined || model === OPENAI_REALTIME_TTS_MODEL;
}

/** The speaking instructions to send: only to a model whose catalogue row takes them, and only when non-empty. */
export function resolveOpenAITtsInstructions(model: string, instructions?: string): string | undefined {
  const next = trimToUndefined(instructions);
  return next &&
    (curatedKindModel("speech", "openai", model)?.instructions === true || model === OPENAI_REALTIME_TTS_MODEL)
    ? next
    : undefined;
}

/** True when `voice` is one `model` takes (any OpenAI speech row's, with no model); any voice on a custom endpoint. */
export function isValidOpenAIVoice(voice: string, baseUrl?: string, model?: string): boolean {
  // Allow any voice when using custom endpoint (e.g., Kokoro Chinese voices)
  if (isCustomOpenAIEndpoint(baseUrl)) {
    return true;
  }
  const voices = openaiTtsVoices(model);
  const fallback = OPENAI_REALTIME_VOICE_FALLBACKS[voice];
  return voices.includes(voice) || (fallback !== undefined && voices.includes(fallback));
}

type SummarizeResult = {
  summary: string;
  latencyMs: number;
  inputLength: number;
  outputLength: number;
};

type SummaryModelSelection = {
  ref: ModelRef;
  source: "summaryModel" | "default";
  /** The effort its route entry carries (the cheap pick's), sent as the reasoning level. */
  thinking?: ThinkLevel;
  /** The chat's own credential, when its account pins one. */
  profileId?: string;
  /** Optional hard payer-affinity allowlist carried from a `@<viaProfileId>` pin or routed job. */
  allowedProfileIds?: readonly string[];
};

/**
 * The model that summarises long text before speech: the configured
 * `summaryModel`, else the cheap model the router picks for a background job
 * (the operator's ruling, 2026-09-25: "summaries cheap"), at its route entry's
 * level. Undefined when neither names one (no provider connected), and the
 * caller then does not summarise. It has no session, so no chat's pin reaches it.
 */
/** The chat a spoken reply answers, as its dispatch read it: the account its summary runs on. */
export type TtsSummarySession = {
  agentId?: string;
  sessionKey?: string;
  modelProvider?: string;
  model?: string;
  authProfileOverride?: string;
  /** The chat's own pool as `sessionRowPoolInput` read it from the stored row, with whether it could be confirmed. */
  sessionPool?: ReturnType<typeof sessionRowPoolInput>;
  projectId?: string;
};

type SummaryPoolScope = { resolvedPool?: ResolvedPoolRef; poolId?: string; projectId?: string };

function resolveSummaryPoolScope(cfg: PlayerOneConfig, session?: TtsSummarySession): SummaryPoolScope {
  if (!session) {
    return {};
  }
  // Strict: a chat whose project cannot be read must not pass for one in the Default Project, paid from its pool.
  const projectId =
    session.projectId ?? (session.sessionKey ? readSessionProjectIdStrict(session.sessionKey) : undefined);
  assertSessionPoolKnown({ cfg, sessionKey: session.sessionKey, poolId: session.sessionPool?.sessionPoolId });
  if (!session.sessionPool?.sessionPoolId && !session.agentId && !projectId) {
    return {};
  }
  const resolved = resolveActivePoolForContext({
    ...session.sessionPool,
    ...(session.agentId ? { agentId: session.agentId } : {}),
    ...(projectId ? { projectId } : {}),
  });
  // Pool settings that cannot be read: the Default Pool resolved then only stands in for the chat's own and must not
  // pay, so no summary is made and the caller shortens the text itself.
  if (resolved.storeUnavailableFenced) {
    throw new Error(POOL_SETTINGS_UNREAD);
  }
  const poolId = resolved.source === "default" ? undefined : resolved.poolId;
  return {
    // Handed on with its source so the summary's job never judges the pool again (an operator's pick holds).
    resolvedPool: { poolId: resolved.poolId, source: resolved.source },
    ...(poolId ? { poolId } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

function resolveSummaryModelRef(
  cfg: PlayerOneConfig,
  config: ResolvedTtsConfig,
  session?: TtsSummarySession,
  poolScope?: SummaryPoolScope,
): SummaryModelSelection | undefined {
  const cheap = (): SummaryModelSelection | undefined => {
    // A reply being spoken: attended, as the chat it answers is, and on that
    // chat's account (agents/model-picks.ts).
    const job = jobAccount({
      cfg,
      ...(session?.agentId ? { agentId: session.agentId } : {}),
      ...(session ? { session } : {}),
      ...(poolScope?.resolvedPool ? { resolvedPool: poolScope.resolvedPool } : {}),
      ...(poolScope?.poolId ? { poolId: poolScope.poolId } : {}),
      ...(poolScope?.projectId ? { projectId: poolScope.projectId } : {}),
    });
    const pick = resolveModelForJob({
      cfg,
      ...(session?.agentId ? { agentId: session.agentId } : {}),
      need: "cheap",
      ...(job ? { account: job.account } : {}),
      ...(poolScope?.resolvedPool ? { resolvedPool: poolScope.resolvedPool } : {}),
      ...(poolScope?.poolId ? { poolId: poolScope.poolId } : {}),
      ...(poolScope?.projectId ? { projectId: poolScope.projectId } : {}),
      attended: true,
    });
    return pick?.ref
      ? {
          ref: pick.ref,
          source: "default",
          ...(pick.thinking ? { thinking: pick.thinking } : {}),
          ...(pick.profileId ? { profileId: pick.profileId } : {}),
          ...(pick.allowedProfileIds ? { allowedProfileIds: pick.allowedProfileIds } : {}),
        }
      : undefined;
  };
  const override = config.summaryModel?.trim();
  if (!override) {
    return cheap();
  }

  // A bare override is read against the default's provider; with none, through the catalogue.
  const parsedOverride = parsePinnedModelOverride(override);
  const defaultRef = resolveDefaultModelForAgent({ cfg });
  const defaultProvider = defaultRef?.provider;
  const aliasIndex = buildModelAliasIndex({ cfg, defaultProvider });
  const resolved = resolveModelRefFromString({
    raw: parsedOverride.model,
    defaultProvider,
    cfg,
    aliasIndex,
  });
  if (!resolved) {
    return cheap();
  }
  const pinnedProfileId = parsedOverride.profileId;
  const allowedProfileIds = pinnedProfileId
    ? (() => {
        try {
          return resolvePayerAffinityProfiles({
            store: ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
            profileId: pinnedProfileId,
            provider: resolved.ref.provider,
            modelId: resolved.ref.model,
            ...(poolScope?.poolId ? { poolId: poolScope.poolId } : {}),
            includeSameConnectionSiblings: true,
          });
        } catch {
          return [pinnedProfileId];
        }
      })()
    : undefined;
  return {
    ref: resolved.ref,
    source: "summaryModel",
    ...(parsedOverride.thinking ? { thinking: parsedOverride.thinking } : {}),
    ...(pinnedProfileId ? { profileId: pinnedProfileId } : {}),
    ...(allowedProfileIds ? { allowedProfileIds } : {}),
  };
}

function isTextContentBlock(block: { type: string }): block is TextContent {
  return block.type === "text";
}

export async function summarizeText(params: {
  text: string;
  targetLength: number;
  cfg: PlayerOneConfig;
  config: ResolvedTtsConfig;
  timeoutMs: number;
  /** The chat the spoken reply answers: its summary stays on that chat's account. */
  session?: TtsSummarySession;
  /** The turn the reply answers (T-1207): an account its switches keep from the turn never summarises it. */
  turnContext?: TurnContextInput;
}): Promise<SummarizeResult> {
  const { text, targetLength, cfg, config, timeoutMs } = params;
  if (targetLength < 100 || targetLength > 10_000) {
    throw new Error(`Invalid targetLength: ${targetLength}`);
  }

  const startTime = Date.now();
  const poolScope = resolveSummaryPoolScope(cfg, params.session);
  const selection = resolveSummaryModelRef(cfg, config, params.session, poolScope);
  if (!selection) {
    throw new Error("No model to summarise with: no model provider is connected");
  }
  const { ref } = selection;
  const providerOff = providerOffFailure(ref);
  if (providerOff) {
    throw providerOff;
  }
  const resolved = await resolveModelAsync(ref.provider, ref.model, undefined, cfg);
  if (!resolved.model) {
    throw new Error(resolved.error ?? `Unknown summary model: ${ref.provider}/${ref.model}`);
  }
  // The level goes to the transport too: Ollama takes it there (off sends `think: false`), not from the options.
  const completionModel = prepareModelForSimpleCompletion({
    model: resolved.model,
    cfg,
    ...(selection.thinking ? { thinking: selection.thinking } : {}),
  });
  // The summary runs on a chat model: the chat's own account when it has one, else an account chosen as chat chooses
  // one by itself, so a key kept out of chat never summarises a spoken reply.
  const auth = await getApiKeyForModel({
    model: completionModel,
    cfg,
    ...(poolScope.poolId ? { poolId: poolScope.poolId } : {}),
    ...(selection.allowedProfileIds ? { allowedProfiles: selection.allowedProfileIds } : {}),
    ...(selection.profileId && (!selection.allowedProfileIds || selection.allowedProfileIds.length <= 1)
      ? // Where the named account can't serve the model, another is Arc's own choice: refused when none is on for Chat.
        { profileId: selection.profileId, use: "automatic" as const }
      : selection.profileId && selection.allowedProfileIds?.includes(selection.profileId)
        ? { preferredProfile: selection.profileId }
        : {}),
    routableFor: "chat",
    ...(params.turnContext ? { turnContext: params.turnContext } : {}),
  });
  // Undefined only where the host's AWS credentials sign the call (Amazon Bedrock).
  const apiKey = requireApiKeyUnlessAwsSdk(auth, ref.provider); // secret-scan-ok: resolved credential
  const accountFailureReporter = createDirectProviderAccountFailureReporter({
    provider: completionModel.provider,
    profileId: auth.profileId,
    modelId: completionModel.id,
    cfg,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let res: Awaited<ReturnType<typeof completeSimple>>;
  try {
    res = await completeSimple(
      completionModel,
      {
        messages: [
          {
            role: "user",
            content:
              `You are an assistant that summarizes texts concisely while keeping the most important information. ` +
              `Summarize the text to approximately ${targetLength} characters. Maintain the original tone and style. ` +
              `Reply only with the summary, without additional explanations.\n\n` +
              `<text_to_summarize>\n${text}\n</text_to_summarize>`,
            timestamp: Date.now(),
          },
        ],
      },
      withStreamRoutingKind(
        withStreamAuthProfileId(
          {
            apiKey,
            // No temperature: it bought a summary nothing, and a model may refuse one (the
            // catalogue's refusedParams; Moonshot answers anything but its own fixed value with an error).
            maxTokens: Math.ceil(targetLength / 2), // secret-scan-ok: token budget, not a credential
            // The cheap pick's level; none for off or a configured summaryModel (the provider's own default).
            ...(selection.thinking && selection.thinking !== "off"
              ? { reasoning: mapThinkingLevel(selection.thinking) as SimpleStreamOptions["reasoning"] }
              : {}),
            signal: controller.signal,
          },
          auth.profileId,
        ),
        "chat",
      ),
    );
  } catch (err) {
    const error = err as Error;
    if (error.name === "AbortError") {
      throw new Error("Summarization timed out", { cause: err });
    }
    if (!controller.signal.aborted && !isAbortLikeError(err)) {
      await accountFailureReporter?.report(err);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  if (res.stopReason === "error" && !controller.signal.aborted) {
    await accountFailureReporter?.report(toDirectProviderError(res, "TTS summary failed"));
  }

  const summary = res.content
    .filter(isTextContentBlock)
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join(" ")
    .trim();

  if (!summary) {
    throw new Error("No summary returned");
  }

  return {
    summary,
    latencyMs: Date.now() - startTime,
    inputLength: text.length,
    outputLength: summary.length,
  };
}

export function scheduleCleanup(tempDir: string, delayMs: number = TEMP_FILE_CLEANUP_DELAY_MS): void {
  const timer = setTimeout(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }, delayMs);
  timer.unref();
}

export async function elevenLabsTTS(params: {
  text: string;
  apiKey: string;
  baseUrl: string;
  voiceId: string;
  modelId: string;
  outputFormat: string;
  seed?: number;
  applyTextNormalization?: "auto" | "on" | "off";
  languageCode?: string;
  voiceSettings: ResolvedTtsConfig["elevenlabs"]["voiceSettings"];
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<Buffer> {
  const {
    text,
    apiKey,
    baseUrl,
    voiceId,
    modelId,
    outputFormat,
    seed,
    applyTextNormalization,
    languageCode,
    voiceSettings,
    timeoutMs,
  } = params;
  if (!isValidVoiceId(voiceId)) {
    throw new Error("Invalid voiceId format");
  }
  if (!modelId.trim()) {
    throw new Error("No ElevenLabs speech model: the model catalogue names none; set messages.tts.elevenlabs.modelId");
  }
  assertElevenLabsVoiceSettings(voiceSettings);
  const normalizedLanguage = normalizeLanguageCode(languageCode);
  const normalizedNormalization = normalizeApplyTextNormalization(applyTextNormalization);
  const normalizedSeed = normalizeSeed(seed);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // A spelling or a superseded id goes as the catalogue's current row.
    const model = curatedKindDispatchId("speech", "elevenlabs", modelId);
    const url = new URL(`${normalizeElevenLabsBaseUrl(baseUrl)}/v1/text-to-speech/${voiceId}`);
    if (outputFormat) {
      url.searchParams.set("output_format", outputFormat);
    }

    const response = await (params.fetchFn ?? fetch)(url.toString(), {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: model,
        seed: normalizedSeed,
        apply_text_normalization: normalizedNormalization,
        language_code: normalizedLanguage,
        // Only the settings the model's catalogue row takes, where it says.
        voice_settings: speechVoiceSettingsToSend(
          "elevenlabs",
          model,
          {
            stability: voiceSettings.stability,
            similarity_boost: voiceSettings.similarityBoost,
            style: voiceSettings.style,
            use_speaker_boost: voiceSettings.useSpeakerBoost,
            speed: voiceSettings.speed,
          },
          "tts",
        ),
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`ElevenLabs API error (${response.status})`);
    }

    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timeout);
  }
}

export async function openaiTTS(params: {
  text: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  voice: string;
  speed?: number;
  instructions?: string;
  responseFormat: "mp3" | "opus" | "pcm";
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<Buffer> {
  const { text, apiKey, baseUrl, voice, speed, instructions, responseFormat, timeoutMs } = params;
  if (!params.model.trim()) {
    throw new Error("No OpenAI speech model: the model catalogue names none; set messages.tts.openai.model");
  }
  // A spelling or a superseded id goes as the catalogue's current row. A custom
  // endpoint's ids are its own, so they go as written.
  const model = isCustomOpenAIEndpoint(baseUrl)
    ? params.model
    : curatedKindDispatchId("speech", "openai", params.model);
  const effectiveInstructions = resolveOpenAITtsInstructions(model, instructions);

  if (!isValidOpenAIModel(model, baseUrl)) {
    throw new Error(`Invalid model: ${model}`);
  }
  if (!isValidOpenAIVoice(voice, baseUrl, model)) {
    throw new Error(`Invalid voice: ${voice}`);
  }

  // Official OpenAI connections speak over the Realtime WebSocket API on the
  // customer's same OpenAI key; custom OpenAI-compatible endpoints keep /audio/speech.
  if (!isCustomOpenAIEndpoint(baseUrl) && !params.fetchFn) {
    return await openaiRealtimeTTS({
      text,
      apiKey,
      model,
      voice,
      speed,
      instructions: effectiveInstructions,
      responseFormat,
      timeoutMs,
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await (params.fetchFn ?? fetch)(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        response_format: responseFormat,
        ...(speed != null && { speed }),
        ...(effectiveInstructions != null && { instructions: effectiveInstructions }),
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`OpenAI TTS API error (${response.status})`);
    }

    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timeout);
  }
}

export function inferEdgeExtension(outputFormat: string): string {
  const normalized = outputFormat.toLowerCase();
  if (normalized.includes("webm")) {
    return ".webm";
  }
  if (normalized.includes("ogg")) {
    return ".ogg";
  }
  if (normalized.includes("opus")) {
    return ".opus";
  }
  if (normalized.includes("wav") || normalized.includes("riff") || normalized.includes("pcm")) {
    return ".wav";
  }
  return ".mp3";
}

export async function edgeTTS(params: {
  text: string;
  outputPath: string;
  config: ResolvedTtsConfig["edge"];
  timeoutMs: number;
}): Promise<void> {
  const { text, outputPath, config, timeoutMs } = params;
  const tts = new EdgeTTS({
    voice: config.voice,
    lang: config.lang,
    outputFormat: config.outputFormat,
    saveSubtitles: config.saveSubtitles,
    proxy: config.proxy,
    rate: config.rate,
    pitch: config.pitch,
    volume: config.volume,
    timeout: config.timeoutMs ?? timeoutMs,
  });
  await tts.ttsPromise(text, outputPath);

  const { size } = statSync(outputPath);

  if (size === 0) {
    throw new Error("Edge TTS produced empty audio file");
  }
}
