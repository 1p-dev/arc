import { getAgentProfile } from "../agents/registry/profiles.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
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
    return Boolean(getAgentProfile(name));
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
