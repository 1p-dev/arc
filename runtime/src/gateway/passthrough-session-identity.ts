import {
  ensureBoundChatSessionIdentity,
  transitionChatSessionIdentity,
  verifyChatSessionIdentity,
} from "../chat-catalog/store.js";
import { SessionStore, type SessionEntry } from "../config/sessions.js";
import {
  ensureAndBindSessionGeneration,
  resolveSessionGenerationIdentity,
  verifySessionGenerationIdentity,
} from "./session-generation-identity.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_SESSION_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:`;

/** A stale passthrough generation must stop fallback dispatch immediately. */
export class PassthroughSessionGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassthroughSessionGenerationError";
  }
}

function requirePassthroughNamespace(params: { sessionKey: string; agentId: string }): void {
  if (
    params.agentId !== PASSTHROUGH_AGENT_ID ||
    !params.sessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX)
  ) {
    throw new PassthroughSessionGenerationError("passthrough_session_identity_namespace_mismatch");
  }
}

function generationIdentity(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile: string;
  sessionEntry: SessionEntry;
}) {
  requirePassthroughNamespace(params);
  return resolveSessionGenerationIdentity({
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: PASSTHROUGH_AGENT_ID,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    easySessionVersion: params.sessionEntry.easySessionVersion,
  });
}

export function isPassthroughSessionGenerationError(
  error: unknown,
): error is PassthroughSessionGenerationError {
  return error instanceof PassthroughSessionGenerationError;
}

/**
 * Publish a proven passthrough generation while the caller holds the
 * session-store lock after persisting it. A stale generation moves by exact
 * A -> B catalogue CAS; a genuinely missing row is materialised already bound
 * to B. The caller must restore its Store write when this throws.
 */
export function establishPassthroughSessionGenerationIdentity(params: {
  sessionKey: string;
  sessionId: string;
  expectedSessionId: string | null;
  agentId: string;
  storePath: string;
  sessionFile: string;
  sessionEntry: SessionEntry;
}): void {
  const identity = generationIdentity(params);
  const result = ensureAndBindSessionGeneration(identity, {
    requireCatalogueRow: true,
    bindCatalogueIdentity: (candidate) => {
      if (params.expectedSessionId && params.expectedSessionId !== candidate.sessionId) {
        const transitioned = transitionChatSessionIdentity({
          sessionKey: candidate.sessionKey,
          expectedSessionId: params.expectedSessionId,
          nextSessionId: candidate.sessionId,
          agentId: candidate.agentId,
        });
        return transitioned === "missing"
          ? ensureBoundChatSessionIdentity(candidate)
          : transitioned;
      }
      return ensureBoundChatSessionIdentity(candidate);
    },
  });
  if (!result.ok) {
    throw new PassthroughSessionGenerationError(result.error);
  }
}

/** Materialise and bind one proven passthrough generation before model dispatch. */
export async function ensurePassthroughSessionGenerationIdentity(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile: string;
  sessionEntry: SessionEntry;
}): Promise<void> {
  const identity = generationIdentity(params);
  await SessionStore.mutate(identity.storePath, identity.sessionKey, () => {
    establishPassthroughSessionGenerationIdentity({
      ...params,
      expectedSessionId: params.sessionId,
    });
    return undefined;
  });
}

/** Re-prove an already-bound generation without recreating a missing catalogue row. */
export async function assertPassthroughSessionGenerationIdentity(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  storePath: string;
  sessionFile: string;
  sessionEntry: SessionEntry;
}): Promise<void> {
  const identity = generationIdentity(params);
  await SessionStore.mutate(identity.storePath, identity.sessionKey, () => {
    const result = verifySessionGenerationIdentity(identity);
    if (!result.ok) {
      throw new PassthroughSessionGenerationError(result.error);
    }
    const catalogue = verifyChatSessionIdentity(identity);
    if (catalogue !== "same") {
      throw new PassthroughSessionGenerationError(
        catalogue === "missing"
          ? `chat catalogue row disappeared before dispatching ${identity.sessionId}`
          : `chat catalogue generation conflicts with ${identity.sessionId}`,
      );
    }
    return undefined;
  });
}
