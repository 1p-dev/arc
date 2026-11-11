import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { trashAgentData } from "../agents/registry/trash-agent-data.js";
import { writeConfigFile } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions.js";
import { formatErrorMessage } from "../infra/errors.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { createQuietRuntime, requireValidConfig } from "./agents.command-shared.js";
import {
  findAgentEntryIndex,
  listRegisteredAgentEntries,
  pruneAgentConfig,
  withRegisteredAgents,
} from "./agents.config.js";

type AgentsDeleteOptions = {
  id: string;
  force?: boolean;
  json?: boolean;
};

export async function agentsDeleteCommand(opts: AgentsDeleteOptions, runtime: RuntimeEnv = defaultRuntime) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }

  const input = opts.id?.trim();
  if (!input) {
    runtime.error("Agent id is required.");
    runtime.exit(1);
    return;
  }

  const agentId = normalizeAgentId(input);
  if (agentId !== input) {
    runtime.log(`Normalized agent id to "${agentId}".`);
  }
  if (agentId === DEFAULT_AGENT_ID || agentId === ENGRAM_AGENT_ID) {
    runtime.error(`"${agentId}" cannot be deleted.`);
    runtime.exit(1);
    return;
  }

  if (findAgentEntryIndex(listRegisteredAgentEntries(cfg), agentId) < 0) {
    runtime.error(`Agent "${agentId}" not found.`);
    runtime.exit(1);
    return;
  }

  if (!opts.force) {
    if (!process.stdin.isTTY) {
      runtime.error("Non-interactive session. Re-run with --force.");
      runtime.exit(1);
      return;
    }
    const prompter = createClackPrompter();
    const confirmed = await prompter.confirm({
      message: `Delete agent "${agentId}" and prune workspace/state?`,
      initialValue: false,
    });
    if (!confirmed) {
      runtime.log("Cancelled.");
      return;
    }
  }

  // The agent's own registration file may set its workspace and agent dir.
  const registered = withRegisteredAgents(cfg);
  const workspaceDir = resolveAgentWorkspaceDir(registered, agentId);
  const agentDir = resolveAgentDir(registered, agentId);
  const sessionsDir = resolveSessionTranscriptsDirForAgent(agentId);

  const result = pruneAgentConfig(cfg, agentId);
  try {
    await writeConfigFile(result.config, { agentFileDeleteIds: [agentId] });
  } catch (error) {
    // A runtime-refresh/finalization error with persisted=true means the root
    // config, tombstone, and agent-file removal are already durable. Continue
    // the one-shot post-commit cleanup; retrying cannot find the deleted agent.
    if ((error as { persisted?: unknown } | null)?.persisted !== true) {
      throw error;
    }
  }
  if (!opts.json) {
    logConfigUpdated(runtime);
  }
  const quietRuntime = opts.json ? createQuietRuntime(runtime) : runtime;

  // The agent's profile row (1p.db) and its stored tool override go with it,
  // so an agent added later under this id starts with neither. Its other
  // catalogue rows are the gateway's to remove (`forgetDeletedAgentRows`):
  // this command opens no orchestration store. After the commit, which is what
  // defines the delete; a failure is said and not thrown, because the agent is
  // already gone. Imported here so the database is loaded only by a delete.
  try {
    const { deleteAgentProfileRow } = await import("../agents/agent-profiles/store.js");
    deleteAgentProfileRow(agentId);
    const { deleteAgentToolConfig } = await import("../agents/tools/registry/agent-tool-config.js");
    await deleteAgentToolConfig(agentId);
  } catch (error) {
    quietRuntime.log(`Failed to remove the agent's profile row and tool override: ${formatErrorMessage(error)}`);
  }

  // One implementation, shared with the `agents.delete` RPC and the teardown
  // core: both the workspace and the agent's state directory move into
  // `<state>/.trash`, and the deletion tombstone stays where its reader looks.
  const trashed = await trashAgentData({ agentId, workspaceDir, extraDirs: [agentDir, sessionsDir] });
  for (const destination of trashed.moved) {
    quietRuntime.log(`Moved to Trash: ${shortenHomePath(destination)}`);
  }
  for (const failure of trashed.failed) {
    quietRuntime.log(`Failed to move to Trash (manual delete): ${shortenHomePath(failure.path)}: ${failure.error}`);
  }

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      workspace: workspaceDir,
      agentDir,
      sessionsDir,
      removedBindings: result.removedBindings,
      removedAllow: result.removedAllow,
    });
  } else {
    runtime.log(`Deleted agent: ${agentId}`);
  }
}
