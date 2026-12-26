// Whether an agent is one of this instance's, and where it works, for an
// import that would otherwise write over what belongs to it or move it.

import fs from "node:fs";
import { isBootstrapAgentRegistration, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import { agentFilePath, resolveAgentsDir } from "../config/agent-files.js";
import type { PlayerOneConfig } from "../config/config.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { resolveUserPath } from "../utils.js";
import { ownWorkspaceHere } from "./own-workspace.js";

/** The config as the runtime reads it, the agents' own registration files included. */
export function readPlayerOneConfig(): Record<string, unknown> {
  const raw = JSON.parse(fs.readFileSync(resolvePlayerOneConfigPath(), "utf-8")) as Record<string, unknown>;
  return composeAgentsIntoConfig(raw);
}

/**
 * The agents of a composed config, each with the folder its registration names.
 * Main without a registration is one of them only by the runtime's own rule,
 * while no agent is registered: once others are, as after a first start on a
 * config without main, it is no agent here. Null when the list is not one.
 */
function agentsIn(config: Record<string, unknown>): Map<string, string | null> | null {
  if (isBootstrapAgentRegistration(config as PlayerOneConfig)) {
    return new Map([[DEFAULT_AGENT_ID, null]]);
  }
  const list = (config.agents as { list?: unknown }).list;
  if (!Array.isArray(list)) {
    return null;
  }
  return new Map(
    (list as Array<{ id?: unknown; workspace?: unknown } | null>).flatMap((entry): Array<[string, string | null]> => {
      if (typeof entry?.id !== "string") {
        return [];
      }
      const named = typeof entry.workspace === "string" && entry.workspace.trim() ? entry.workspace : null;
      return [[normalizeAgentId(entry.id), named]];
    }),
  );
}

/** The agents here, or null when the roster cannot be read. */
function rosterHere(): ReadonlyMap<string, string | null> | null {
  try {
    return agentsIn(readPlayerOneConfig());
  } catch {
    return null;
  }
}

/**
 * Says whether an agent is here, from the roster as it is now. Doubt counts as
 * yes, because the other answer lets the import replace what is the agent's: a
 * roster that cannot be read, and a registration file the roster leaves out
 * because it is damaged or cannot be reached. Only a file that is not there
 * says no, so never `existsSync`, which says no to every error.
 */
export function agentHereCheck(): (agentId: string) => boolean {
  const registered = rosterHere();
  return (agentId) => {
    const id = normalizeAgentId(agentId);
    if (registered === null || registered.has(id)) {
      return true;
    }
    try {
      return fs.statSync(agentFilePath(id), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  };
}

/** The folder a registration file names, when it can still be read that far. */
function folderInDamagedFile(agentId: string): string | undefined {
  try {
    const file = JSON.parse(fs.readFileSync(agentFilePath(agentId), "utf-8")) as { agent?: { workspace?: unknown } };
    const folder = file.agent?.workspace;
    return typeof folder === "string" && folder.trim() ? folder : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The folder an agent that is here works in: the one its registration names,
 * also when the file is damaged, else its Workspace's, else where the runtime
 * looks for it. Replacing the agent must never move it to another folder. The
 * config on disk can name it with a `~`, so it is resolved here.
 */
export function agentFolderHere(config: object, agentId: string, registered: string | null): string {
  const named = registered ?? folderInDamagedFile(agentId);
  if (named) {
    return resolveUserPath(named);
  }
  const own = ownWorkspaceHere(agentId);
  const row = own
    ? (getOrchestrationDb()
        .prepare("SELECT localPath FROM workspaces WHERE id = ?")
        .get(...sqlParams(own)) as { localPath: string } | undefined)
    : undefined;
  return row?.localPath ? resolveUserPath(row.localPath) : resolveAgentWorkspaceDir(config as PlayerOneConfig, agentId);
}

/** The agents with a registration file, also those the roster leaves out because it is damaged. */
function idsWithAFile(): string[] {
  try {
    return fs
      .readdirSync(resolveAgentsDir())
      .filter((name) => name === normalizeAgentId(name) && fs.existsSync(agentFilePath(name)));
  } catch {
    return [];
  }
}

/** The folder each agent here works in, a damaged one's included. Agents can share one. Empty when the config cannot be read. */
export function agentFoldersHere(): Array<{ id: string; folder: string }> {
  try {
    const config = readPlayerOneConfig();
    const folders = agentsIn(config) ?? new Map<string, string | null>([[DEFAULT_AGENT_ID, null]]);
    for (const id of idsWithAFile()) {
      if (!folders.has(id)) {
        folders.set(id, null);
      }
    }
    return [...folders].map(([id, named]) => ({ id, folder: agentFolderHere(config, id, named) }));
  } catch {
    return [];
  }
}
