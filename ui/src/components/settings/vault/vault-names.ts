import { acpHarnessDisplayName } from "@/lib/acp-harness";
import type { VaultActorRef } from "@/gateway/vaultApi";

/**
 * The names the Vault's lists show in place of ids (operator, 2026-11-15:
 * "long ids that are probably no use"). Each comes from data the page already
 * reads: an item's name from the items it listed, a Fold source's or a memory
 * account's from their own lists. What has no name here shows a short form,
 * and the full id waits behind the row's Details.
 */
export type VaultNames = {
  /** An item's id to its name. */
  items: ReadonlyMap<string, string>;
  /** An integration's principal id to what it is called: "Fold source: Docs". */
  integrations: ReadonlyMap<string, string>;
};

export const NO_VAULT_NAMES: VaultNames = { items: new Map(), integrations: new Map() };

/** Who a list can name: the agents and projects the page knows, and whether each list has loaded. */
export type VaultPrincipalDirectory = {
  agents: readonly { id: string; name?: string }[];
  projects: readonly { id: string; name: string }[];
  agentsReady: boolean;
  projectsReady: boolean;
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX = /\b[0-9a-f]{20,}\b/gi;

/** An id cut to what a person compares at a glance: every UUID or long hex run to its first eight characters. */
export function shortVaultId(raw: string): string {
  return raw.replace(UUID, (match) => `${match.slice(0, 8)}…`).replace(LONG_HEX, (match) => `${match.slice(0, 8)}…`);
}

export function vaultItemName(itemId: string, names: VaultNames): string {
  return names.items.get(itemId) ?? `Item ${shortVaultId(itemId)}`;
}

/*
 * How the runtime names the integrations that read a Fold key (it owns the
 * shapes; the page reads them back across the wire): a Fold source is
 * `fold-source:<source id>` (runtime/src/knowledge/fold-source-credentials.ts,
 * `foldSourceIntegrationId`), and a memory account reads its key as the source
 * `memory-account:<account id>` (runtime/src/memory-providers/accounts/open.ts,
 * `accountCredentialPrincipal`).
 */
const FOLD_SOURCE = "fold-source:";
const MEMORY_ACCOUNT = "memory-account:";
const MANUAL_FOLD = "manual-fold:";
const FLOW_PRINCIPAL = "flow:";

/**
 * Parse a Flowdown flow runtime principal (`flow:<workspaceId>:<flowName>`)
 * into its workspace id and flow name, or null if not a flow principal.
 */
export function parseFlowPrincipalId(
  principalId: string | undefined,
): { workspaceId: string; flowName: string } | null {
  if (!principalId || !principalId.startsWith(FLOW_PRINCIPAL)) return null;
  const rest = principalId.slice(FLOW_PRINCIPAL.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const workspaceId = rest.slice(0, sep).trim();
  const flowName = rest.slice(sep + 1).trim();
  if (!workspaceId || !flowName) return null;
  return { workspaceId, flowName };
}

export function foldSourcePrincipal(sourceId: string): string {
  return `${FOLD_SOURCE}${sourceId}`;
}

export function memoryAccountPrincipal(accountId: string): string {
  return `${FOLD_SOURCE}${MEMORY_ACCOUNT}${accountId}`;
}

/** An integration's name: the one the page knows, else what its id says it is with the id cut short. */
export function vaultIntegrationName(principalId: string | undefined, names: VaultNames): string {
  if (!principalId) return "Integration";
  const known = names.integrations.get(principalId);
  if (known) return known;
  if (principalId.startsWith(FOLD_SOURCE)) {
    const source = principalId.slice(FOLD_SOURCE.length);
    if (source.startsWith(MEMORY_ACCOUNT)) {
      const account = source.slice(MEMORY_ACCOUNT.length);
      // An account id is `<provider>:<uuid>`; the provider's own name is the runtime's to give.
      return `Memory account ${shortVaultId(account.slice(account.indexOf(":") + 1))}`;
    }
    return `Fold source ${shortVaultId(source.startsWith(MANUAL_FOLD) ? source.slice(MANUAL_FOLD.length) : source)}`;
  }
  return shortVaultId(principalId);
}

/** Who or what a record is about, as a list row says it, with the exact identity kept for its details. */
export type VaultParty = {
  /** The name a person knows: "Scout", "Fold source: Docs", "Operator". */
  name: string;
  /** What it is and where, under the name: "Agent in Garden", "All projects". */
  scope?: string;
  /** The identity the runtime holds: "agent:scout". */
  exactId: string;
  /** The scope's project, for the details. */
  project?: { id: string; name?: string };
  /** Said in the details when the page cannot match the party to anything current. */
  unmatched?: string;
};

function scopeLine(kind: string | undefined, projectName: string | undefined): string {
  if (kind) return projectName ? `${kind} in ${projectName}` : `${kind} in all projects`;
  return projectName ? `In ${projectName}` : "All projects";
}

/**
 * A record's party by name. Display only: the request review keeps
 * `resolveVaultPrincipal`, which says when an identity cannot be verified
 * before it may be approved.
 */
export function vaultParty(actor: VaultActorRef, directory: VaultPrincipalDirectory, names: VaultNames): VaultParty {
  const exactId = actor.principalId ? `${actor.principalType}:${actor.principalId}` : actor.principalType;
  const scopeProject = actor.projectId ? directory.projects.find((project) => project.id === actor.projectId) : undefined;
  const projectName = actor.projectId ? (scopeProject?.name ?? shortVaultId(actor.projectId)) : undefined;
  const project = actor.projectId ? { id: actor.projectId, name: scopeProject?.name } : undefined;
  switch (actor.principalType) {
    case "operator":
      return { name: "Operator", exactId, project };
    case "main-agent":
      return { name: "Main agent", scope: scopeLine(undefined, projectName), exactId, project };
    case "trusted-agents":
      return { name: "All trusted agents", scope: scopeLine(undefined, projectName), exactId, project };
    case "integration":
      return { name: vaultIntegrationName(actor.principalId, names), scope: scopeLine(undefined, projectName), exactId, project };
    case "harness":
      return { name: acpHarnessDisplayName(actor.principalId), scope: scopeLine("Harness agent", projectName), exactId, project };
    case "agent": {
      const flow = parseFlowPrincipalId(actor.principalId);
      if (flow) {
        return {
          name: flow.flowName,
          scope: scopeLine("Flow", projectName),
          exactId: actor.principalId ?? exactId,
          project,
        };
      }
      const agent = directory.agents.find((candidate) => candidate.id === actor.principalId);
      return {
        name: agent?.name || (actor.principalId ? shortVaultId(actor.principalId) : "Unknown agent"),
        scope: scopeLine("Agent", projectName),
        exactId,
        project,
        unmatched: !agent && directory.agentsReady ? "No current agent has this ID." : undefined,
      };
    }
    case "project": {
      const match = directory.projects.find((candidate) => candidate.id === actor.principalId);
      return {
        name: match?.name ?? (actor.principalId ? shortVaultId(actor.principalId) : "Unknown project"),
        scope: "Project",
        exactId,
        project,
        unmatched: !match && directory.projectsReady ? "No current project has this ID." : undefined,
      };
    }
    default:
      return { name: shortVaultId(exactId), exactId, project };
  }
}
