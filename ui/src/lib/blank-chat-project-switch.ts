/** Live blank-chat draft content captured before a project switch or fallback remount. */
export interface BlankChatDraftSnapshot {
  text: string;
  files: File[];
  /** The localStorage draftId currently holding persistence for this composer. */
  storageKey: string;
}

export type BlankChatDraftSwitchPlan =
  | { kind: "swap"; storageKey: string; restoreSaved: true }
  | { kind: "move"; removeKey: string | null; storageKey: string; writeText: string }
  | { kind: "keep-source-key"; storageKey: string };

/**
 * Decide how a composer's draft storage moves when `draftId` changes.
 *
 * - Normal navigation or sidebar project switches (`preserve === false`) swap
 *   slots as before, flushing the old key and restoring the new key's saved draft.
 * - Picking a project on the new-chat project line (`preserve === true`) keeps
 *   live text and attached files intact:
 *   - Empty composer (no text, no attachments): swap normally so any waiting
 *     draft for the target project still loads.
 *   - Non-empty composer and the target slot has no waiting draft: move
 *     persistence cleanly to the target slot and clear the old slot.
 *   - Non-empty composer and the target slot already has a waiting draft: do
 *     not overwrite that waiting draft; keep persisting under the prior key so
 *     both drafts remain safe (and sending discards only the prior key).
 */
export function planBlankChatDraftSwitch({
  preserve,
  previousStorageKey,
  nextDraftId,
  liveText,
  hasAttachments,
  nextDraftExists,
}: {
  preserve: boolean;
  previousStorageKey: string;
  nextDraftId: string;
  liveText: string;
  hasAttachments: boolean;
  nextDraftExists: boolean;
}): BlankChatDraftSwitchPlan {
  if (!preserve || (!liveText && !hasAttachments)) {
    return { kind: "swap", storageKey: nextDraftId, restoreSaved: true };
  }
  if (previousStorageKey === nextDraftId || nextDraftExists) {
    return { kind: "keep-source-key", storageKey: previousStorageKey };
  }
  return {
    kind: "move",
    removeKey: previousStorageKey,
    storageKey: nextDraftId,
    writeText: liveText,
  };
}

/**
 * Resolve which scoped agent index to compose for after picking a project on
 * the new-chat line: keep the agent the person was writing to whenever the new
 * project lists it; otherwise fall back predictably to `main` (if listed) or
 * the project's first chat-capable agent rather than a stale positional index.
 */
export function resolveBlankChatAgentIndexAfterProjectSwitch<T extends { id: string }>(
  agents: readonly T[],
  pinnedAgentId: string,
): number {
  if (agents.length === 0) return -1;
  const exact = agents.findIndex((agent) => agent.id === pinnedAgentId);
  if (exact >= 0) return exact;
  const mainIndex = agents.findIndex((agent) => agent.id === "main");
  if (mainIndex >= 0) return mainIndex;
  return 0;
}
