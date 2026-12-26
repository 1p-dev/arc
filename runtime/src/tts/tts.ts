import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { describeConnectionUnavailable, describeNotInPool } from "../agents/providers/provider-access-message.js";
import {
  accountUseRefusalOfReason,
  type ProviderAccessReason,
  providerAccessStatus,
  providerEndpoint,
  resolveProviderAccess,
  rowUse,
} from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import { describeKindPoolRefusal } from "../agents/routing/kind-pool-refusal.js";
import { turnedOffRefusal, type KindOrder } from "../agents/routing/kind-resolver.js";
import { isTurnedOffForKind } from "../agents/routing/kind-sources.js";
import { readKindLists, writeKindLists } from "../agents/routing/store.js";
import { effectiveTurnUseContext, type TurnContextInput } from "../agents/turn-use-scope.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import { normalizeChannelId } from "../channels/plugins/index.js";
import type { ChannelId } from "../channels/plugins/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { TtsConfig, TtsAutoMode, TtsMode, TtsProvider, TtsModelOverrideConfig } from "../config/types.tts.js";
import { logVerbose } from "../globals.js";
import { createManagedTempDirSync } from "../infra/managed-temp.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { stripMarkdown } from "../shared/text/strip-markdown.js";
import { CONFIG_DIR, resolveUserPath } from "../utils.js";
import { getAgentVoiceConfig } from "../voice/config.js";
import type { VoiceAnswer } from "../voice/resolver/answer.js";
import { logVoiceRoute } from "../voice/resolver/log.js";
import {
  type ReplyVoice,
  replyVoiceOn,
  resolveSpeaking,
  speechRowAllowed,
  spokenReplySettings,
  withReplyVoice,
} from "../voice/resolver/speech.js";
import { unnamedSpeechVoiceOf } from "../voice/unnamed-speech-voice.js";
import { checkElevenLabsVoicePlan } from "../voice/voice-plan-check.js";
import { getSpeechProvider, listSpeechProviders, normalizeSpeechProviderId } from "./provider-registry.js";
import type { SpeechConnection, SpeechSynthesisRequest, SpeechVoiceOption } from "./provider-types.js";
import {
  speechCandidates,
  speechDropWords,
  speechFallbackNotice,
  speechKindOrder,
  speechProviderName,
  speechRowKey,
  type SpeechAttemptFailure,
  type SpeechKindDeps,
} from "./speech-kind.js";
import {
  isCustomOpenAIEndpoint,
  isValidOpenAIModel,
  isValidOpenAIVoice,
  isValidVoiceId,
  openaiTtsModels,
  openaiTtsVoices,
  resolveOpenAITtsInstructions,
  parseTtsDirectives,
  scheduleCleanup,
  summarizeText,
  type TtsSummarySession,
} from "./tts-core.js";
export { openaiTtsModels, openaiTtsVoices } from "./tts-core.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TTS_MAX_LENGTH = 1500;
const DEFAULT_TTS_SUMMARIZE = true;
const DEFAULT_MAX_TEXT_LENGTH = 4096;

const DEFAULT_EDGE_VOICE = "en-US-MichelleNeural";
const DEFAULT_EDGE_LANG = "en-US";
const DEFAULT_EDGE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

const DEFAULT_ELEVENLABS_VOICE_SETTINGS = {
  stability: 0.5,
  similarityBoost: 0.75,
  style: 0.0,
  useSpeakerBoost: true,
  speed: 1.0,
};

const TELEGRAM_OUTPUT = {
  openai: "opus" as const,
  // ElevenLabs output formats use codec_sample_rate_bitrate naming.
  // Opus @ 48kHz/64kbps is a good voice-note tradeoff for Telegram.
  elevenlabs: "opus_48000_64",
  extension: ".opus",
  voiceCompatible: true,
};

const DEFAULT_OUTPUT = {
  openai: "mp3" as const,
  elevenlabs: "mp3_44100_128",
  extension: ".mp3",
  voiceCompatible: false,
};

const TTS_AUTO_MODES = new Set<TtsAutoMode>(["off", "always", "inbound", "tagged"]);

export type ResolvedTtsConfig = {
  auto: TtsAutoMode;
  mode: TtsMode;
  provider: TtsProvider;
  providerSource: "config" | "default";
  summaryModel?: string;
  modelOverrides: ResolvedTtsModelOverrides;
  elevenlabs: {
    voiceId: string;
    modelId: string;
    seed?: number;
    applyTextNormalization?: "auto" | "on" | "off";
    languageCode?: string;
    voiceSettings: {
      stability: number;
      similarityBoost: number;
      style: number;
      useSpeakerBoost: boolean;
      speed: number;
    };
  };
  openai: {
    model: string;
    voice: string;
    speed?: number;
    instructions?: string;
  };
  /**
   * xAI's Grok speech (extensions/xai/speech-provider.ts): no settings of its own in `messages.tts`, so only what a
   * reply lays over it (`withReplyVoice`: the agent's own voice); absent, xAI's default voice and `auto` language.
   */
  xai?: {
    voiceId: string;
    language?: string;
  };
  edge: {
    enabled: boolean;
    voice: string;
    lang: string;
    outputFormat: string;
    outputFormatConfigured: boolean;
    pitch?: string;
    rate?: string;
    volume?: string;
    saveSubtitles: boolean;
    proxy?: string;
    timeoutMs?: number;
  };
  prefsPath?: string;
  maxTextLength: number;
  timeoutMs: number;
};

type TtsUserPrefs = {
  tts?: {
    auto?: TtsAutoMode;
    enabled?: boolean;
    provider?: TtsProvider;
    maxLength?: number;
    summarize?: boolean;
  };
};

export type ResolvedTtsModelOverrides = {
  enabled: boolean;
  allowText: boolean;
  allowProvider: boolean;
  allowVoice: boolean;
  allowModelId: boolean;
  allowVoiceSettings: boolean;
  allowNormalization: boolean;
  allowSeed: boolean;
};

export type TtsDirectiveOverrides = {
  ttsText?: string;
  provider?: TtsProvider;
  openai?: {
    voice?: string;
    model?: string;
    speed?: number;
  };
  elevenlabs?: {
    voiceId?: string;
    modelId?: string;
    outputFormat?: string;
    seed?: number;
    applyTextNormalization?: "auto" | "on" | "off";
    languageCode?: string;
    voiceSettings?: Partial<ResolvedTtsConfig["elevenlabs"]["voiceSettings"]>;
  };
  microsoft?: {
    voice?: string;
    outputFormat?: string;
  };
};

export type TtsDirectiveParseResult = {
  cleanedText: string;
  ttsText?: string;
  hasDirective: boolean;
  overrides: TtsDirectiveOverrides;
  warnings: string[];
};

export type TtsResult = {
  success: boolean;
  audioPath?: string;
  error?: string;
  latencyMs?: number;
  provider?: string;
  outputFormat?: string;
  voiceCompatible?: boolean;
  /** Said when the reply was spoken on a later row of the Spoken replies list than the first. */
  notice?: string;
  /** Said when the reply was not spoken because the agent's own voice cannot speak. */
  notSpokenNotice?: string;
};

export type TtsSynthesisResult = {
  success: boolean;
  audioBuffer?: Buffer;
  error?: string;
  latencyMs?: number;
  provider?: string;
  outputFormat?: string;
  voiceCompatible?: boolean;
  fileExtension?: string;
  notice?: string;
  notSpokenNotice?: string;
};

