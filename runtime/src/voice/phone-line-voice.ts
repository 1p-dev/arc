/**
 * Whether a self-hosted phone line (the voice-call plugin: Twilio, Telnyx, Plivo) may take a call, by the voice
 * accounts its callers may use (T-1207, "Other people's use covers side calls"). A caller's turn is outside, whatever
 * number calls (Mai, D-1206, 7 Dec 11:50, ruling 1): `CALLER_TURN_CONTEXT`. When the line streams, it listens on OpenAI's
 * Realtime transcription and speaks on a speech provider that can speak on a call; when every account one direction
 * needs is off for other people, the call is refused at its start with the carrier's own declined-call message, and
 * the operator gets one notice naming the accounts to turn on for each direction.
 *
 * Only a refusal by an account's own switch refuses a call here: a provider that is not connected at all leaves the
 * line as it was (no stream, the carrier's own voice), as before this rule. Provider ids stay out: the speech providers
 * that can speak on a call say so themselves (`synthesizeTelephony`), and the listening provider is the plugin's.
 */

import {
  accountUseRefusalOfReason,
  providerAccessStatus,
  type ProviderAccessStatus,
} from "../agents/providers/provider-access.js";
import { readAccountPool } from "../agents/routing/pools-store.js";
import { openRoutingStoreHandle } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type TurnUseContext, turnUseContext } from "../sessions/turn-use-context.js";
import { getSpeechProvider } from "../tts/provider-registry.js";
import { readSpeechOrder } from "../tts/tts.js";

const log = createSubsystemLogger("voice/phone-line");

/** A caller's turn: outside, attended (a person on the line), whatever number calls. */
export const CALLER_TURN_CONTEXT: TurnUseContext = Object.freeze(turnUseContext({ origin: "phone", passedOn: true }));

/** What a line's call needs of Arc's voice accounts: the provider it listens on, and whether it speaks on one. */
export type PhoneLineVoiceNeeds = { listeningProvider?: string; speaking: boolean };

export type PhoneLineVoiceAnswer =
  | { refused: false }
  | {
      refused: true;
      /** The sentences naming each refused account, per direction; one direction may be empty. */
      listening: string[];
      speaking: string[];
      /** The operator's notice. */
      notice: string;
    };

export type PhoneLineVoiceDeps = {
  status: (params: { provider: string; cfg?: PlayerOneConfig; turnContext: TurnUseContext }) => ProviderAccessStatus;
  /** The speech providers, first to last, a caller's call may speak on now, and those that can speak on a call. */
  speech: (cfg: PlayerOneConfig) => { serving: string[]; callCapableConnections: string[] };
  notify: (message: string) => Promise<unknown>;
};

/** The turn refusal of a provider for a caller, as its sentence, or undefined when it serves or is refused otherwise. */
function turnRefusal(status: ProviderAccessStatus): string | undefined {
  if (status.ok || accountUseRefusalOfReason(status.reason) === undefined) {
    return undefined;
  }
  return status.message;
}

function productionDeps(): PhoneLineVoiceDeps {
  return {
    status: (params) => providerAccessStatus(params),
    speech: (cfg) => {
      const order = readSpeechOrder(cfg, { turnContext: CALLER_TURN_CONTEXT });
      const canCall = (id: string) => Boolean(getSpeechProvider(id, cfg)?.synthesizeTelephony);
      return {
        serving: order.candidates.filter(canCall),
        callCapableConnections: order.providers.flatMap((provider) =>
          provider.synthesizeTelephony && provider.connection ? [provider.connection] : [],
        ),
      };
    },
    notify: async (message) =>
      (await import("../channels/operator/registry.js")).notifyOperator({
        message,
        source: { kind: "agent", agentId: "system" },
        urgency: "normal",
      }),
  };
}

/** The notices already rung in this gateway's run, by their text: one per set of refused accounts. */
const rung = new Set<string>();

/** Test seam: forget the notices rung. */
export function resetPhoneLineVoiceNotices(): void {
  rung.clear();
}

/**
 * Whether a caller's call may start on this line, and when it may not, the sentences naming the accounts to turn on.
 * A refusal rings the operator's notice once for its set of accounts (again only when the set changes).
 */
