/**
 * Whether a self-hosted phone line (the voice-call plugin: Twilio, Telnyx, Plivo) can listen and speak on a call, by the
 * voice accounts of the line's own account pool that its callers may use (T-1207, "Other people's use covers side
 * calls"). A caller's turn is outside, whatever number calls (Mai, D-1206, 7 Dec 11:50, ruling 1): `CALLER_TURN_CONTEXT`.
 * When the line streams, it listens on OpenAI's Realtime transcription and speaks on a speech provider that can speak on
 * a call.
 *
 * Two questions. Before a call is dialled, or answered on a line that can't tell its caller anything,
 * `phoneLineVoiceRefusal` counts only an account's own switch: a provider that is not connected leaves the line as it
 * was. Once a call has connected, `phoneLineVoiceLack` counts any reason, since a caller who can't be heard or answered
 * is told so. Provider ids stay out: the speech providers that can speak on a call say so themselves
 * (`synthesizeTelephony`), and the listening provider is the plugin's.
 */

import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { accountUseSubject } from "../agents/auth-profiles/account-use-refusal.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { connectionProviderName } from "../agents/providers/provider-access-message.js";
import {
  accountUseRefusalOfReason,
  providerAccessDepsForStore,
  providerAccessStatus,
  type ProviderAccessStatus,
  rowUse,
} from "../agents/providers/provider-access.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { currentTurnUseScope, runInTurnUseScope, withoutTurnUseScope } from "../agents/turn-use-scope.js";
import { accountUseRefusalSentence } from "../canon/account-use.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type TurnUseContext, turnUseContext } from "../sessions/turn-use-context.js";
import { getSpeechProvider } from "../tts/provider-registry.js";
import { readSpeechOrder } from "../tts/tts.js";
import { type PhoneLineProject, phoneLineProjectFix } from "./phone-line-project.js";
import { speechRowAllowed } from "./resolver/speech.js";

const log = createSubsystemLogger("voice/phone-line");

/** A caller's turn: outside, attended (a person on the line), whatever number calls. */
export const CALLER_TURN_CONTEXT: TurnUseContext = Object.freeze(turnUseContext({ origin: "phone", passedOn: true }));

/**
 * A caller's turn on a line: listening, thinking and speaking all pay from the pool the call was settled on
 * (`settlePhoneLinePool`). With none it is the Default Pool, named here so that pool's own switches are read too.
 */
export function callerTurnContext(poolId?: string): TurnUseContext {
  return { ...CALLER_TURN_CONTEXT, poolId: poolId?.trim() || DEFAULT_ACCOUNT_POOL_ID };
}

/**
 * Runs `fn` in the turn of a caller on this line. An agent's tool may place a call or speak on one from inside its own
 * run, whose pool is its chat's: that run's scope is left, because the call pays from the line's pool. The turn stays
 * outside, and unattended when the run is.
 */
export function runInPhoneLineTurn<T>(poolId: string | undefined, fn: () => T): T {
  const unattended = currentTurnUseScope()?.unattended === true;
  return withoutTurnUseScope(() => runInTurnUseScope({ ...callerTurnContext(poolId), unattended }, fn));
}

/** Listening on a call is an account's Live calls use, so a pool with that switched off can't listen. */
export const PHONE_LINE_LISTENING_USE = Object.freeze({ kind: "live-voice", onPurpose: true } as const);

/**
 * The accounts a line's calls may listen on, by the question a call asks: the one it gets, then those that take over
 * while the ones before them rest. A limit or a pause that ends by itself is left out, since the account serves again.
 */
