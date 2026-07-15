import { randomUUID } from "crypto";

import { attachSurface, detachSurface, recordSurfaceChange } from "./surface-presence.js";

/** The skill that carries the spoken-reply rules. While a call is live it is
 *  force-loaded into the prompt every turn -- derived from the active-call
 *  registry below (see hasActiveVoiceCall), not a persisted pin. The prompt
 *  builder (resolveSkillVisibility) reads that registry so the body is present
 *  from the first spoken turn and the model never has to skills_load it. */
export const VOICE_SKILL = "channel-voice";

export type VoiceSessionRecord = {
  agentId: string;
  callId: string;
  // Fresh per call ATTEMPT (a new entry each time a call truly starts on this
  // session). The callId is derived from the URL and is identical across
  // restarts of the same chat, so it cannot distinguish attempts -- this can.
  // It scopes the call-started/ended in-stream entries' idempotency keys so a
  // RESTART writes a fresh "Voice call started" marker instead of being deduped
  // against the previous call (which left the model seeing only the stale
  // "Voice call ended ... rules no longer apply" entry -> replying as text).
  instanceId: string;
  /** Capable clients must present instanceId when ending this call. */
  instanceIdRequired?: boolean;
  sessionKey: string;
  transport: string;
  startedAt: string;
  updatedAt: string;
  llmProvider?: string;
  llmModel?: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  sttCredentialId?: string;
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  ttsCredentialId?: string;
  metadata?: Record<string, unknown>;
};

export type VoiceSessionStartInput = {
  agentId?: string;
  callId?: string;
  instanceId?: string;
  instanceIdRequired?: boolean;
  sessionKey?: string;
  transport?: string;
  llmProvider?: string;
  llmModel?: string;
  sttProvider?: string;
  sttModel?: string;
  sttLanguage?: string;
  sttCredentialId?: string;
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoiceId?: string;
  ttsInstructions?: string;
  ttsSpeed?: number;
  ttsCredentialId?: string;
  metadata?: Record<string, unknown>;
};

export type VoiceSessionLookup = {
  callId?: string;
  instanceId?: string;
  sessionKey?: string;
};

const VOICE_MARKER = ":voice:";
const DEFAULT_TRANSPORT = "pipecat";

// EasyClaw evaluates plugin modules more than once (hook context vs gateway
// context), so module-local state is invisible across contexts: the
// voice.session.start RPC would register a session in one map instance while
// the before_prompt_build / before_model_resolve hooks read another, empty
// one — no voice context, no channel-voice skill, no voice model override.
// Anchor the registry on globalThis (same pattern as auto-bump-pending and
// worker-inflight-tracker) so every evaluation shares one instance.
type VoiceSessionState = {
  sessionsBySessionKey: Map<string, VoiceSessionRecord>;
  sessionKeyByCallId: Map<string, string>;
  preparationLeases: Map<string, {
    instanceId: string;
    timer: ReturnType<typeof setTimeout>;
  }>;
  endedMarkerRetries: Map<string, Array<ReturnType<typeof setTimeout>>>;
};

const _gv = globalThis as Record<string, unknown>;
const voiceState = (_gv.__g1_voiceSessionState as Partial<VoiceSessionState> | undefined) ?? {};
voiceState.sessionsBySessionKey ??= new Map<string, VoiceSessionRecord>();
voiceState.sessionKeyByCallId ??= new Map<string, string>();
voiceState.preparationLeases ??= new Map();
voiceState.endedMarkerRetries ??= new Map();
_gv.__g1_voiceSessionState = voiceState;

const sessionsBySessionKey = voiceState.sessionsBySessionKey;
const sessionKeyByCallId = voiceState.sessionKeyByCallId;
const preparationLeases = voiceState.preparationLeases;
const endedMarkerRetries = voiceState.endedMarkerRetries;

/**
 * Is a voice call live on this session right now? The single source of truth
 * for "in voice mode" -- the prompt builder calls this every turn to decide
 * whether to force-load the channel-voice skill (see resolveSkillVisibility),
 * so voice mode is derived from the live registry, never a persisted flag that
 * can get stuck (the old loadedSkills pin wrote to a session store that no
 * longer exists, leaving calls stuck in non-voice mode). The registry lives on
 * globalThis so the before_prompt_build hook and the gateway RPC share it.
 */
