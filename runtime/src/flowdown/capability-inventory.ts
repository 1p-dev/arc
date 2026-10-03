import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { getAgentProfile } from "../agents/registry/profiles.js";
import { resolveSkillWithContext } from "../agents/skills/resolution.js";
import { readAgentToolAllowlist } from "../agents/tools/policy/allowlist.js";
import { getTool } from "../agents/tools/registry/catalog.js";
import { checkCapabilities } from "./lib/capabilities.js";
import type { ParsedFlow } from "./lib/types.js";
import { listFlows } from "./list.js";
import { listFlowProviders, type FlowProvider } from "./store/provider-registry.js";

export type FlowdownCapabilityInventoryContext = {
  workspaceDir: string;
  workspaceId: string;
  agentId?: string;
  sessionKey?: string;
  projectId?: string;
  /** Optional caller-side restriction. It can remove server capabilities, never add them. */
  requested?: string[];
};

type CapabilityCandidate = {
  id: string;
  kind: string;
  name: string;
};

/**
 * Resolve the exact capability IDs the current server can substantiate.
 *
 * The caller's `requested` list is deliberately only an intersection filter.
 * A caller cannot mint compile authority by naming a skill, tool or channel
 * that does not exist in the corresponding server-side catalogue.
 */
export async function resolveFlowdownCapabilityInventory(
  flow: ParsedFlow,
  context: FlowdownCapabilityInventoryContext,
): Promise<string[]> {
  const candidates = capabilityCandidates(flow);
  const requested = requestedFilter(context.requested);
  const relevant = requested ? candidates.filter((candidate) => requested(candidate)) : candidates;

  const needsTools = relevant.some((candidate) => candidate.kind === "tool");
  const toolAllowlist = needsTools && context.agentId ? await readAgentToolAllowlist(context.agentId) : null;

  const needsProviders = relevant.some((candidate) => candidate.kind === "channel" || candidate.kind === "provider");
  const providers =
    needsProviders && context.workspaceId
      ? listFlowProviders({ workspaceId: context.workspaceId, state: "active" })
      : [];

  const needsFlows = relevant.some((candidate) => candidate.kind === "flow");
  const flows = needsFlows && context.workspaceId ? await listFlows({ workspaceId: context.workspaceId }) : [];

  const available: string[] = [];
  for (const candidate of relevant) {
    if (
      await isAuthoritativelyAvailable(candidate, context, {
        toolAllowlist,
        providers,
        flowNames: new Set(flows.map((entry) => entry.name.toLowerCase())),
      })
    ) {
      available.push(candidate.id);
    }
  }
  return available;
}

/**
 * The named agents a compiled flow may call, read from the flow's declared
 * `agent:<id>` entries under `## Requires` (#919).
 *
 * The capability report and the runtime grant used to answer this separately:
 * the report checked that `agent:x` existed and nothing fed the grant, so every
 * named agent a flow declared was refused at run time. Both now read the same
 * declarations through the same existence rule, so a flow the report passes is
 * a flow the grant admits.
 *
 * `agentIds` holds each declared agent as written and as the registry knows it,
 * so a call naming either spelling of the same agent is admitted. `missing`
 * names each declared agent that does not exist.
 */
export function resolveFlowRuntimeAgents(flow: ParsedFlow): { agentIds: string[]; missing: string[] } {
  const agentIds = new Set<string>();
  const missing: string[] = [];
  for (const candidate of capabilityCandidates(flow)) {
    if (candidate.kind.toLowerCase() !== "agent") {
      continue;
    }
    const name = candidate.name.trim();
    const registered = registeredAgentId(name);
    if (!registered) {
      missing.push(name);
      continue;
    }
    agentIds.add(name);
    agentIds.add(registered);
  }
  return { agentIds: [...agentIds], missing };
}

/**
 * The id the agent registry knows a declared agent by, or null when there is no
 * such agent. A blank name is not a declaration of anything.
 */
function registeredAgentId(name: string): string | null {
  if (!name) {
    return null;
  }
  const profile = getAgentProfile(name);
  if (!profile) {
    return null;
  }
  return profile.agentId?.trim() || name;
}

function capabilityCandidates(flow: ParsedFlow): CapabilityCandidate[] {
  const emptyReport = checkCapabilities(flow, []);
  const byId = new Map<string, CapabilityCandidate>();
  for (const entry of [...emptyReport.declared, ...emptyReport.implicit]) {
    byId.set(entry.id, { id: entry.id, kind: entry.kind, name: entry.name });
  }
  return [...byId.values()];
}

function requestedFilter(requested: string[] | undefined): ((candidate: CapabilityCandidate) => boolean) | null {
  if (requested === undefined) {
    return null;
  }
  const values = new Set(requested.map((value) => value.trim().toLowerCase()).filter(Boolean));
  return (candidate) => values.has(candidate.id.toLowerCase()) || values.has(candidate.name.toLowerCase());
}

async function isAuthoritativelyAvailable(
  candidate: CapabilityCandidate,
  context: FlowdownCapabilityInventoryContext,
  inventory: {
    toolAllowlist: Set<string> | null;
    providers: FlowProvider[];
    flowNames: Set<string>;
  },
): Promise<boolean> {
  const kind = candidate.kind.toLowerCase();
  const name = candidate.name.trim();
  const normalisedName = name.toLowerCase();

  if (kind === "skill") {
    try {
      return Boolean(
        await resolveSkillWithContext(name, {
          workspaceDir: context.workspaceDir,
          agentId: context.agentId,
          sessionKey: context.sessionKey,
          projectId: context.projectId,
          sandbox: context.agentId ? isAgentJailed(context.agentId) : false,
        }),
      );
    } catch {
      return false;
    }
  }

  if (kind === "tool") {
    if (!getTool(name)) {
      return false;
    }
    return inventory.toolAllowlist === null || inventory.toolAllowlist.has(name);
  }

  if (kind === "channel") {
    // ASK OPERATOR always has the durable in-app request path. External
    // channels still require a live adapter-backed provider row.
    if (normalisedName === "operator") {
      return true;
    }
    return inventory.providers.some(
      (provider) =>
        provider.kind === "channel-message" &&
        provider.managedBy === "channel-adapter" &&
        providerChannel(provider) === normalisedName,
    );
  }

  if (kind === "provider") {
    return inventory.providers.some(
      (provider) => provider.id.toLowerCase() === normalisedName || provider.name.toLowerCase() === normalisedName,
    );
  }

  if (kind === "service") {
    return normalisedName === "job-runner";
  }
  if (kind === "agent") {
    return registeredAgentId(name) !== null;
  }
  if (kind === "flow") {
    return inventory.flowNames.has(normalisedName);
  }

  return false;
}

function providerChannel(provider: FlowProvider): string {
  const manifestChannel = provider.manifest.channel;
  return typeof manifestChannel === "string" ? manifestChannel.trim().toLowerCase() : "";
}
