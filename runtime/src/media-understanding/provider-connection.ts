import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import { resolveProviderAccess } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { MediaUnderstandingSkipError } from "./errors.js";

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
 * reason as a value and the plain sentence naming the Providers page, so the
 * next entry in the chain runs and the decision says why.
 */

export type MediaConnection = { apiKey: string; baseUrl?: string };

export async function resolveMediaConnection(params: {
  providerId: string;
  cfg: PlayerOneConfig;
  entry: MediaUnderstandingModelConfig;
  agentDir?: string;
  /** The provider's transcriber runs on its voice key when it has no account (types.ts `transcribesOnVoiceKey`). */
  voiceKey?: boolean;
}): Promise<MediaConnection> {
  const pinned = params.entry.profile?.trim() || undefined;
  const access = await resolveProviderAccess({
    provider: params.providerId,
    cfg: params.cfg,
    agentDir: params.agentDir,
    // The account the entry names: `profile` pins it, `preferredProfile` prefers it. The seam chooses it
    // only when it is one of the provider's API-key accounts and can serve now (not switched off, not cooling down).
    preferredProfile: pinned ?? params.entry.preferredProfile,
  });
  if (access.ok && pinned && access.profileId !== pinned) {
    // A pinned account that cannot serve is the entry's failure, never a sibling account billed in its place.
    throw new MediaUnderstandingSkipError(
      "no-connection",
      `The account ${pinned} this entry names cannot serve now. Check it on the Providers page (Settings, Providers).`,
      "unavailable",
    );
  }
  if (access.ok) {
    return { apiKey: access.apiKey, ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}) }; // secret-scan-ok: the connection's key passed on
  }
  if (access.reason === "not-connected" && params.voiceKey && !pinned) {
    // ElevenLabs transcribes on the voice key store until voice moves onto the
    // connection (phase 6, which removes the store). The key is bound to the
    // host it was stored with. Read only here, so no other path loads the store.
    const { resolveVoiceTranscriptionKey } = await import("../voice/transcription-key.js");
    const voiceKey = await resolveVoiceTranscriptionKey(params.providerId);
    if (voiceKey) {
      return { apiKey: voiceKey.apiKey, ...(voiceKey.baseUrl ? { baseUrl: voiceKey.baseUrl } : {}) }; // secret-scan-ok: typed runtime value, not a literal secret
    }
  }
  const sentence = describeConnectionUnavailable(access.provider, access.reason);
  throw new MediaUnderstandingSkipError(
    "no-connection",
    // A transcriber that runs on its voice key until voice moves onto the connection (phase 6) has that way too.
    params.voiceKey && access.reason === "not-connected"
      ? `${sentence} Or add its voice key in voice setup.`
      : sentence,
    access.reason,
  );
}
