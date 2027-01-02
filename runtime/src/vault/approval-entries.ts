/**
 * `vault-approval` transcript entries.
 *
 * A Vault access request used to be invisible in the chat that raised it: the
 * agent got `pending_operator_approval`, the operator got a bell notification
 * deep-linking to the Vault page, and nothing ever came back. This module puts
 * the request and its decision in the originating chat, and resumes that chat
 * so the agent can retry whatever the missing grant blocked.
 *
 * It follows the `exec-approval` convention in
 * `gateway/server-methods/exec-approval.ts` deliberately and exactly -- same
 * append-only requested/resolved lifecycle, same `rollupKey` +
 * `modelContextLimit: 1` pairing, same `data.source` / `data.event` shape --
 * because that mechanism already does this job end to end and a second shape
 * beside it would be two ways to say one thing. The UI collapses both families
 * the same way, so one card mutates in place instead of stacking.
 *
 * Nothing here may carry a session key, secret material, encrypted payload or
 * model-authored prose: this lands in a durable transcript.
 */

import type { AccessEffect } from "../access-control/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SystemSeverity } from "../sessions/system-entry.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { parseFlowConnectionPrincipalId, type FlowConnectionAccessLevel } from "./flow-connection-grant.js";
import { parseFlowWebhookPrincipalId } from "./flow-webhook-principal.js";
import { accessRequestCanBill } from "./provider-key.js";
import type { VaultAccessRequest, VaultActorRef } from "./types.js";

const log = createSubsystemLogger("vault");

export const VAULT_APPROVAL_ENTRY_TYPE = "vault-approval";

/** Keep a durable transcript row small however odd the source data is. */
const MAX_LABEL = 120;
const MAX_REASON = 300;

export type VaultApprovalEntryData = {
  source: "vault-approval";
  event: "requested" | "resolved";
  requestId: string;
  decision?: "approve" | "deny";
  itemName: string;
  /**
   * Drives whether the card may offer inline Approve/Deny. A `browser-site`
   * item's scope is a wildcard pattern list that does not fit in a card, so it
   * gets scope plus a review link and no inline decision. See
   * `private-repo/1p/plans/vault-approval-chat-widget/PLAN.md`.
   */
  itemKind: string;
  requesterLabel: string;
  recipientLabel: string;
  actions: string[];
  effect: AccessEffect;
  reason?: string;
  reviewPath: string;
  expiresAtMs?: number;
  /**
   * Set on a pending request that asks to use a provider API key: approving it
   * lets the agent's own commands bill the provider account, outside the
   * "Needs your OK" consent guard, so the card says so. Absent on every other
   * request and on the decision (a decided card carries no such note).
   */
  canBill?: true;
  /**
   * Set when the recipient is a harness agent: what is asked is a file it
   * reads for as long as its session lasts, not commands an agent runs. The card
   * says "a file for <agent> in project <P>" and that it, and what it runs, can
   * read it. The harness agent is `recipientLabel`'s id.
   */
  delivery?: "file";
  /**
   * Set when the recipient is a flow's webhook: the webhook, not the agent that
   * asked, gets `use` of the item, and all it does with it is check that each
   * delivery is signed. The card names the webhook as the recipient; the
   * project is `recipientLabel`'s.
   */
  flowWebhook?: { flow: string; trigger: string };
  /**
   * Set when the recipient is a Flowdown flow (`flow:<ws>:<flow>`) asking to
   * use a connected account. `access` comes strictly from the connected account
   * itself (never from the flow's binding).
   */
  flowConnection?: { flow: string; access: FlowConnectionAccessLevel };
  /**
   * Set when the Vault item belongs to a different project than the requested
   * target scope, so approval cards surface the cross-project boundary and
   * route decisions to the Vault page.
   */
  itemProjectId?: string;
};

