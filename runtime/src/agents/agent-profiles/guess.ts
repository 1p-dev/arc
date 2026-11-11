/**
 * The profile and worker kind of an agent nobody chose one for, worked out
 * from the facts that decided what an agent is before profiles were stored.
 *
 * This is the one inference. Its answer is recorded in the agent's `guessed`
 * row when it is registered (`agent-record/settle.ts`), by the boot's fill for
 * an agent with no row (`fill.ts`) and when the operator clears its tool
 * override (`tool-group-change.ts`), and from then on the row decides.
 * `resolve.ts` answers with it only for an agent whose row gives no profile.
 *
 * The profile follows the tool policy (`resolveAgentTools` and the boot sweep
 * in registry/provision.ts), from the same facts: the agent's own sandbox
 * block, the stored tool group, the registration's `default` flag and its
 * `tools.profile`. The registration is read through the shared entry cache, so
 * a turn pays a map lookup, and an agent created or deleted moves the cache's
 * key.
 *
 * The jail is the agent's own block, as the sweep reads it, and never the
 * instance's default jail (`agents.defaults.sandbox`): a row records what the
 * agent is, and the default can be turned off. While the default stands, the
 * agent resolves to `public` all the same, because `resolve.ts` reads the jail
 * live, default included, before any row or inference.
 */

import { type AgentEntryCache, createAgentEntryCache } from "../policy/agent-entry-cache.js";
import { isAgentJailedByItsOwnBlock } from "../policy/local-resource-principal.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../policy/system-agents.js";
import { resolveSkillsRoleHint } from "../prompt-config/roles.js";
import type { AgentProfile } from "../registry/builtin-profiles.js";
import type { ToolGroup } from "../tools/policy/agent-groups.js";
import { getAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import type { AgentProfileChoice } from "./store.js";
import type { AgentProfileId } from "./table.js";
import { isWorkerKindId, type WorkerKindId } from "./worker-kinds.js";

/** What an agent's profile is inferred from. */
export type AgentProfileFacts = {
  agentId: string;
  /** Its own sandbox block jails it; the instance's default jail is not counted. */
  sandboxed: boolean;
  /** Its registration carries `default: true`, the flag the tool sweep reads. */
  isDefault: boolean;
  /** The tool group the operator stored for it, if any; it wins, as in the tool policy. */
  storedToolGroup?: ToolGroup;
  /** Its stored tool policy's base list (`tools.profile`); `messaging` is the coordinator's. */
  toolPolicyProfile?: string;
};

const PROFILE_OF_TOOL_GROUP: Readonly<Record<ToolGroup, AgentProfileId>> = {
  main: "main",
  coordinator: "coordinator",
  worker: "worker",
  engram: "engram",
  support: "public",
  passthrough: "passthrough",
};

/** The profile an agent of this tool group has when nothing else decides it. */
export function profileOfToolGroup(group: ToolGroup): AgentProfileId {
  return PROFILE_OF_TOOL_GROUP[group];
}

/** A reserved system agent's profile, fixed by its id. */
export function reservedAgentProfile(agentId: string): AgentProfileId | undefined {
  if (agentId === ENGRAM_AGENT_ID) {
    return "engram";
  }
  if (agentId === PASSTHROUGH_AGENT_ID) {
    return "passthrough";
  }
  return undefined;
}

/**
 * The profile an agent is from its facts, in the order the tool sweep
 * decides its group: the reserved ids, its own jail, a stored group, the
 * default agent, the coordinator's tool base, then worker.
 */
export function inferAgentProfile(facts: AgentProfileFacts): AgentProfileId {
  const reserved = reservedAgentProfile(facts.agentId);
  if (reserved) {
    return reserved;
  }
  if (facts.sandboxed) {
    return "public";
  }
  if (facts.storedToolGroup && Object.hasOwn(PROFILE_OF_TOOL_GROUP, facts.storedToolGroup)) {
    return PROFILE_OF_TOOL_GROUP[facts.storedToolGroup];
  }
  if (facts.isDefault) {
    return "main";
  }
  if (facts.toolPolicyProfile === "messaging") {
    return "coordinator";
  }
  return "worker";
}

type RegistrationFacts = { isDefault: boolean; toolPolicyProfile?: string };

// Built on first use, never at module scope: see the note in
// `../policy/agent-entry-cache.ts` on the import cycle its callers sit in.
let registrationsCache: AgentEntryCache<Map<string, RegistrationFacts>> | null = null;

function registrations(): AgentEntryCache<Map<string, RegistrationFacts>> {
  registrationsCache ??= createAgentEntryCache<Map<string, RegistrationFacts>>({
    stateKey: Symbol.for("player-one.agents.agent-profile-facts-cache"),
    empty: () => new Map(),
    project: (entries) => {
      const rows = new Map<string, RegistrationFacts>();
      for (const entry of entries) {
        if (typeof entry.id !== "string" || !entry.id) {
          continue;
        }
        const toolPolicyProfile = (entry.tools as { profile?: unknown } | undefined)?.profile;
        rows.set(entry.id, {
          isDefault: !!entry.default,
          ...(typeof toolPolicyProfile === "string" ? { toolPolicyProfile } : {}),
        });
      }
      return rows;
    },
  });
  return registrationsCache;
}

/** Every registered agent's id, or null while the registrations cannot be read. */
export function listRegisteredAgentIds(): string[] | null {
  const { value, stale } = registrations().read();
  return stale ? null : [...value.keys()];
}

/** The profile an agent nobody chose one for is, its own sandbox block read and the instance's default jail left out. */
export function guessAgentProfileId(agentId: string): AgentProfileId {
  const registration = registrations().value().get(agentId);
  return inferAgentProfile({
    agentId,
    sandboxed: isAgentJailedByItsOwnBlock(agentId),
    isDefault: registration?.isDefault ?? false,
    storedToolGroup: getAgentToolConfig(agentId)?.group,
    toolPolicyProfile: registration?.toolPolicyProfile,
  });
}

/**
 * The kind of worker an agent is today: its id when that names a kind, which
 * is what its default skills are looked up by, else the kind its card's words
 * suggest (`resolveSkillsRoleHint`), which is what creation seeded its skills
 * from and what the prompt panel resets them to.
 */
export function guessWorkerKind(agentId: string, card?: AgentProfile): WorkerKindId | undefined {
  if (isWorkerKindId(agentId)) {
    return agentId;
  }
  const hint = resolveSkillsRoleHint(agentId, card);
  return isWorkerKindId(hint) ? hint : undefined;
}

/**
 * What the boot's fill records for an agent nobody chose a profile for.
 * `card` is the agent's registered card when the caller already holds it; left
 * out, it is looked up.
 */
export function guessAgentProfile(agentId: string, card?: AgentProfile): AgentProfileChoice {
  const profile = guessAgentProfileId(agentId);
  const workerKind = profile === "worker" ? guessWorkerKind(agentId, card) : undefined;
  return workerKind ? { profile, workerKind } : { profile };
}

/** Drop the cached registrations, for a test that has just written a fixture. */
export function invalidateAgentProfileFactsCache(): void {
  registrations().invalidate();
}