export function hasActiveVoiceCall(sessionKey: string): boolean {
  if (!sessionKey) return false;
  return sessionsBySessionKey.has(sessionKey);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function cleanMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([key]) => typeof key === "string");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function deriveCallIdFromSessionKey(sessionKey: string): string | undefined {
  const index = sessionKey.indexOf(VOICE_MARKER);
  if (index < 0) return undefined;
  const suffix = sessionKey.slice(index + VOICE_MARKER.length).trim();
  return suffix || undefined;
}

function resolveLookupSessionKey(input: VoiceSessionLookup): string | undefined {
  const sessionKey = cleanString(input.sessionKey);
  if (sessionKey) return sessionKey;
  const callId = cleanString(input.callId);
  if (!callId) return undefined;
  return sessionKeyByCallId.get(callId);
}

function formatProviderModel(provider?: string, model?: string): string | undefined {
  if (provider && model) return `${provider}/${model}`;
  return model ?? provider;
}

function formatTtsLabel(session: VoiceSessionRecord): string | undefined {
  const label = formatProviderModel(session.ttsProvider, session.ttsModel);
  if (!label) return undefined;
  return session.ttsVoiceId ? `${label} voice ${session.ttsVoiceId}` : label;
}

function buildRecord(
  existing: VoiceSessionRecord | undefined,
  input: VoiceSessionStartInput,
  sessionKey: string,
  callId: string,
): VoiceSessionRecord {
  const now = new Date().toISOString();
  return {
    agentId: cleanString(input.agentId) ?? existing?.agentId ?? "main",
    callId,
    sessionKey,
    transport: cleanString(input.transport) ?? existing?.transport ?? DEFAULT_TRANSPORT,
    // Keep the same instance across reconnects (existing record), mint a fresh
    // one for a genuinely new call (no existing record -> a restart after end).
    instanceId: existing?.instanceId ?? cleanString(input.instanceId) ?? randomUUID(),
    instanceIdRequired: existing?.instanceIdRequired ?? input.instanceIdRequired,
    startedAt: existing?.startedAt ?? now,
    updatedAt: now,
    llmProvider: cleanString(input.llmProvider) ?? existing?.llmProvider,
    llmModel: cleanString(input.llmModel) ?? existing?.llmModel,
    sttProvider: cleanString(input.sttProvider) ?? existing?.sttProvider,
    sttModel: cleanString(input.sttModel) ?? existing?.sttModel,
    sttLanguage: cleanString(input.sttLanguage) ?? existing?.sttLanguage,
    sttCredentialId: cleanString(input.sttCredentialId) ?? existing?.sttCredentialId,
    ttsProvider: cleanString(input.ttsProvider) ?? existing?.ttsProvider,
    ttsModel: cleanString(input.ttsModel) ?? existing?.ttsModel,
    ttsVoiceId: cleanString(input.ttsVoiceId) ?? existing?.ttsVoiceId,
    ttsInstructions: cleanString(input.ttsInstructions) ?? existing?.ttsInstructions,
    ttsSpeed: input.ttsSpeed ?? existing?.ttsSpeed,
    ttsCredentialId: cleanString(input.ttsCredentialId) ?? existing?.ttsCredentialId,
    metadata: cleanMetadata(input.metadata) ?? existing?.metadata,
  };
}

function storeVoiceSession(record: VoiceSessionRecord, previousCallId?: string): VoiceSessionRecord {
  if (previousCallId && previousCallId !== record.callId) {
    sessionKeyByCallId.delete(previousCallId);
    detachSurface(record.sessionKey, "voice", previousCallId);
  }
  sessionsBySessionKey.set(record.sessionKey, record);
  sessionKeyByCallId.set(record.callId, record.sessionKey);
  syncVoiceSurface(record);
  return record;
}

/**
 * Mirror the live call into the surface-presence registry so the standing
 * `[Active surfaces: ...]` line lists the call with its speech stack and any
 * per-call model override (see buildSurfaceContext in surface-presence.ts).
 * Re-synced on every start/update so a mid-call model switch shows on the
 * very next turn. `persistent` exempts the call from the presence TTL sweep:
 * its lifetime is owned by this registry, not by viewer refreshes.
 */