export type TtsTelephonyResult = {
  success: boolean;
  audioBuffer?: Buffer;
  error?: string;
  latencyMs?: number;
  provider?: string;
  outputFormat?: string;
  sampleRate?: number;
};

type TtsStatusEntry = {
  timestamp: number;
  success: boolean;
  textLength: number;
  summarized: boolean;
  provider?: string;
  latencyMs?: number;
  error?: string;
};

let lastTtsAttempt: TtsStatusEntry | undefined;

export function normalizeTtsAutoMode(value: unknown): TtsAutoMode | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (TTS_AUTO_MODES.has(normalized as TtsAutoMode)) {
    return normalized as TtsAutoMode;
  }
  return undefined;
}

function resolveModelOverridePolicy(overrides: TtsModelOverrideConfig | undefined): ResolvedTtsModelOverrides {
  const enabled = overrides?.enabled ?? true;
  if (!enabled) {
    return {
      enabled: false,
      allowText: false,
      allowProvider: false,
      allowVoice: false,
      allowModelId: false,
      allowVoiceSettings: false,
      allowNormalization: false,
      allowSeed: false,
    };
  }
  const allow = (value: boolean | undefined, defaultValue = true) => value ?? defaultValue;
  return {
    enabled: true,
    allowText: allow(overrides?.allowText),
    // Provider switching is higher-impact than voice/style tweaks; keep opt-in.
    allowProvider: allow(overrides?.allowProvider, false),
    allowVoice: allow(overrides?.allowVoice),
    allowModelId: allow(overrides?.allowModelId),
    allowVoiceSettings: allow(overrides?.allowVoiceSettings),
    allowNormalization: allow(overrides?.allowNormalization),
    allowSeed: allow(overrides?.allowSeed),
  };
}

