import path from "node:path";
import { AGENTS_BACKUP_BASENAME, AGENTS_BACKUP_PENDING_BASENAME } from "./agent-files-backup-names.js";
import { hashConfigSourceRaw } from "./write-transaction.js";

export { AGENTS_BACKUP_BASENAME, AGENTS_BACKUP_PENDING_BASENAME };
export const AGENTS_BACKUP_FORMAT = "player-one-agents-backup-v2";

export type AgentsListStandingBackupArtifact = {
  targetPath: string;
  stagedPath: string;
  content: string;
};

function rawAgentsList(root: unknown): unknown[] | null {
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return null;
  }
  const agents = (root as Record<string, unknown>).agents;
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) {
    return null;
  }
  const list = (agents as Record<string, unknown>).list;
  return Array.isArray(list) ? list : null;
}

/** Build the standing rollback artifact for any first files-only roster prune. */
export function createAgentsListStandingBackupArtifact(params: {
  configPath: string;
  sourceRaw: string | null;
  sourceParsed: unknown;
  committedRaw: string;
  committedParsed: unknown;
}): AgentsListStandingBackupArtifact | undefined {
  if (typeof params.sourceRaw !== "string") {
    return undefined;
  }
  const sourceAgents = rawAgentsList(params.sourceParsed);
  if (!sourceAgents || sourceAgents.length === 0 || rawAgentsList(params.committedParsed)) {
    return undefined;
  }

  const directory = path.dirname(params.configPath);
  return {
    targetPath: path.join(directory, AGENTS_BACKUP_BASENAME),
    stagedPath: path.join(directory, AGENTS_BACKUP_PENDING_BASENAME),
    content: `${JSON.stringify(
      {
        format: AGENTS_BACKUP_FORMAT,
        savedAt: new Date().toISOString(),
        sourceRootHash: hashConfigSourceRaw(params.sourceRaw),
        committedRootHash: hashConfigSourceRaw(params.committedRaw),
        note: "agents.list pruned from 1p.json by agent-files migration (PLAYER_ONE_AGENT_FILES=only). Authoritative copies live in <state>/agents/<id>/agent.json.",
        agents: sourceAgents,
      },
      null,
      2,
    )}\n`,
  };
}