function syncVoiceSurface(session: VoiceSessionRecord): void {
  const extraLines = [
    `[Live voice call | Agent: ${session.agentId} | Call ID: ${session.callId} | Transport: ${session.transport}]`,
  ];

  const sttLabel = formatProviderModel(session.sttProvider, session.sttModel);
  const ttsLabel = formatTtsLabel(session);
  if (sttLabel || ttsLabel) {
    const speechBits: string[] = [];
    if (sttLabel) {
      speechBits.push(`STT ${sttLabel}${session.sttLanguage ? ` (${session.sttLanguage})` : ""}`);
    }
    if (ttsLabel) {
      speechBits.push(`TTS ${ttsLabel}`);
    }
    extraLines.push(`[Speech stack: ${speechBits.join(" | ")}]`);
  }

  const llmLabel = formatProviderModel(session.llmProvider, session.llmModel);
  if (llmLabel) {
    extraLines.push(`[Voice model override for this call: ${llmLabel}]`);
  }

  attachSurface(session.sessionKey, {
    surface: "voice",
    instanceId: session.callId,
    extraLines,
    // No skills_load instruction: while this call is in the registry the
    // prompt builder force-loads channel-voice every turn (hasActiveVoiceCall),
    // so its body is always present. The standing line below just states the
    // surface; the speech rules arrive as the loaded skill.
    firstTurnInstruction: `[Your replies are spoken aloud -- follow the voice call speech rules.]`,
    persistent: true,
  });
}

export function isVoiceSessionKey(sessionKey: string): boolean {
  return sessionKey.includes(VOICE_MARKER);
}

export function buildVoiceSessionKey(agentId: string, callId?: string): string {
  const resolvedAgentId = cleanString(agentId) ?? "main";
  const resolvedCallId = cleanString(callId) ?? randomUUID();
  return `agent:${resolvedAgentId}${VOICE_MARKER}${resolvedCallId}`;
}

export function startVoiceSession(input: VoiceSessionStartInput): VoiceSessionRecord {
  const requestedSessionKey = cleanString(input.sessionKey);

  const agentId = cleanString(input.agentId) ?? "main";
  const existing = requestedSessionKey
    ? sessionsBySessionKey.get(requestedSessionKey)
    : undefined;
  const requestedCallId = cleanString(input.callId);
  const requestedInstanceId = cleanString(input.instanceId);
  if (
    existing &&
    (
      (requestedCallId && requestedCallId !== existing.callId) ||
      (requestedInstanceId && requestedInstanceId !== existing.instanceId)
    )
  ) {
    throw new Error("Voice session was replaced by a newer call.");
  }
  const callId =
    requestedCallId ??
    existing?.callId ??
    (requestedSessionKey ? deriveCallIdFromSessionKey(requestedSessionKey) : undefined) ??
    randomUUID();
  const sessionKey = requestedSessionKey ?? buildVoiceSessionKey(agentId, callId);
  const record = buildRecord(existing, input, sessionKey, callId);
  return storeVoiceSession(record, existing?.callId);
}

export function getVoiceSession(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const sessionKey = resolveLookupSessionKey(input);
  if (!sessionKey) return undefined;
  const session = sessionsBySessionKey.get(sessionKey);
  if (!session) return undefined;

  // A caller normally sends every locator it knows. Treat them as a
  // conjunction, not alternatives, so delayed cleanup for an older call can
  // never end a newer record that now occupies the same chat session key.
  const callId = cleanString(input.callId);
  if (callId && callId !== session.callId) return undefined;
  const instanceId = cleanString(input.instanceId);
  if (instanceId && instanceId !== session.instanceId) return undefined;
  return session;
}

export function touchVoiceSession(sessionKey: string): VoiceSessionRecord | undefined {
  const existing = sessionsBySessionKey.get(sessionKey);
  if (!existing) return undefined;
  const updated: VoiceSessionRecord = {
    ...existing,
    updatedAt: new Date().toISOString(),
  };
  sessionsBySessionKey.set(sessionKey, updated);
  sessionKeyByCallId.set(updated.callId, updated.sessionKey);
  return updated;
}

