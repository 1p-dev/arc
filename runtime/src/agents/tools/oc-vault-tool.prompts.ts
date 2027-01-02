// Split out of `oc-vault-tool.ts` by chunk 18 (the operator-visible wording).
// Bodies are the original lines, unchanged.

import { getProject } from "../../projects/store.js";
import type { VaultToolContext } from "../../vault/access.js";
import { parseFlowConnectionPrincipalId } from "../../vault/flow-connection-grant.js";
import { parseFlowWebhookPrincipalId } from "../../vault/flow-webhook-principal.js";
import type { VaultSearchResult } from "../../vault/service.js";
import type { VaultAction, VaultPrincipalType } from "../../vault/types.js";
import { resolveAgentName } from "../agent-name.js";
import { getAgentProfile } from "../registry/profiles.js";

export const VAULT_USE_HELP = {
  skill: "vault-router",
  instruction:
    "Load vault-router for candidate selection, player-one-vault command use, permission and migration guidance.",
} as const;

/**
 * The answer to an access request whose allow grant already stands while use is still refused: a block (a deny grant)
 * on the same item for this agent wins over it. That is how a key is held back between jobs and lent one job at a time
 * (Ops, 16 Dec 2026: "already_granted" while exec refused sent agents round a retry loop with no way to learn why).
 */
export const VAULT_USE_HELD_MESSAGE =
  "Your allow grant on this item stands, but a block (a deny grant) on the same item holds its use, and a block always " +
  "wins: retrying, or asking for access again, is refused the same way. A key held like this is lent one job at a time. " +
  "Ask whoever lends it (Main, or the operator) to lend it to you for this job, naming the job, and retry once you are " +
  "told it is lent.";

export const VAULT_READ_HELD_MESSAGE =
  "Your allow grant on this item stands, but a block (a deny grant) on the same item holds reading it, and a block " +
  "always wins: retrying, or asking for access again, is refused the same way. Ask whoever set the block (Main, or the " +
  "operator) whether you may read it.";

export function vaultReviewPath(requestId: string): string {
  return `/manage/vault?request=${encodeURIComponent(requestId)}`;
}

/**
 * What an agent-sealed binding cannot do (#607).
 *
 * `oc_vault request` mints a binding for the CALLING AGENT, and a flow artifact
 * runs under its own sealed credential identity rather than the chat's agent,
 * so the flow can never open it. Nothing said so: the tool returned a binding
 * that looked usable, the flow refused it, and the reason took a transcript
 * read to find. The operator's decision was to state the limitation rather than
 * add a flow-usable mint target, so the constraint is named at the moment the
 * binding is handed over.
 */
export const VAULT_AGENT_BINDING_SCOPE =
  "This binding is sealed to this agent for its own tool use. A flow artifact cannot open it, because a flow binds through its own sealed credential identity rather than this chat's agent; give the flow its own credential binding instead of passing this one.";

export function vaultReviewUrl(requestId: string): string {
  const path = vaultReviewPath(requestId);
  const origin = process.env.PLAYER_ONE_GATEWAY_LISTEN_URL?.trim();
  if (!origin) {
    return path;
  }
  try {
    return new URL(path, origin).toString();
  } catch {
    return path;
  }
}

export function compactDisplayText(value: string | undefined, fallback: string, maxLength = 120): string {
  const normalized = value?.replace(/\s+/gu, " ").trim();
  return normalized ? normalized.slice(0, maxLength) : fallback;
}

export function quotedDisplayText(value: string | undefined, fallback: string): string {
  const normalized = compactDisplayText(value, fallback).replace(/[“”]/gu, '"');
  return `“${normalized}”`;
}

/** The agent's name, its contact card's (`agents/agent-name.ts`). */
export function agentDisplayName(context: VaultToolContext, agentId: string): string {
  const named = context.config ? resolveAgentName(context.config, agentId) : getAgentProfile(agentId)?.name;
  return compactDisplayText(named, agentId);
}

/**
 * The project, by its own name. These sentences are read in the operator's
 * notifications, where there is no "current project" to refer to (#753), so
 * the project is always named, and by its id only when it has no record.
 */
export function projectDisplayName(projectId: string): string {
  const projectName = getProject(projectId)?.name;
  return projectName
    ? quotedDisplayText(projectName, projectId)
    : `project ${compactDisplayText(projectId, "unknown")}`;
}

export function itemDisplayName(item: VaultSearchResult | undefined, itemId: string): string {
  return quotedDisplayText(item?.title, `Vault item ${itemId.slice(0, 8)}`);
}

export function reasonSuffix(reason: string | undefined): string {
  const normalized = compactDisplayText(reason, "", 160).replace(/[.!?]+$/gu, "");
  return normalized ? ` for ${normalized}` : "";
}

export function operatorReviewCallToAction(requestId: string): string {
  return `Please approve or deny this request in Arc: ${vaultReviewUrl(requestId)}`;
}

export function useRequestQuestion(input: {
  context: VaultToolContext;
  requesterAgentId: string;
  projectId?: string;
  item?: VaultSearchResult;
  itemId: string;
  purpose?: string;
  requestId: string;
}): string {
  const requester = agentDisplayName(input.context, input.requesterAgentId);
  const project = input.projectId ? ` in ${projectDisplayName(input.projectId)}` : "";
  const item = itemDisplayName(input.item, input.itemId);
  return `${requester} is asking to use ${item}${project}${reasonSuffix(input.purpose)}. ${operatorReviewCallToAction(input.requestId)}`;
}

