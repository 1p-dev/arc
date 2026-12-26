import {
  currentTurnCarriesOperatorAuthority,
  type HeldAnswerOwnerContext,
} from "../../channels/operator/operator-turn-authority.js";
import { createVaultAgentContext, type VaultToolContext } from "../../vault/access.js";
import { authorizeVaultAction } from "../../vault/policy.js";
import type { VaultItemReference } from "../../vault/references.js";
import { getVaultService } from "../../vault/runtime.js";
import { VaultAccessDeniedError, VaultItemInUseError } from "../../vault/service.js";
import type { VaultAction, VaultAuthorizationContext, VaultGrant, VaultStoredItem } from "../../vault/types.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";
import { SHARE_MEMBER_IN_TURN, shareMemberWordsInTurn } from "../share-member-turn.js";
import { parseRef, vaultRef } from "./oc-vault-tool.params.js";
import {
  agentDisplayName,
  flowWebhookDisplayName,
  projectDisplayName,
  quotedDisplayText,
} from "./oc-vault-tool.prompts.js";
import { errorResult, jsonResult } from "./oc-vault-tool.results.js";
import {
  describeOperatorDeviceDenial,
  type OperatorDeviceDenial,
  type OperatorDeviceTurn,
  resolveOperatorDeviceDenial,
} from "./policy/operator-devices.js";

/**
 * `oc_vault` delete: an agent deletes a Vault item, behind the one-time confirm (D-1216, under D-1126).
 *
 * Who may:
 * - only on an owner-flag turn (the inside rule, `resolveOperatorDeviceDenial`, the check the Trash makes per call):
 *   never a sandboxed agent, an outside or passed-on turn, a phone call, a shared chat or a coding harness (a harness
 *   is refused before this, `oc-vault-tool.harness.ts`, and by the Vault's policy too);
 * - and either the agent really made the item and still holds `delete` on it (`madeByThisAgent`), or this exact turn is
 *   the operator's own message in their own chat (`currentTurnCarriesOperatorAuthority`, the predicate that settles a
 *   held question) and the item is in this chat's own project. That second path runs with the agent's own context
 *   plus `operator: true`, the Vault policy's operator branch, so the audit row still names the agent;
 * - and never in a turn a share member's words have joined (`agents/share-member-turn.ts`), whoever made the item.
 *
 * The first call answers `confirm_required`, naming the item and everything that still uses it or has access to it.
 * The same call again with the token and a reason deletes it, forced past the references it was shown, and the
 * reason goes into the Vault's audit row (`VaultService.deleteItem`).
 */

export const VAULT_DELETE_CONFIRM_KIND = "vault:delete";

/** The provenance an agent's own write gives an item (`vault/user-prompt-vault.ts`). */
const AGENT_IMPORT_SOURCE_TYPE = "agent-import";

