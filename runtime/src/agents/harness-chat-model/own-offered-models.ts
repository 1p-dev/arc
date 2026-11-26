/**
 * The models a harness on its own sign-in (`models.own`, Antigravity CLI) last listed for an agent: the values of its
 * model option and their names, as the agent's latest session opened with them. Its chats' pickers read them while no
 * session of theirs is open (`own-chat-models.ts`), so a chat shows what the person's sign-in offers, not every model
 * the definition knows from every plan (A-1127: an Ultra chat listed the 4.6 models only a Pro sign-in offers). Each
 * agent runs on one computer's sign-in, so the agent is the key. Held in memory: after a restart, until a session
 * opens, the picker shows the definition's list.
 */

export type OwnOfferedModels = { available: readonly string[]; names?: Readonly<Record<string, string>> };

const lastOffered = new Map<string, OwnOfferedModels>();

/** Keeps what a session of `agentId` lists now; an empty list keeps the last one. */
export function rememberOwnOfferedModels(agentId: string, offered: OwnOfferedModels): void {
  if (offered.available.length === 0) {
    return;
  }
  lastOffered.set(agentId, {
    available: [...offered.available],
    ...(offered.names ? { names: { ...offered.names } } : {}),
  });
}

/** What a session of `agentId` last listed, or undefined before any has. */
export function lastOwnOfferedModels(agentId: string): OwnOfferedModels | undefined {
  return lastOffered.get(agentId);
}

/** Test seam: forget every agent's list. */
export function forgetOwnOfferedModelsForTest(): void {
  lastOffered.clear();
}
