/**
 * Voice on the provider's connection (plan one-provider-connection, phase 6;
 * operator, 2026-11-12: "providers are providers"). A live call, `audio_say`,
 * `voice_setup`'s provider reads, the Voice pages, spoken replies and Talk take
 * a voice provider's key and endpoint from the one connection the Providers
 * page makes, through the provider access seam, and from nothing else: the
 * voice key store (its files, its Vault bindings and grants) is gone, and no
 * environment variable or config key is read. Connecting OpenAI or ElevenLabs
 * once is all voice needs.
 *
 * A provider whose connection cannot serve is answered with the seam's reason
 * as a value and the one plain sentence that names the Accounts page
 * (provider-access-message.ts); a caller decides on the reason, never on the
 * sentence.
 */
import { connectionProviderName, describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  type ProviderAccessDeps,
  type ProviderAccessReason,
  type ProviderAccessUse,
  productionProviderAccessDeps,
  providerAccessStatus,
  providerEndpoint,
  resolveProviderAccess,
} from "../agents/providers/provider-access.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";

/**
 * Whether a voice provider's connection can serve voice now, and why not. A
 * connected provider also says whether it takes live calls: a connection with
 * an endpoint of its own serves spoken replies and `audio_say` on that
 * endpoint but no live call (`liveCallEndpointRefusal`), and
 * `liveCallsMessage` is the sentence a refused call would give, so the Voice
 * pages say it before any call is tried.
 */
export type VoiceConnectionStatus =
  | { provider: string; connected: true; liveCalls: true }
  | { provider: string; connected: true; liveCalls: false; liveCallsMessage: string }
  | {
      provider: string;
      connected: false;
      reason: ProviderAccessReason;
      message: string;
      /** `not-in-pool` only: the chat's pool name, as the seam sets it for the turn's own person (never an outsider). */
      poolName?: string;
      /** `not-in-pool` only: true when the pool has this kind switched off rather than lacking an account. */
      lacksKind?: true;
    };

/** What a connected voice provider gives a call: its key, the API root its paths start under, and the account chosen. */
export type VoiceConnection = {
  provider: string;
  apiKey: string;
  baseUrl?: string;
  profileId: string;
  wireModelId?: string;
  fetch?: typeof fetch;
};

/** A voice provider's connection cannot serve: the seam's reason as a value, and the sentence for the operator. */
export class VoiceConnectionError extends Error {
  readonly provider: string;
  readonly reason: ProviderAccessReason;
  /** The account a turn refusal (`not-for-others`, `not-for-unattended`) names, as the seam gives it. */
  readonly profileId?: string;
  /** `not-in-pool` only: the chat's pool name, as the seam sets it for the turn's own person (never an outsider). */
  readonly poolName?: string;
  /** `not-in-pool` only: true when the pool has this kind switched off rather than lacking an account. */
  readonly lacksKind?: true;
  constructor(
    provider: string,
    reason: ProviderAccessReason,
    message?: string,
    profileId?: string,
    poolName?: string,
    lacksKind?: boolean,
  ) {
    super(message ?? describeConnectionUnavailable(provider, reason));
    this.name = "VoiceConnectionError";
    this.provider = provider;
    this.reason = reason;
    if (profileId) {
      this.profileId = profileId;
    }
    if (poolName) {
      this.poolName = poolName;
    }
    if (lacksKind) {
      this.lacksKind = true;
    }
  }
}

/**
 * The turn a voice read is for (T-1207, "Other people's use covers side calls"): what the caller passes, joined with
 * the run's own scope by the seam. A voice read that names none is judged by the run it is made in, else as an unknown
 * turn (outside), so every caller here passes the turn it serves: a page's read passes its connection's turn.
 */
type VoiceTurn = { turnContext?: TurnContextInput };

function configOrNone(cfg: PlayerOneConfig | undefined): PlayerOneConfig | undefined {
  if (cfg) {
    return cfg;
  }
  try {
    return loadConfig();
  } catch {
    // No readable config (embedded and test contexts): the account order is the store's own.
    return undefined;
  }
}

/**
 * The root a voice provider's API paths start under. The voice paths name
 * their version (`/v1/audio/speech`, `/v1/voices`), and a connection's
 * endpoint may carry it (OpenAI's is `https://api.openai.com/v1`), so a
 * trailing `/v1` is the root's, not the path's.
 */
export function voiceApiRoot(baseUrl: string | undefined): string | undefined {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed.replace(/\/v1$/, "") : undefined;
}

/**
 * The endpoint a voice provider's HTTP calls are built on, one rule per
 * provider, so every voice path builds the same URL from one connection.
 * OpenAI's endpoint is its API base, version included, as the OpenAI SDK and
 * `KNOWN_PROVIDERS` have it (`https://api.openai.com/v1`), and its paths name
 * none (`/audio/speech`): the endpoint is kept as the connection gives it, as
 * the OpenAI speech plugin (`tts-core.ts` `openaiTTS`) reads it. ElevenLabs'
 * is its host root and its paths name their version (`/v1/text-to-speech`),
 * so a trailing `/v1` on an endpoint of its own is the root's.
 */