/** The turn's facts a delete is judged by, all server-side (the tool factory's context). */
export type VaultDeleteTurnFacts = HeldAnswerOwnerContext & {
  runId?: unknown;
  /** The session the calling turn runs in. */
  sessionId?: unknown;
  sandboxed?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export type VaultDeleteDependencies = {
  /** Test seam for the inside rule. */
  turnDenial?: (turn: OperatorDeviceTurn) => OperatorDeviceDenial | undefined;
  /** Test seam for "this exact turn is the operator's own message". */
  operatorsOwnTurn?: (owner: HeldAnswerOwnerContext) => boolean;
  /** Test seam for a project's name. */
  projectName?: (projectId: string) => string;
};

const NOTHING_DELETED = "Nothing was deleted.";
const NOT_YOURS =
  "An agent deletes only a Vault item it made itself, or one the operator names in their own chat, on their own turn. Ask the operator.";
const SHARE_MEMBER =
  "What a member of a share sent has joined this turn, so no Vault item is deleted for the rest of it. Tell the " +
  "operator now: they can ask again in their next message, or delete the item themselves on the Vault page.";
const MAX_LISTED = 20;

function refusal(reason: string, message: string) {
  return errorResult("access_denied", { reason, message: `${message} ${NOTHING_DELETED}` });
}

/**
 * Did this agent really make the item (D-1216 (b))? It is the recorded creator, and the item came in by an agent's
 * own write (`saveAgentImportedVaultCredential`: `oc_vault` generate, a value its command created, a phone line's
 * minted secret), the one writer of `agent-import`. A migrated or backfilled item also records Main as its creator,
 * and an operator-supplied or imported one records the operator or another source, so neither counts: those go
 * through the operator's own turn.
 */
function madeByThisAgent(item: VaultStoredItem, own: VaultAuthorizationContext): boolean {
  return (
    item.creator.principalType === "agent" &&
    Boolean(own.agentId) &&
    item.creator.principalId === own.agentId &&
    item.metadata.provenance?.sourceType === AGENT_IMPORT_SOURCE_TYPE
  );
}

/** A missing item reads as undefined; every other failure stands. */
function notVisible(error: unknown): undefined {
  if (error instanceof VaultAccessDeniedError && error.reason === "not_visible") {
    return undefined;
  }
  throw error;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function deleteVaultItem(
  raw: Record<string, unknown>,
  context: VaultToolContext & VaultDeleteTurnFacts,
  dependencies: VaultDeleteDependencies = {},
) {
  if (context.harness) {
    return refusal("not_for_a_harness", "A coding harness does not delete Vault items; ask whoever started you.");
  }
  if (context.sandboxed === true) {
    return refusal("sandboxed_agent", "A sandboxed agent does not delete Vault items.");
  }
  const sessionKey = nonEmpty(context.sessionKey);
  const runId = nonEmpty(context.runId);
  if (!sessionKey || !runId) {
    return refusal("owner_only", "A Vault item is deleted from a chat's turn, and this call names none.");
  }
  // The turn's own act: its origin is its run's, never the session's record (`turnAct`).
  const given = context.operatorDeviceTurn;
  const turn: OperatorDeviceTurn = {
    ...given,
    sessionKey: given?.sessionKey ?? sessionKey,
    agentId: given?.agentId ?? nonEmpty(context.agentId),
    runId: given?.runId ?? runId,
    turnAct: true,
  };
  const denial = (dependencies.turnDenial ?? resolveOperatorDeviceDenial)(turn);
  if (denial) {
    return refusal(
      "owner_only",
      `Only the operator's own chats and the agents working for them delete Vault items, and ${describeOperatorDeviceDenial(denial)}.`,
    );
  }
  if (shareMemberWordsInTurn(nonEmpty(context.sessionId))) {
    return refusal(SHARE_MEMBER_IN_TURN.code, SHARE_MEMBER);
  }
  const ref = parseRef(raw.ref);
  if (!ref) {
    return errorResult("invalid_request", {
      reason: "missing_ref",
      message: "delete needs the item's ref, as search gave it.",
    });
  }

  const own = createVaultAgentContext(context, { consumer: "oc_vault", purpose: "delete a vault item" });
  const service = await getVaultService();
  const operatorsTurn = (dependencies.operatorsOwnTurn ?? currentTurnCarriesOperatorAuthority)({
    messageChannel: context.messageChannel,
    senderIsOwner: context.senderIsOwner,
    ownerAuthoritySource: context.ownerAuthoritySource,
    primaryOperatorTurn: context.primaryOperatorTurn,
    inputProvenanceKind: context.inputProvenanceKind,
    telephonyTurn: context.telephonyTurn,
  });

  // The agent's own right first: an item it really made and still holds `delete` on. Only when it has none does the
  // operator's own turn count, and then only for an item in this chat's own project.
  let authority: "own" | "operator" = "own";
  let authorization: VaultAuthorizationContext = own;
  if (operatorsTurn) {
    // Read as the operator's request, then judged by the agent's own grants with the Vault's own policy (no audit
    // row for the asking), so the operator's authority is used only where the agent's own falls short.
    const asOperator: VaultAuthorizationContext = { ...own, operator: true };
    const found = await service.getManagedItem(asOperator, ref.id).catch(notVisible);
    if (!found) {
      return refusal("not_found", "No Vault item has that ref.");
    }
    const ownGrants = await service.listItemGrants(asOperator, found.id);
    if (!(madeByThisAgent(found, own) && authorizeVaultAction(ownGrants, "delete", own))) {
      if (!own.projectId || found.projectId !== own.projectId) {
        return refusal(
          "other_project",
          "That item is in another project. On the operator's request an agent deletes only items in this chat's own project; the operator can delete it from the Vault page.",
        );
      }
      authority = "operator";
      authorization = asOperator;
    }
  } else {
    const found = await service.getManagedItem(own, ref.id).catch((error: unknown) => {
      if (error instanceof VaultAccessDeniedError && error.reason !== "not_visible") {
        return null;
      }
      return notVisible(error);
    });
    if (found === undefined) {
      return refusal("not_found", "No Vault item has that ref.");
    }
    if (found === null || !madeByThisAgent(found, own)) {
      return refusal("not_yours", NOT_YOURS);
    }
  }
  let references: VaultItemReference[];
  try {
    references = await service.listItemReferences(authorization, ref.id);
  } catch (error) {
    if (!(error instanceof VaultAccessDeniedError)) {
      throw error;
    }
    if (error.reason === "not_visible") {
      return refusal("not_found", "No Vault item has that ref.");
    }
    return refusal("not_yours", NOT_YOURS);
  }
  const item = await service.getManagedItem(authorization, ref.id);
  const grants = await service.listItemGrants(authorization, ref.id).catch((error: unknown) => {
    if (error instanceof VaultAccessDeniedError) {
      return undefined;
    }
    throw error;
  });

  const title = quotedDisplayText(item.metadata.title, "untitled");
  const referenceLines = listed(references.map(describeReference));
  const grantLines = grants
    ? listed(grants.map((grant) => describeGrant(grant, context, dependencies.projectName)))
    : undefined;
  const what = `the Vault item ${title} (${item.id})${authority === "operator" ? ", as the operator's own request in this chat" : ""}`;
  const uses =
    referenceLines.length > 0
      ? `What still uses it, which stops working: ${referenceLines.join("; ")}`
      : "Nothing is using it";
  const access =
    grantLines === undefined
      ? "Who has access to it could not be listed for you"
      : grantLines.length > 0
        ? `Access that goes with it: ${grantLines.join("; ")}`
        : "No one has access to it";
  const verdict = factsConfirm({
    kind: VAULT_DELETE_CONFIRM_KIND,
    confirm: toolCallConfirmOf("oc_vault", raw),
    sessionKey,
    runId,
    fingerprint: deleteFingerprint({ item, authority, references, grants }),
    facts: `delete ${what}, with every saved version. ${uses}. ${access}`,
    summary: `delete ${what}`,
    intent: "delete it",
    why: "it should go",
    factsChanged: "the item, what uses it or who has access to it changed since that token was issued",
    data: { itemId: item.id, title: item.metadata.title, references: references.length, authority },
  });
  const shown = {
    item: { ref: vaultRef(item.id), title: item.metadata.title },
    stillUsedBy: referenceLines,
    ...(grantLines ? { access: grantLines } : {}),
  };
  if (!verdict.ok) {
    return jsonResult({ ok: false, error: verdict.error, message: verdict.message, ...shown });
  }
  const forced = references.length > 0;
  try {
    await service.deleteItem(authorization, item.id, { force: forced, reason: verdict.reason });
  } catch (error) {
    if (error instanceof VaultItemInUseError) {
      return jsonResult({
        ok: false,
        error: "item_in_use",
        message: `Something started using ${title} since you were asked. ${NOTHING_DELETED} Send the delete again without confirm to see what uses it now.`,
      });
    }
    throw error;
  }
  verdict.recordConfirmed();
  return jsonResult({ ok: true, status: "deleted", forced, ...shown });
}

/** The facts a token is bound to: the item as it is, whose authority, what uses it and who has access. */
function deleteFingerprint(facts: {
  item: VaultStoredItem;
  authority: "own" | "operator";
  references: readonly VaultItemReference[];
  grants: readonly VaultGrant[] | undefined;
}): string {
  return JSON.stringify({
    id: facts.item.id,
    version: facts.item.currentVersion,
    policyEpoch: facts.item.policyEpoch,
    updatedAt: facts.item.updatedAt,
    authority: facts.authority,
    references: facts.references.map((reference) => `${reference.source}:${reference.referenceId}`).toSorted(),
    grants: facts.grants?.map((grant) => `${grant.id}:${grant.effect}:${grant.actions.join(",")}`).toSorted() ?? null,
  });
}

function listed(lines: string[]): string[] {
  return lines.length > MAX_LISTED ? [...lines.slice(0, MAX_LISTED), `and ${lines.length - MAX_LISTED} more`] : lines;
}

/** A reference's own name where its location gives one, in the words `vault/reference-sources.ts` writes. */
const NAMED_REFERENCE: Record<string, { words: string; unnamed: string; name: RegExp }> = {
  "fold-sources": { words: "the Fold source", unnamed: "a Fold source", name: /^Fold source (.+) \([^()]*\) · / },
  "flow-triggers": {
    words: "a trigger of the flow",
    unnamed: "a flow's trigger",
    name: /^Flow (.+) \([^()]*\) · trigger /,
  },
  "dynamic-tools": {
    words: "the dynamic tool secret slot",
    unnamed: "a dynamic tool's secret slot",
    name: /^Dynamic tool secret slot (.+)$/,
  },
  "router-management-key": {
    words: "the management key of the router",
    unnamed: "a router's management key",
    name: /^Router (.+) \([^()]*\) · management key$/,
  },
  "memory-accounts": {
    words: "the memory account",
    unnamed: "a memory account",
    name: /^Memory account (.+) \([^()]*\) · /,
  },
};

/** One reference in plain words: what uses the item, by its name and never by an id. */
export function describeReference(reference: VaultItemReference): string {
  if (reference.kind === "use-binding") {
    const lapses =
      reference.idleExpiresAt !== undefined
        ? `, which lapses by itself by ${new Date(reference.idleExpiresAt).toISOString()}`
        : "";
    return `an open use of it${lapses}`;
  }
  if (reference.source === "gateway-config") {
    return `the gateway setting ${reference.location}`;
  }
  if (reference.source === "auth-profiles") {
    return "a provider account's saved sign-in";
  }
  const named = NAMED_REFERENCE[reference.source];
  if (named) {
    const name = named.name.exec(reference.location)?.[1];
    return name ? `${named.words} ${quotedDisplayText(name, "unnamed")}` : named.unnamed;
  }
  return `another part of Arc (${reference.source})`;
}

const ACTION_WORDS: Record<VaultAction, string> = {
  discover: "find",
  use: "use",
  read: "read",
  manage: "change",
  share: "share",
  delete: "delete",
};

function joinWords(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** One grant in plain words: who, and what they may do with the item (or that they are blocked from it). */
export function describeGrant(
  grant: VaultGrant,
  context: VaultToolContext,
  projectName: (projectId: string) => string = projectDisplayName,
): string {
  const where = grant.projectId ? ` in ${projectName(grant.projectId)}` : "";
  const who =
    grant.principalType === "agent"
      ? `${agentDisplayName(context, grant.principalId ?? "an agent")}${where}`
      : grant.principalType === "main-agent"
        ? `the main agent${where}`
        : grant.principalType === "project"
          ? `everyone in ${grant.principalId ? projectName(grant.principalId) : "a project"}`
          : grant.principalType === "trusted-agents"
            ? `every trusted agent${where}`
            : grant.principalType === "operator"
              ? "the operator"
              : grant.principalType === "harness"
                ? `the harness agent ${agentDisplayName(context, grant.principalId ?? "a harness")}${where}`
                : flowWebhookDisplayName(grant.principalId);
  if (grant.effect === "deny") {
    return `${who} is blocked from it`;
  }
  return `${who} may ${joinWords(grant.actions.map((action) => ACTION_WORDS[action] ?? action))} it`;
}
