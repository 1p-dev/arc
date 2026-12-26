// The Workspace an agent has here, by its owner rather than by an id: another
// installation's backup holds the same agent's Workspace under an id of its own.

import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";

/** The agent's own Workspace here: the row the next start keeps when it finds two (`ensureAgentWorkspaces`). */
export function ownWorkspaceHere(agentId: string): string | undefined {
  const row = getOrchestrationDb()
    .prepare("SELECT id FROM workspaces WHERE agentId = ? ORDER BY kind = 'agent' DESC, createdAt ASC, id ASC LIMIT 1")
    .get(...sqlParams(agentId)) as { id: string } | undefined;
  return row?.id;
}