export function voiceEndpoint(provider: string, baseUrl: string | undefined): string | undefined {
  return provider === "openai" ? baseUrl?.trim().replace(/\/+$/, "") || undefined : voiceApiRoot(baseUrl);
}

/** Whether `provider`'s connection can serve voice, without reading its key. */
export function voiceConnectionStatus(
  provider: string,
  params: { cfg?: PlayerOneConfig } & VoiceTurn = {},
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): VoiceConnectionStatus {
  const status = providerAccessStatus(
    { provider, cfg: configOrNone(params.cfg), ...(params.turnContext ? { turnContext: params.turnContext } : {}) },
    deps,
  );
  if (!status.ok) {
    return {
      provider: status.provider,
      connected: false,
      reason: status.reason,
      message: status.message ?? describeConnectionUnavailable(status.provider, status.reason),
      ...(status.poolName ? { poolName: status.poolName } : {}),
      ...(status.lacksKind ? { lacksKind: true as const } : {}),
    };
  }
  const refusal = liveCallEndpointRefusal(status.provider, providerEndpoint(status.provider, deps));
  return refusal
    ? { provider: status.provider, connected: true, liveCalls: false, liveCallsMessage: refusal }
    : { provider: status.provider, connected: true, liveCalls: true };
}

/** Every voice provider (the canon's, in its order) with whether its connection can serve voice now. */
export function voiceConnectionStatuses(
  params: { cfg?: PlayerOneConfig } & VoiceTurn = {},
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): VoiceConnectionStatus[] {
  const cfg = configOrNone(params.cfg);
  const turn = params.turnContext ? { turnContext: params.turnContext } : {};
  return VOICE_CALL_PROVIDERS.map((provider) => voiceConnectionStatus(provider, { cfg, ...turn }, deps));
}

/** The voice providers whose connection can serve voice now, in the canon's order. Never throws. */
export function connectedVoiceProviders(
  params: { cfg?: PlayerOneConfig } & VoiceTurn = {},
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): string[] {
  try {
    return voiceConnectionStatuses(params, deps)
      .filter((status) => status.connected)
      .map((status) => status.provider);
  } catch {
    return [];
  }
}

/**
 * The key and API root `provider`'s connection gives a voice call, or a
 * `VoiceConnectionError` with the seam's reason. `preferredProfile` names the
 * account a call already started on, so a reconnect stays on it while it can
 * serve (the seam's soft preference).
 */
