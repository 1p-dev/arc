import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { systemAgentRefusal } from "../agents/policy/system-agents.js";
import { trashAgentData } from "../agents/registry/trash-agent-data.js";
import { playerOneStatePath } from "../canon/paths.js";
import { writeConfigFile } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions.js";
import { formatErrorMessage } from "../infra/errors.js";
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
import { deleteThroughGateway, findGateway, type GatewayDeleteDeps } from "./agents.delete-gateway.js";

type AgentsDeleteOptions = {
  id: string;
  force?: boolean;
  json?: boolean;
};

export type AgentsDeleteDeps = GatewayDeleteDeps;

type TrashOutcome = { moved: string[]; failed: Array<{ path: string; error: string }> };

/**
 * Delete a registered agent.
 *
 * THROUGH THE GATEWAY WHEN ONE IS RUNNING. Everything stored about the agent
 * goes with it (`agents/agent-record/remove.ts`), and five of those places are
 * in the orchestration store, which only the gateway may open while it runs:
 * opening it marks every semantic lint that is still pending as interrupted,
 * which is right for the process that owns them after a crash and wrong for a
 * second process beside a live one, whose lint would then never be recorded.
 * So when this instance's gateway answers, it is asked to do the whole delete
 * (`agent.delete`, the one the web interface asks for), and its caches hear
 * of it too. When nothing listens where the gateway does, the delete is done
 * here, and opening the store is safe because nobody else has it. When
 * something listens there and does not answer, a gateway without a credential
 * this command can read or one too busy to answer, nothing is deleted and the
 * command says how to (`agents.delete-gateway.ts`).
 *
 * Until 2026-11-11 this command removed the registration, the profile row and
 * the tool override and nothing else, so a project went on listing and
 * counting the agent, and its tags, contact card and workspace rows waited for
 * the next agent of its id.
 *
 * A config in remote mode names a gateway that is not this instance's, so it
 * is never asked: this command edits the local config, as it always has.
 */
export async function agentsDeleteCommand(
  opts: AgentsDeleteOptions,
  runtime: RuntimeEnv = defaultRuntime,
  deps: AgentsDeleteDeps = {},
) {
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
  const refusal =
    agentId === DEFAULT_AGENT_ID ? `"${agentId}" cannot be deleted.` : systemAgentRefusal(agentId, "delete")?.message;
  if (refusal) {
    runtime.error(refusal);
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
  const quietRuntime = opts.json ? createQuietRuntime(runtime) : runtime;
  const report = (removedBindings: number) => {
    if (opts.json) {
      writeRuntimeJson(runtime, {
        agentId,
        workspace: workspaceDir,
        agentDir,
        sessionsDir,
        removedBindings,
        removedAllow: result.removedAllow,
      });
    } else {
      runtime.log(`Deleted agent: ${agentId}`);
    }
  };
  const reportTrash = (trashed: TrashOutcome) => {
    for (const destination of trashed.moved) {
      quietRuntime.log(`Moved to Trash: ${shortenHomePath(destination)}`);
    }
    for (const failure of trashed.failed) {
      quietRuntime.log(`Failed to move to Trash (manual delete): ${shortenHomePath(failure.path)}: ${failure.error}`);
    }
  };

  const gateway = await findGateway(cfg, deps);
  if (gateway.is === "not-answering") {
    // Not done here instead: the stores are the gateway's while it runs, and
    // its caches would go on answering for the agent.
    runtime.error(
      `"${agentId}" was not deleted: a gateway is listening at ${gateway.at} and did not answer this command ` +
        `(${gateway.why}), and the agent's stored data is the gateway's to change while it runs. ` +
        'Delete the agent in the web interface (open its page and choose "Delete this agent"), ' +
        "or stop the gateway and run this again.",
    );
    runtime.exit(1);
    return;
  }
  if (gateway.is === "answering") {
    let answer: Awaited<ReturnType<typeof deleteThroughGateway>>;
    try {
      answer = await deleteThroughGateway(cfg, agentId, deps);
    } catch (error) {
      // Not done here instead: the gateway is running, so the stores are its
      // to write, and it may be part of the way through this very delete.
      runtime.error(
        `The running gateway did not delete "${agentId}": ${formatErrorMessage(error)}. ` +
          'Check "agents list", and run this again if the agent is still there.',
      );
      runtime.exit(1);
      return;
    }
    if (!opts.json) {
      logConfigUpdated(runtime);
    }
    if (answer.trashed) {
      quietRuntime.log(`Moved to Trash: ${shortenHomePath(playerOneStatePath(".trash"))}`);
    }
    if (answer.notDone.length > 0) {
      quietRuntime.log(`The gateway deleted the agent and could not finish: ${answer.notDone.join("; ")}`);
    }
    report(result.removedBindings);
    return;
  }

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

  // Everything stored about the agent goes with it, through the one removal
  // every delete shares, so an agent added later under this id starts with
  // nothing of this one. After the commit, which is what defines the delete; a
  // place that could not be removed is said and not thrown, because the agent
  // is already gone. The store's opener, not its result: an open that throws
  // costs only the places that are in that store. Imported here so the
  // databases are loaded only by a delete.
  const { describeRemovalFailures, removeAgentRecord } = await import("../agents/agent-record/remove.js");
  const { getOrchestrationDb } = await import("../player-one-db/orchestration-store.js");
  const notRemoved = describeRemovalFailures(await removeAgentRecord(agentId, { store: getOrchestrationDb }));
  if (notRemoved) {
    quietRuntime.log(`Not everything stored about the agent was removed: ${notRemoved}`);
  }

  // One implementation, shared with the `agents.delete` RPC and the teardown
  // core: both the workspace and the agent's state directory move into
  // `<state>/.trash`, and the deletion tombstone stays where its reader looks.
  reportTrash(await trashAgentData({ agentId, workspaceDir, extraDirs: [agentDir, sessionsDir] }));
  report(result.removedBindings);
}