/**
 * The notification for a capability request, which the exec guard raises by
 * itself when an agent without the grant tries a command that needs it. The
 * agent names no reason of its own, so the guard's reason is quoted instead.
 */
export function capabilityRequestQuestion(input: {
  requesterAgentId: string;
  projectId?: string;
  capabilityLabel: string;
  reason?: string;
  requestId: string;
}): string {
  const requester = compactDisplayText(getAgentProfile(input.requesterAgentId)?.name, input.requesterAgentId);
  const project = input.projectId ? ` in ${projectDisplayName(input.projectId)}` : "";
  const reason = compactDisplayText(input.reason, "", 160).replace(/[.!?]+$/gu, "");
  return `${requester} is asking for ${input.capabilityLabel}${project}${reason ? ` (${reason})` : ""}. ${operatorReviewCallToAction(input.requestId)}`;
}

/**
 * What an agent that asked for a harness's file reads first in the tool's
 * result: that it asked for a file for the harness it named, which is what the
 * operator's card shows. The request's actions alone, discover and use, read as
 * access for the asker: on mai (2026-11-17) Pip saw only those, nothing about a
 * file, and told the operator to "check that before you approve it".
 */
export function harnessFileRequestText(input: HarnessFileTextInput): string {
  return (
    `This request asks for ${harnessFileOf(input)}. ${HARNESS_FILE_READERS_TEXT} ` +
    `The request gives you nothing: its actions, ${input.actions.join(" and ")}, are how the Vault gives the harness its file, and the grant is the harness's alone.`
  );
}

/**
 * What an agent that shared an item with a harness reads first in the tool's
 * result, in the words its request would have had: the grant's actions alone,
 * discover and use, say nothing about a file (Pip on mai, 2026-11-17).
 */
export function harnessFileShareText(input: HarnessFileTextInput): string {
  return (
    `You shared ${harnessFileOf(input)}. ${HARNESS_FILE_READERS_TEXT} ` +
    `The grant's actions, ${input.actions.join(" and ")}, are how the Vault gives the harness its file, and the grant is the harness's alone.`
  );
}

type HarnessFileTextInput = {
  harnessId: string;
  projectId?: string;
  item?: VaultSearchResult;
  itemId: string;
  actions: readonly VaultAction[];
};

const HARNESS_FILE_READERS_TEXT =
  "The harness can read the file, and so can anything it runs, for as long as the harness's session lasts.";

function harnessFileOf(input: HarnessFileTextInput): string {
  const project = input.projectId ? ` in ${projectDisplayName(input.projectId)}` : "";
  const harness = compactDisplayText(input.harnessId, "coding");
  return `a file for the harness agent ${harness}${project}: ${itemDisplayName(input.item, input.itemId)}`;
}

/** A flow webhook as the operator reads it: whose webhook, not its principal string. */
export function flowWebhookDisplayName(principalId: string | undefined): string {
  const parsed = parseFlowWebhookPrincipalId(principalId);
  return parsed
    ? `the webhook ${quotedDisplayText(parsed.trigger, "webhook")} of the flow ${quotedDisplayText(parsed.flowName, "flow")}`
    : "an integration";
}

/** A flow runtime principal as the operator reads it: whose flow, not its principal string. */
export function flowConnectionDisplayName(principalId: string | undefined): string {
  const parsed = parseFlowConnectionPrincipalId(principalId);
  return parsed ? `the flow ${compactDisplayText(parsed.flowName, "flow")}` : "a flow";
}

export function accessRequestQuestion(input: {
  context: VaultToolContext;
  requesterAgentId: string;
  item?: VaultSearchResult;
  itemId: string;
  target: { principalType: VaultPrincipalType; principalId?: string; projectId?: string };
  effect: "allow" | "deny";
  actions: VaultAction[];
  reason?: string;
  requestId: string;
}): string {
  const requester = agentDisplayName(input.context, input.requesterAgentId);
  // A target with no project is a grant across every project, never "this one".
  const project = input.target.projectId ? ` in ${projectDisplayName(input.target.projectId)}` : " in every project";
  const target =
    input.target.principalType === "project"
      ? `everyone${project}`
      : input.target.principalType === "harness"
        ? `the harness agent ${agentDisplayName(input.context, input.target.principalId ?? "an agent")}${project}`
        : input.target.principalType === "integration"
          ? `${flowWebhookDisplayName(input.target.principalId)}${project}`
          : parseFlowConnectionPrincipalId(input.target.principalId)
            ? `${flowConnectionDisplayName(input.target.principalId)}${project}`
            : `${agentDisplayName(input.context, input.target.principalId ?? "an agent")}${project}`;
  const item = itemDisplayName(input.item, input.itemId);
  let request: string;
  if (input.target.principalType === "harness" && input.effect === "allow") {
    // The operator reads who can read the file: the harness and what it runs.
    request = `give ${target} a file of ${item}, which it and anything it runs can read`;
  } else if (input.target.principalType === "integration" && input.effect === "allow") {
    // A webhook only checks signatures with the item; it runs nothing and bills nothing.
    request = `let ${target} verify its signed deliveries with ${item}`;
  } else if (input.effect === "deny") {
    request = `block ${target} from ${item}`;
  } else if (input.actions.includes("manage") || input.actions.includes("share")) {
    request = `give ${target} owner access to ${item}`;
  } else if (input.actions.includes("read")) {
    request = `let ${target} read ${item}`;
  } else {
    request = `let ${target} use ${item}`;
  }
  return `${requester} is asking to ${request}${reasonSuffix(input.reason)}. ${operatorReviewCallToAction(input.requestId)}`;
}
