/**
 * Changing an existing agent's type, worker or coding: its tools, its stored
 * skills and its row of `agent_profiles`, as one change.
 *
 * The operator makes it on the agent's Tools page, or by approving a
 * permission request; both come through `agents/tools/rpc.ts`, which owns the
 * agent's registration and hands its two writes in. What the lists become is
 * `type-lists.ts`. The agent's ROLE.md, memory, files and chats are not read
 * or written here.
 *
 * ORDER. The tool override and the registration first, then prompt-config.json,
 * then the row. The row decides the prompt and the loaded tools from the next
 * turn, so it is written once everything it stands for is in place. When a
 * step fails, the ones before it are put back and the change throws with words
 * for the operator, naming any part that could not be put back.
 *
 * One change at a time for each agent, so a second click finds the type the
 * first one left.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveAgentLocalResourcePrincipalFromEntry } from "../../canon/agent-local-resource-principal.js";
import { AGENT_TYPE_NOUNS, type ChangeableAgentType } from "../../canon/agent-types.js";
import { writeFileAtomic } from "../../infra/atomic-write.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isSeededHarnessAgentId } from "../agent-harness/seeded.js";
import { getAgentHarnessOrUnavailable } from "../agent-harness/store.js";
import { agentHasLocalResourcePrincipal } from "../policy/local-resource-principal.js";
import { isRequiredSystemAgentId } from "../policy/system-agents.js";
import {
  getDefaultConfig,
  invalidatePromptConfigCache,
  PROMPT_CONFIG_FILENAME,
  readPromptConfig,
  writePromptConfig,
} from "../prompt-config/config.js";
import { resolveAgentWorkspaceDir } from "../registry/agent-workspace.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import type { ResolvedToolConfig } from "../tools/policy/agent-groups.js";
import {
  type AgentToolConfig,
  deleteAgentToolConfig,
  getAgentToolConfig,
  setAgentToolConfig,
} from "../tools/registry/agent-tool-config.js";
import { guessWorkerKind } from "./guess.js";
import { resolveAgentProfileId } from "./resolve.js";
import { agentProfileRowKey, readAgentProfileRow, recordChosenAgentProfile } from "./store.js";
import type { AgentProfileId } from "./table.js";
import {
  acceptSentToolLists,
  carryPromptConfig,
  carryToolLists,
  toolConfigOfType,
  type ToolLists,
} from "./type-lists.js";
import type { WorkerKindId } from "./worker-kinds.js";

const log = createSubsystemLogger("agent-profiles");

// One queue per process, however many times the plugin loader evaluates this module.
const changes = resolveGlobalSingleton(Symbol.for("player-one.agents.agent-type-changes"), () => new KeyedAsyncQueue());

/** Run one tool or type change at a time for each agent, keyed by its normalized id. */
export async function enqueueAgentToolChange<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  return await changes.enqueue(agentProfileRowKey(agentId) || agentId, fn);
}

/**
 * Why this agent's type is not the operator's to change, as the end of "Not
 * changed: ...", or null. Something else decides what such an agent is: the
 * platform, its jail, its harness or the installation it runs on. Throws when
 * the harness or profile table cannot be read, so that no change is made on a guess.
 */
export function agentTypeChangeRefusal(
  agentId: string,
  entry: Record<string, unknown>,
  defaultSandbox: unknown,
  options?: { defaultAgentId?: string },
): string | null {
  const key = agentProfileRowKey(agentId);
  if (isRequiredSystemAgentId(key) || isRequiredSystemAgentId(agentId)) {
    return "it is one of Arc's own system agents, whose type is fixed";
  }
  if (
    entry.default === true ||
    key === DEFAULT_AGENT_ID ||
    (options?.defaultAgentId !== undefined && key === agentProfileRowKey(options.defaultAgentId))
  ) {
    return "it is the main agent, whose type is fixed";
  }
  if (isEffectiveSandboxActive(entry, defaultSandbox)) {
    return "it is sandboxed, and its jail decides its tools and skills";
  }
  if (resolveAgentLocalResourcePrincipalFromEntry(entry) === "none" || !agentHasLocalResourcePrincipal(agentId)) {
    return "it runs on another installation, which decides its type";
  }
  if (
    isSeededHarnessAgentId(key) ||
    getAgentHarnessOrUnavailable(agentId) ||
    readAgentProfileRow(agentId)?.profile === "harness"
  ) {
    return "it runs on a coding harness, which decides its tools and skills";
  }
  return null;
}

/** The registration's side of a change, which its owner (`agents/tools/rpc.ts`) writes. Both throw when they cannot. */
export type AgentRegistrationTools = {
  /** Re-read and verify the agent's registration inside the per-agent queue, returning the composed config. */
  prepare?: () => Promise<{ config?: Record<string, unknown>; replacesHandWrittenPolicy?: boolean } | void>;
  /** Resolve the agent's tools from its stored override and write them. */
  store: () => Promise<ResolvedToolConfig>;
  /** Write back the tools the registration held before. */
  putBack: () => Promise<void>;
};

export type AgentTypeChange = {
  agentId: string;
  to: ChangeableAgentType;
  /** The lists as the operator saw and saved them for the new type; left out, the stored ones are carried over. */
  lists?: ToolLists;
  /**
   * The operator confirmed replacing a tool policy written by hand in the
   * registration. Nothing of it is carried over, and an agent already of the
   * type may have it replaced by the type's own tools.
   */
  replacesHandWrittenPolicy?: boolean;
};

export type ChangedAgentType = { stored: AgentToolConfig; resolved: ResolvedToolConfig };

