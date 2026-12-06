/**
 * Transcriber routing for live composer dictation.
 *
 * Account rule (D-1206 + lead review gate):
 * - Live dictation uses ONLY providers in the operator's Listening on calls
 *   routable order (`callListeningKindOrder`), never picking a paid live
 *   transcriber automatically outside that list.
 * - Each candidate resolves through `resolveVoiceCallConnections` with
 *   `liveCallUse(true, allowed)`, which enforces both the account's live-voice
 *   permission and `liveCallEndpointRefusal`.
 * - `assertDictationAccountUse` is the single seam for the Use in Arc account
 *   switch (`accountUseRefusal` from #1020 once merged).
 * - If no live Listening on calls provider is usable, dictation falls back to
 *   the file-transcription chain (`transcriptionChain`, which puts included
 *   Player One Voice Whisper first) in short voiced chunks.
 */

import { connectionProviderName } from "../../agents/providers/provider-access-message.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { RECORDING_TRANSCRIBER_REFUSAL, type RecordingTranscriber } from "../../media-understanding/recording-transcriber.js";
import { callListeningKindOrder } from "../call-listening-kind.js";
import {
  connectedVoiceProviders,
  liveCallUse,
  resolveVoiceCallConnections,
  type VoiceConnection,
} from "../connection.js";
import { transcriptionChain } from "../resolver/transcription.js";

export interface LiveDictationCandidate {
  provider: string;
  providerName: string;
  model: string;
  allowed: boolean;
  connection: VoiceConnection;
}

export interface DictationRoutePlan {
  liveCandidates: LiveDictationCandidate[];
  chunkedChain: RecordingTranscriber[];
  /** Non-empty when live candidates existed in Listening on calls but every one failed account resolution. */
  liveRefusals: string[];
}

export interface DictationRoutingDeps {
  callListeningOrder?: typeof callListeningKindOrder;
  connectedProviders?: typeof connectedVoiceProviders;
  resolveCallConnections?: typeof resolveVoiceCallConnections;
  resolveTranscriptionChain?: typeof transcriptionChain;
  /**
   * Account-use gate seam for Use in Arc (`accountUseRefusal`, PR #1020).
   * Returns a refusal message if the account is switched off in Arc, else undefined.
   */
  accountUseRefusal?: (profileId: string) => string | undefined;
}

/**
 * Single call site for the Use in Arc account switch (`accountUseRefusal` once #1020 lands).
 * Returning a non-empty string skips the candidate so an account switched off in Arc is
 * never used for live dictation.
 */
export function checkDictationAccountUse(
  profileId: string,
  check?: (profileId: string) => string | undefined,
): string | undefined {
  return check ? check(profileId) : undefined;
}

export function formatDictationProviderName(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "player-one-voice") {
    return "Player One Voice";
  }
  return connectionProviderName(normalized);
}

/**
 * Resolve ordered live dictation candidates strictly from Listening on calls,
 * plus the chunked file-transcription fallback chain.
 */
export async function resolveDictationRoutePlan(
  params: { cfg: PlayerOneConfig; agentId?: string },
  deps: DictationRoutingDeps = {},
): Promise<DictationRoutePlan> {
  const getOrder = deps.callListeningOrder ?? callListeningKindOrder;
  const getConnected = deps.connectedProviders ?? connectedVoiceProviders;
  const resolveConnections = deps.resolveCallConnections ?? resolveVoiceCallConnections;
  const getTranscriptionChain = deps.resolveTranscriptionChain ?? transcriptionChain;

  const connected = getConnected({ cfg: params.cfg });
  const order = getOrder({ cfg: params.cfg, connected });

  const liveCandidates: LiveDictationCandidate[] = [];
  const liveRefusals: string[] = [];

  for (const row of order.candidates) {
    const provider = row.provider;
    const model = row.key.slice(provider.length + 1);
    if (!model) {
      continue;
    }
    const allowed = order.routable.some((state) => state.row.key === row.key && state.decidedBy === "allowed");
    try {
      const connections = await resolveConnections({
        sttProvider: provider,
        sttUse: liveCallUse(true, allowed),
        cfg: params.cfg,
      });
      const connection = connections.stt;
      if (!connection) {
        continue;
      }
      const useRefusal = checkDictationAccountUse(connection.profileId, deps.accountUseRefusal);
      if (useRefusal) {
        liveRefusals.push(`${provider}: ${useRefusal}`);
        continue;
      }
      liveCandidates.push({
        provider,
        providerName: formatDictationProviderName(provider),
        model: connection.wireModelId || model,
        allowed,
        connection,
      });
    } catch (error) {
      liveRefusals.push(`${provider}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const chunkedChain = getTranscriptionChain(params.cfg, params.agentId ? { agentId: params.agentId } : {});
  return { liveCandidates, chunkedChain, liveRefusals };
}

export { RECORDING_TRANSCRIBER_REFUSAL };
