import type { SessionEntry } from "../config/sessions/types.js";

type StartFields = Pick<SessionEntry, "sessionId" | "acp" | "startRefused" | "startedAt" | "systemSent">;

/**
 * Whether a chat's row says the chat has started. A row made only to keep a refused first message (`startRefused`) has
 * a session id for its transcript, and where the chat runs is still open. A run on the row settles it, whoever ran it.
 */
export function chatRowHasStarted(entry: Partial<StartFields> | undefined): boolean {
  if (!entry) {
    return false;
  }
  if (entry.acp) {
    return true;
  }
  const keptForRefusal = entry.startRefused === true && !entry.startedAt && !entry.systemSent;
  return Boolean(entry.sessionId?.trim()) && !keptForRefusal;
}
