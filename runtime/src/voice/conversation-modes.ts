/**
 * Speak back: the session-scoped conversation mode that makes the agent voice
 * every webchat reply through `audio_say` before writing it.
 *
 * Live voice takes precedence over it, so this module depends on the call
 * registry beside it rather than the other way round.
 */
import { randomUUID } from "node:crypto";
import { playerOneStatePath } from "../canon/paths.js";
import { SessionStore } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { hasActiveVoiceCall } from "./sessions.js";

export const SPEAK_BACK_MODE = "speak-back" as const;
export const SPEAK_BACK_SKILL = "audio-respond";
export const SPEAK_BACK_TOOL = "audio_say";

export type ConversationMode = typeof SPEAK_BACK_MODE;

type ActiveModeRecord = {
  activationId: string;
  agentId: string;
  sessionKey: string;
  pending: boolean;
};

type ConversationModeState = {
  speakBackBySession: Map<string, ActiveModeRecord>;
};

// One slot per process, for the same reason as the call registry beside it: the
// plugin loader evaluates this module a second time in its own graph, and the
// pending record has to be the same one whichever evaluation the RPC and the
// prompt builder land in. See `plugin-graph-singleton.test.ts`.
const modeState = resolveGlobalSingleton<ConversationModeState>(
  Symbol.for("player-one.voice.conversation-mode-state"),
  () => ({ speakBackBySession: new Map<string, ActiveModeRecord>() }),
);

const log = createSubsystemLogger("voice");

const ENABLE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000] as const;

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function storePathForAgent(agentId: string): string {
  return playerOneStatePath("agents", agentId, "sessions", "sessions.json");
}

function getPersistedSpeakBack(agentId: string, sessionKey: string): boolean | undefined {
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    if (!entry) {
      return undefined;
    }
    return Boolean(entry.conversationModes?.includes(SPEAK_BACK_MODE));
  } catch {
    return undefined;
  }
}

async function persistSpeakBackMode(
  record: ActiveModeRecord,
  enabled: boolean,
): Promise<"changed" | "present" | "no-entry"> {
  let result: "changed" | "present" | "no-entry" = "no-entry";
  const entry = await SessionStore.update(storePathForAgent(record.agentId), record.sessionKey, async (existing) => {
    const current = existing.conversationModes ?? [];
    const isPresent = current.includes(SPEAK_BACK_MODE);
    if (isPresent === enabled) {
      result = "present";
      return null;
    }
    result = "changed";
    return {
      conversationModes: enabled ? [...current, SPEAK_BACK_MODE] : current.filter((mode) => mode !== SPEAK_BACK_MODE),
      updatedAt: Date.now(),
    };
  });
  return entry ? result : "no-entry";
}

/**
 * Speak-back is session state. The short-lived global record covers a brand-new
 * chat before its session row exists; `conversationModes` becomes the durable
 * source once the first message creates that row.
 */
export function isSpeakBackModeActive(agentId: string, sessionKey: string): boolean {
  if (!agentId || !sessionKey) {
    return false;
  }
  const pending = modeState.speakBackBySession.get(sessionKey);
  if (pending?.agentId === agentId && pending.pending) {
    return true;
  }
  return getPersistedSpeakBack(agentId, sessionKey) === true;
}

/** Speak-back remains enabled during a call, but live voice owns speech until it ends. */
export function shouldUseSpeakBackMode(agentId: string, sessionKey: string): boolean {
  return isSpeakBackModeActive(agentId, sessionKey) && !hasActiveVoiceCall(sessionKey);
}

export function getSpeakBackMode(
  agentId: string,
  sessionKey: string,
): {
  enabled: boolean;
  activationId?: string;
} {
  const pending = modeState.speakBackBySession.get(sessionKey);
  return {
    enabled: isSpeakBackModeActive(agentId, sessionKey),
    ...(pending?.agentId === agentId ? { activationId: pending.activationId } : {}),
  };
}

function modeEntryText(enabled: boolean): string {
  if (enabled) {
    return (
      "Speak back is on: replies in this chat will include audio. " +
      "[e:INSTRUCTIONS] Speak-back mode is active. For every webchat reply, decide the exact " +
      "wording, call audio_say first with that text and wait for the tool result. The chat shows " +
      "those words in a voice quote under the player; reply text is only for anything you add, " +
      "such as detail, a list or a link. Continue until a later mode-change entry says " +
      "speak-back is off. Live voice mode takes precedence: while a live voice call is active, " +
      "do not call audio_say; follow channel-voice instead. Speak back resumes after the call " +
      "ends if it remains enabled. [/e:INSTRUCTIONS]"
    );
  }
  return (
    "Speak back is off: replies in this chat will use text unless audio is requested. " +
    "[e:INSTRUCTIONS] Speak-back mode is inactive. Do not call audio_say automatically; use " +
    "inline audio only when the operator explicitly asks for it or the answer is genuinely " +
    "better heard. [/e:INSTRUCTIONS]"
  );
}

type PassiveDelivery = typeof import("../agents/session-input/passive-entry.runtime.js");
let passiveDelivery: PassiveDelivery | undefined;

/**
 * Tell the chat its mode changed, in transcript order, without waking it.
 *
 * Through the passive helper, not a plain `appendSystemEntry`: a toggle mostly
 * lands while a run is going (the agent is answering), and a direct append
 * then writes to the file under pi's live session manager. pi parents its next
 * message on its own in-memory leaf, so the entry is left on a dead side
 * branch and never reaches the model; only an "on" written between runs got
 * through, and the agent kept calling audio_say after Speak back was off. The
 * helper steers the entry into the running turn, or appends it in the
 * session's lane when nothing runs.
 *
 * Only the load is awaited: the steer is decided synchronously on the call,
 * and a lane append waits for any turn ahead of it, which the toggle must not.
 */