export function phoneLineListeningAccounts(
  params: { cfg: PlayerOneConfig; poolId: string; listeningProvider: string },
  store: AuthProfileStore,
): string[] {
  const { cfg, poolId, listeningProvider } = params;
  const paused = Object.fromEntries(
    Object.entries(store.operatorDisabled ?? {}).filter(([, { until }]) => until === undefined),
  );
  const deps = providerAccessDepsForStore({ ...store, usageStats: {}, operatorDisabled: paused });
  const question = { provider: listeningProvider, cfg, turnContext: callerTurnContext(poolId) };
  return runInPhoneLineTurn(poolId, () => {
    const found: string[] = [];
    for (;;) {
      const status = providerAccessStatus({ ...question, ...PHONE_LINE_LISTENING_USE }, deps);
      if (!status.ok || found.includes(status.profileId)) {
        return found;
      }
      found.push(status.profileId);
      // Paused, not removed: an account placed for the use keeps the ones used only when picked from stepping in.
      paused[status.profileId] = { setAt: 0 };
    }
  });
}

/** What a line's call needs of Arc's voice accounts: the provider it listens on, and whether it speaks on one. */
export type PhoneLineVoiceNeeds = {
  listeningProvider?: string;
  /** Why the line can't listen whatever its accounts, in words for the operator. */
  cannotListen?: string;
  speaking: boolean;
};

export type PhoneLineVoiceAnswer =
  | { refused: false }
  | {
      refused: true;
      line: string;
      pool: string;
      /** The name of the project that decided the pool, where the line names none. */
      project?: string;
      /** Why, and what to turn on, for the operator. */
      reason: string;
      /** The sentences naming each refused account, per direction; one direction may be empty. */
      listening: string[];
      speaking: string[];
      /** The operator's notice. */
      notice: string;
    };

export type PhoneLineVoiceDeps = {
  status: (params: {
    provider: string;
    cfg?: PlayerOneConfig;
    turnContext: TurnUseContext;
    kind?: "live-voice";
    onPurpose?: boolean;
  }) => ProviderAccessStatus;
  /** The speech providers, first to last, a caller's call may speak on now, and those that can speak on a call. */
  speech: (
    cfg: PlayerOneConfig,
    turnContext: TurnUseContext,
  ) => { serving: string[]; callCapableConnections: string[] };
  notify: (message: string) => Promise<unknown>;
};

/** The turn refusal of a provider for a caller, as its sentence, or undefined when it serves or is refused otherwise. */
function turnRefusal(status: ProviderAccessStatus): string | undefined {
  if (status.ok || accountUseRefusalOfReason(status.reason) === undefined) {
    return undefined;
  }
  return status.message;
}

/** The seam words a refusal for the turn, an outsider's here; the operator is told which account it is. */
function statusForOperator(params: Parameters<PhoneLineVoiceDeps["status"]>[0]): ProviderAccessStatus {
  const status = providerAccessStatus(params);
  if (status.ok || !status.refusal || !status.profileId) {
    return status;
  }
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  return {
    ...status,
    message: accountUseRefusalSentence(status.refusal, accountUseSubject(store, status.profileId), { outside: false }),
  };
}

