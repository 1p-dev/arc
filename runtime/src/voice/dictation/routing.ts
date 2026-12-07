/**
 * Transcriber routing for live composer dictation.
 *
 * Account rule (D-1206 + lead review gate):
 * - Live dictation uses ONLY providers in the operator's Listening on calls
 *   routable order (resolved through `src/voice/resolver/call-listening.ts`),
 *   never picking a paid live transcriber automatically outside that list.
 * - Each candidate resolves through `resolveVoiceCallConnections` with
 *   `liveCallUse(true, allowed)`, which enforces both the account's live-voice
 *   permission and `liveCallEndpointRefusal`.
 * - `checkDictationAccountUse` is the single seam for the Use in Arc account
 *   switch (`accountUseRefusal` in `agents/auth-profiles/account-use-refusal.ts`),
 *   enforcing both `not_used_in_arc` and `not_for_others` (via the turn's
 *   `TurnUseContext`) across live and chunked paths.
 * - If no live Listening on calls provider is usable, dictation falls back to
 *   the file-transcription chain (`transcriptionChain`, which puts included
 *   Player One Voice Whisper first) in short voiced chunks.
 */

import {
  type AccountUseStore,
  accountUseRefusal,
  accountUseRefusalMessage,
  everyAccountOffInArc,
} from "../../agents/auth-profiles/account-use-refusal.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { connectionProviderName } from "../../agents/providers/provider-access-message.js";
import type { AccountUseRefusal, AvailabilityContext } from "../../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  type RecordingTranscriber,
} from "../../media-understanding/recording-transcriber.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import {
  connectedVoiceProviders,
  liveCallUse,
  resolveVoiceCallConnections,
  type VoiceConnection,
} from "../connection.js";
import { resolveDictationListeningCandidates, type DictationListeningCandidate } from "../resolver/call-listening.js";
import { transcriptionChain } from "../resolver/transcription.js";

export interface LiveDictationCandidate {
  provider: string;
  providerName: string;
  model: string;
  allowed: boolean;
  connection: VoiceConnection;
}

export interface DictationAccountTarget {
  provider: string;
  profileId?: string;
}

export interface DictationAccountUseRefusal {
  provider: string;
  profileId?: string;
  reason: AccountUseRefusal;
  message: string;
}

export type DictationAccountUseCheck = (
  target: DictationAccountTarget,
  context?: AvailabilityContext,
) => DictationAccountUseRefusal | string | undefined;

export interface DictationRoutePlan {
  liveCandidates: LiveDictationCandidate[];
  chunkedChain: RecordingTranscriber[];
  /** Non-empty when live candidates existed in Listening on calls but failed account resolution. */
  liveRefusals: string[];
  /** Non-empty when chunked fallback rows were skipped by the account-use seam. */
  chunkedRefusals: string[];
  /** Structured account-use refusals (`not_used_in_arc`, `not_for_others`, etc.) across both paths. */
  accountRefusals: DictationAccountUseRefusal[];
}

export interface DictationRoutingDeps {
  resolveListeningCandidates?: (
    connected: readonly string[],
    cfg: PlayerOneConfig | undefined,
  ) => DictationListeningCandidate[];
  connectedProviders?: typeof connectedVoiceProviders;
  resolveCallConnections?: typeof resolveVoiceCallConnections;
  resolveTranscriptionChain?: typeof transcriptionChain;
  /**
   * Optional override for reading the auth-profile store (tests inject an in-memory store).
   * Defaults to `ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false })`.
   */
  authStore?: AccountUseStore | ((agentDir?: string) => AccountUseStore | undefined);
  /**
   * Optional override for the account-use gate seam (`checkDictationAccountUse`).
   * When omitted, `checkDictationAccountUse` calls `accountUseRefusal` directly against the auth store.
   */
  accountUseRefusal?: DictationAccountUseCheck;
}

function profilesForProvider(store: AccountUseStore, provider: string): string[] {
  return listProfilesForProvider({ version: 1, ...store }, provider);
}

function readAuthStore(dep: DictationRoutingDeps["authStore"], agentDir?: string): AccountUseStore | undefined {
  if (typeof dep === "function") {
    return dep(agentDir);
  }
  if (dep) {
    return dep;
  }
  try {
    return ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  } catch {
    return undefined;
  }
}

/**
 * Single call site for the Use in Arc account switch (`accountUseRefusal`).
 * Called on BOTH live Listening on calls candidates and chunked Transcription fallback rows.
 * Returning a refusal skips the candidate so an account switched off in Arc (or off for
 * other people's use on an outsider's turn) is never used for dictation.
 */
