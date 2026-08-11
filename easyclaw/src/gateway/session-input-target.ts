import { randomUUID } from "node:crypto";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import type {
  EnsureSessionInputTargetParams,
  EnsureSessionInputTargetResult,
} from "../agents/session-input/types.js";
import { loadConfig } from "../config/config.js";
import {
  CURRENT_EASY_SESSION_VERSION,
  mergeSessionEntry,
  SessionStore,
} from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import {
  ensureAndBindSessionGeneration,
  resolveSessionGenerationIdentity,
} from "./session-generation-identity.js";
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
  const target = resolveGatewaySessionStoreTarget({
    cfg: loadConfig(),
    key: requestedKey,
    scanLegacyKeys: false,
  });
  if (isEngramAgentId(target.agentId)) {
    throw new Error("engram_coordinator_admission_required");
  }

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
          easySessionVersion: CURRENT_EASY_SESSION_VERSION,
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
        easySessionVersion: entry.easySessionVersion,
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
        await SessionStore.deleteIfSessionId(
          target.storePath,
          target.canonicalKey,
          createdSessionId,
        );
      }
      throw error;
    }
  });
}
