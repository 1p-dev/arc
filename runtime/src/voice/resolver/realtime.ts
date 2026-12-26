import { accountUseRefusalOfReason, type ProviderAccessReason } from "../../agents/providers/provider-access.js";
import { describeKindDrop, type KindOrder, type KindRow } from "../../agents/routing/kind-resolver.js";
import { splitKindKey } from "../../agents/routing/kind-sources.js";
import type { TurnContextInput } from "../../agents/turn-use-scope.js";
import {
  FAST_VOICE_PROVIDER,
  NO_VOICE_BOT_CAPABILITIES,
  REALTIME_DEFAULT_VOICE,
  REALTIME_PROVIDER_CAPABILITY,
  realtimeCallProviders,
  realtimeVoicesFor,
  type VoiceBotSupports,
} from "../../canon/voice-speech-models.js";
import { curatedKindModel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AgentVoiceConfig } from "../config.js";
import { realtimeKindOrder } from "../realtime-kind.js";
import type { VoicePassedBy } from "./answer.js";
import { dropWords } from "./passed-by.js";

/**
 * The rule that runs a call realtime (voice routing plan, section 02): the call mode, the agent's own (`callMode`,
 * which took the place of the Fast voice switch, `realtimeMode`), else the installation's (`agents.defaults.callMode`,
 * chained unless set); a call whose mode is realtime with no row that can serve runs chained. The agent's mode is its
 * own setting, and the installation's the operator's, so either is the operator's choice under the billing consent
 * guard (Frank, 2026-11-16): the call runs on the row's connection as named.
 *
 * Which row, highest first: the agent's own Realtime with (`realtimeProvider`), that provider's row; else the agent's
 * own voice's provider's row (its own voice outranks the lists, as on a chained call); else the Realtime list's first
 * row that can serve (`realtime-kind.ts`). The first two bring their provider's pick into the order for this agent's
 * calls even while it is below the line, under the same account and consent rules. A Realtime with whose provider has no
 * row that can serve now (not connected, not run by the connected voice service, turned off or kept out) leaves the
 * call to the next level, and the answer says why. Realtime with is the operator's own choice, as the agent's voice is.
 *
 * Read once, when a call starts; realtime-mode.ts builds the session it then runs (instructions, tools, opening,
 * context) from this choice.
 */
export type RealtimeCallChoice = {
  /** The provider the row is on: OpenAI, or xAI on a voice-bot that runs it. */
  provider: string;
  model: string;
  voice: string;
  /**
   * The level that chose the row: the agent's own Realtime with (`agent`), else who made the call realtime, the
   * agent's own call mode (`call-mode`) or the installation's (`config`), whose Realtime list (or the agent's own
   * voice's provider) gave the row.
   */
  decidedBy: "agent" | "call-mode" | "config";
  /** The provider the agent's Realtime with names, when it cannot serve now and the call runs as Default: why. */
  passedBy?: VoicePassedBy;
};

/** A call's mode: realtime (one speech-to-speech model) or chained (listening, thinking and speaking apart). */
export type CallMode = "chained" | "realtime";

/** A Realtime list order for the connected providers; tests hand in their own. */
type RealtimeOrder = (connected: readonly string[]) => KindOrder;

/**
 * The agent's own call mode: its `callMode`, else, for a voice file written before it, its Fast voice switch
 * (`realtimeMode` true is realtime; off or absent names none). Undefined: the installation's default decides.
 */
export function agentCallMode(agentVoice: AgentVoiceConfig | null | undefined): CallMode | undefined {
  if (agentVoice?.callMode === "realtime" || agentVoice?.callMode === "chained") {
    return agentVoice.callMode;
  }
  return agentVoice?.realtimeMode === true ? "realtime" : undefined;
}

/** The mode a call of this agent runs in, and who chose it: the agent's own, else the installation's (chained unset). */
export function callModeOf(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
): { mode: CallMode; decidedBy: "agent" | "config" } {
  const own = agentCallMode(agentVoice);
  if (own) {
    return { mode: own, decidedBy: "agent" };
  }
  return { mode: cfg?.agents?.defaults?.callMode === "realtime" ? "realtime" : "chained", decidedBy: "config" };
}