export async function resolveVoiceConnection(
  provider: string,
  params: { cfg?: PlayerOneConfig; preferredProfile?: string } & ProviderAccessUse = {},
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<VoiceConnection> {
  const access = await resolveProviderAccess(
    {
      provider,
      cfg: configOrNone(params.cfg),
      preferredProfile: params.preferredProfile,
      kind: params.kind,
      onPurpose: params.onPurpose,
      automatic: params.automatic,
      // A row the operator allowed takes a kept-out key only if it cannot bill.
      ...(params.allowed ? { allowed: true } : {}),
      ...(params.modelId ? { modelId: params.modelId } : {}),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    },
    deps,
  );
  if (!access.ok) {
    throw new VoiceConnectionError(
      access.provider,
      access.reason,
      access.message,
      access.profileId,
      access.poolName,
      access.lacksKind,
    );
  }
  // Preserve `/v1` on proxied virtual-account transports instead of stripping it via `voiceApiRoot`.
  const baseUrl = access.fetch
    ? access.baseUrl?.trim().replace(/\/+$/, "") || undefined
    : voiceEndpoint(access.provider, access.baseUrl);
  return {
    provider: access.provider,
    apiKey: access.apiKey, // secret-scan-ok: the seam's key passed on, no literal
    profileId: access.profileId,
    ...(baseUrl ? { baseUrl } : {}),
    ...(access.wireModelId ? { wireModelId: access.wireModelId } : {}),
    ...(access.fetch ? { fetch: access.fetch } : {}),
  };
}

/**
 * The public API root each voice provider's live calls go to. The voice-bot
 * builds its socket URLs to these hosts itself, so a live call runs only on a
 * connection whose endpoint is this one (or names none).
 */
const LIVE_CALL_ROOTS: Readonly<Record<string, string>> = {
  openai: "https://api.openai.com",
  elevenlabs: "https://api.elevenlabs.io",
  xai: "https://api.x.ai",
};

/**
 * Why `provider`'s connection, at `baseUrl`, serves no live call, or undefined
 * when it can. A connection with an endpoint of its own (a gateway or a proxy)
 * holds a key for that endpoint, and a live call would send it to the
 * provider's public host instead, so that connection takes no live call. The
 * one rule both the call and `voice.connections` read, so the Voice pages say
 * what a call would.
 */
export function liveCallEndpointRefusal(provider: string, baseUrl: string | undefined): string | undefined {
  const root = LIVE_CALL_ROOTS[provider];
  if (!root || !baseUrl?.trim() || voiceApiRoot(baseUrl) === root) {
    return undefined;
  }
  const name = connectionProviderName(provider);
  return `${name}'s connection names an endpoint of its own, and live calls reach ${name} only at its public address, so its key is not sent there. Live calls need ${name} connected without an endpoint of its own on the Accounts page (Admin → Accounts & Pools).`;
}

/** The connection, or a `VoiceConnectionError` (`unavailable`) when it serves no live call. */
function requireLiveCallEndpoint(connection: VoiceConnection): VoiceConnection {
  const refusal = liveCallEndpointRefusal(connection.provider, connection.baseUrl);
  if (!refusal) {
    return connection;
  }
  throw new VoiceConnectionError(connection.provider, "unavailable", refusal);
}

/**
 * How a live call's account is chosen (routing experience): for live calls,
 * and `automatic` when the Live calls list chose the provider by itself, so a
 * key kept out of live calls never serves it. A provider named on purpose (a
 * request, an agent's own voice, fast voice, the call a reconnect or the
 * voice-bot's start continues) may take one when no other key can serve. A
 * row the operator allowed, which the list chose, takes a kept-out key only
 * if that key cannot bill (`allowed`).
 */
export function liveCallUse(automatic: boolean, allowed = false): ProviderAccessUse {
  return automatic
    ? { kind: "live-voice", automatic: true, onPurpose: false, ...(allowed ? { allowed: true } : {}) }
    : { kind: "live-voice", automatic: false, onPurpose: true };
}

/** The connection each direction of a live call runs on; a direction not asked for is absent. */
export type VoiceCallConnections = { stt?: VoiceConnection; tts?: VoiceConnection };

/**
 * The connections a live call listens (`sttProvider`) and speaks
 * (`ttsProvider`) on, or a `VoiceConnectionError` for the first that cannot
 * serve. `sttCredentialId` and `ttsCredentialId` name the account a call
 * started on, preferred while it can serve; one provider for both directions
 * is resolved once. A connection with an endpoint of its own does not serve a
 * live call (`requireLiveCallEndpoint`).
 */
export async function resolveVoiceCallConnections(
  params: {
    sttProvider?: string;
    ttsProvider?: string;
    sttCredentialId?: string;
    ttsCredentialId?: string;
    /** How each direction's provider was chosen (`kind: "live-voice"`); absent, every account is read as before. */
    sttUse?: ProviderAccessUse;
    ttsUse?: ProviderAccessUse;
    cfg?: PlayerOneConfig;
    /** The turn the call serves, both directions alike: who started it and who speaks on it (T-1207). */
    turnContext?: TurnContextInput;
  },
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<VoiceCallConnections> {
  const cfg = configOrNone(params.cfg);
  const turn = params.turnContext ? { turnContext: params.turnContext } : {};
  const sttProvider = params.sttProvider?.trim().toLowerCase();
  const ttsProvider = params.ttsProvider?.trim().toLowerCase();
  const sttPreferred = params.sttCredentialId?.trim() || undefined;
  const ttsPreferred = params.ttsCredentialId?.trim() || undefined;
  const stt = sttProvider
    ? requireLiveCallEndpoint(
        await resolveVoiceConnection(
          sttProvider,
          { ...params.sttUse, ...turn, cfg, preferredProfile: sttPreferred },
          deps,
        ),
      )
    : undefined;
  // One account serves both directions only when both were chosen alike: a speech provider the list chose by itself
  // never takes the account a provider named on purpose may use.
  const sameUse = Boolean(params.sttUse?.automatic) === Boolean(params.ttsUse?.automatic);
  const tts = !ttsProvider
    ? undefined
    : stt && sameUse && ttsProvider === sttProvider && (!ttsPreferred || ttsPreferred === stt.profileId)
      ? stt
      : requireLiveCallEndpoint(
          await resolveVoiceConnection(
            ttsProvider,
            { ...params.ttsUse, ...turn, cfg, preferredProfile: ttsPreferred },
            deps,
          ),
        );
  return { ...(stt ? { stt } : {}), ...(tts ? { tts } : {}) };
}

/**
 * What a live call hands the voice-bot: each direction's key and the account
 * it came from (`sttCredentialId` and `ttsCredentialId`, the names the
 * voice-bot reads). The voice-bot builds its own socket URLs to the provider's
 * public hosts, so no endpoint is sent (an HTTP root there would break them),
 * and a connection with an endpoint of its own never reaches here.
 */
export type VoiceCallKeys = {
  sttCredentialId?: string;
  sttApiKey?: string;
  ttsCredentialId?: string;
  ttsApiKey?: string;
};

export function voiceCallKeys(connections: VoiceCallConnections): VoiceCallKeys {
  const { stt, tts } = connections;
  return {
    ...(stt ? { sttCredentialId: stt.profileId, sttApiKey: stt.apiKey } : {}), // secret-scan-ok: the seam's key passed on
    ...(tts ? { ttsCredentialId: tts.profileId, ttsApiKey: tts.apiKey } : {}), // secret-scan-ok: the seam's key passed on
  };
}