export function endVoiceSession(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const session = getVoiceSession(input);
  if (!session) return undefined;
  // New clients receive and propagate the per-attempt token. Once a session
  // declares that capability, do not let a delayed legacy cleanup carrying
  // only the stable chat/call locators end a newer attempt on the same chat.
  if (session.instanceIdRequired && !cleanString(input.instanceId)) return undefined;
  cancelVoiceSessionPreparationLease(session);
  sessionsBySessionKey.delete(session.sessionKey);
  sessionKeyByCallId.delete(session.callId);
  detachSurface(session.sessionKey, "voice", session.callId);
  return {
    ...session,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Arm a short lease for a newly prepared call. The browser has not yet proved
 * that voice-bot accepted it, so a lost RPC response must not leave voice mode
 * active forever. Voice-bot acknowledges the exact instance after its startup
 * validation succeeds; otherwise the lease ends the call and writes the off
 * marker through the same path as an explicit hang-up.
 */
export function armVoiceSessionPreparationLease(
  session: VoiceSessionRecord,
  delayMs = 120_000,
): void {
  const previousLease = preparationLeases.get(session.sessionKey);
  if (previousLease) {
    clearTimeout(previousLease.timer);
    preparationLeases.delete(session.sessionKey);
  }
  const timer = setTimeout(() => {
    const lease = preparationLeases.get(session.sessionKey);
    if (!lease || lease.instanceId !== session.instanceId) return;
    preparationLeases.delete(session.sessionKey);
    const ended = endVoiceSession({
      sessionKey: session.sessionKey,
      callId: session.callId,
      instanceId: session.instanceId,
    });
    if (ended) recordVoiceCallEnded(ended);
  }, delayMs);
  timer.unref?.();
  preparationLeases.set(session.sessionKey, {
    instanceId: session.instanceId,
    timer,
  });
}

/** Confirm voice-bot accepted this exact prepared call instance. */
export function acknowledgeVoiceSessionPreparation(
  input: VoiceSessionLookup,
): VoiceSessionRecord | undefined {
  const session = getVoiceSession(input);
  if (!session) return undefined;
  if (session.instanceIdRequired && !cleanString(input.instanceId)) return undefined;
  const lease = preparationLeases.get(session.sessionKey);
  if (!lease || lease.instanceId !== session.instanceId) return session;
  clearTimeout(lease.timer);
  preparationLeases.delete(session.sessionKey);
  return session;
}

function cancelVoiceSessionPreparationLease(session: VoiceSessionRecord): void {
  const lease = preparationLeases.get(session.sessionKey);
  if (!lease || lease.instanceId !== session.instanceId) return;
  clearTimeout(lease.timer);
  preparationLeases.delete(session.sessionKey);
}

/**
 * Record a call start as an in-stream typed mode entry. The active-call
 * registry force-loads the voice skill for the same lifetime, whilst the
 * system entry preserves the transition in transcript order for the agent and
 * UI. Shared by every start path (gateway RPC, tunnel control, HTTP). No-ops
 * harmlessly on a fresh voice session whose transcript does not exist yet;
 * there the first-turn surface context carries the live state. Callers must
 * skip this for reconnects (a start against a sessionKey the registry already
 * holds).
 *
 * Thin wrapper over the shared surface-presence writer: text, rollup key, and
 * per-call idempotency key are the legacy voice shapes, passed explicitly so
 * the entries stay byte-identical. Also re-syncs the presence registry, so
 * repeated marker attempts keep it consistent.
 */
export function recordVoiceCallStarted(session: VoiceSessionRecord): void {
  syncVoiceSurface(session);
  // The channel-voice skill is force-loaded for as long as this call is in the
  // registry (hasActiveVoiceCall, read by the prompt builder every turn) -- no
  // pin to write here, so nothing to get stuck.
  recordSurfaceChange({
    sessionKey: session.sessionKey,
    surface: "voice",
    event: "attached",
    instanceId: session.callId,
    text: "Voice call started: replies on this session are now spoken aloud.",
    type: "mode-change",
    rollupKey: "voice:call-started",
    modelContextLimit: 1,
    data: {
      source: "conversation-mode",
      mode: "live-voice",
      enabled: true,
      event: "call-started",
      callId: session.callId,
    },
    // Scoped to instanceId, NOT callId: a restart on the same chat reuses the
    // callId, so a callId-scoped key was deduped against the previous call and
    // no fresh "started" marker was written -- the model then saw only the old
    // "ended" entry and replied as text. A fresh instanceId writes a new marker.
    idempotencyKey: `voice-start:${session.instanceId}`,
  });
}

/**
 * Close the call in-stream so the model drops the speech rules for any text
 * continuation in the same session. Idempotent per call: the orb and the
 * voice-bot both signal end, and the first writer wins. Detaches the presence
 * record too (idempotent with endVoiceSession, whichever runs first).
 */
export function recordVoiceCallEnded(session: VoiceSessionRecord): void {
  detachSurface(session.sessionKey, "voice", session.callId);
  // No skill to unpin: ending the call removes it from the registry
  // (endVoiceSession), so hasActiveVoiceCall goes false and the prompt builder
  // simply stops force-loading channel-voice on the next turn.
  const appendEndedMarker = () => recordSurfaceChange({
    sessionKey: session.sessionKey,
    surface: "voice",
    event: "detached",
    instanceId: session.callId,
    text:
      "Voice call ended: replies are written text again. The channel-voice speech rules no longer apply.",
    type: "mode-change",
    rollupKey: "voice:call-ended",
    modelContextLimit: 1,
    data: {
      source: "conversation-mode",
      mode: "live-voice",
      enabled: false,
      event: "call-ended",
      callId: session.callId,
    },
    idempotencyKey: `voice-end:${session.instanceId}`,
  });

  if (appendEndedMarker().ok) return;

  // A call can fail before the first transcript file exists. Retry after the
  // UI's diagnostic turn has had a chance to create it. Stop immediately if a
  // newer call is active on the same chat so an old "ended" marker can never
  // override the live state.
  const retryKey = `${session.sessionKey}:${session.instanceId}`;
  if (endedMarkerRetries.has(retryKey)) return;
  const retryDelays = [1000, 3000, 10_000];
  const timers = retryDelays.map((delayMs, index) => {
    const timer = setTimeout(() => {
      if (getVoiceSession({ sessionKey: session.sessionKey })) {
        for (const pendingTimer of endedMarkerRetries.get(retryKey) ?? []) {
          clearTimeout(pendingTimer);
        }
        endedMarkerRetries.delete(retryKey);
        return;
      }
      if (appendEndedMarker().ok || index === retryDelays.length - 1) {
        for (const pendingTimer of endedMarkerRetries.get(retryKey) ?? []) {
          clearTimeout(pendingTimer);
        }
        endedMarkerRetries.delete(retryKey);
      }
    }, delayMs);
    timer.unref?.();
    return timer;
  });
  endedMarkerRetries.set(retryKey, timers);
}

/**
 * Update an active call's per-call LLM in place (the models switch tool calls
 * this so a mid-call switch takes effect on the very next voice turn). The
 * registry lives on globalThis, so the before_model_resolve hook sees the
 * change immediately -- unlike the session-store entry, which the gateway
 * holds in memory and flushes to disk lazily (the plugin's store reader only
 * sees the disk state, which is why the session override alone lagged by
 * up to a minute on live calls). Pass nulls to clear the per-call override
 * (switch to agent default). No-op when the session has no active call.
 */
export function updateVoiceSessionLlm(
  sessionKey: string,
  llmProvider: string | null,
  llmModel: string | null,
): boolean {
  const existing = sessionsBySessionKey.get(sessionKey);
  if (!existing) return false;
  const updated: VoiceSessionRecord = {
    ...existing,
    llmProvider: cleanString(llmProvider ?? undefined),
    llmModel: cleanString(llmModel ?? undefined),
    updatedAt: new Date().toISOString(),
  };
  sessionsBySessionKey.set(sessionKey, updated);
  syncVoiceSurface(updated);
  return true;
}

export function getVoiceModelOverride(
  sessionKey: string,
): { providerOverride?: string; modelOverride?: string } | undefined {
  const session = touchVoiceSession(sessionKey);
  if (!session) return undefined;
  if (!session.llmProvider && !session.llmModel) return undefined;
  return {
    providerOverride: session.llmProvider,
    modelOverride: session.llmModel,
  };
}

// The per-turn voice context line (formerly buildVoiceSessionContext) is
// now rendered by buildSurfaceContext in surface-presence.ts, fed by the
// attachment syncVoiceSurface maintains.
