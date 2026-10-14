// Split out of `oc-vault-tool.ts` by chunk 18 (the operator-visible wording).
// Bodies are the original lines, unchanged.

import { PLAYER_ONE_GATEWAY_LISTEN_URL_ENV, readPlayerOneEnv } from "../../canon/env-names.js";
import { getProject } from "../../projects/store.js";
import type { VaultToolContext } from "../../vault/access.js";
import type { VaultSearchResult } from "../../vault/service.js";
import type { VaultAction, VaultPrincipalType } from "../../vault/types.js";
import { getAgentProfile } from "../registry/profiles.js";

export const VAULT_USE_HELP = {
  skill: "vault-router",
  instruction: "Load vault-router for candidate selection, player-one-vault command use, permission and migration guidance.",
} as const;

export function vaultReviewPath(requestId: string): string {
  return `/manage/vault?request=${encodeURIComponent(requestId)}`;
}

/**
 * What to do after a request goes pending.
 *
 * The runtime now puts a `vault-approval` card in the requesting chat and
 * resumes that chat when the operator decides, so ending the turn is correct
 * and polling is not. The last sentence is the honest limit of the mechanism:
 * a deduplicated repeat points the callback at the latest chat to ask, so an
 * agent that asked from two chats is told how to resolve that itself rather
 * than the platform growing an outbox to hide it.
 *
 * It deliberately never says WHERE on screen the request is. An agent told
 * "a card appears" wrote "approve the Vault request shown above" when the card
 * was below it -- and it is always below at that moment, because the entry is
 * appended after the agent's own reply. The same text also reaches Telegram,
 * Slack and Discord, where there is no card at all. Describe what exists, not
 * where it sits.
 */
export const VAULT_PENDING_NEXT =
  "Approval is pending. End this turn cleanly. The request is waiting for the operator in Player One, in this chat and in their notifications. Do not describe where it appears on screen: you cannot see their screen, the layout differs by channel, and the request is not rendered at all outside Player One. Player One resumes this chat when it is approved or denied, so do not poll access_request_status, do not submit the request again, and do not ask the person to repeat the task. The callback reaches the chat that asked most recently: if you requested this same item from another chat, that chat is not resumed and can check access_request_status for the outcome.";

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
  const origin = readPlayerOneEnv(process.env, PLAYER_ONE_GATEWAY_LISTEN_URL_ENV);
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

export function agentDisplayName(context: VaultToolContext, agentId: string): string {
  const configured = context.config?.agents?.list?.find((entry) => entry.id === agentId)?.name;
  return compactDisplayText(configured ?? getAgentProfile(agentId)?.name, agentId);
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
  return `Please approve or deny this request in Player One: ${vaultReviewUrl(requestId)}`;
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
      : `${agentDisplayName(input.context, input.target.principalId ?? "an agent")}${project}`;
  const item = itemDisplayName(input.item, input.itemId);
  let request: string;
  if (input.effect === "deny") {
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
