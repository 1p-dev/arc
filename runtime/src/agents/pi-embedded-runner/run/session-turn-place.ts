import { isSamePath } from "../../../canon/paths.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import {
  getSessionEntry,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  resolveStorePath,
  type SessionEntry,
} from "../../../config/sessions.js";
import { normalizeAgentId } from "../../../routing/session-key.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveAgentDir, resolveAgentWorkspaceDir, resolveSessionAgentId } from "../../agent-scope.js";
import { resolveIngressWorkspaceOverrideForSpawnedRun } from "../../spawned-context.js";
import type { SessionLastTurn } from "./session-last-turn.js";

/**
 * Where a session's turns run, from its live row and the configuration and
 * never from a record of a turn: the transcript the row names (contained in
 * the agent's sessions folder, as every reader resolves it), the agent its key
 * names, that agent's directory, and the workspaces its turns run in.
 *
 * A run that only compacts repeats a turn, and its transcript, workspace and
 * agent directory decide which files it reads and where it writes the
 * summary. So they come from here, and a turn that names others is refused.
 */
export type SessionTurnPlace = {
  /** The session's keys: the one its row is stored under first. */
  sessionKeys: readonly string[];
  sessionId: string;
  agentId: string;
  sessionFile: string;
  /** Where its runs go by default: a helper's inherited workspace, else its agent's. */
  workspaceDir: string;
  /** Every workspace a turn of this session runs in. */
  workspaceDirs: readonly string[];
  agentDir: string;
};

/** The place of one row, under its key. */
export function sessionTurnPlace(params: {
  config: PlayerOneConfig;
  sessionKeys: readonly string[];
  agentId: string;
  storePath: string;
  entry: SessionEntry & { sessionId: string };
}): SessionTurnPlace {
  const { config, agentId, entry } = params;
  const sessionFile = resolveSessionFilePath(
    entry.sessionId,
    entry,
    resolveSessionFilePathOptions({ agentId, storePath: params.storePath }),
  );
  const agentWorkspace = resolveUserPath(resolveAgentWorkspaceDir(config, agentId));
  // A helper's runs go to the workspace it was spawned with, as the agent
  // method sends them (gateway/server-methods/agent.ts); its chat turns go to
  // its agent's.
  const inherited = resolveIngressWorkspaceOverrideForSpawnedRun({
    spawnedBy: entry.spawnedBy,
    workspaceDir: entry.spawnedWorkspaceDir,
  });
  const inheritedWorkspace = inherited ? resolveUserPath(inherited) : undefined;
  return {
    sessionKeys: params.sessionKeys,
    sessionId: entry.sessionId,
    agentId,
    sessionFile,
    workspaceDir: inheritedWorkspace ?? agentWorkspace,
    workspaceDirs: inheritedWorkspace ? [inheritedWorkspace, agentWorkspace] : [agentWorkspace],
    agentDir: resolveAgentDir(config, agentId),
  };
}

/** The place of the first of a session's keys that has a row, or undefined when none has. */
export function readSessionTurnPlace(params: {
  config: PlayerOneConfig;
  sessionKeys: readonly string[];
}): SessionTurnPlace | undefined {
  for (const sessionKey of params.sessionKeys) {
    const agentId = resolveSessionAgentId({ sessionKey, config: params.config });
    const storePath = resolveStorePath(params.config.session?.store, { agentId });
    const entry = getSessionEntry(storePath, sessionKey);
    if (!entry?.sessionId) {
      continue;
    }
    return sessionTurnPlace({
      config: params.config,
      sessionKeys: [sessionKey, ...params.sessionKeys.filter((key) => key !== sessionKey)],
      agentId,
      storePath,
      entry: { ...entry, sessionId: entry.sessionId },
    });
  }
  return undefined;
}

export type LastTurnPlaceRefusal =
  | "no_row"
  | "other_session"
  | "other_transcript"
  | "other_agent"
  | "other_session_file"
  | "other_workspace"
  | "other_agent_dir";

export type LastTurnBinding = { ok: true; turn: SessionLastTurn } | { ok: false; reason: LastTurnPlaceRefusal };

function samePath(recorded: unknown, live: string): boolean {
  return typeof recorded === "string" && recorded.trim().length > 0 && isSamePath(resolveUserPath(recorded), live);
}

/**
 * A turn bound to the session's live place: refused when it names another
 * session, transcript, agent, transcript file, workspace or agent directory,
 * and otherwise given the place's own values for each. A turn that named no
 * agent or agent directory leaves them to the run, as the turn did. Fast mode
 * a turn was simply handed as on (a scheduled job's) is not repeated: it costs
 * more, and the switch behind it may be off by now. The model's configuration
 * then decides; the chat's own switch is read again by the run (`chatFastMode`).
 */
export function bindLastTurnToPlace(turn: SessionLastTurn, place: SessionTurnPlace): LastTurnBinding {
  const sessionKey = turn.sessionKey?.trim();
  if (!sessionKey || !place.sessionKeys.includes(sessionKey)) {
    return { ok: false, reason: "other_session" };
  }
  if (turn.sessionId !== place.sessionId) {
    return { ok: false, reason: "other_transcript" };
  }
  if (turn.agentId !== undefined && normalizeAgentId(turn.agentId) !== place.agentId) {
    return { ok: false, reason: "other_agent" };
  }
  if (!samePath(turn.sessionFile, place.sessionFile)) {
    return { ok: false, reason: "other_session_file" };
  }
  const workspaceDir = place.workspaceDirs.find((dir) => samePath(turn.workspaceDir, dir));
  if (!workspaceDir) {
    return { ok: false, reason: "other_workspace" };
  }
  if (turn.agentDir !== undefined && !samePath(turn.agentDir, place.agentDir)) {
    return { ok: false, reason: "other_agent_dir" };
  }
  return {
    ok: true,
    turn: {
      ...turn,
      ...(turn.fastMode === true ? { fastMode: undefined } : {}),
      sessionKey,
      sessionId: place.sessionId,
      ...(turn.agentId !== undefined ? { agentId: place.agentId } : {}),
      sessionFile: place.sessionFile,
      workspaceDir,
      ...(turn.agentDir !== undefined ? { agentDir: place.agentDir } : {}),
    },
  };
}
