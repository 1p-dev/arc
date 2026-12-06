import { logKindRouteDecision } from "../../agents/routing/decision-log.js";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import { curatedKindProviders, curatedKindSuccessor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { callListeningKindOrder, chooseCallListening } from "../call-listening-kind.js";
import type { AgentVoiceConfig } from "../config.js";

/**
 * What a chained call listens with when nothing the call names says (voice routing plan, section 02): the agent's own
 * "listens with" (its listening provider, else the one provider its listening model belongs to), else Listening on
 * calls. Listening no longer follows speaking: an agent whose calls listened on its voice's provider keeps it as its
 * own setting, written once by the upgrade (call-answers-upgrade.ts).
 */

export type InferredListening = {
  provider: string | undefined;
  /** The row's model, when the list chose. */
  model?: string;
  /** The list chose it by itself: its account is chosen for live calls. */
  automatic: boolean;
  /** The list chose a row the operator allowed. */
  allowed?: true;
  decidedBy: "agent" | "list";
  /** The list's rows passed by on the way to it; absent when the list was not read. */
  passedOver?: KindOrder["passedOver"];
};

/** The call providers whose transcription rows name `model` (a current row or a superseded id). */
export function listeningProvidersForModel(model: string): string[] {
  const current = curatedKindProviders("transcription", model).filter((provider) =>
    VOICE_CALL_PROVIDERS.includes(provider),
  );
  if (current.length > 0) {
    return current;
  }
  return VOICE_CALL_PROVIDERS.filter(
    (provider) => curatedKindSuccessor("transcription", provider, model) !== undefined,
  );
}

export function inferListeningProvider(
  config: AgentVoiceConfig | null | undefined,
  connected: readonly string[],
  cfg: PlayerOneConfig | undefined,
  order: () => KindOrder = () => callListeningKindOrder({ cfg, connected }),
): InferredListening {
  const own = (provider: string): InferredListening => ({ provider, automatic: false, decidedBy: "agent" });
  const configured = config?.sttProvider?.trim().toLowerCase();
  if (configured) {
    return own(configured);
  }
  const model = config?.sttModel?.trim() ?? "";
  const byModel = model ? listeningProvidersForModel(model) : [];
  if (byModel.length === 1) {
    return own(byModel[0]);
  }
  const listed = order();
  logKindRouteDecision("call-listening", listed);
  const choice = chooseCallListening(listed);
  return {
    provider: choice?.provider,
    ...(choice ? { model: choice.model } : {}),
    automatic: choice !== undefined,
    ...(choice?.allowed ? { allowed: true as const } : {}),
    decidedBy: "list",
    passedOver: listed.passedOver,
  };
}

export interface DictationListeningCandidate {
  provider: string;
  model: string;
  allowed: boolean;
}

/**
 * Ordered live listening candidates from Listening on calls for live composer
 * dictation. Lives in `src/voice/resolver/` so every voice path reads and logs
 * the Listening on calls list through the single resolver.
 */
export function resolveDictationListeningCandidates(
  connected: readonly string[],
  cfg: PlayerOneConfig | undefined,
  order: () => KindOrder = () => callListeningKindOrder({ cfg, connected }),
): DictationListeningCandidate[] {
  const listed = order();
  logKindRouteDecision("call-listening", listed);
  const candidates: DictationListeningCandidate[] = [];
  for (const row of listed.candidates) {
    const model = row.key.slice(row.provider.length + 1);
    if (!model) {
      continue;
    }
    const allowed = listed.routable.some(
      (state) => state.row.key === row.key && state.decidedBy === "allowed",
    );
    candidates.push({ provider: row.provider, model, allowed });
  }
  return candidates;
}
