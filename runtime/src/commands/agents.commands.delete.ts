import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { trashAgentData } from "../agents/registry/trash-agent-data.js";
import { type PlayerOneConfig, writeConfigFile } from "../config/config.js";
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

type GatewayRequest = { config: PlayerOneConfig; method: string; params?: unknown; timeoutMs: number };

/** One request to this instance's gateway. Rejects when none answers, or with the gateway's refusal. */
type AskGateway = (request: GatewayRequest) => Promise<unknown>;

export type AgentsDeleteDeps = { askGateway?: AskGateway };

type TrashOutcome = { moved: string[]; failed: Array<{ path: string; error: string }> };

/** What `agents.delete` answered, as far as this command reads it; anything else in the answer is left. */
function readGatewayDeleteAnswer(answer: unknown): { removedBindings?: number; trashed: TrashOutcome } {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const { removedBindings, trashed } = record(answer);
  const { moved, failed } = record(trashed);
  return {
    ...(typeof removedBindings === "number" ? { removedBindings } : {}),
    trashed: {
      moved: Array.isArray(moved) ? moved.filter((entry): entry is string => typeof entry === "string") : [],
      failed: (Array.isArray(failed) ? failed : []).flatMap((entry) => {
        const { path, error } = record(entry);
        return typeof path === "string" ? [{ path, error: typeof error === "string" ? error : "unknown error" }] : [];
      }),
    },
  };
}

/** Loopback, so "nothing is listening" comes back at once; this bounds a gateway too busy to say it is there. */
const GATEWAY_PROBE_TIMEOUT_MS = 5_000;
/** The delete moves the agent's workspace and transcripts into the trash, which can take a while on a large one. */
const GATEWAY_DELETE_TIMEOUT_MS = 120_000;

// Imported here so the gateway client is loaded only by a delete.
async function askLocalGateway(request: GatewayRequest): Promise<unknown> {
  const { callGateway } = await import("../gateway/call.js");
  const { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } = await import("../utils/message-channel.js");
  return await callGateway({ ...request, clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI });
}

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
 * (`agents.delete`, the same prune, removal and trash), and its caches hear of
 * it too. When none answers, the delete is done here, and opening the store is
 * safe because nobody else has it.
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

  const askGateway = deps.askGateway ?? askLocalGateway;
  const gatewayAnswers =
    cfg.gateway?.mode !== "remote" &&
    (await askGateway({ config: cfg, method: "health", timeoutMs: GATEWAY_PROBE_TIMEOUT_MS }).then(
      () => true,
      () => false,
    ));
  if (gatewayAnswers) {
    let answer: ReturnType<typeof readGatewayDeleteAnswer>;
    try {
      answer = readGatewayDeleteAnswer(
        await askGateway({
          config: cfg,
          method: "agents.delete",
          params: { agentId, deleteFiles: true },
          timeoutMs: GATEWAY_DELETE_TIMEOUT_MS,
        }),
      );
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
    reportTrash(answer.trashed);
    report(answer.removedBindings ?? result.removedBindings);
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
