import { describeAccessRefusal } from "../agents/providers/provider-access-message.js";
import { providerAccessStatus, resolveProviderAccess } from "../agents/providers/provider-access.js";
import { currentTurnUseScope, effectiveTurnUseContext } from "../agents/turn-use-scope.js";
import {
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  resolvePlayerOneVoiceProxyConfig,
} from "../canon/player-one-voice.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { MediaUnderstandingSkipError } from "./errors.js";
import { checkPlayerOneVoiceProxyCooldown, resolvePlayerOneVoiceProxyBearer } from "./player-one-voice-provider.js";

/**
 * The key and endpoint a media provider call (audio transcription, video
 * description) runs on: its provider's connection, through the provider
 * access seam, and nothing else (operator, 2026-11-12: "providers are
 * providers"; plan one-provider-connection, phase 5). No environment key list,
 * no inline config key, and no endpoint or header setting of media's own is
 * read: `tools.media.*.baseUrl` and `.headers` were retired
 * (config/retired-media-keys.ts), so a connection's key never reaches a host
 * the config chose. Image description is not here: it runs on a chat model
 * through chat's own dispatch (image.ts).
 *
 * A provider whose connection cannot serve is a skip carrying the seam's
 * reason as a value and the plain sentence naming the Accounts page, so the
 * next entry in the chain runs and the decision says why.
 */

export type MediaConnection = {
  apiKey: string;
  baseUrl?: string;
  wireModelId?: string;
  fetch?: typeof fetch;
};

export async function resolveMediaConnection(params: {
  providerId: string;
  cfg: PlayerOneConfig;
  entry: MediaUnderstandingModelConfig;
  agentDir?: string;
  /** The kind the call serves: an account kept out of it is passed over while another of the provider's may serve. */
  kind: "transcription" | "video-description";
  /**
   * The operator wrote the entry, or allowed its model for the kind: a kept-out account may serve it. Absent or false:
   * the kind's list chose it, and a provider with every account kept out is refused (`kept-out`), never billed.
   */
  onPurpose?: boolean;
  /** The list chose a row the operator allowed: a kept-out account serves it only if it cannot bill (Frank, 2026-11-16). */
  allowed?: boolean;
}): Promise<MediaConnection> {
  const pinned = params.entry.profile?.trim() || undefined;
  const normalizedProvider = params.providerId.trim().toLowerCase();
  const voiceProxy =
    normalizedProvider === PLAYER_ONE_VOICE_PROVIDER_ID ? resolvePlayerOneVoiceProxyConfig() : undefined;
  if (voiceProxy?.configured) {
    if (pinned && pinned !== PLAYER_ONE_VOICE_PROFILE_ID) {
      throw new MediaUnderstandingSkipError(
        "no-connection",
        currentTurnUseScope() !== undefined && effectiveTurnUseContext(undefined).outside
          ? "The account this entry names cannot serve now."
          : `The account ${pinned} this entry names cannot serve now. Check it on the Accounts page (Admin → Accounts & Pools).`,
        "unavailable",
      );
    }
    const status = providerAccessStatus({
      provider: params.providerId,
      cfg: params.cfg,
      agentDir: params.agentDir,
      kind: params.kind,
      ...(params.entry.model ? { modelId: params.entry.model } : {}),
    });
    if (!status.ok) {
      throw new MediaUnderstandingSkipError(
        "no-connection",
        describeAccessRefusal(status),
        status.reason,
        status.lacksKind,
      );
    }
    if (voiceProxy.ok) {
      checkPlayerOneVoiceProxyCooldown(voiceProxy.baseUrl);
    }
    const { baseUrl, bearer } = await resolvePlayerOneVoiceProxyBearer();
    return {
      apiKey: bearer, // secret-scan-ok: short-lived instance token for audience models
      baseUrl,
    };
  }
  const access = await resolveProviderAccess({
    provider: params.providerId,
    cfg: params.cfg,
    agentDir: params.agentDir,
    // The account the entry names: `profile` pins it, `preferredProfile` prefers it. The seam chooses it
    // only when it is one of the provider's API-key accounts and can serve now (not switched off, not cooling down).
    preferredProfile: pinned ?? params.entry.preferredProfile,
    kind: params.kind,
    ...(params.entry.model ? { modelId: params.entry.model } : {}),
    // An account the entry pins is the operator's on purpose, whatever its place for the kind; a row the list chose
    // by itself is automatic.
    ...(pinned || params.onPurpose
      ? { onPurpose: true }
      : { automatic: true, ...(params.allowed ? { allowed: true } : {}) }),
  });
  if (access.ok && pinned && access.profileId !== pinned) {
    // A pinned account that cannot serve is the entry's failure, never a sibling account billed in its place.
    // The pin is the operator's account id (it can hold an email): an outsider's turn, or an unknown one, is told the
    // reason only (T-1207 Done Gate).
    throw new MediaUnderstandingSkipError(
      "no-connection",
      currentTurnUseScope() !== undefined && effectiveTurnUseContext(undefined).outside
        ? "The account this entry names cannot serve now."
        : `The account ${pinned} this entry names cannot serve now. Check it on the Accounts page (Admin → Accounts & Pools).`,
      "unavailable",
    );
  }
  if (access.ok) {
    return {
      apiKey: access.apiKey, // secret-scan-ok: the connection's key passed on
      ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}),
      ...(access.wireModelId ? { wireModelId: access.wireModelId } : {}),
      ...(access.fetch ? { fetch: access.fetch } : {}),
    };
  }
  throw new MediaUnderstandingSkipError(
    "no-connection",
    describeAccessRefusal(access),
    access.reason,
    access.lacksKind,
  );
}