function bounded(value: string | undefined, limit: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

/**
 * A person-readable actor label built only from trusted Vault and request data.
 * Ids rather than display names: the service has no config to resolve names
 * from, and a wrong name on a permission prompt is worse than a plain id.
 */
export function vaultActorLabel(actor: VaultActorRef): string {
  const id = bounded(actor.principalId, MAX_LABEL) ?? actor.principalType;
  if (actor.principalType === "project") {
    return id;
  }
  const project = bounded(actor.projectId, MAX_LABEL);
  return project ? `${id} in ${project}` : id;
}

export function vaultReviewPath(requestId: string): string {
  return `/manage/vault?request=${encodeURIComponent(requestId)}`;
}

function flowWebhookOf(target: VaultActorRef): VaultApprovalEntryData["flowWebhook"] {
  const webhook = target.principalType === "integration" ? parseFlowWebhookPrincipalId(target.principalId) : null;
  return webhook
    ? {
        flow: bounded(webhook.flowName, MAX_LABEL) ?? webhook.flowName,
        trigger: bounded(webhook.trigger, MAX_LABEL) ?? webhook.trigger,
      }
    : undefined;
}

function flowConnectionOf(
  target: VaultActorRef,
  access?: FlowConnectionAccessLevel,
): VaultApprovalEntryData["flowConnection"] {
  const flow = target.principalType === "agent" ? parseFlowConnectionPrincipalId(target.principalId) : null;
  return flow
    ? {
        flow: bounded(flow.flowName, MAX_LABEL) ?? flow.flowName,
        access: access ?? "unknown",
      }
    : undefined;
}

export function buildVaultApprovalEntryData(params: {
  event: "requested" | "resolved";
  request: VaultAccessRequest;
  itemName: string;
  itemKind: string;
  decision?: "approve" | "deny";
  /** Whether the item is a provider API key (`isProviderApiKeyItem`). */
  itemIsProviderKey?: boolean;
  /** Connected-account access level when targeting a flow principal (`flow:<ws>:<flow>`). */
  flowConnectionAccess?: FlowConnectionAccessLevel;
  /** Home project ID of the Vault item, used to flag cross-project requests. */
  itemProjectId?: string;
}): VaultApprovalEntryData {
  const { request } = params;
  const flowWebhook = flowWebhookOf(request.target);
  const flowConnection = flowConnectionOf(request.target, params.flowConnectionAccess);
  const itemProjectId = bounded(params.itemProjectId, MAX_LABEL);
  const crossProjectItemProjectId =
    itemProjectId && request.target.projectId && itemProjectId !== request.target.projectId ? itemProjectId : undefined;
  return {
    source: "vault-approval",
    event: params.event,
    requestId: request.id,
    ...(params.decision ? { decision: params.decision } : {}),
    itemName: bounded(params.itemName, MAX_LABEL) ?? "Vault item",
    itemKind: params.itemKind,
    requesterLabel: vaultActorLabel(request.requester),
    recipientLabel: vaultActorLabel(request.target),
    actions: request.actions,
    effect: request.effect,
    ...(bounded(request.reason, MAX_REASON) ? { reason: bounded(request.reason, MAX_REASON) } : {}),
    reviewPath: vaultReviewPath(request.id),
    ...(request.target.principalType === "harness" ? { delivery: "file" as const } : {}),
    ...(flowWebhook ? { flowWebhook } : {}),
    ...(flowConnection ? { flowConnection } : {}),
    ...(crossProjectItemProjectId ? { itemProjectId: crossProjectItemProjectId } : {}),
    ...(params.event === "requested" ? { expiresAtMs: request.expiresAt } : {}),
    ...(params.event === "requested" && accessRequestCanBill(request, params.itemIsProviderKey === true)
      ? { canBill: true as const }
      : {}),
  };
}

/**
 * What an agent reads once its request is pending: the tool result's `next`
 * (`oc_vault`) and the `requested` entry below. Only what is true and what the
 * agent cannot know otherwise: the request waits for the operator, the decision
 * resumes this chat, so it need not poll. Whether to end the turn or carry on
 * with other work is the agent's to judge (Frank, 2026-11-17: "you dont need to
 * suggest to end your turn", "Say just 'you do not need to poll'"). A decision
 * made while the chat is still in its turn runs as a turn of its own right
 * after it (`emitVaultApprovalResolved`).
 *
 * It names no card and no place on screen. An agent once told "a card appears"
 * wrote "approve the Vault request shown above" while the card was below it,
 * and on Telegram, Slack or Discord there is no card at all.
 */
export const VAULT_REQUEST_PENDING_TEXT =
  "The request is waiting for the operator in Arc. Arc resumes this chat when it is decided. You do not need to poll.";

/**
 * What the MODEL reads. The card renders from `data`, never from this, so the
 * two can say different things and should: the card is a glance, this is what
 * the agent acts on.
 *
 * Every instruction here is SCOPED TO THIS REQUEST AND ITEM. A blanket "do not
 * submit another access request" was caught in review on 2026-08-23: an agent
 * can read that globally and stop asking for credentials it legitimately needs
 * later, in a different task. Never write a prohibition here that outlives this
 * one request.
 *
 * The decision text has to TELL THE AGENT WHAT TO DO, not just report an
 * outcome. `exec-approval`'s followup ends "Briefly tell the operator what
 * happened" for the same reason. A first cut here said only "Vault access
 * approved: <item> for <recipient>", and on mai (2026-08-23) an agent woken by
 * that answered NO_REPLY -- it had its grant and nothing asked it to carry on,
 * so the resumed turn did nothing, which is the exact failure this callback
 * exists to prevent.
 */
function entryText(data: VaultApprovalEntryData): string {
  const item = `Item: ${data.itemName}${data.itemKind ? ` (${data.itemKind})` : ""}`;
  if (data.delivery === "file") {
    return fileEntryText(data, item);
  }
  if (data.flowWebhook) {
    return flowWebhookEntryText(data, data.flowWebhook, item);
  }
  if (data.flowConnection) {
    return flowConnectionEntryText(data, data.flowConnection, item);
  }
  if (data.event === "requested") {
    const verb = data.effect === "deny" ? "Vault block requested" : "Vault access requested";
    return [`${verb} for ${data.recipientLabel} (${data.actions.join(", ")}).`, item, VAULT_REQUEST_PENDING_TEXT].join(
      "\n",
    );
  }
  if (data.decision === "deny") {
    return [
      `Vault access was NOT approved for ${data.recipientLabel}.`,
      item,
      "Tell the operator plainly what you cannot do now, and continue with an alternative if you already have one. Do not re-raise this same request for this item unless you have new information or a new instruction.",
    ].join("\n");
  }
  return [
    `Vault access was approved for ${data.recipientLabel}: ${data.actions.join(", ")}.`,
    item,
    "The grant is live. Use the item, finish the work that needed it, and tell the operator the outcome. Requesting access to this item again would be a no-op.",
  ].join("\n");
}

/**
 * What the model reads about a harness's key file. The agent that asked never
 * holds the key (the grant is the harness's), so what it needs is the next
 * step: name the key when it starts the harness. Scoped to this request, like
 * the text above.
 */
function fileEntryText(data: VaultApprovalEntryData, item: string): string {
  if (data.event === "requested") {
    return [`Vault file requested for ${data.recipientLabel}.`, item, VAULT_REQUEST_PENDING_TEXT].join("\n");
  }
  if (data.decision === "deny") {
    return [
      `The operator did NOT approve a Vault file for ${data.recipientLabel}.`,
      item,
      "Tell the operator plainly what you cannot do now, and continue with an alternative if you already have one. Do not re-raise this same request for this item unless you have new information or a new instruction.",
    ].join("\n");
  }
  return [
    `A Vault file was approved for ${data.recipientLabel}.`,
    item,
    "The grant is live and it is the harness agent's, not yours: you never receive the key. Name this item in the keys of the teammate start that starts it, and it reads the key from a file whose path its first prompt names; a session of it already running gets the file itself (oc_vault request). Requesting access to this item again would be a no-op.",
  ].join("\n");
}

/**
 * What the model reads about a flow webhook's grant. The grant is the
 * webhook's: the agent that asked cannot use the item itself, so the approval
 * says the webhook is ready rather than "use the item". Scoped to this request.
 */
function flowWebhookEntryText(
  data: VaultApprovalEntryData,
  webhook: NonNullable<VaultApprovalEntryData["flowWebhook"]>,
  item: string,
): string {
  const recipient = `the webhook ${JSON.stringify(webhook.trigger)} of the flow ${JSON.stringify(webhook.flow)}`;
  if (data.event === "requested") {
    return [
      `Vault access requested for ${recipient}, to verify its signed deliveries with the item.`,
      item,
      VAULT_REQUEST_PENDING_TEXT,
    ].join("\n");
  }
  if (data.decision === "deny") {
    return [
      `The operator did NOT approve ${recipient} verifying with this item, so its signed deliveries are still refused.`,
      item,
      "Tell the operator plainly what you cannot do now, and continue with an alternative if you already have one. Do not re-raise this same request for this item unless you have new information or a new instruction.",
    ].join("\n");
  }
  return [
    `The operator approved ${recipient}: it can now verify its signed deliveries with this item.`,
    item,
    "The grant is the webhook's, not yours: you cannot use the item yourself. The approval does not switch the trigger on: check its state with flow_triggers_list, tell the operator whether the webhook is live or still needs activating, and finish the work that waited for it. Requesting this grant again would be a no-op.",
  ].join("\n");
}

function flowConnectionEntryText(
  data: VaultApprovalEntryData,
  flowConnection: NonNullable<VaultApprovalEntryData["flowConnection"]>,
  item: string,
): string {
  const recipient = `the flow ${JSON.stringify(flowConnection.flow)}`;
  if (data.event === "requested") {
    return [
      `Vault access requested for ${recipient} to use this connected account.`,
      item,
      VAULT_REQUEST_PENDING_TEXT,
    ].join("\n");
  }
  if (data.decision === "deny") {
    return [
      `The operator did NOT approve ${recipient} using this connected account.`,
      item,
      "Tell the operator plainly what the flow cannot do now, and continue with an alternative if you already have one. Do not re-raise this same request for this item unless you have new information or a new instruction.",
    ].join("\n");
  }
  return [
    `The operator approved ${recipient}: it can now use this connected account.`,
    item,
    "The grant belongs to the flow, not to you directly. Check whether the flow's triggers still need switching on (flow_triggers_list / flow_triggers_set_state), finish the work that waited for approval, and tell the operator the outcome. Requesting this grant again would be a no-op.",
  ].join("\n");
}

/** The model-facing text, exposed so tests can pin the instruction wording. */
export function vaultApprovalEntryTextForTests(data: VaultApprovalEntryData): string {
  return entryText(data);
}

function severityFor(data: VaultApprovalEntryData): SystemSeverity {
  if (data.event === "requested") {
    return "warn";
  }
  return data.decision === "deny" ? "warn" : "info";
}

/**
 * Injection seam, registered at runtime boot rather than imported here.
 *
 * This module must not reach the agent session-input stack in the module
 * graph, statically OR through a dynamic `import()`: the graph guard follows
 * both, and `provider-auth -> provider-credentials -> vault/runtime ->
 * vault/service -> here` puts anything this file imports into every provider
 * fork. A lazy import of `system-delivery.runtime.js` did exactly that and
 * took `extensions/anthropic` from its budget of 4200 modules to 8670,
 * dragging in the embeddings stack and the node-llama and reflink native
 * bindings. So the runtime installs the real emitters and the vault side holds
 * only a function reference.
 *
 * Nothing registered is a no-op by design: a provider fork has no chat to
 * write to, so silence there is correct rather than a missing dependency.
 */
export type VaultApprovalEntryEmitters = {
  appendPassive: (params: {
    sessionKey: string;
    type: string;
    text: string;
    severity: SystemSeverity;
    rollupKey: string;
    modelContextLimit: number;
    data: Record<string, unknown>;
    idempotencyKey: string;
  }) => Promise<unknown>;
  deliverTurn: (params: {
    sessionKey: string;
    idempotencyKey: string;
    steerMode: "defer";
    input: {
      kind: "system";
      type: string;
      text: string;
      severity: SystemSeverity;
      rollupKey: string;
      modelContextLimit: number;
      data: Record<string, unknown>;
    };
  }) => Promise<unknown>;
};

/**
 * Kept on `globalThis`, not at module scope: the plugin loader may compile core
 * into its own module registry, and a module-level slot would leave the reader
 * looking at an empty copy. Same reason as the exec bridges in
 * `agent-exec-use.ts` (issue #382).
 */
const VAULT_APPROVAL_EMITTERS_KEY = Symbol.for("player-one.vault.approvalEntryEmitters");

const registry = resolveGlobalSingleton<{ current?: VaultApprovalEntryEmitters }>(
  VAULT_APPROVAL_EMITTERS_KEY,
  () => ({}),
);

/** Install the runtime-side emitters. Returns an unregister function. */
export function registerVaultApprovalEmitters(next: VaultApprovalEntryEmitters): () => void {
  registry.current = next;
  return () => {
    if (registry.current === next) {
      registry.current = undefined;
    }
  };
}

function resolveEmitters(override?: VaultApprovalEntryEmitters): VaultApprovalEntryEmitters | undefined {
  return override ?? registry.current;
}

function rollupKey(requestId: string): string {
  return `${VAULT_APPROVAL_ENTRY_TYPE}:${requestId}`;
}

/**
 * The request is passive: the requesting agent is mid-turn and must not be
 * interrupted by its own request, so this records the card without starting a
 * turn.
 */
export async function emitVaultApprovalRequested(params: {
  sessionKey: string;
  data: VaultApprovalEntryData;
  emitters?: VaultApprovalEntryEmitters;
}): Promise<void> {
  const emitters = resolveEmitters(params.emitters);
  if (!emitters) {
    return;
  }
  await emitters.appendPassive({
    sessionKey: params.sessionKey,
    type: VAULT_APPROVAL_ENTRY_TYPE,
    text: entryText(params.data),
    severity: severityFor(params.data),
    rollupKey: rollupKey(params.data.requestId),
    modelContextLimit: 1,
    data: params.data,
    idempotencyKey: `${VAULT_APPROVAL_ENTRY_TYPE}:${params.data.requestId}:requested`,
  });
}

/**
 * The decision is work-bearing: it resumes the chat so the agent can retry the
 * operation the missing grant blocked.
 *
 * `defer`: the decision is a turn of its own, queued on the chat's session
 * lane. A chat that has ended its turn starts it at once. A chat still in the
 * turn that asked (an agent may carry on with other work) gets it right after
 * that turn, once, never steered into it: the request's own `requested` entry
 * is written on the same lane and so lands only when that turn ends, and a
 * decision steered into the running turn would reach the transcript before the
 * request it answers. `approval-entries.resume.test.ts` pins both cases.
 */
export async function emitVaultApprovalResolved(params: {
  sessionKey: string;
  data: VaultApprovalEntryData;
  emitters?: VaultApprovalEntryEmitters;
}): Promise<void> {
  const emitters = resolveEmitters(params.emitters);
  if (!emitters) {
    return;
  }
  const text = entryText(params.data);
  const severity = severityFor(params.data);
  await emitters.deliverTurn({
    sessionKey: params.sessionKey,
    // The session key is part of the key so a request whose target chat moved
    // cannot be suppressed as a duplicate of a delivery to a different chat.
    idempotencyKey: `${VAULT_APPROVAL_ENTRY_TYPE}:${params.data.requestId}:resolved:${params.sessionKey}`,
    steerMode: "defer",
    input: {
      kind: "system",
      type: VAULT_APPROVAL_ENTRY_TYPE,
      text,
      severity,
      rollupKey: rollupKey(params.data.requestId),
      modelContextLimit: 1,
      data: params.data,
    },
  });
}

/**
 * Fire-and-forget wrappers for the Vault service.
 *
 * The chat card is an addition to the bell notification, never a gate on the
 * Vault operation itself: a transcript write that fails must not fail an
 * access request, and a delivery that fails must not roll back a decision the
 * operator has already made and which is already durable. So these swallow and
 * log rather than throw, and the operator still has the Vault page either way.
 */
export function notifyVaultApprovalRequested(params: {
  sessionKey: string;
  data: VaultApprovalEntryData;
  emitters?: VaultApprovalEntryEmitters;
}): void {
  void emitVaultApprovalRequested(params).catch((error: unknown) => {
    log.warn(`vault approval requested entry failed: ${String(error)}`, {
      requestId: params.data.requestId,
    });
  });
}

export function notifyVaultApprovalResolved(params: {
  sessionKey: string;
  data: VaultApprovalEntryData;
  emitters?: VaultApprovalEntryEmitters;
}): void {
  void emitVaultApprovalResolved(params).catch((error: unknown) => {
    log.warn(`vault approval decision delivery failed: ${String(error)}`, {
      requestId: params.data.requestId,
    });
  });
}