/** Change the agent's type. Throws, with words for the operator, when it was not changed. */
export async function changeAgentType(
  change: AgentTypeChange,
  registration: AgentRegistrationTools,
): Promise<ChangedAgentType> {
  return await enqueueAgentToolChange(change.agentId, async () => await runChange(change, registration));
}

async function runChange(change: AgentTypeChange, registration: AgentRegistrationTools): Promise<ChangedAgentType> {
  const { agentId, to } = change;
  const prepared = await registration.prepare?.();
  const replacesHandWrittenPolicy = prepared?.replacesHandWrittenPolicy ?? change.replacesHandWrittenPolicy;
  const { from, kind } = readCurrentType(agentId);
  if (from === to && !replacesHandWrittenPolicy) {
    throw new Error(`Not changed: it is already ${AGENT_TYPE_NOUNS[to]}.`);
  }
  const before = getAgentToolConfig(agentId);
  const lists = change.lists ? acceptSentToolLists(change.lists, before, from, to) : carryToolLists(before, from, to);
  const promptConfig = from === to ? null : await readStoredPromptConfig(agentId, to, prepared?.config);
  const nextPromptConfig = promptConfig ? carryPromptConfig(promptConfig.config, from, to, kind) : null;

  const undo: Array<{ part: string; putBack: () => Promise<void> }> = [];
  try {
    const stored = await setAgentToolConfig(agentId, {
      group: toolConfigOfType(to).group,
      ...lists,
    });
    undo.push({ part: "tool override", putBack: async () => await putToolOverrideBack(agentId, before) });
    const resolved = await registration.store();
    undo.push({ part: "registration", putBack: registration.putBack });
    if (promptConfig && nextPromptConfig) {
      await writePromptConfig(promptConfig.workspace, nextPromptConfig);
      undo.push({ part: "skills", putBack: promptConfig.putBack });
      // The kind stays on the row whatever the type, so a worker that comes back is the worker it was.
      await recordChosenAgentProfile({ agentId, profile: to, workerKind: kind });
    }
    log.info(`agent ${agentId} changed type: ${from} -> ${to}`);
    return { stored, resolved };
  } catch (error) {
    throw new Error(await undoAndDescribe(agentId, undo, error), { cause: error });
  }
}

/**
 * The type the agent has now and its worker kind. The row is read directly
 * first: `resolveAgentProfileId` answers a row it cannot read with a guess,
 * and a change must not start from one.
 */
function readCurrentType(agentId: string): { from: AgentProfileId; kind: WorkerKindId } {
  try {
    const row = readAgentProfileRow(agentId);
    return { from: resolveAgentProfileId(agentId), kind: row?.workerKind ?? guessWorkerKind(agentId) };
  } catch (error) {
    throw new Error(`Not changed: its current type could not be read (${formatErrorMessage(error)}).`, {
      cause: error,
    });
  }
}

/** The agent's prompt-config.json, or the type's default when it has none, and how to put the file back as it was. */
async function readStoredPromptConfig(agentId: string, to: ChangeableAgentType, config?: Record<string, unknown>) {
  const workspace = await resolveAgentWorkspaceDir(agentId, config ? { config } : undefined);
  const file = path.join(workspace, PROMPT_CONFIG_FILENAME);
  let raw: string | undefined;
  try {
    raw = await fs.readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Not changed: its skills could not be read (${formatErrorMessage(error)}).`, { cause: error });
    }
  }
  const storedConfig = await readPromptConfig(workspace);
  const listsValid =
    !storedConfig ||
    ((storedConfig.skills?.forceLoaded === undefined || Array.isArray(storedConfig.skills.forceLoaded)) &&
      (storedConfig.skills?.hinted === undefined || Array.isArray(storedConfig.skills.hinted)) &&
      (storedConfig.tools?.forceLoaded === undefined || Array.isArray(storedConfig.tools.forceLoaded)) &&
      (storedConfig.tools?.hinted === undefined || Array.isArray(storedConfig.tools.hinted)));
  if (raw !== undefined && (!storedConfig || !listsValid)) {
    throw new Error(`Not changed: its ${PROMPT_CONFIG_FILENAME} could not be read.`);
  }
  return {
    workspace,
    config: storedConfig ?? getDefaultConfig(to),
    putBack: async () => {
      if (raw === undefined) {
        await fs.rm(file, { force: true });
      } else {
        await writeFileAtomic(file, raw);
      }
      invalidatePromptConfigCache(workspace);
    },
  };
}

async function putToolOverrideBack(agentId: string, before: AgentToolConfig | null): Promise<void> {
  if (before) {
    await setAgentToolConfig(agentId, {
      group: before.group,
      alsoAllow: before.alsoAllow,
      deny: before.deny,
      operatorDeny: before.operatorDeny ?? [],
    });
  } else {
    await deleteAgentToolConfig(agentId);
  }
}

/** Put the written parts back, the last one first, and say what the operator is left with. */
async function undoAndDescribe(
  agentId: string,
  undo: ReadonlyArray<{ part: string; putBack: () => Promise<void> }>,
  cause: unknown,
): Promise<string> {
  const reason = formatErrorMessage(cause);
  const left: string[] = [];
  for (const { part, putBack } of undo.toReversed()) {
    try {
      await putBack();
    } catch (error) {
      left.push(part);
      log.warn(`the ${part} of agent ${agentId} could not be put back: ${formatErrorMessage(error)}`);
    }
  }
  log.warn(`the type of agent ${agentId} was not changed: ${reason}`);
  return left.length === 0
    ? `Not changed: ${reason}`
    : `The type was not changed (${reason}), but its ${left.join(" and ")} could not be put back. Check them before using the agent.`;
}