/** The provider the agent's own Realtime with names (`realtimeProvider`); undefined is Default. */
export function realtimeWithProvider(agentVoice: AgentVoiceConfig | null | undefined): string | undefined {
  return agentVoice?.realtimeProvider?.trim().toLowerCase() || undefined;
}

/** Whether this agent's calls run realtime now: its call mode says so and a Realtime row can serve. */
export function realtimeVoiceEnabled(
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  cfg?: PlayerOneConfig,
): boolean {
  return realtimeCallChoice(cfg, agentVoice, connectedProviders) !== undefined;
}

/** The voices a realtime row speaks: the catalogue row's for `model`, else those of the provider's realtime pick. */
function rowVoices(provider: string, model?: string): string[] {
  const row = model ? curatedKindModel("realtime", provider, model) : undefined;
  return [...(row?.voices ?? realtimeVoicesFor(provider) ?? [])];
}

/**
 * The voice a realtime call on `provider` (its `model` row) speaks with: the agent's Realtime with voice when it names
 * this provider and the model lists it, else the agent's own voice on this provider when the model lists it, else the
 * provider's default voice (`REALTIME_DEFAULT_VOICE`), else (should the row not list the default) the row's first.
 */
export function realtimeVoiceFor(
  agentVoice: AgentVoiceConfig | null | undefined,
  provider: string = FAST_VOICE_PROVIDER,
  model?: string,
): string {
  const voices = rowVoices(provider, model);
  const listed = (voice: string | undefined) => {
    const id = voice?.trim().toLowerCase();
    return id && voices.includes(id) ? id : undefined;
  };
  const named = realtimeWithProvider(agentVoice) === provider ? listed(agentVoice?.realtimeVoice) : undefined;
  const own = agentVoice?.ttsProvider?.trim().toLowerCase() === provider ? listed(agentVoice.ttsVoiceId) : undefined;
  if (named ?? own) {
    return (named ?? own) as string;
  }
  const fallback = REALTIME_DEFAULT_VOICE[provider] ?? REALTIME_DEFAULT_VOICE[FAST_VOICE_PROVIDER];
  return voices.length === 0 || voices.includes(fallback) ? fallback : voices[0];
}

/** The Realtime list's order for this agent's calls, with `lead`'s pick brought into it (realtime-kind `ownProvider`). */
function orderWith(
  cfg: PlayerOneConfig | undefined,
  supports: VoiceBotSupports,
  lead: string | undefined,
  turnContext?: TurnContextInput,
): RealtimeOrder {
  return (connected) =>
    realtimeKindOrder({
      cfg,
      connected,
      supports,
      ...(lead ? { ownProvider: lead } : {}),
      ...(turnContext ? { turnContext } : {}),
    });
}

/** Why a provider the agent's Realtime with names has no row that can serve now, in a few words. */
function whyCannotServe(
  provider: string,
  connected: readonly string[],
  order: KindOrder,
  supports: VoiceBotSupports,
): string {
  if (!realtimeCallProviders(supports).includes(provider)) {
    return Object.hasOwn(REALTIME_PROVIDER_CAPABILITY, provider)
      ? "the voice service does not run its realtime calls"
      : "it runs no realtime calls";
  }
  if (!connected.includes(provider)) {
    return "its connection cannot serve voice now";
  }
  const drops = order.passedOver.filter((entry) => entry.row.provider === provider);
  // A row offered only on purpose reads as blocked; the pick's own reason (off, kept out) says more.
  const drop = drops.find((entry) => entry.drop !== "model_not_routable") ?? drops[0];
  if (!drop) {
    return "no row of it on the Realtime list can serve";
  }
  // A row refused for this turn's use (T-1207) reads in the voice lists' own words, which the explanation words for
  // its reader (`passedByForReader`), never as the raw reason.
  return drop.drop === "provider_unavailable" && accountUseRefusalOfReason(drop.detail as ProviderAccessReason)
    ? dropWords(drop, "realtime calls")
    : describeKindDrop(drop);
}

