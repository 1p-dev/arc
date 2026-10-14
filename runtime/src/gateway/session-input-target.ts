import { randomUUID } from "node:crypto";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { isImportedAgentId } from "../agents/policy/imported-agents.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import type { EnsureSessionInputTargetParams, EnsureSessionInputTargetResult } from "../agents/session-input/types.js";
import { loadConfig } from "../config/config.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION, mergeSessionEntry, SessionStore } from "../config/sessions.js";
import { ENGRAM_ADMISSION_REQUIRED_ERROR } from "../engram/admission.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { isAcpSessionKey } from "../routing/session-key.js";
import { ensureAndBindSessionGeneration, resolveSessionGenerationIdentity } from "./session-generation-identity.js";
import { resolveGatewaySessionStoreTarget } from "./session-utils.js";

/**
 * Materialize one plugin delivery target only after its live catalogue row
 * exists. SessionStore, transcript, and catalogue identity are proven before
 * the target becomes usable; retries preserve the same generation.
 */
export async function ensureSessionInputTarget(
  params: EnsureSessionInputTargetParams,
): Promise<EnsureSessionInputTargetResult> {
  const requestedKey = params.sessionKey.trim();
  if (!requestedKey) {
    throw new Error("session_key_required");
  }
  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({
    cfg,
    key: requestedKey,
    scanLegacyKeys: false,
  });
  if (isEngramAgentId(target.agentId)) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  const existing = SessionStore.get(target.storePath, target.canonicalKey);
  if (!isAuthorizedSessionAgent({ cfg, sessionKey: requestedKey, entry: existing })) {
    if (isAcpSessionKey(requestedKey)) {
      throw new Error("session input target unavailable ACP session");
    }
    throw new Error(`session input target unknown agent id "${target.agentId}"`);
  }

  return await createSessionRecordInLane(target);
}

/**
 * The chat record for an agent that runs on ANOTHER instance.
 *
 * `isAuthorizedSessionAgent` refuses an imported (`a2a`) id everywhere, and it
 * is right to: no local session authority can start one, and refusing centrally
 * is what stops chat, teammate delivery, subagent spawn and session input each
 * needing their own guard. But a person still has a chat with an imported
 * agent, and that chat is a RECORD -- a store entry, a transcript and a
 * catalogue row -- not a dispatch. Creating it starts nothing: the remote
 * branch in `chat.send` sends the turn over A2A and never reaches the local
 * runtime, and the reply is appended rather than run.
 *
 * So this is the same creation, with the dispatch-authority check deliberately
 * not asked, and it is a NAMED function rather than a flag on the one above,
 * because a boolean that turns a guard off is a boolean somebody passes by
 * accident. Its only caller is A2A's own conversation layer
 * (`a2a/conversation/local-chat.ts`); anything that intends to START work on
 * the named agent must go through `ensureSessionInputTarget` and be refused.
 *
 * AND IT CARRIES THE POSITIVE CHECK ITS NAME IMPLIES. "Its only caller is
 * A2A's" was a docstring and nothing else: the function would have created a
 * store entry, a transcript binding and a catalogue row for a LOCAL agent id,
 * an unregistered id, or an id that names nothing -- everything
 * `isAuthorizedSessionAgent` refuses next door. The harm was bounded (a chat
 * that can never run) and the second named door for creating one is not a
 * place to leave a contract unenforced. Found by the independent review of
 * section 02 chunk B (F8).
 */
export async function ensureImportedAgentSessionRecord(
  params: EnsureSessionInputTargetParams,
): Promise<EnsureSessionInputTargetResult> {
  const requestedKey = params.sessionKey.trim();
  if (!requestedKey) {
    throw new Error("session_key_required");
  }
  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({ cfg, key: requestedKey, scanLegacyKeys: false });
  if (isEngramAgentId(target.agentId)) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  if (!isImportedAgentId(target.agentId)) {
    throw new Error(`imported agent session record unknown agent id "${target.agentId}"`);
  }
  return await createSessionRecordInLane(target);
}

/**
 * Create the store entry, prove the catalogue identity, and roll the entry back
 * if the binding fails. One owner, two callers with different authority rules.
 */
async function createSessionRecordInLane(
  target: ReturnType<typeof resolveGatewaySessionStoreTarget>,
): Promise<EnsureSessionInputTargetResult> {
  return await enqueueCommandInLane(resolveSessionLane(target.canonicalKey), async () => {
    let createdSessionId: string | undefined;
    try {
      const entry = await SessionStore.mutate(target.storePath, target.canonicalKey, (existing) => {
        if (existing?.sessionId?.trim()) {
          return undefined;
        }
        createdSessionId = randomUUID();
        return mergeSessionEntry(existing, {
          sessionId: createdSessionId,
          playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
          updatedAt: Date.now(),
        });
      });
      const sessionId = entry?.sessionId?.trim();
      if (!entry || !sessionId) {
        throw new Error("session input target was not created");
      }

      const identity = resolveSessionGenerationIdentity({
        sessionKey: target.canonicalKey,
        sessionId,
        agentId: target.agentId,
        storePath: target.storePath,
        sessionFile: entry.sessionFile,
        playerOneSessionVersion: entry.playerOneSessionVersion,
      });
      const bound = ensureAndBindSessionGeneration(identity, {
        requireCatalogueRow: true,
      });
      if (!bound.ok) {
        throw new Error(bound.error);
      }

      return { sessionKey: target.canonicalKey, sessionId };
    } catch (error) {
      if (createdSessionId) {
        await SessionStore.deleteIfSessionId(target.storePath, target.canonicalKey, createdSessionId);
      }
      throw error;
    }
  });
}