async function deliverModeEntry(record: ActiveModeRecord, enabled: boolean): Promise<void> {
  try {
    passiveDelivery ??= await import("../agents/session-input/passive-entry.runtime.js");
  } catch (error) {
    // The mode itself is already saved; a missing notice must not fail the toggle.
    log.warn(`speak back mode entry not delivered: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  void passiveDelivery
    .deliverPassiveSystemEntry({
      sessionKey: record.sessionKey,
      type: "mode-change",
      severity: "info",
      text: modeEntryText(enabled),
      rollupKey: `mode:${SPEAK_BACK_MODE}`,
      modelContextLimit: 1,
      data: {
        source: "conversation-mode",
        mode: SPEAK_BACK_MODE,
        enabled,
        activationId: record.activationId,
      },
      idempotencyKey: `mode:${SPEAK_BACK_MODE}:${enabled ? "on" : "off"}:${record.activationId}`,
    })
    .catch((error: unknown) => {
      log.warn(`speak back mode entry not delivered: ${error instanceof Error ? error.message : String(error)}`);
    });
}

async function materialiseEnabledMode(record: ActiveModeRecord): Promise<boolean> {
  const stateResult = await persistSpeakBackMode(record, true);
  if (stateResult === "no-entry") {
    return false;
  }
  const current = modeState.speakBackBySession.get(record.sessionKey);
  if (current?.activationId === record.activationId && current.agentId === record.agentId) {
    current.pending = false;
  }
  await deliverModeEntry(record, true);
  return true;
}

function scheduleEnableRetries(record: ActiveModeRecord): void {
  for (const delayMs of ENABLE_RETRY_DELAYS_MS) {
    setTimeout(() => {
      const current = modeState.speakBackBySession.get(record.sessionKey);
      if (current?.activationId !== record.activationId || current.agentId !== record.agentId || !current.pending) {
        return;
      }
      void materialiseEnabledMode(record);
    }, delayMs);
  }
}

/** Enable or disable the persisted speak-back mode for one conversation. */
export async function setSpeakBackMode(params: {
  agentId: string;
  sessionKey: string;
  enabled: boolean;
  activationId?: string;
}): Promise<{ enabled: boolean; changed: boolean; activationId?: string }> {
  const agentId = cleanString(params.agentId);
  const sessionKey = cleanString(params.sessionKey);
  if (!agentId || !sessionKey) {
    throw new Error("Provide agentId and sessionKey.");
  }

  const existing = modeState.speakBackBySession.get(sessionKey);
  const persisted = getPersistedSpeakBack(agentId, sessionKey);
  const wasEnabled = persisted === true || (existing?.agentId === agentId && existing.pending === true);
  const activationId = cleanString(params.activationId) ?? existing?.activationId ?? randomUUID();

  if (params.enabled) {
    const record: ActiveModeRecord = {
      activationId,
      agentId,
      sessionKey,
      pending: persisted !== true,
    };
    modeState.speakBackBySession.set(sessionKey, record);
    if (record.pending) {
      const materialised = await materialiseEnabledMode(record);
      if (!materialised) {
        scheduleEnableRetries(record);
      }
    }
    return { enabled: true, changed: !wasEnabled, activationId };
  }

  modeState.speakBackBySession.delete(sessionKey);
  if (!wasEnabled) {
    return { enabled: false, changed: false };
  }

  const record: ActiveModeRecord = { activationId, agentId, sessionKey, pending: false };
  const stateResult = await persistSpeakBackMode(record, false);
  if (stateResult !== "no-entry") {
    await deliverModeEntry(record, false);
  }
  return { enabled: false, changed: true };
}

/**
 * The Speak back block of the per-call trailing context. It asks for the clip
 * FIRST, so it is only true until the clip exists: once `audio_say` has spoken
 * in a run, the model calls after it go without this block for the rest of the
 * run (#748, `agents/pi-embedded-runner/run/attach-trailing-model-context.ts`),
 * and the next run carries it again.
 */
export const SPEAK_BACK_STANDING_CONTEXT = [
  "[Active conversation mode: Speak back]",
  "Call audio_say once, first, with the exact reply wording and wait for it to finish. The chat shows those words in a voice quote under the player; reply text is only for anything you add. Once audio_say has returned for this reply, do not call it again.",
  "The audio-respond skill and audio_say tool are loaded for this mode.",
].join("\n");

/**
 * The trailing context without the Speak back block, for the model calls after
 * `audio_say` has spoken in this run. The trailing context joins its sections
 * with a blank line and the block has none inside it, so the block is exactly
 * one section, whatever spacing a neighbour leaves at its edge; every other
 * section is kept byte for byte.
 */
export function withoutSpeakBackStandingContext(trailingContext: string): string {
  return trailingContext
    .split("\n\n")
    .filter((section) => section.trim() !== SPEAK_BACK_STANDING_CONTEXT)
    .join("\n\n");
}

/** Standing prompt line used on the first turn before a new session can persist its mode entry. */
export function buildConversationModeContext(agentId: string, sessionKey: string): string | undefined {
  if (!isSpeakBackModeActive(agentId, sessionKey)) {
    return undefined;
  }
  if (hasActiveVoiceCall(sessionKey)) {
    return [
      "[Conversation mode precedence: Live voice is active; Speak back is paused]",
      "Do not call audio_say or create an inline player during the call. Follow channel-voice.",
      "Speak back resumes after live voice ends if it remains enabled for this chat.",
    ].join("\n");
  }
  return SPEAK_BACK_STANDING_CONTEXT;
}