/**
 * The realtime model, provider and voice a call on this agent runs on, or undefined when it runs chained: its call
 * mode is realtime (the agent's, else the installation's) and a row can serve (the order `RealtimeCallChoice` gives,
 * fixed for the call). `supports` is what the connected voice-bot announced: which providers' rows it can run.
 * `turnContext` is the call's turn, for a caller not in its scope: its account pool judges the rows.
 */
export function realtimeCallChoice(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  order?: RealtimeOrder,
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
  turnContext?: TurnContextInput,
): RealtimeCallChoice | undefined {
  const mode = callModeOf(cfg, agentVoice);
  if (mode.mode !== "realtime") {
    return undefined;
  }
  const orderFor = (lead: string | undefined) =>
    (order ?? orderWith(cfg, supports, lead, turnContext))(connectedProviders);
  const choose = (row: KindRow | undefined, decidedBy: RealtimeCallChoice["decidedBy"]) => {
    const split = row ? splitKindKey(row.key) : undefined;
    return split
      ? {
          provider: split.provider,
          model: split.model,
          voice: realtimeVoiceFor(agentVoice, split.provider, split.model),
          decidedBy,
        }
      : undefined;
  };

  const named = realtimeWithProvider(agentVoice);
  let passedBy: VoicePassedBy | undefined;
  if (named) {
    const namedOrder = orderFor(named);
    const chosen = choose(
      namedOrder.candidates.find((candidate) => candidate.provider === named),
      "agent",
    );
    if (chosen) {
      return chosen;
    }
    passedBy = { key: named, why: whyCannotServe(named, connectedProviders, namedOrder, supports) };
  }

  // Default: the agent's own voice provider's row, else the list's first.
  const own = agentVoice?.ttsProvider?.trim().toLowerCase() || undefined;
  const candidates = orderFor(own).candidates;
  const chosen = choose(
    (own ? candidates.find((candidate) => candidate.provider === own) : undefined) ?? candidates[0],
    mode.decidedBy === "agent" ? "call-mode" : "config",
  );
  return chosen ? { ...chosen, ...(passedBy ? { passedBy } : {}) } : undefined;
}

/** A provider an agent's Realtime with can name now, with the row its calls would run on and that row's voices. */
export type RealtimeWithOption = {
  provider: string;
  model: string;
  /** The catalogue's name for the model, where it has one. */
  modelName?: string;
  voices: string[];
  /** The voice this agent's call there speaks with when Realtime with names none (its own, else the provider's). */
  defaultVoice: string;
};

/**
 * What an agent's Realtime with can name now: each provider of the Realtime list whose row would serve a call that
 * names it, the same rule `realtimeCallChoice` applies, so a page offers only what a call would run on. The rows do not
 * depend on the agent (a named provider brings its own pick into the order); the default voice does, since a call
 * naming no voice speaks the agent's own there when the model lists it.
 */
export function realtimeWithOptions(
  cfg: PlayerOneConfig | undefined,
  agentVoice: AgentVoiceConfig | null | undefined,
  connectedProviders: readonly string[],
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
  order?: RealtimeOrder,
): RealtimeWithOption[] {
  // The voice a call takes when Realtime with names a provider and no voice.
  const unnamedVoice = agentVoice ? { ...agentVoice, realtimeVoice: undefined } : null;
  return realtimeCallProviders(supports).flatMap((provider) => {
    const row = (order ?? orderWith(cfg, supports, provider))(connectedProviders).candidates.find(
      (candidate) => candidate.provider === provider,
    );
    const split = row ? splitKindKey(row.key) : undefined;
    if (!split) {
      return [];
    }
    const name = curatedKindModel("realtime", provider, split.model)?.name;
    return [
      {
        provider,
        model: split.model,
        ...(name ? { modelName: name } : {}),
        voices: rowVoices(provider, split.model),
        defaultVoice: realtimeVoiceFor(unnamedVoice, provider, split.model),
      },
    ];
  });
}
