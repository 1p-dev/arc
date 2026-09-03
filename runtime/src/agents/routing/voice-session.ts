/**
 * Process-local routing state for live voice calls.
 *
 * A genuine call starts under the automatic voice route even when the chat
 * already has a sticky /model selection. Once the operator selects a model
 * during that call, subsequent spoken turns use the session selection instead.
 * The call instance id is the lifecycle boundary: reconnecting the same
 * instance preserves the takeover, while a new instance resets it.
 *
 * This state is deliberately not persisted. A runtime restart cannot leave a
 * session falsely marked as an active call, and the voice registry will
 * establish the current instance again when the client reconnects.
 */

type VoiceRoutingSession = {
  instanceId: string;
  sessionModelSelected: boolean;
  expiresAt: number;
};

const MAX_VOICE_ROUTING_SESSIONS = 1_024;
const VOICE_ROUTING_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
// Plugins are evaluated through Jiti in more than one context. The public SDK
// barrel and the core router can therefore observe distinct module instances
// even though they share one runtime process. Anchor the map on globalThis so
// both sides see the same lifecycle state; it still vanishes on process restart.
const voiceRoutingGlobal = globalThis as typeof globalThis & {
  __easyRuntimeVoiceRoutingSessions?: Map<string, VoiceRoutingSession>;
};
const sessions =
  voiceRoutingGlobal.__easyRuntimeVoiceRoutingSessions ?? new Map<string, VoiceRoutingSession>();
voiceRoutingGlobal.__easyRuntimeVoiceRoutingSessions = sessions;

function clean(value: string): string {
  return value.trim();
}

function pruneExpired(now: number): void {
  for (const [sessionKey, state] of sessions) {
    if (state.expiresAt <= now) {
      sessions.delete(sessionKey);
    }
  }
}

function touch(sessionKey: string, state: VoiceRoutingSession, now: number): void {
  state.expiresAt = now + VOICE_ROUTING_SESSION_TTL_MS;
  // Reinsert so the map's oldest row is also the least recently touched row.
  sessions.delete(sessionKey);
  sessions.set(sessionKey, state);
}

function makeRoom(now: number): void {
  pruneExpired(now);
  while (sessions.size >= MAX_VOICE_ROUTING_SESSIONS) {
    const oldest = sessions.keys().next().value as string | undefined;
    if (!oldest) {
      break;
    }
    sessions.delete(oldest);
  }
}

/**
 * Establish a live call generation. Repeating the same instance is a
 * reconnect and preserves any mid-call model takeover. A different instance
 * is a genuine new call and resets to automatic voice routing.
 */
export function beginVoiceRoutingSession(params: { sessionKey: string; instanceId: string }): void {
  const sessionKey = clean(params.sessionKey);
  const instanceId = clean(params.instanceId);
  if (!sessionKey || !instanceId) {
    return;
  }
  const now = Date.now();
  const existing = sessions.get(sessionKey);
  if (existing?.instanceId === instanceId && existing.expiresAt > now) {
    touch(sessionKey, existing, now);
    return;
  }
  sessions.delete(sessionKey);
  makeRoom(now);
  sessions.set(sessionKey, {
    instanceId,
    sessionModelSelected: false,
    expiresAt: now + VOICE_ROUTING_SESSION_TTL_MS,
  });
}

/** Mark an accepted model selection made while this call is active. */
export function noteVoiceRoutingModelSelection(sessionKeyValue: string): boolean {
  const sessionKey = clean(sessionKeyValue);
  if (!sessionKey) {
    return false;
  }
  const now = Date.now();
  const state = sessions.get(sessionKey);
  if (!state || state.expiresAt <= now) {
    sessions.delete(sessionKey);
    return false;
  }
  state.sessionModelSelected = true;
  touch(sessionKey, state, now);
  return true;
}

/**
 * Whether an explicitly voice-scoped route should bypass the sticky session
 * model for this turn. Missing state keeps compatibility with older voice
 * callers that declare the voice surface but predate lifecycle registration.
 */
export function shouldVoiceRouteOverrideSessionModel(sessionKeyValue: string | undefined): boolean {
  const sessionKey = clean(sessionKeyValue ?? "");
  if (!sessionKey) {
    return true;
  }
  const now = Date.now();
  const state = sessions.get(sessionKey);
  if (!state) {
    return true;
  }
  if (state.expiresAt <= now) {
    sessions.delete(sessionKey);
    return true;
  }
  touch(sessionKey, state, now);
  return !state.sessionModelSelected;
}

/** End only the exact call generation; stale cleanup cannot clear a new call. */
export function endVoiceRoutingSession(params: {
  sessionKey: string;
  instanceId: string;
}): boolean {
  const sessionKey = clean(params.sessionKey);
  const instanceId = clean(params.instanceId);
  if (!sessionKey || !instanceId) {
    return false;
  }
  const existing = sessions.get(sessionKey);
  if (!existing || existing.instanceId !== instanceId) {
    return false;
  }
  sessions.delete(sessionKey);
  return true;
}

/** @internal Test isolation only. */
export function resetVoiceRoutingSessionsForTests(): void {
  sessions.clear();
}