export function phoneLineVoiceRefusal(
  params: { cfg: PlayerOneConfig } & PhoneLineVoiceNeeds,
  deps: PhoneLineVoiceDeps = productionDeps(),
): PhoneLineVoiceAnswer {
  const listening: string[] = [];
  if (params.listeningProvider) {
    const refusal = turnRefusal(
      deps.status({ provider: params.listeningProvider, cfg: params.cfg, turnContext: CALLER_TURN_CONTEXT }),
    );
    if (refusal) {
      listening.push(refusal);
    }
  }
  const speaking: string[] = [];
  if (params.speaking) {
    const speech = deps.speech(params.cfg);
    if (speech.serving.length === 0) {
      for (const provider of new Set(speech.callCapableConnections)) {
        const refusal = turnRefusal(deps.status({ provider, cfg: params.cfg, turnContext: CALLER_TURN_CONTEXT }));
        if (refusal) {
          speaking.push(refusal);
        }
      }
    }
  }
  if (listening.length === 0 && speaking.length === 0) {
    return { refused: false };
  }
  const notice = [
    "A call to the phone line was refused: no voice account may serve callers.",
    ...(listening.length > 0 ? [`To listen, turn on one of these for other people's use: ${listening.join(" ")}`] : []),
    ...(speaking.length > 0 ? [`To speak, turn on one of these for other people's use: ${speaking.join(" ")}`] : []),
  ].join("\n");
  if (!rung.has(notice)) {
    rung.add(notice);
    deps.notify(notice).catch((error: unknown) => {
      // Rung again for the next refused call.
      rung.delete(notice);
      log.warn(`evt=phone_line_voice_notice_failed error=${error instanceof Error ? error.message : String(error)}`);
    });
  }
  log.info(`evt=phone_line_call_refused listening=${listening.length} speaking=${speaking.length}`);
  return { refused: true, listening, speaking, notice };
}

/** Whether an account pool is on this install, or the pools could not be read to say. */
export type PhoneLinePoolState = "present" | "missing" | "unreadable";

export type PhoneLinePoolDeps = {
  poolState: (poolId: string) => PhoneLinePoolState;
  notify: (message: string) => Promise<unknown>;
};

/** A routing store that failed to open reads as no pool at all, so it is asked first: "missing" must mean missing. */
function readPoolState(poolId: string): PhoneLinePoolState {
  try {
    if (!openRoutingStoreHandle()) {
      return "unreadable";
    }
    return readAccountPool(poolId) ? "present" : "missing";
  } catch {
    return "unreadable";
  }
}

const poolNoticesRung = new Set<string>();

/** Test seam: forget the pool notices rung. */
export function resetPhoneLinePoolNotices(): void {
  poolNoticesRung.clear();
}

/**
 * The account pool a self-hosted phone line's replies pay from: the pool its settings name when it is on this install.
 *
 * A line that names no pool, or one that is not here, still answers its call, on the Default Pool: a live call is never
 * refused or dropped for this. A line that names no pool is the ordinary case and stays quiet: one log line per line.
 * A line that names a pool that is not here is a mistake: a log line each time, and the operator is told once per line
 * and pool, naming the line and the fix. When the pools cannot be read at all, the call is answered on Default too, with
 * a log line each time and a notice once per line and pool that says the pools could not be read, not that one is
 * missing.
 */
export function resolvePhoneLinePool(
  params: { line: string; poolId?: string },
  deps: PhoneLinePoolDeps = {
    poolState: readPoolState,
    notify: async (message) =>
      (await import("../channels/operator/registry.js")).notifyOperator({
        message,
        source: { kind: "agent", agentId: "system" },
        urgency: "normal",
      }),
  },
): string | undefined {
  const poolId = params.poolId?.trim();
  if (!poolId) {
    const key = `${params.line}\u0000(unset)`;
    if (!poolNoticesRung.has(key)) {
      poolNoticesRung.add(key);
      log.info(`evt=voice-call.pool-unknown line=${params.line} pool=(unset) fallback=default`);
    }
    return undefined;
  }
  const state = deps.poolState(poolId);
  if (state === "present") {
    return poolId;
  }
  if (state === "unreadable") {
    log.warn(`evt=voice-call.pool-unreadable line=${params.line} pool=${poolId} fallback=default`);
    notifyOnce(
      deps,
      `${params.line}\u0000${poolId}\u0000unreadable`,
      `The account pools couldn't be read, so calls on the phone line ${params.line} are answered on the Default Pool instead of "${poolId}". Nothing needs changing in the line's settings; calls go back to "${poolId}" once the pools can be read again.`,
    );
    return undefined;
  }
  log.warn(`evt=voice-call.pool-unknown line=${params.line} pool=${poolId} fallback=default`);
  notifyOnce(
    deps,
    `${params.line}\u0000${poolId}`,
    `The phone line ${params.line} is set to pay from the account pool "${poolId}", which does not exist, so its calls are answered on the Default Pool. To fix it, set responsePoolId in the voice-call plugin's config to an existing pool.`,
  );
  return undefined;
}

function notifyOnce(deps: PhoneLinePoolDeps, key: string, message: string): void {
  if (poolNoticesRung.has(key)) {
    return;
  }
  poolNoticesRung.add(key);
  deps.notify(message).catch((error: unknown) => {
    // Rung again on the next call.
    poolNoticesRung.delete(key);
    log.warn(`evt=voice-call.pool-notice-failed error=${error instanceof Error ? error.message : String(error)}`);
  });
}
