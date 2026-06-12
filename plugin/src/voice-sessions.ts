import { randomUUID } from "crypto";

import { attachSurface, detachSurface, recordSurfaceChange } from "./surface-presence.js";

export type VoiceSessionRecord = {
  agentId: string;
  callId: string;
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
};

const _gv = globalThis as Record<string, unknown>;
const voiceState: VoiceSessionState = (_gv.__g1_voiceSessionState as VoiceSessionState) ?? {
  sessionsBySessionKey: new Map<string, VoiceSessionRecord>(),
  sessionKeyByCallId: new Map<string, string>(),
};
_gv.__g1_voiceSessionState = voiceState;

const sessionsBySessionKey = voiceState.sessionsBySessionKey;
const sessionKeyByCallId = voiceState.sessionKeyByCallId;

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
    // First turn of a fresh voice session: the call-start system entry cannot
    // exist yet (no transcript before this turn), so the load instruction
    // rides the standing context. The skill body itself is deliberately NOT
    // injected into the base prompt -- it arrives in-stream as the
    // skills_load tool result.
    firstTurnInstruction:
      `[Your replies are spoken aloud. REQUIRED FIRST ACTION: call skills_load(skill: "channel-voice") and follow its speech rules for every spoken reply.]`,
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
  const callId =
    cleanString(input.callId) ??
    (requestedSessionKey ? deriveCallIdFromSessionKey(requestedSessionKey) : undefined) ??
    randomUUID();
  const sessionKey = requestedSessionKey ?? buildVoiceSessionKey(agentId, callId);
  const existing = sessionsBySessionKey.get(sessionKey);
  const record = buildRecord(existing, input, sessionKey, callId);
  return storeVoiceSession(record, existing?.callId);
}

export function getVoiceSession(input: VoiceSessionLookup): VoiceSessionRecord | undefined {
  const sessionKey = resolveLookupSessionKey(input);
  if (!sessionKey) return undefined;
  return sessionsBySessionKey.get(sessionKey);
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
  sessionsBySessionKey.delete(session.sessionKey);
  sessionKeyByCallId.delete(session.callId);
  detachSurface(session.sessionKey, "voice", session.callId);
  return {
    ...session,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Record a call start as an in-stream system entry instructing the LLM to
 * load the voice skill. The skill body is never written into the base prompt
 * (that would mutate the prompt prefix mid-session and bust the provider
 * prompt cache); the model loads it with skills_load and the content arrives
 * as an appended tool result. Shared by every start path (gateway RPC, tunnel
 * control, HTTP). No-ops harmlessly on a fresh voice session whose transcript
 * does not exist yet -- there the first-turn surface context line carries the
 * same instruction (syncVoiceSurface). Callers must skip this for reconnects
 * (a start against a sessionKey the registry already holds).
 *
 * Thin wrapper over the shared surface-presence writer: text, rollup key, and
 * per-call idempotency key are the legacy voice shapes, passed explicitly so
 * the entries stay byte-identical. Also re-syncs the presence registry, so
 * the warm-up retry path keeps it consistent.
 */
export function recordVoiceCallStarted(session: VoiceSessionRecord): void {
  syncVoiceSurface(session);
  recordSurfaceChange({
    sessionKey: session.sessionKey,
    surface: "voice",
    event: "attached",
    instanceId: session.callId,
    // The [e:INSTRUCTIONS] block is model-facing only: the UI strips it from
    // the rendered system card (SystemMessage.tsx), the wire adapter forwards
    // the full text.
    text:
      "Voice call started: replies on this session are now spoken aloud. " +
      '[e:INSTRUCTIONS] REQUIRED: call skills_load(skill: "channel-voice") before your next reply, then follow its speech rules while the call lasts. [/e:INSTRUCTIONS]',
    rollupKey: "voice:call-started",
    data: { source: "voice", event: "call-started", callId: session.callId },
    idempotencyKey: `voice-start:${session.callId}`,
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
  recordSurfaceChange({
    sessionKey: session.sessionKey,
    surface: "voice",
    event: "detached",
    instanceId: session.callId,
    text:
      "Voice call ended: replies are written text again. The channel-voice speech rules no longer apply.",
    rollupKey: "voice:call-ended",
    data: { source: "voice", event: "call-ended", callId: session.callId },
    idempotencyKey: `voice-end:${session.callId}`,
  });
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
