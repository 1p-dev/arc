/**
 * One point read of a chat's row: everything the titler needs to decide, and
 * where to read its opening from.
 *
 * Deliberately ONE query. The title's provenance and the transcript's location
 * both live on the same row, and asking twice at the end of every run is a
 * second indexed hit for an answer already in hand.
 */

import { loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import {
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  resolveStorePath,
} from "../../config/sessions/paths.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { SessionTitleSource } from "../../sessions/session-title-authority.js";

export type AutoTitleSessionRow = {
  agentId: string;
  /** The chat's transcript, or undefined when it has no session id yet. */
  transcriptPath: string | undefined;
  title: string | null;
  titleSource: SessionTitleSource | null;
  /** The model the chat last ran and its pinned auth profile: the account its title runs on. */
  modelProvider?: string;
  model?: string;
  authProfileOverride?: string;
  poolId?: string;
  poolAssignedBy?: SessionPoolAssignedBy;
};

/** Read the chat's row, or undefined when the store has no entry for the key. */
export function readAutoTitleSessionRow(sessionKey: string): AutoTitleSessionRow | undefined {
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId });
  const entry = SessionStore.get(storePath, sessionKey);
  if (!entry) {
    return undefined;
  }
  return {
    agentId,
    transcriptPath: entry.sessionId
      ? resolveSessionFilePath(entry.sessionId, entry, resolveSessionFilePathOptions({ agentId, storePath }))
      : undefined,
    title: entry.title ?? null,
    titleSource: entry.titleSource ?? null,
    ...(entry.modelProvider ? { modelProvider: entry.modelProvider } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.authProfileOverride ? { authProfileOverride: entry.authProfileOverride } : {}),
    ...(entry.poolId ? { poolId: entry.poolId } : {}),
    ...(entry.poolAssignedBy ? { poolAssignedBy: entry.poolAssignedBy } : {}),
  };
}