export function resolveTtsConfig(cfg: PlayerOneConfig): ResolvedTtsConfig {
  const raw: TtsConfig = cfg.messages?.tts ?? {};
  const providerSource = raw.provider ? "config" : "default";
  const rawMicrosoft = { ...raw.edge, ...raw.microsoft };
  const edgeOutputFormat = rawMicrosoft.outputFormat?.trim();
  const auto = normalizeTtsAutoMode(raw.auto) ?? (raw.enabled ? "always" : "off");
  return {
    auto,
    mode: raw.mode ?? "final",
    provider: normalizeSpeechProviderId(raw.provider) ?? "microsoft",
    providerSource,
    summaryModel: raw.summaryModel?.trim() || undefined,
    modelOverrides: resolveModelOverridePolicy(raw.modelOverrides),
    // ElevenLabs and OpenAI speak on their provider's connection: its key and
    // endpoint, through the provider access seam (resolveSpeechConnection), never
    // a key or endpoint of the speech settings' own (retired, plan
    // one-provider-connection, phase 6) or the environment.
    elevenlabs: {
      // The one rule for unnamed speech (voice/unnamed-speech-voice.ts): the speech settings' voice, else the house
      // voice, as a call and audio_say speak. Before 4.0.35 a reply here had an older default of its own.
      voiceId: unnamedSpeechVoiceOf(cfg, "elevenlabs"),
      // Empty when nothing is configured and the catalogue has no default; the
      // request then refuses, naming this setting.
      modelId: raw.elevenlabs?.modelId ?? curatedDefaultFor("elevenlabs", "speech") ?? "",
      seed: raw.elevenlabs?.seed,
      applyTextNormalization: raw.elevenlabs?.applyTextNormalization,
      languageCode: raw.elevenlabs?.languageCode,
      voiceSettings: {
        stability: raw.elevenlabs?.voiceSettings?.stability ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.stability,
        similarityBoost:
          raw.elevenlabs?.voiceSettings?.similarityBoost ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.similarityBoost,
        style: raw.elevenlabs?.voiceSettings?.style ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.style,
        useSpeakerBoost:
          raw.elevenlabs?.voiceSettings?.useSpeakerBoost ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.useSpeakerBoost,
        speed: raw.elevenlabs?.voiceSettings?.speed ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.speed,
      },
    },
    openai: {
      model: raw.openai?.model ?? curatedDefaultFor("openai", "speech") ?? "",
      voice: unnamedSpeechVoiceOf(cfg, "openai"),
      speed: raw.openai?.speed,
      instructions: raw.openai?.instructions?.trim() || undefined,
    },
    edge: {
      enabled: rawMicrosoft.enabled ?? true,
      voice: rawMicrosoft.voice?.trim() || DEFAULT_EDGE_VOICE,
      lang: rawMicrosoft.lang?.trim() || DEFAULT_EDGE_LANG,
      outputFormat: edgeOutputFormat || DEFAULT_EDGE_OUTPUT_FORMAT,
      outputFormatConfigured: Boolean(edgeOutputFormat),
      pitch: rawMicrosoft.pitch?.trim() || undefined,
      rate: rawMicrosoft.rate?.trim() || undefined,
      volume: rawMicrosoft.volume?.trim() || undefined,
      saveSubtitles: rawMicrosoft.saveSubtitles ?? false,
      proxy: rawMicrosoft.proxy?.trim() || undefined,
      timeoutMs: rawMicrosoft.timeoutMs,
    },
    prefsPath: raw.prefsPath,
    maxTextLength: raw.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH,
    timeoutMs: raw.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

export function resolveTtsPrefsPath(config: ResolvedTtsConfig): string {
  if (config.prefsPath?.trim()) {
    return resolveUserPath(config.prefsPath.trim());
  }
  const envPath = process.env.PLAYER_ONE_TTS_PREFS?.trim();
  if (envPath) {
    return resolveUserPath(envPath);
  }
  return path.join(CONFIG_DIR, "settings", "tts.json");
}

function resolveTtsAutoModeFromPrefs(prefs: TtsUserPrefs): TtsAutoMode | undefined {
  const auto = normalizeTtsAutoMode(prefs.tts?.auto);
  if (auto) {
    return auto;
  }
  if (typeof prefs.tts?.enabled === "boolean") {
    return prefs.tts.enabled ? "always" : "off";
  }
  return undefined;
}

export function resolveTtsAutoMode(params: {
  config: ResolvedTtsConfig;
  prefsPath: string;
  sessionAuto?: string;
}): TtsAutoMode {
  const sessionAuto = normalizeTtsAutoMode(params.sessionAuto);
  if (sessionAuto) {
    return sessionAuto;
  }
  const prefsAuto = resolveTtsAutoModeFromPrefs(readPrefs(params.prefsPath));
  if (prefsAuto) {
    return prefsAuto;
  }
  return params.config.auto;
}

export function buildTtsSystemPromptHint(cfg: PlayerOneConfig): string | undefined {
  const config = resolveTtsConfig(cfg);
  const prefsPath = resolveTtsPrefsPath(config);
  const autoMode = resolveTtsAutoMode({ config, prefsPath });
  if (autoMode === "off") {
    return undefined;
  }
  const maxLength = getTtsMaxLength(prefsPath);
  const summarize = isSummarizationEnabled(prefsPath) ? "on" : "off";
  const autoHint =
    autoMode === "inbound"
      ? "Only use TTS when the user's last message includes audio/voice."
      : autoMode === "tagged"
        ? "Only use TTS when you include [[tts]] or [[tts:text]] tags."
        : undefined;
  return [
    "Voice (TTS) is enabled.",
    autoHint,
    `Keep spoken text ≤${maxLength} chars to avoid auto-summary (summary ${summarize}).`,
    "Use [[tts:...]] and optional [[tts:text]]...[[/tts:text]] to control voice/expressiveness.",
  ]
    .filter(Boolean)
    .join("\n");
}

function readPrefs(prefsPath: string): TtsUserPrefs {
  try {
    if (!existsSync(prefsPath)) {
      return {};
    }
    return JSON.parse(readFileSync(prefsPath, "utf8")) as TtsUserPrefs;
  } catch {
    return {};
  }
}

function atomicWriteFileSync(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${Date.now()}.${randomBytes(8).toString("hex")}`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * The speech provider the preferences file holds (`/tts provider` used to write
 * it), the old one-pick setting the upgrade seed reads into the Spoken replies
 * list (gateway/kind-lists-seed.ts). Nothing else reads it.
 */
export function readTtsPrefsProvider(prefsPath: string): string | undefined {
  return normalizeSpeechProviderId(readPrefs(prefsPath).tts?.provider);
}

function updatePrefs(prefsPath: string, update: (prefs: TtsUserPrefs) => void): void {
  const prefs = readPrefs(prefsPath);
  update(prefs);
  mkdirSync(path.dirname(prefsPath), { recursive: true });
  atomicWriteFileSync(prefsPath, JSON.stringify(prefs, null, 2));
}

export function isTtsEnabled(config: ResolvedTtsConfig, prefsPath: string, sessionAuto?: string): boolean {
  return resolveTtsAutoMode({ config, prefsPath, sessionAuto }) !== "off";
}

export function setTtsAutoMode(prefsPath: string, mode: TtsAutoMode): void {
  updatePrefs(prefsPath, (prefs) => {
    const next = { ...prefs.tts };
    delete next.enabled;
    next.auto = mode;
    prefs.tts = next;
  });
}

export function setTtsEnabled(prefsPath: string, enabled: boolean): void {
  setTtsAutoMode(prefsPath, enabled ? "always" : "off");
}

/**
 * The speech providers in the order a reply is spoken in, as the Spoken replies
 * list gives it (speech-kind.ts): the list as the Voice Models page draws it,
 * and the providers that can serve now, first to last.
 */
export function readSpeechOrder(
  cfg: PlayerOneConfig,
  /**
   * Who can serve, when the caller holds that answer already (the voice connection's, for `audio_say`). Absent: the
   * provider access seam, for the turn the list is read for (`turnContext`, T-1207).
   */
  deps: Pick<SpeechKindDeps, "blockOf" | "turnContext"> = {},
): {
  order: KindOrder;
  providers: SpeechProviderPlugin[];
  candidates: TtsProvider[];
} {
  const providers = listSpeechProviders(cfg);
  const order = speechKindOrder({ cfg, config: resolveTtsConfig(cfg), providers, ...deps });
  logKindRouteDecision("spoken-replies", order);
  return { order, providers, candidates: speechCandidates(order, providers).map(speechRowKey) };
}

/**
 * The provider a reply is spoken on now: the first of the Spoken replies list
 * that can serve. When none can, the list's first row, so a status line names
 * the provider that is missing rather than another.
 */
export function getTtsProvider(cfg: PlayerOneConfig, turnContext?: TurnContextInput): TtsProvider {
  const { order, candidates } = readSpeechOrder(cfg, turnContext ? { turnContext } : {});
  return candidates[0] ?? order.routable[0]?.row.key ?? "microsoft";
}

/**
 * Put a speech provider first in the Spoken replies list (`/tts provider`,
 * `tts.setProvider`): what choosing a provider is now. The rows already placed
 * keep their order behind it. It refuses what `models set` refuses: a row in
 * the Not routable list (blocked, or on an account kept out of spoken replies)
 * is never made first this way, since that would make per-use billing
 * automatic; only the operator moves it up, on the Voice Models page. Nor is
 * a provider turned off for spoken replies: it serves nothing there until the
 * operator turns it back on.
 */
export async function placeSpeechProviderFirst(
  provider: TtsProvider,
  cfg?: PlayerOneConfig,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  // The row's own id: a plugin's alias for a provider is not a row.
  const registered = getSpeechProvider(provider, cfg);
  const key = registered ? speechRowKey(registered) : (normalizeSpeechProviderId(provider) ?? provider);
  if (isTurnedOffForKind("spoken-replies", key)) {
    return { ok: false, reason: turnedOffRefusal("spoken-replies", key) };
  }
  const below = readSpeechOrder(cfg ?? {}).order.notRoutable.find((state) => state.row.key === key);
  if (below) {
    const name = registered ? speechProviderName(registered) : key;
    return {
      ok: false,
      reason: `${name} is used for spoken replies only when it is picked (${below.kept ? speechDropWords(below.kept) : "kept out"}), so it is never chosen by itself. Only the operator moves it above the line, on Admin > Voice > Services, What speaks.`,
    };
  }
  const placed = readKindLists("spoken-replies");
  await writeKindLists("spoken-replies", {
    routable: [key, ...placed.routable.filter((other) => other !== key)],
    notRoutable: placed.notRoutable,
  });
  return { ok: true };
}

export function getTtsMaxLength(prefsPath: string): number {
  const prefs = readPrefs(prefsPath);
  return prefs.tts?.maxLength ?? DEFAULT_TTS_MAX_LENGTH;
}

export function setTtsMaxLength(prefsPath: string, maxLength: number): void {
  updatePrefs(prefsPath, (prefs) => {
    prefs.tts = { ...prefs.tts, maxLength };
  });
}

export function isSummarizationEnabled(prefsPath: string): boolean {
  const prefs = readPrefs(prefsPath);
  return prefs.tts?.summarize ?? DEFAULT_TTS_SUMMARIZE;
}

export function setSummarizationEnabled(prefsPath: string, enabled: boolean): void {
  updatePrefs(prefsPath, (prefs) => {
    prefs.tts = { ...prefs.tts, summarize: enabled };
  });
}

export function getLastTtsAttempt(): TtsStatusEntry | undefined {
  return lastTtsAttempt;
}

export function setLastTtsAttempt(entry: TtsStatusEntry | undefined): void {
  lastTtsAttempt = entry;
}

/** Channels that require opus audio and support voice-bubble playback */
const VOICE_BUBBLE_CHANNELS = new Set(["telegram", "feishu", "whatsapp", "matrix"]);

function resolveOutputFormat(channelId?: string | null) {
  if (channelId && VOICE_BUBBLE_CHANNELS.has(channelId)) {
    return TELEGRAM_OUTPUT;
  }
  return DEFAULT_OUTPUT;
}

function resolveChannelId(channel: string | undefined): ChannelId | null {
  return channel ? normalizeChannelId(channel) : null;
}

function resolveEdgeOutputFormat(config: ResolvedTtsConfig): string {
  return config.edge.outputFormat;
}

/**
 * Whether a speech provider that speaks on a connection (`connection` in its
 * registration) can serve now, and if not, the seam's reason and the sentence
 * naming the Accounts page: what speech status shows. Undefined for a
 * provider that needs no connection (Microsoft's voice) or is not registered.
 */
export function speechProviderConnectionStatus(
  provider: TtsProvider,
  cfg?: PlayerOneConfig,
  /** The turn the status is read for (T-1207): a page passes its connection's turn. */
  turnContext?: TurnContextInput,
):
  | { connection: string; connected: true }
  | { connection: string; connected: false; reason: string; message: string }
  | undefined {
  const connection = getSpeechProvider(provider, cfg)?.connection;
  if (!connection) {
    return undefined;
  }
  const status = providerAccessStatus({ provider: connection, cfg, ...(turnContext ? { turnContext } : {}) });
  return status.ok
    ? { connection, connected: true }
    : {
        connection,
        connected: false,
        reason: status.reason,
        message: speechRefusalMessage(connection, status, turnContext),
      };
}

/**
 * The sentence for a speech connection the seam refused. A chat whose pool holds none of the provider's accounts
 * (`not-in-pool`) is told the provider and its own pool only (the seam's `poolName`, set for the turn's own person), never
 * the seam's sentence, whose account can be another pool's; an outsider the reason only. Any other refusal keeps the
 * seam's own sentence.
 */
function speechRefusalMessage(
  provider: string,
  refused: { reason: ProviderAccessReason; message?: string; poolName?: string; lacksKind?: boolean },
  turnContext?: TurnContextInput,
): string {
  if (refused.reason === "not-in-pool") {
    return describeNotInPool({
      provider,
      ...(refused.poolName ? { poolName: refused.poolName } : {}),
      ...(refused.lacksKind ? { lacksKind: true } : {}),
      outside: effectiveTurnUseContext(turnContext).outside,
    });
  }
  return refused.message ?? describeConnectionUnavailable(provider, refused.reason);
}

export function isTtsProviderConfigured(
  config: ResolvedTtsConfig,
  provider: TtsProvider,
  cfg?: PlayerOneConfig,
  /** The turn it is asked for (T-1207): a page passes its connection's turn. */
  turnContext?: TurnContextInput,
): boolean {
  const resolvedProvider = getSpeechProvider(provider, cfg);
  if (!resolvedProvider) {
    return false;
  }
  if (resolvedProvider.connection) {
    return providerAccessStatus({
      provider: resolvedProvider.connection,
      cfg,
      ...(turnContext ? { turnContext } : {}),
    }).ok;
  }
  return resolvedProvider.isConfigured?.({ cfg, config }) ?? true;
}

function formatTtsProviderError(provider: TtsProvider, err: unknown): string {
  const error = err instanceof Error ? err : new Error(String(err));
  if (error.name === "AbortError") {
    return `${provider}: request timed out`;
  }
  return `${provider}: ${error.message}`;
}

function buildTtsFailureResult(errors: string[]): { success: false; error: string } {
  return {
    success: false,
    error: `TTS conversion failed: ${errors.join("; ") || "no providers available"}`,
  };
}

/**
 * The key and endpoint a speech provider that names a `connection` speaks on:
 * that provider's connection, through the provider access seam, and nothing
 * else. Undefined for a provider that needs none.
 */
async function resolveSpeechConnection(
  connection: string | undefined,
  cfg?: PlayerOneConfig,
  /**
   * The call or the agent's own voice named the provider (`named`: a kept-out account may speak), or the operator
   * allowed its row (`allowed`: a kept-out account speaks only if it cannot bill).
   */
  row: { named: boolean; allowed?: boolean; modelId?: string } = { named: true },
  /** The turn the speech is for (T-1207): an account its switches keep from the turn never speaks it. */
  turnContext?: TurnContextInput,
): Promise<{ ok: true; connection?: SpeechConnection } | { ok: false; error: string; reason: ProviderAccessReason }> {
  if (!connection) {
    return { ok: true };
  }
  // The account is chosen for spoken replies: one kept out of the kind never speaks a row the list chose by itself.
  const access = await resolveProviderAccess({
    provider: connection,
    cfg,
    ...rowUse("spoken-replies", row),
    ...(turnContext ? { turnContext } : {}),
  });
  if (!access.ok) {
    return {
      ok: false,
      error: speechRefusalMessage(access.provider, access, turnContext),
      reason: access.reason,
    };
  }
  return {
    ok: true,
    connection: {
      apiKey: access.apiKey, // secret-scan-ok: the seam's key passed on
      ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}),
      ...(access.wireModelId ? { wireModelId: access.wireModelId } : {}),
      ...(access.fetch ? { fetch: access.fetch } : {}),
    },
  };
}

type ReadySpeechProvider = {
  provider: NonNullable<ReturnType<typeof getSpeechProvider>>;
  connection?: SpeechConnection;
};

async function resolveReadySpeechProvider(params: {
  provider: TtsProvider;
  cfg: PlayerOneConfig;
  config: ResolvedTtsConfig;
  errors: string[];
  requireTelephony?: boolean;
  /** The provider was chosen on purpose (named, the agent's own voice), not by the list by itself. */
  onPurpose: boolean;
  /** The list chose a row the operator allowed. */
  allowed?: boolean;
  /** The turn the speech is for (T-1207). */
  turnContext?: TurnContextInput;
}): Promise<ReadySpeechProvider | { unavailable: true; reason: ProviderAccessReason } | null> {
  const resolvedProvider = getSpeechProvider(params.provider, params.cfg);
  if (!resolvedProvider) {
    params.errors.push(`${params.provider}: no provider registered`);
    return null;
  }
  if (params.requireTelephony && !resolvedProvider.synthesizeTelephony) {
    params.errors.push(`${params.provider}: unsupported for telephony`);
    return null;
  }
  const configured = resolvedProvider.isConfigured?.({ cfg: params.cfg, config: params.config }) ?? true;
  if (!resolvedProvider.connection && !configured) {
    params.errors.push(`${params.provider}: not configured`);
    return null;
  }
  const connection = await resolveSpeechConnection(
    resolvedProvider.connection,
    params.cfg,
    { named: params.onPurpose, allowed: params.allowed },
    params.turnContext,
  );
  if (!connection.ok) {
    params.errors.push(`${params.provider}: ${connection.error}`);
    return { unavailable: true, reason: connection.reason };
  }
  return { provider: resolvedProvider, ...(connection.connection ? { connection: connection.connection } : {}) };
}

type SpeechPlan =
  | {
      config: ResolvedTtsConfig;
      /** The providers to try, first to last. */
      providers: TtsProvider[];
      /** The call named the provider, or the agent speaks in its own voice: it is never moved to another. */
      bound?: { why: "named" | "agent-voice"; provider: TtsProvider };
      /** The list the providers came from, when the plan is not bound. */
      list?: ReturnType<typeof readSpeechOrder>;
      /** The voice resolver's answer, which the reply's log line carries. */
      answer: VoiceAnswer;
    }
  | { error: string; answer?: VoiceAnswer };

/**
 * Who speaks a request: the voice resolver's answer (voice/resolver/speech.ts),
 * by the one Spoken replies list (speech-kind.ts). A provider the call names
 * speaks it or nothing does; so does the provider of the agent's own voice (a
 * voice belongs to its provider, so another provider would be another voice).
 * Anything else takes the list's candidates in order, and the next row serves
 * when one cannot. A provider the operator turned off for spoken replies speaks
 * nothing, named, the agent's own or the list's.
 */
function planSpeech(params: {
  text: string;
  cfg: PlayerOneConfig;
  providerOverride?: TtsProvider;
  /** The override is the agent's own (a directive in its reply): not the operator's yes for an account that bills. */
  overrideByAgent?: boolean;
  /**
   * The one-call gate's refusal for the provider the agent named (agents/one-call-model.ts), asked before the plan
   * since the gate reads the operator's words; the voice resolver returns it at its `heldRefusal` seam.
   */
  agentNamedRefusal?: string;
  agentId?: string;
  disableFallback?: boolean;
  fn?: "spoken-reply" | "phone-speech";
  /** The turn the speech is for (T-1207): the list passes over a row whose accounts the turn may not use. */
  turnContext?: TurnContextInput;
}): SpeechPlan {
  const config = resolveTtsConfig(params.cfg);
  if (params.text.length > config.maxTextLength) {
    return { error: `Text too long (${params.text.length} chars, max ${config.maxTextLength})` };
  }
  const named = normalizeSpeechProviderId(params.providerOverride);
  const route = resolveSpeaking(
    {
      fn: params.fn ?? "spoken-reply",
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(named ? { named } : {}),
      ...(named && params.overrideByAgent ? { namedByAgent: true } : {}),
      ...(params.disableFallback ? { firstOnly: true } : {}),
    },
    {
      ownProvider: () =>
        params.agentId ? normalizeSpeechProviderId(getAgentVoiceConfig(params.agentId)?.ttsProvider) : undefined,
      speechOrder: () => readSpeechOrder(params.cfg, params.turnContext ? { turnContext: params.turnContext } : {}),
      turnedOff: (provider) => isTurnedOffForKind("spoken-replies", provider),
      turnedOffMessage: (provider) => turnedOffRefusal("spoken-replies", provider),
      cannotSpeak: (provider) => cannotSpeakWords(provider, params.cfg),
      // A provider the agent names in its reply goes through the one-call gate, asked by the caller before this plan
      // (synthesizeSpeech): an account that bills and is not allowed waits for the operator's yes, and any other
      // provider used only when picked asks first.
      heldRefusal: (provider) => (provider === named ? params.agentNamedRefusal : undefined),
    },
  );
  if ("refusal" in route) {
    return { error: route.refusal.message, answer: route.answer };
  }
  return {
    config,
    providers: route.providers,
    ...(route.bound ? { bound: route.bound } : {}),
    ...(route.list ? { list: route.list } : {}),
    answer: route.answer,
  };
}

/**
 * Why a reply bound to `provider` cannot speak on this instance: no speech provider speaks it here (a voice on a
 * provider Player One has no speech for). Undefined when one does. The voice resolver's answer, and the pages, say it.
 */
export function cannotSpeakWords(provider: string, cfg: PlayerOneConfig): string | undefined {
  return getSpeechProvider(provider, cfg)
    ? undefined
    : `${getKnownProvider(provider)?.displayName ?? provider} has no speech on this instance, so spoken replies cannot speak with this voice. Calls may still use it.`;
}

/** Why the list has no provider that can serve: the chat's account pool when it is the reason, else one entry for each row. */
function describeNoSpeechProvider(
  list: ReturnType<typeof readSpeechOrder> | undefined,
  turnContext: TurnContextInput | undefined,
): string[] {
  const poolRefusal = describeKindPoolRefusal("spoken-replies", turnContext);
  if (poolRefusal) {
    return [poolRefusal];
  }
  return (list?.order.passedOver ?? []).map((entry) => `${entry.row.key}: ${speechDropWords(entry)}`);
}

/** What an agent with a voice of its own is told when that voice's provider cannot speak: the reply goes unspoken, and why. */
function notSpokenNotice(provider: TtsProvider, cfg: PlayerOneConfig, reason: string | undefined): string {
  const name = speechProviderName(
    getSpeechProvider(provider, cfg) ?? { id: provider, label: provider, connection: undefined },
  );
  return `This reply was not spoken: this agent's own voice is on ${name}, which cannot speak now${
    reason ? ` (${reason})` : ""
  }, and a voice is never moved to another provider.`;
}

/**
 * The words a reply carries when the voice resolver refused the agent's own voice before any provider was tried
 * (turned off for spoken replies, or no speech for its provider on this instance): the same notice a failed own-voice
 * reply gives, so the chat says why rather than nothing.
 */
function ownVoiceRefusalNotice(answer: VoiceAnswer | undefined, cfg: PlayerOneConfig): { notSpokenNotice?: string } {
  const step = answer?.steps[0];
  const refusal = answer?.refusal;
  if (!refusal || step?.decidedBy !== "agent" || !step.provider) {
    return {};
  }
  const reason =
    refusal.code === "provider_cannot_speak"
      ? "it has no speech on this instance"
      : refusal.code === "provider_turned_off"
        ? "it is turned off for spoken replies"
        : undefined;
  return { notSpokenNotice: notSpokenNotice(step.provider, cfg, reason) };
}

export async function textToSpeech(params: {
  text: string;
  cfg: PlayerOneConfig;
  prefsPath?: string;
  channel?: string;
  overrides?: TtsDirectiveOverrides;
  /** The provider override is the agent's (a directive in its reply), not the operator's: a held row is refused. */
  overrideByAgent?: boolean;
  /**
   * The run and chat an agent-named provider comes from, so the one-call gate can read the operator's words in that
   * run. A reply's directive is spoken after its run, whose words are released by then, so it passes the chat alone.
   */
  caller?: { sessionKey?: string; runId?: string };
  disableFallback?: boolean;
  agentId?: string;
  /**
   * The turn the reply answers (T-1207): an account its switches keep from the turn never speaks it. Absent, the run
   * it is made in judges it, else it is judged an unknown turn (outside).
   */
  turnContext?: TurnContextInput;
}): Promise<TtsResult> {
  const synthesis = await synthesizeSpeech(params);
  if (!synthesis.success || !synthesis.audioBuffer || !synthesis.fileExtension) {
    return {
      ...buildTtsFailureResult([synthesis.error ?? "TTS conversion failed"]),
      ...(synthesis.notSpokenNotice ? { notSpokenNotice: synthesis.notSpokenNotice } : {}),
    };
  }

  const tempDir = createManagedTempDirSync("tts");
  const audioPath = path.join(tempDir, `voice-${Date.now()}${synthesis.fileExtension}`);
  writeFileSync(audioPath, synthesis.audioBuffer);
  scheduleCleanup(tempDir);

  return {
    success: true,
    audioPath,
    latencyMs: synthesis.latencyMs,
    provider: synthesis.provider,
    outputFormat: synthesis.outputFormat,
    voiceCompatible: synthesis.voiceCompatible,
    ...(synthesis.notice ? { notice: synthesis.notice } : {}),
  };
}

/**
 * The house voice a reply speaks with when the agent's own ElevenLabs voice was refused because the account's plan
 * cannot use it through the API (a Voice Library voice on the free plan: 402 `paid_plan_required`), with the words the
 * reply carries; undefined for any other failure. Read only after a render failed with a 402, so a reply on a voice
 * the plan takes costs no extra request. The plan check tells this refusal from an account out of credits.
 */
async function houseVoiceAfterRefusal(input: {
  provider: string;
  reply: ReplyVoice;
  connection: SpeechConnection | undefined;
  overrides: TtsDirectiveOverrides | undefined;
  error: unknown;
}): Promise<{ voice: string; notice: string } | undefined> {
  const { provider, reply, connection } = input;
  const failedOn402 = input.error instanceof Error && /\(402\)/.test(input.error.message);
  if (
    provider !== "elevenlabs" ||
    !reply.voice ||
    !connection ||
    input.overrides?.elevenlabs?.voiceId ||
    !failedOn402
  ) {
    return undefined;
  }
  const plan = await checkElevenLabsVoicePlan({
    apiKey: connection.apiKey, // secret-scan-ok: the connection's key passed through, not a literal
    baseUrl: connection.baseUrl,
    voiceId: reply.voice,
    voiceName: reply.voiceName,
  });
  if (!plan.refused || !plan.fallbackVoiceId) {
    return undefined;
  }
  const name = reply.voiceName ? `"${reply.voiceName}"` : "its own voice";
  return {
    voice: plan.fallbackVoiceId,
    notice: `This reply was spoken with one of ElevenLabs' premade voices: this agent's voice ${name} is a Voice Library voice, which the free ElevenLabs plan cannot use through the API. Choose a premade voice for this agent on its Voice page, or upgrade the ElevenLabs plan.`,
  };
}

/**
 * A few fixed words of why a provider's try failed, for the notice a reply carries. The provider's own message stays
 * in the log: it can name an endpoint or a key's prefix, which a chat or a channel must never be shown.
 */
function failureWords(err: unknown): string {
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /abort|timed? ?out/i.test(message) ? "timed out" : "its request failed";
}

/** The one-call gate, loaded only when an agent names a speech provider (agents/one-call-model.runtime.ts). */
let oneCallGate: Promise<typeof import("../agents/one-call-model.runtime.js")> | undefined;
function loadOneCallGate() {
  // A failed load is not kept: the next named provider tries again.
  oneCallGate ??= import("../agents/one-call-model.runtime.js").catch((error: unknown) => {
    oneCallGate = undefined;
    throw error;
  });
  return oneCallGate;
}

export async function synthesizeSpeech(params: {
  text: string;
  cfg: PlayerOneConfig;
  prefsPath?: string;
  channel?: string;
  overrides?: TtsDirectiveOverrides;
  /** The provider override is the agent's (a directive in its reply), not the operator's. */
  overrideByAgent?: boolean;
  /**
   * The run and chat an agent-named provider comes from, so the one-call gate can read the operator's words in that
   * run. A reply's directive is spoken after its run, whose words are released by then, so it passes the chat alone.
   */
  caller?: { sessionKey?: string; runId?: string };
  disableFallback?: boolean;
  /**
   * The agent speaking: one with a voice of its own is spoken on that voice's provider, or, when that voice's account
   * is refused for this turn by its own switch, on the next voice of the list that may speak (T-1207).
   */
  agentId?: string;
  /** The turn the speech is for (T-1207); see `textToSpeech`. */
  turnContext?: TurnContextInput;
}): Promise<TtsSynthesisResult> {
  // A provider the agent names in its reply goes through the one-call gate (agents/one-call-model.ts): an account
  // that bills and is not allowed waits for the operator's yes, and any other provider used only when picked asks
  // first. The gate is asked here, since it reads the operator's words; the voice resolver returns its refusal at its
  // `heldRefusal` seam (planSpeech). A turned-off one is the resolver's own refusal, as when anyone names it.
  const agentNamed = params.overrideByAgent ? normalizeSpeechProviderId(params.overrides?.provider) : undefined;
  let agentNamedRefusal: string | undefined;
  if (agentNamed && !isTurnedOffForKind("spoken-replies", agentNamed)) {
    const { decideOneCallModel } = await loadOneCallGate();
    const gate = await decideOneCallModel({
      kind: "spoken-replies",
      named: agentNamed,
      order: readSpeechOrder(params.cfg, params.turnContext ? { turnContext: params.turnContext } : {}).order,
      caller: { cfg: params.cfg, ...params.caller },
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    agentNamedRefusal = gate.go ? undefined : gate.message;
  }
  const plan = planSpeech({
    text: params.text,
    cfg: params.cfg,
    providerOverride: params.overrides?.provider,
    ...(params.overrideByAgent ? { overrideByAgent: true } : {}),
    ...(agentNamedRefusal ? { agentNamedRefusal } : {}),
    agentId: params.agentId,
    disableFallback: params.disableFallback,
    ...(params.turnContext ? { turnContext: params.turnContext } : {}),
  });
  if ("error" in plan) {
    if (plan.answer) {
      logVoiceRoute(plan.answer);
    }
    return { success: false, error: plan.error, ...ownVoiceRefusalNotice(plan.answer, params.cfg) };
  }

  const { config, bound } = plan;
  let { list } = plan;
  // The providers to try, first to last: a bound voice refused for this turn adds the list's behind it.
  const providers = [...plan.providers];
  /** Set when a bound voice was refused for this turn and the list's next voice is tried instead (T-1207). */
  let boundRefusedForTurn: { provider: TtsProvider; message: string } | undefined;
  // The agent's own voice speaks its replies on its voice's provider, and the Speech row's model pick on any.
  const agentVoice = params.agentId ? getAgentVoiceConfig(params.agentId) : null;
  // The one line for this reply's answer, naming the provider that spoke and what it spoke with, or none.
  const logAnswer = (used?: string, spokeWith?: ResolvedTtsConfig) => {
    const step = plan.answer.steps[0];
    if (step && used && used === step.provider) {
      Object.assign(step, spokenReplySettings(used, spokeWith ?? config, params.overrides));
    }
    logVoiceRoute(plan.answer, used ? { provider: used } : undefined);
  };
  const channelId = resolveChannelId(params.channel);
  const target = channelId && VOICE_BUBBLE_CHANNELS.has(channelId) ? "voice-note" : "audio-file";

  const errors: string[] = [];
  const failed: SpeechAttemptFailure[] = [];
  if (providers.length === 0) {
    errors.push(...describeNoSpeechProvider(list, params.turnContext));
  }

  for (const provider of providers) {
    const providerStart = Date.now();
    try {
      const ready = await resolveReadySpeechProvider({
        provider,
        cfg: params.cfg,
        config,
        errors,
        onPurpose: bound !== undefined && !boundRefusedForTurn,
        allowed: (bound === undefined || boundRefusedForTurn !== undefined) && speechRowAllowed(list, provider),
        ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      });
      if (!ready || "unavailable" in ready) {
        const detail = errors.at(-1)?.slice(provider.length + 2);
        const refusedReason = ready ? ready.reason : undefined;
        failed.push({ provider, why: "it cannot serve now", detail });
        // D-1206, 7 Dec 11:50, ruling 2 (Mai): a bound voice (the agent's own, or one the reply names) whose
        // account is off for this turn ("Other people's use" off in a contact's turn, say) falls to the next voice of
        // the Spoken replies list that may speak, and the reply names the voice that spoke. This is NOT the silent swap
        // phase 6 forbids (one-provider-connection): that rule is about a provider that cannot serve at all, which
        // still leaves the reply unspoken below. Here the provider can serve, the operator's switch keeps it from this
        // turn alone, and the notice says so. Talk (`disableFallback`) is never moved.
        if (
          bound &&
          !boundRefusedForTurn &&
          provider === bound.provider &&
          !params.disableFallback &&
          refusedReason !== undefined &&
          accountUseRefusalOfReason(refusedReason) !== undefined
        ) {
          boundRefusedForTurn = { provider, message: detail ?? describeConnectionUnavailable(provider, refusedReason) };
          list = readSpeechOrder(params.cfg, params.turnContext ? { turnContext: params.turnContext } : {});
          providers.push(...list.candidates.filter((candidate) => candidate !== provider));
        }
        continue;
      }
      // An agent's reply only: Talk and the phone plugin speak with their own settings. An OpenAI-compatible endpoint of
      // the operator's own (Kokoro, LocalAI) has voices and models of its own, which an OpenAI voice is not.
      const own: ReplyVoice =
        params.agentId &&
        !boundRefusedForTurn &&
        !(provider === "openai" && isCustomOpenAIEndpoint(ready.connection?.baseUrl))
          ? replyVoiceOn(provider, agentVoice, params.cfg)
          : {};
      // An ElevenLabs voice id the render would refuse is not sent: the settings' voice speaks, as before.
      const reply: ReplyVoice =
        provider === "elevenlabs" && own.voice && !isValidVoiceId(own.voice)
          ? {
              ...(own.model ? { model: own.model } : {}),
              ...(own.speed !== undefined ? { speed: own.speed } : {}),
            }
          : own;
      let spokeWith = withReplyVoice(config, provider, reply, params.overrides);
      const request: Omit<SpeechSynthesisRequest, "config"> = {
        text: params.text,
        cfg: params.cfg,
        target,
        overrides: params.overrides,
        ...(ready.connection ? { connection: ready.connection } : {}),
      };
      let synthesis: Awaited<ReturnType<SpeechProviderPlugin["synthesize"]>>;
      let houseNotice: string | undefined;
      try {
        synthesis = await ready.provider.synthesize({ ...request, config: spokeWith });
      } catch (err) {
        // The agent's voice refused by the account's plan: the reply speaks with the house voice and says so, as a
        // call does. Any other failure is the provider's, and the next row (or nothing) speaks.
        const house = await houseVoiceAfterRefusal({
          provider,
          reply,
          connection: ready.connection,
          overrides: params.overrides,
          error: err,
        });
        if (!house) {
          throw err;
        }
        spokeWith = withReplyVoice(config, provider, { ...reply, voice: house.voice }, params.overrides);
        synthesis = await ready.provider.synthesize({ ...request, config: spokeWith });
        houseNotice = house.notice;
      }
      // Spoken on a later row than the list's first: say so, with why each row ahead did not.
      const fallbackNotice = boundRefusedForTurn
        ? boundVoiceFallbackNotice(boundRefusedForTurn, provider, bound?.why, params.cfg)
        : list
          ? speechFallbackNotice({ order: list.order, providers: list.providers, used: provider, failed })
          : undefined;
      const notice = [fallbackNotice, houseNotice].filter(Boolean).join(" ") || undefined;
      if (notice) {
        logVerbose(`TTS: ${notice}`);
      }
      logAnswer(provider, spokeWith);
      return {
        success: true,
        audioBuffer: synthesis.audioBuffer,
        latencyMs: Date.now() - providerStart,
        provider,
        outputFormat: synthesis.outputFormat,
        voiceCompatible: synthesis.voiceCompatible,
        fileExtension: synthesis.fileExtension,
        ...(notice ? { notice } : {}),
      };
    } catch (err) {
      errors.push(formatTtsProviderError(provider, err));
      failed.push({ provider, why: failureWords(err) });
    }
  }

  logAnswer();
  return {
    ...buildTtsFailureResult(errors),
    ...(boundRefusedForTurn && bound?.why === "agent-voice"
      ? { notSpokenNotice: notSpokenForTurnNotice(boundRefusedForTurn, params.cfg) }
      : bound?.why === "agent-voice"
        ? { notSpokenNotice: notSpokenNotice(bound.provider, params.cfg, failed[0]?.detail ?? failed[0]?.why) }
        : {}),
  };
}

/** A speech provider's name as the notices give it. */
function speechNameOf(provider: TtsProvider, cfg: PlayerOneConfig): string {
  return speechProviderName(
    getSpeechProvider(provider, cfg) ?? { id: provider, label: provider, connection: undefined },
  );
}

/**
 * What a reply carries when its bound voice was refused for this turn and the list's next voice spoke it (D-1206, 7 Dec
 * 11:50, ruling 2): which voice spoke, and the refusal naming the account and its switch.
 */
function boundVoiceFallbackNotice(
  refused: { provider: TtsProvider; message: string },
  used: TtsProvider,
  why: "named" | "agent-voice" | undefined,
  cfg: PlayerOneConfig,
): string {
  const whose = why === "agent-voice" ? "this agent's own voice" : "the voice this reply named";
  return `Spoken on ${speechNameOf(used, cfg)}, not on ${whose} on ${speechNameOf(refused.provider, cfg)}: ${refused.message}`;
}

/** What a reply carries when its agent's own voice was refused for this turn and no voice of the list may speak it. */
function notSpokenForTurnNotice(refused: { provider: TtsProvider; message: string }, cfg: PlayerOneConfig): string {
  return `This reply was not spoken: this agent's own voice is on ${speechNameOf(refused.provider, cfg)} (${refused.message}), and no other voice in the Spoken replies list may speak in this chat.`;
}

export async function textToSpeechTelephony(params: {
  text: string;
  cfg: PlayerOneConfig;
  prefsPath?: string;
  /**
   * The turn the call is (T-1207). A caller's turn is outside whatever number calls (Mai, D-1206 11:50), so the phone
   * plugin passes an outside context; absent, the turn is judged unknown, which is outside too.
   */
  turnContext?: TurnContextInput;
}): Promise<TtsTelephonyResult> {
  const plan = planSpeech({
    text: params.text,
    cfg: params.cfg,
    fn: "phone-speech",
    ...(params.turnContext ? { turnContext: params.turnContext } : {}),
  });
  if ("error" in plan) {
    if (plan.answer) {
      logVoiceRoute(plan.answer);
    }
    return { success: false, error: plan.error };
  }

  const { config, providers, list } = plan;

  const errors: string[] = [];
  const failed: SpeechAttemptFailure[] = [];
  if (providers.length === 0) {
    errors.push(...describeNoSpeechProvider(list, params.turnContext));
  }

  for (const provider of providers) {
    const providerStart = Date.now();
    try {
      const ready = await resolveReadySpeechProvider({
        provider,
        cfg: params.cfg,
        config,
        errors,
        requireTelephony: true,
        onPurpose: false,
        allowed: speechRowAllowed(list, provider),
        ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      });
      if (!ready || "unavailable" in ready || !ready.provider.synthesizeTelephony) {
        failed.push({ provider, why: "it cannot serve now" });
        continue;
      }
      const synthesis = await ready.provider.synthesizeTelephony({
        text: params.text,
        cfg: params.cfg,
        config,
        ...(ready.connection ? { connection: ready.connection } : {}),
      });
      const notice = list
        ? speechFallbackNotice({ order: list.order, providers: list.providers, used: provider, failed })
        : undefined;
      if (notice) {
        // A call has no text to carry it: the log says so.
        logVerbose(`TTS (telephony): ${notice}`);
      }
      logVoiceRoute(plan.answer, { provider });

      return {
        success: true,
        audioBuffer: synthesis.audioBuffer,
        latencyMs: Date.now() - providerStart,
        provider,
        outputFormat: synthesis.outputFormat,
        sampleRate: synthesis.sampleRate,
      };
    } catch (err) {
      errors.push(formatTtsProviderError(provider, err));
      failed.push({ provider, why: failureWords(err) });
    }
  }

  logVoiceRoute(plan.answer);
  return buildTtsFailureResult(errors);
}

export async function listSpeechVoices(params: {
  provider: string;
  cfg?: PlayerOneConfig;
  config?: ResolvedTtsConfig;
}): Promise<SpeechVoiceOption[]> {
  const provider = normalizeSpeechProviderId(params.provider);
  if (!provider) {
    throw new Error("speech provider id is required");
  }
  const config = params.config ?? (params.cfg ? resolveTtsConfig(params.cfg) : undefined);
  if (!config) {
    throw new Error(`speech provider ${provider} requires cfg or resolved config`);
  }
  const resolvedProvider = getSpeechProvider(provider, params.cfg);
  if (!resolvedProvider) {
    throw new Error(`speech provider ${provider} is not registered`);
  }
  if (!resolvedProvider.listVoices) {
    throw new Error(`speech provider ${provider} does not support voice listing`);
  }
  const connection = await resolveSpeechConnection(resolvedProvider.connection, params.cfg);
  if (!connection.ok) {
    throw new Error(connection.error);
  }
  return await resolvedProvider.listVoices({
    cfg: params.cfg,
    config,
    ...(connection.connection ? { connection: connection.connection } : {}),
  });
}

/** A reply's text with a line under it that says something about how it was spoken. */
function withNotice(text: string | undefined, notice: string): string {
  return text?.trim() ? `${text.trimEnd()}\n\n${notice}` : notice;
}

/** A reply after its audio was made, with the line that was added to its text, when one was (a later provider spoke, or an own voice could not). */
export type SpokenReplyPayload = ReplyPayload & { ttsNotice?: string };

export async function maybeApplyTtsToPayload(params: {
  payload: ReplyPayload;
  cfg: PlayerOneConfig;
  channel?: string;
  kind?: "tool" | "block" | "final";
  inboundAudio?: boolean;
  ttsAuto?: string;
  /** The chat this reply answers: a long reply's summary runs on that chat's account. */
  session?: TtsSummarySession;
  /** The chat the reply is for: an agent-named provider in its directive is asked about in that chat. */
  caller?: { sessionKey?: string; runId?: string };
  /**
   * The turn the reply answers (T-1207). A reply is spoken after its run has returned, outside the run's scope, so the
   * dispatch passes the turn it read with `readTurnUseContextOfRun`; absent, the turn is judged unknown (outside).
   */
  turnContext?: TurnContextInput;
}): Promise<SpokenReplyPayload> {
  // Compaction notices are informational UI signals — never synthesise them as speech.
  if (params.payload.isCompactionNotice) {
    return params.payload;
  }
  const config = resolveTtsConfig(params.cfg);
  const prefsPath = resolveTtsPrefsPath(config);
  const autoMode = resolveTtsAutoMode({
    config,
    prefsPath,
    sessionAuto: params.ttsAuto,
  });
  if (autoMode === "off") {
    return params.payload;
  }

  const reply = resolveSendableOutboundReplyParts(params.payload);
  const text = reply.text;
  // A custom OpenAI endpoint takes any voice and model: the connection's own endpoint says whether it is one.
  const directives = parseTtsDirectives(text, config.modelOverrides, providerEndpoint("openai"));
  if (directives.warnings.length > 0) {
    logVerbose(`TTS: ignored directive overrides (${directives.warnings.join("; ")})`);
  }

  const cleanedText = directives.cleanedText;
  const trimmedCleaned = cleanedText.trim();
  const visibleText = trimmedCleaned.length > 0 ? trimmedCleaned : "";
  const ttsText = directives.ttsText?.trim() || visibleText;

  const nextPayload =
    visibleText === text.trim()
      ? params.payload
      : {
          ...params.payload,
          text: visibleText.length > 0 ? visibleText : undefined,
        };

  if (autoMode === "tagged" && !directives.hasDirective) {
    return nextPayload;
  }
  if (autoMode === "inbound" && params.inboundAudio !== true) {
    return nextPayload;
  }

  const mode = config.mode ?? "final";
  if (mode === "final" && params.kind && params.kind !== "final") {
    return nextPayload;
  }

  if (!ttsText.trim()) {
    return nextPayload;
  }
  if (reply.hasMedia) {
    return nextPayload;
  }
  if (text.includes("MEDIA:")) {
    return nextPayload;
  }
  if (ttsText.trim().length < 10) {
    return nextPayload;
  }

  const maxLength = getTtsMaxLength(prefsPath);
  let textForAudio = ttsText.trim();
  let wasSummarized = false;

  if (textForAudio.length > maxLength) {
    if (!isSummarizationEnabled(prefsPath)) {
      logVerbose(`TTS: truncating long text (${textForAudio.length} > ${maxLength}), summarization disabled.`);
      textForAudio = `${textForAudio.slice(0, maxLength - 3)}...`;
    } else {
      try {
        const summary = await summarizeText({
          text: textForAudio,
          targetLength: maxLength,
          cfg: params.cfg,
          config,
          timeoutMs: config.timeoutMs,
          ...(params.session ? { session: params.session } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });
        textForAudio = summary.summary;
        wasSummarized = true;
        if (textForAudio.length > config.maxTextLength) {
          logVerbose(
            `TTS: summary exceeded hard limit (${textForAudio.length} > ${config.maxTextLength}); truncating.`,
          );
          textForAudio = `${textForAudio.slice(0, config.maxTextLength - 3)}...`;
        }
      } catch (err) {
        const error = err as Error;
        logVerbose(`TTS: summarization failed, truncating instead: ${error.message}`);
        textForAudio = `${textForAudio.slice(0, maxLength - 3)}...`;
      }
    }
  }

  textForAudio = stripMarkdown(textForAudio).trim(); // strip markdown for TTS (### → "hashtag" etc.)
  if (textForAudio.length < 10) {
    return nextPayload;
  }

  // The notice goes under the final reply only: a block or tool payload that is spoken would repeat it for every one.
  const saysNotice = !params.kind || params.kind === "final";
  const ttsStart = Date.now();
  const result = await textToSpeech({
    text: textForAudio,
    cfg: params.cfg,
    prefsPath,
    channel: params.channel,
    overrides: directives.overrides,
    // The directives are the agent's own words in its reply.
    ...(directives.overrides.provider ? { overrideByAgent: true } : {}),
    ...(params.caller ? { caller: params.caller } : {}),
    ...(params.session?.agentId ? { agentId: params.session.agentId } : {}),
    ...(params.turnContext ? { turnContext: params.turnContext } : {}),
  });

  if (result.success && result.audioPath) {
    const notice = saysNotice ? result.notice : undefined;
    lastTtsAttempt = {
      timestamp: Date.now(),
      success: true,
      textLength: text.length,
      summarized: wasSummarized,
      provider: result.provider,
      latencyMs: result.latencyMs,
    };

    const channelId = resolveChannelId(params.channel);
    const shouldVoice = channelId !== null && VOICE_BUBBLE_CHANNELS.has(channelId) && result.voiceCompatible === true;
    const finalPayload = {
      ...nextPayload,
      // Spoken on a later row than the first: the reply says so (once, on the final reply, not on every block).
      ...(notice ? { text: withNotice(nextPayload.text, notice), ttsNotice: notice } : {}),
      mediaUrl: result.audioPath,
      audioAsVoice: shouldVoice || params.payload.audioAsVoice,
    };
    return finalPayload;
  }

  lastTtsAttempt = {
    timestamp: Date.now(),
    success: false,
    textLength: text.length,
    summarized: wasSummarized,
    error: result.error,
  };

  const latency = Date.now() - ttsStart;
  logVerbose(`TTS: conversion failed after ${latency}ms (${result.error ?? "unknown"}).`);
  // An agent with a voice of its own is never moved to another provider's: the reply stays unspoken, and says why.
  return result.notSpokenNotice && saysNotice
    ? { ...nextPayload, text: withNotice(nextPayload.text, result.notSpokenNotice), ttsNotice: result.notSpokenNotice }
    : nextPayload;
}

export const _test = {
  isValidVoiceId,
  isValidOpenAIVoice,
  isValidOpenAIModel,
  openaiTtsModels,
  openaiTtsVoices,
  resolveOpenAITtsInstructions,
  parseTtsDirectives,
  resolveModelOverridePolicy,
  summarizeText,
  resolveOutputFormat,
  resolveEdgeOutputFormat,
};
