import { randomUUID } from "crypto";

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
  ttsCredentialId?: string;
  metadata?: Record<string, unknown>;
};

export type VoiceSessionLookup = {
  callId?: string;
  sessionKey?: string;
};

const VOICE_MARKER = ":voice:";
const DEFAULT_TRANSPORT = "pipecat";

const sessionsBySessionKey = new Map<string, VoiceSessionRecord>();
const sessionKeyByCallId = new Map<string, string>();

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
    ttsCredentialId: cleanString(input.ttsCredentialId) ?? existing?.ttsCredentialId,
    metadata: cleanMetadata(input.metadata) ?? existing?.metadata,
  };
}

function storeVoiceSession(record: VoiceSessionRecord, previousCallId?: string): VoiceSessionRecord {
  if (previousCallId && previousCallId !== record.callId) {
    sessionKeyByCallId.delete(previousCallId);
  }
  sessionsBySessionKey.set(record.sessionKey, record);
  sessionKeyByCallId.set(record.callId, record.sessionKey);
  return record;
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
  if (requestedSessionKey && !isVoiceSessionKey(requestedSessionKey)) {
    throw new Error("Voice session keys must include ':voice:' so VOICE.md can be activated.");
  }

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
  return {
    ...session,
    updatedAt: new Date().toISOString(),
  };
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

export function buildVoiceSessionContext(sessionKey: string, isFirstTurn: boolean): string | undefined {
  const session = touchVoiceSession(sessionKey);
  if (!session) return undefined;

  const lines = [
    `[Live voice call active | Agent: ${session.agentId} | Call ID: ${session.callId} | Transport: ${session.transport}]`,
  ];

  if (!isFirstTurn) {
    return lines[0];
  }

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
    lines.push(`[Speech stack: ${speechBits.join(" | ")}]`);
  }

  const llmLabel = formatProviderModel(session.llmProvider, session.llmModel);
  if (llmLabel) {
    lines.push(`[Voice model override for this call: ${llmLabel}]`);
  }

  return lines.join("\n");
}