export function checkDictationAccountUse(
  target: DictationAccountTarget,
  options?:
    | DictationAccountUseCheck
    | {
        check?: DictationAccountUseCheck;
        store?: AccountUseStore;
        turnContext?: AvailabilityContext;
      },
): DictationAccountUseRefusal | undefined {
  const check = typeof options === "function" ? options : options?.check;
  const turnContext = typeof options === "function" ? undefined : options?.turnContext;
  if (check) {
    const custom = check(target, turnContext);
    if (!custom) {
      return undefined;
    }
    if (typeof custom === "string") {
      return {
        provider: target.provider,
        ...(target.profileId ? { profileId: target.profileId } : {}),
        reason: "not_used_in_arc",
        message: custom,
      };
    }
    return custom;
  }

  const store = typeof options === "function" ? undefined : options?.store;
  if (!store) {
    return undefined;
  }

  if (target.profileId) {
    const reason = accountUseRefusal(store, target.profileId, turnContext);
    if (!reason) {
      return undefined;
    }
    return {
      provider: target.provider,
      profileId: target.profileId,
      reason,
      message: accountUseRefusalMessage(store, target.profileId, reason),
    };
  }

  const profileIds = profilesForProvider(store, target.provider);
  if (profileIds.length === 0) {
    // Keyless/included transcribers (e.g. Player One Voice) or unset store: behave as before.
    return undefined;
  }

  let firstRefusal: { profileId: string; reason: AccountUseRefusal } | undefined;
  for (const profileId of profileIds) {
    const reason = accountUseRefusal(store, profileId, turnContext);
    if (!reason) {
      // At least one account for this provider is allowed for this turn.
      return undefined;
    }
    firstRefusal ??= { profileId, reason };
  }

  if (!firstRefusal) {
    return undefined;
  }
  const reason: AccountUseRefusal = everyAccountOffInArc(store, profileIds) ? "not_used_in_arc" : firstRefusal.reason;
  const refusedProfileId =
    reason === "not_used_in_arc"
      ? (profileIds.find((id) => accountUseRefusal(store, id) === "not_used_in_arc") ?? firstRefusal.profileId)
      : firstRefusal.profileId;
  return {
    provider: target.provider,
    profileId: refusedProfileId,
    reason,
    message: accountUseRefusalMessage(store, refusedProfileId, reason),
  };
}

/**
 * When a provider has multiple stored accounts and some are refused for this turn
 * (for example, one account is off for other people's use while another is on),
 * pick the first allowed profile so `resolveVoiceCallConnections` prefers it.
 */
function preferredAllowedProfileForTurn(
  store: AccountUseStore | undefined,
  provider: string,
  turnContext: AvailabilityContext | undefined,
): string | undefined {
  if (!store || !turnContext) {
    return undefined;
  }
  const profileIds = profilesForProvider(store, provider);
  if (profileIds.length < 2) {
    return undefined;
  }
  const hasRefused = profileIds.some((id) => accountUseRefusal(store, id, turnContext) !== undefined);
  if (!hasRefused) {
    return undefined;
  }
  return profileIds.find((id) => accountUseRefusal(store, id, turnContext) === undefined);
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
  params: { cfg: PlayerOneConfig; agentId?: string; agentDir?: string; turnContext?: TurnUseContext },
  deps: DictationRoutingDeps = {},
): Promise<DictationRoutePlan> {
  const getCandidates = deps.resolveListeningCandidates ?? resolveDictationListeningCandidates;
  const getConnected = deps.connectedProviders ?? connectedVoiceProviders;
  const resolveConnections = deps.resolveCallConnections ?? resolveVoiceCallConnections;
  const getTranscriptionChain = deps.resolveTranscriptionChain ?? transcriptionChain;
  const store = readAuthStore(deps.authStore, params.agentDir);
  const checkOpts = { check: deps.accountUseRefusal, store, turnContext: params.turnContext };

  const connected = getConnected({ cfg: params.cfg });
  const orderedCandidates = getCandidates(connected, params.cfg);

  const liveCandidates: LiveDictationCandidate[] = [];
  const liveRefusals: string[] = [];
  const accountRefusals: DictationAccountUseRefusal[] = [];

  for (const row of orderedCandidates) {
    const { provider, model, allowed } = row;
    const preRefusal = checkDictationAccountUse({ provider }, checkOpts);
    if (preRefusal) {
      liveRefusals.push(`${provider}: ${preRefusal.message}`);
      accountRefusals.push(preRefusal);
      continue;
    }
    try {
      const preferredProfile = preferredAllowedProfileForTurn(store, provider, params.turnContext);
      const connections = await resolveConnections({
        sttProvider: provider,
        sttUse: liveCallUse(true, allowed),
        ...(preferredProfile ? { sttCredentialId: preferredProfile } : {}),
        cfg: params.cfg,
      });
      const connection = connections.stt;
      if (!connection) {
        continue;
      }
      const useRefusal = checkDictationAccountUse({ provider, profileId: connection.profileId }, checkOpts);
      if (useRefusal) {
        liveRefusals.push(`${provider}: ${useRefusal.message}`);
        accountRefusals.push(useRefusal);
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

  const rawChunkedChain = getTranscriptionChain(params.cfg, params.agentId ? { agentId: params.agentId } : {});
  const chunkedChain: RecordingTranscriber[] = [];
  const chunkedRefusals: string[] = [];
  for (const row of rawChunkedChain) {
    const useRefusal = checkDictationAccountUse({ provider: row.provider }, checkOpts);
    if (useRefusal) {
      chunkedRefusals.push(`${row.provider}: ${useRefusal.message}`);
      accountRefusals.push(useRefusal);
      continue;
    }
    chunkedChain.push(row);
  }
  return { liveCandidates, chunkedChain, liveRefusals, chunkedRefusals, accountRefusals };
}

export { RECORDING_TRANSCRIBER_REFUSAL };
