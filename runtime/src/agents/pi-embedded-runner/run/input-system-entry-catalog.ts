import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import type { InputSystemEntry } from "../../../sessions/system-entry.js";

export type EngramSessionContextCatalogIdentity = {
  sessionKey: string;
  sessionId: string;
  memorySlug: string;
};

/** Resolve the safe identity metadata used only after Engram admission passes. */
export function resolveEngramSessionContextCatalogIdentity(params: {
  agentId: string | undefined;
  sessionKey: string | undefined;
  sessionId: string;
  input: InputSystemEntry;
}): EngramSessionContextCatalogIdentity | undefined {
  if (!isEngramAgentId(params.agentId) || params.input.type !== "engram-session-context") {
    return undefined;
  }
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    throw new Error("engram_chat_session_key_required");
  }
  const memorySlug = typeof params.input.data?.memorySlug === "string" ? params.input.data.memorySlug.trim() : "";
  if (!memorySlug) {
    throw new Error("engram_chat_memory_slug_required");
  }

  return { sessionKey, sessionId: params.sessionId, memorySlug };
}
