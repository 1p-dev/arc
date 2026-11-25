/**
 * Which connected memories take a save from an agent, and why one does not:
 * the one rule `save_memory`'s route offers memories by
 * (`connectedSaveMemories`) and refuses one by (`connectedSaveRefusal`), so the
 * reason an agent is given is always the rule that kept the memory out
 * (T-179ebcb758ad). Before #223 a memory the caller could see but not save to
 * was answered `system_not_found` under its source's old-style id.
 *
 * A memory the caller cannot see (from a sandbox, with no agent or project,
 * links that could not be read, or linked neither to its project nor to every
 * project) gets no answer of its own: `save_memory` answers it exactly as a
 * name that is nothing here, so nothing tells a real name from a made-up one
 * (review of #223, Trust's bar).
 *
 * Nothing here changes a link: which memories agents may save to is the
 * operator's choice.
 */

import {
  memorySystemScopePolicy,
  resolveMemorySystemScopePolicies,
} from "../../knowledge/memory-system-access-store.js";
import type { MemorySystemScopePolicy } from "../../knowledge/memory-system-access.js";
import type { RouteMemory, SaveSystem } from "../../memory-save/types.js";
import { connectedSpaceSaveSystem } from "../../memory-space-registry/save-system.js";
import { spaceLabel } from "../../memory-space-registry/space-label.js";
import { listConnectedMemories, type ConnectedMemoryView } from "./connected.js";

type RuledMemory = Pick<
  ConnectedMemoryView,
  "ref" | "name" | "kind" | "provider" | "repository" | "takesSaves" | "use"
>;

/**
 * Why a memory takes no save here: `unseen` where the caller cannot see it,
 * linked neither to its project nor to every project; `takes-no-saves` where
 * its provider declares no way to save; `use-only` where every link it has
 * here is `use` and it is not a repository space; `when-picked` where its
 * account waits to be picked.
 */
export type ConnectedSaveBlock = "unseen" | "takes-no-saves" | "use-only" | "when-picked";

export type ConnectedSaveVerdict = { ok: true; system: SaveSystem } | { ok: false; block: ConnectedSaveBlock };

/**
 * The rule, for one memory and the links that reach it from the caller's
 * project. A repository space takes saves wherever it is linked, `use` as
 * well as `manage`, since its writers file their notes in the repository and
 * never through the link (Frank, 24 Nov 2026); any other takes them only
 * through a `manage` link to the project or to every project.
 */
export function connectedSaveVerdict(memory: RuledMemory, policy: MemorySystemScopePolicy): ConnectedSaveVerdict {
  if (!policy.projectLinked && !policy.global) {
    return { ok: false, block: "unseen" };
  }
  const system = connectedSpaceSaveSystem(memory);
  if (!system || !memory.takesSaves) {
    return { ok: false, block: "takes-no-saves" };
  }
  const writes =
    memory.kind === "repository" ||
    (policy.projectLinked && policy.projectWrite) ||
    (policy.global && policy.globalWrite);
  if (!writes) {
    return { ok: false, block: "use-only" };
  }
  if (memory.use === "when-picked") {
    return { ok: false, block: "when-picked" };
  }
  return { ok: true, system };
}

/** Why a memory the caller can see takes no save from it, as `save_memory` says it, naming the memory by its ref. */
export function connectedSaveBlockText(
  memory: Pick<RuledMemory, "ref" | "name">,
  block: Exclude<ConnectedSaveBlock, "unseen">,
  policy: MemorySystemScopePolicy,
): string {
  const label = spaceLabel(memory.ref, memory.name);
  const searchIt = `Search it with context_search naming ${memory.ref}; nothing was routed.`;
  switch (block) {
    case "takes-no-saves":
      return `${label} is kept by a provider that takes no saves from agents. ${searchIt}`;
    case "use-only": {
      const where = policy.projectLinked ? "to this project" : "to every project";
      return `${label} is linked ${where} as Use, which searches and reads it only. Agents save to it only where it is linked as Use and update (manage), and that link is the operator's to change. ${searchIt}`;
    }
    case "when-picked":
      return `${label} waits to be picked: its account is set to only when you pick it, so it is not offered for saves. ${searchIt}`;
  }
}

/**
 * The project's and every project's links a save from this agent reads, or
 * null where it is offered no connected memory at all: no agent or project,
 * or a sandbox.
 */
async function connectedSavePolicies(
  agentId: string | undefined,
  projectId: string | undefined,
): Promise<ReadonlyMap<string, MemorySystemScopePolicy> | null> {
  if (!agentId || !projectId) {
    return null;
  }
  const { agentHasLocalResourcePrincipal } = await import("../../agents/policy/local-resource-principal.js");
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return null;
  }
  return resolveMemorySystemScopePolicies(projectId);
}

/**
 * The connected memories a save from this agent in this project may go to
 * (`connectedSaveVerdict`), attached to the project, a project above or every
 * project (the same links search reads). `save_memory`'s route orders them
 * with the Memory Spaces and names each one's system once.
 */
export async function connectedSaveMemories(
  agentId: string | undefined,
  projectId: string | undefined,
): Promise<RouteMemory[]> {
  const policies = await connectedSavePolicies(agentId, projectId);
  if (!policies) {
    return [];
  }
  return listConnectedMemories().flatMap((memory): RouteMemory[] => {
    const policy = memorySystemScopePolicy(policies, memory.id);
    const verdict = connectedSaveVerdict(memory, policy);
    if (!verdict.ok) {
      return [];
    }
    return [
      {
        space: memory.sourceId,
        ref: memory.ref,
        title: memory.name,
        description: memory.description,
        descriptionFrom: memory.descriptionFrom,
        system: verdict.system,
        everyProject: policy.global,
      },
    ];
  });
}

/**
 * Why `save_memory` takes no save to the connected memory named `name` (its
 * source id or registry id) from this agent in this project, or null where it
 * names none the caller can see, or one it may save to. The memories are
 * listed for every caller and every name, so the work done does not depend on
 * whether the name is real. A failed read answers null: the unknown name.
 */
export async function connectedSaveRefusal(
  name: string,
  agentId: string | undefined,
  projectId: string | undefined,
): Promise<string | null> {
  try {
    const policies = await connectedSavePolicies(agentId, projectId);
    const memory = listConnectedMemories().find((entry) => entry.sourceId === name || entry.id === name);
    if (!policies || !memory) {
      return null;
    }
    const policy = memorySystemScopePolicy(policies, memory.id);
    const verdict = connectedSaveVerdict(memory, policy);
    return verdict.ok || verdict.block === "unseen" ? null : connectedSaveBlockText(memory, verdict.block, policy);
  } catch {
    return null;
  }
}