function productionDeps(): PhoneLineVoiceDeps {
  return {
    status: statusForOperator,
    speech: (cfg, turnContext) => {
      const list = readSpeechOrder(cfg, { turnContext });
      // Asked for the use the spoken reply itself asks for, so a pool with Spoken replies switched off can't speak.
      const canSpeak = (id: string) => {
        const provider = getSpeechProvider(id, cfg);
        if (!provider?.synthesizeTelephony || !provider.connection) {
          return Boolean(provider?.synthesizeTelephony);
        }
        const use = rowUse("spoken-replies", { named: false, allowed: speechRowAllowed(list, id) });
        return providerAccessStatus({ provider: provider.connection, cfg, turnContext, ...use }).ok;
      };
      return {
        serving: list.candidates.filter(canSpeak),
        callCapableConnections: list.providers.flatMap((provider) =>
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

type PhoneLineVoiceQuestion = { cfg: PlayerOneConfig; poolId?: string } & PhoneLineVoiceNeeds;

/** What the line's pool can't do on a call, with the sentences of the accounts whose own switch is why. */
function readVoice(params: PhoneLineVoiceQuestion, deps: Pick<PhoneLineVoiceDeps, "status" | "speech">) {
  const { cfg, listeningProvider } = params;
  const turnContext = callerTurnContext(params.poolId);
  return runInPhoneLineTurn(params.poolId, () => {
    const listens = listeningProvider
      ? deps.status({ provider: listeningProvider, cfg, turnContext, ...PHONE_LINE_LISTENING_USE })
      : undefined;
    const listeningRefusal = listens ? turnRefusal(listens) : undefined;
    const speech = params.speaking ? deps.speech(cfg, turnContext) : undefined;
    const speaking: string[] = [];
    if (speech && speech.serving.length === 0) {
      for (const provider of new Set(speech.callCapableConnections)) {
        const refusal = turnRefusal(deps.status({ provider, cfg, turnContext }));
        if (refusal) {
          speaking.push(refusal);
        }
      }
    }
    return {
      cannotListen: listens?.ok === false,
      listening: listeningRefusal ? [listeningRefusal] : [],
      cannotSpeak: speech?.serving.length === 0,
      speaking,
    };
  });
}

/**
 * Whether a call may start on this line, and when it may not, the line, its pool and the accounts to turn on. A refusal
 * rings the operator's notice once for its set of accounts (again only when the set changes).
 */
export function phoneLineVoiceRefusal(
  params: { line: string; project?: PhoneLineProject } & PhoneLineVoiceQuestion,
  deps: PhoneLineVoiceDeps = productionDeps(),
): PhoneLineVoiceAnswer {
  const { listening, speaking } = readVoice(params, deps);
  if (listening.length === 0 && speaking.length === 0) {
    return { refused: false };
  }
  const { line, project } = params;
  const pool = params.poolId?.trim() || DEFAULT_ACCOUNT_POOL_ID;
  const reason = [
    "No voice account may be used for this call.",
    ...(listening.length > 0 ? [`To listen, turn on one of these: ${listening.join(" ")}`] : []),
    ...(speaking.length > 0 ? [`To speak, turn on one of these: ${speaking.join(" ")}`] : []),
  ].join("\n");
  const fix = project ? `\n${phoneLineProjectFix(project)}` : "";
  const notice = `The phone line ${line} can't take or make calls from its account pool "${pool}". ${reason}${fix}`;
  if (!rung.has(notice)) {
    rung.add(notice);
    deps.notify(notice).catch((error: unknown) => {
      // Rung again for the next refused call.
      rung.delete(notice);
      log.warn(`evt=phone_line_voice_notice_failed error=${error instanceof Error ? error.message : String(error)}`);
    });
  }
  log.info(`evt=phone_line_call_refused listening=${listening.length} speaking=${speaking.length}`);
  return {
    refused: true,
    line,
    pool,
    ...(project ? { project: project.name } : {}),
    reason,
    listening,
    speaking,
    notice,
  };
}

/**
 * What the line can't do on a call that has connected, for the operator, or undefined when it can both listen and speak.
 * Any reason counts: a caller who can't be heard or answered is told so.
 */
export function phoneLineVoiceLack(
  params: PhoneLineVoiceQuestion,
  deps: Pick<PhoneLineVoiceDeps, "status" | "speech"> = productionDeps(),
): string | undefined {
  const voice = readVoice(params, deps);
  const lacks: string[] = [];
  if (params.cannotListen) {
    lacks.push(params.cannotListen);
  } else if (voice.cannotListen) {
    const name = connectionProviderName(params.listeningProvider ?? "");
    lacks.push(
      voice.listening[0] ??
        `No ${name} account in the pool can listen to calls now. Check the pool's accounts and its Live calls switch.`,
    );
  }
  if (voice.cannotSpeak) {
    lacks.push(
      voice.speaking.join(" ") ||
        "No account in the pool can speak on calls now. Check the pool's accounts and its Spoken replies switch.",
    );
  }
  return lacks.length > 0 ? lacks.join(" ") : undefined;
}
