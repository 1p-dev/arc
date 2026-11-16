import { createSubsystemLogger } from "../../logging/subsystem.js";
import { stepOf, type VoiceAnswer, type VoiceStep } from "./answer.js";

/**
 * One line for each voice answer that starts something (voice-routing plan,
 * section 03, "Said and logged"): a call, a spoken reply, an `audio_say` clip,
 * the phone plugin's speech and a transcription. One stable event name for all
 * of them, the call-start line's since 4.0.34. Routing metadata only: the
 * function, the agent, each step's provider, model and voice, the level that
 * decided it and how many rows it passed by, and an account as its profile id.
 * Never a word of what was said, and never a key.
 */

/** The event name of every voice answer's line. */
export const VOICE_ROUTE_EVENT = "voice-call-route";

const logVoice = createSubsystemLogger("voice");

/**
 * An id as the log may carry it: a provider, model or voice id the catalogue's shape allows, else "custom". A model or
 * voice a directive or a tool call names is the agent's own text, and no free text reaches a log.
 */
function safeId(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return /^[A-Za-z0-9][\w.:/@+-]{0,95}$/.test(value) ? value : "custom";
}

/** The same answer again within this window logs once: a long recording's segments, a phone call's every line. */
const REPEAT_AFTER_MS = 60_000;
const lastLogged = new Map<string, number>();

function seenRecently(signature: string, now: number): boolean {
  const last = lastLogged.get(signature);
  if (last !== undefined && now - last < REPEAT_AFTER_MS) {
    return true;
  }
  if (lastLogged.size > 500) {
    lastLogged.clear();
  }
  lastLogged.set(signature, now);
  return false;
}

function stepWords(step: VoiceStep): string {
  const model = safeId(step.model);
  const voice = safeId(step.voice);
  const passed = step.passedBy.length > 0 ? ` passed=${step.passedBy.length}` : "";
  return `${step.step}=${safeId(step.provider) ?? "none"}${model ? `/${model}` : ""}${voice ? ` voice=${voice}` : ""} by=${step.decidedBy}${passed}`;
}

function stepFields(step: VoiceStep) {
  return {
    provider: safeId(step.provider) ?? null,
    model: safeId(step.model) ?? null,
    voice: safeId(step.voice) ?? null,
    decidedBy: step.decidedBy,
    passedBy: step.passedBy.length,
    ...(step.replaced ? { replaced: safeId(step.replaced.model) } : {}),
  };
}

/** The line for a spoken reply, an `audio_say` clip, the phone plugin's speech or a transcription. */
export function logVoiceRoute(answer: VoiceAnswer, used?: { provider?: string }, now = Date.now()): void {
  const steps = answer.steps.map(stepWords).join(" ");
  const signature = `${answer.fn}|${answer.agentId ?? ""}|${steps}|${used?.provider ?? ""}|${answer.refusal?.code ?? ""}`;
  if (seenRecently(signature, now)) {
    return;
  }
  logVoice.info(
    `voice route fn=${answer.fn}${answer.agentId ? ` agent=${answer.agentId}` : ""} ${steps || "none"}` +
      `${used?.provider ? ` used=${safeId(used.provider)}` : ""}${answer.refusal ? ` refused=${answer.refusal.code}` : ""}`,
    {
      evt: VOICE_ROUTE_EVENT,
      fn: answer.fn,
      agentId: answer.agentId ?? null,
      steps: Object.fromEntries(answer.steps.map((step) => [step.step, stepFields(step)])),
      ...(used?.provider ? { used: safeId(used.provider) } : {}),
      ...(answer.refusal ? { refused: answer.refusal.code } : {}),
    },
  );
}

/**
 * A call's line, once per start: what it listens and speaks with, the level that chose each and the account each runs
 * on, the gateway's own record of why a call spoke with the voice it did. The account is its profile id, never the
 * key; "none" when no connection was resolved for that direction.
 */
export function logCallRoute(params: {
  sessionKey: string;
  agentId: string;
  answer: VoiceAnswer;
  /** The voice the call speaks with, after the account's plan check. */
  voice?: string;
  accounts: { stt?: string; tts?: string };
}): void {
  const { answer } = params;
  const listening = stepOf(answer, "listening");
  const speaking = stepOf(answer, "speaking");
  const conversing = stepOf(answer, "conversing");
  const stt = listening?.provider ?? "";
  const tts = speaking?.provider ?? "";
  logVoice.info(
    `voice.session.start ${params.sessionKey} agent=${params.agentId}${conversing ? ` realtime=${conversing.model}` : ""}` +
      ` stt=${stt}/${safeId(listening?.model)} stt_by=${listening?.decidedBy} stt_account=${params.accounts.stt ?? "none"}` +
      ` tts=${tts}/${safeId(speaking?.model)} voice=${safeId(params.voice) ?? "default"} tts_by=${speaking?.decidedBy}` +
      ` tts_account=${params.accounts.tts ?? "none"}`,
    {
      evt: VOICE_ROUTE_EVENT,
      fn: answer.fn,
      mode: answer.mode ?? "chained",
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      stt: {
        provider: stt,
        model: safeId(listening?.model),
        decidedBy: listening?.decidedBy,
        account: params.accounts.stt ?? null,
        passedBy: listening?.passedBy.length ?? 0,
      },
      tts: {
        provider: tts,
        model: safeId(speaking?.model),
        voice: safeId(params.voice) ?? null,
        decidedBy: speaking?.decidedBy,
        account: params.accounts.tts ?? null,
        passedBy: speaking?.passedBy.length ?? 0,
      },
    },
  );
}
