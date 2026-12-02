/**
 * `providers` action=link_router_key (T-4c1e8a7d2b90): a trusted agent links a Vault item the owner already holds as
 * a CLIProxyAPI router's management key, the agent equivalent of `routers.panel.setManagementKey`. Frank's rule is
 * "don't lock agents down; confirm instead": the operator-only refusal becomes the confirm step every tool takes
 * (`agents/confirm/call.ts`).
 *
 * - Refused for a sandboxed session, and for an item of another project (the Vault keeps its per-project approvals).
 * - Any provenance otherwise, an agent's own import included (`owner-held`, `gateway/router-panel/vault-key.ts`); still
 *   never an inference key, a chat-prompt capture, an expiring or legacy-exposed item.
 * - The first call answers `confirm_required` with a token bound to this call and to the item's current material, so a
 *   key replaced in between asks again. The same call with `confirm` and `reason` links it and is recorded.
 * - The key never enters the chat: the item is named by its id and title only, and nothing here reads its value.
 */

import {
  isCliProxyProviderRecord,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
} from "../../gateway/router-panel/config.js";
import { linkRouterManagementKey } from "../../gateway/router-panel/link.js";
import {
  type RouterManagementKeyCheck,
  type RouterVaultValidationResult,
  validateRouterManagementKeyVaultItem,
} from "../../gateway/router-panel/vault-key.js";
import { getSessionProjectId } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";
import { getProvider as getProviderDefault, type ProviderRecord } from "../providers/store.js";

export const ROUTER_KEY_LINK_CONFIRM_KIND = "providers:link-router-key";

const SANDBOXED = "providers action=link_router_key is not available to a sandboxed session.";

export type RouterKeyToolContext = { sessionKey: string; runId: string; agentId: string; sandboxed?: boolean };

export type RouterKeyDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  validate?: (itemId: string, check: RouterManagementKeyCheck) => Promise<RouterVaultValidationResult>;
  projectOf?: (sessionKey: string) => string;
  link?: typeof linkRouterManagementKey;
  now?: () => number;
};

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** The Vault item's id from `vaultItem`: a native ref ({source:'vault', provider:'player-one', id}) or its bare id. */
function vaultItemIdOf(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const ref = raw as Record<string, unknown>;
    if ((ref.source === undefined || ref.source === "vault") && typeof ref.id === "string") {
      return ref.id.trim();
    }
  }
  return "";
}

export async function executeLinkRouterKey(
  params: Record<string, unknown>,
  ctx: RouterKeyToolContext,
  deps: RouterKeyDeps = {},
) {
  if (ctx.sandboxed) {
    return err("sandboxed", SANDBOXED);
  }
  const instanceId =
    typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : "cliproxy";
  const vaultItemId = vaultItemIdOf(params.vaultItem);
  if (!vaultItemId) {
    return err(
      "invalid_params",
      "link_router_key needs `vaultItem`: the Vault item holding the router's management key (its `ref` from oc_vault search, or its id), and `provider`: the router's connection id (cliproxy when left out).",
    );
  }
  const record = (deps.getProvider ?? getProviderDefault)(instanceId);
  if (!record || !isCliProxyProviderRecord(record)) {
    return err(
      "not_router",
      `"${instanceId}" is not a connected CLIProxyAPI router. Use action=list to see the connections.`,
    );
  }
  const projectId = (deps.projectOf ?? getSessionProjectId)(ctx.sessionKey);
  const validated = await (deps.validate ?? ((id, check) => validateRouterManagementKeyVaultItem(id, {}, check)))(
    vaultItemId,
    { mode: "owner-held", projectId, noProjectId: DEFAULT_PROJECT_ID },
  );
  if (!validated.ok) {
    return err(
      validated.code === "locked" || validated.code === "unavailable" ? "vault_unavailable" : "refused",
      validated.message,
    );
  }
  if (!validated.facts) {
    return err("vault_unavailable", "The Vault did not say what this item is, so it can't be confirmed.");
  }
  const already = readRouterPanelMeta(record.meta)?.managementKeyVaultItemId;
  // Where the key would go: a row moved to another address after the token was issued asks again.
  const root = normalizeRouterUpstreamRootUrl(record.baseUrl) ?? "";
  if (already === validated.item.id) {
    return {
      status: "ok",
      provider: record.id,
      item: validated.item,
      note: "That item is already this router's management key.",
    };
  }

  const confirm = toolCallConfirmOf("providers", params);
  const verdict = routerKeyConfirm({
    confirm,
    sessionKey: ctx.sessionKey,
    runId: ctx.runId,
    facts: {
      instanceId: record.id,
      host: hostOf(record),
      itemId: validated.item.id,
      itemName: validated.item.name,
      sourceType: validated.facts.sourceType,
      replaces: already,
      itemKind: validated.facts.kind,
      fingerprint: [
        validated.item.id,
        validated.facts.version,
        validated.facts.materialFingerprint,
        already ?? "",
        root,
      ].join("\u0000"),
    },
    now: (deps.now ?? Date.now)(),
  });
  if (!verdict.ok) {
    return err(verdict.error, verdict.message);
  }
  (deps.link ?? linkRouterManagementKey)({ record, vaultItemId: validated.item.id, by: `agent:${ctx.agentId}` });
  verdict.recordConfirmed();
  return {
    status: "ok",
    provider: record.id,
    item: validated.item,
    note: `Linked: ${validated.item.name} is now ${record.id}'s management key. Its usage shows in the header within two minutes, and its panel opens from Accounts. The key itself never passes through this chat. Accounts behind the router that have no name yet stay read-only here until providers name_router_accounts names them (it asks first).`,
  };
}

function hostOf(record: ProviderRecord): string {
  const root = normalizeRouterUpstreamRootUrl(record.baseUrl);
  try {
    return root ? new URL(root).host : "its address";
  } catch {
    return "its address";
  }
}

type LinkFacts = {
  instanceId: string;
  host: string;
  itemId: string;
  itemName: string;
  itemKind: string;
  sourceType?: string;
  replaces?: string;
  fingerprint: string;
};

type Verdict =
  | { ok: true; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

function routerKeyConfirm(params: {
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  facts: LinkFacts;
  now: number;
}): Verdict {
  const { confirm, facts } = params;
  const sessionKey = params.sessionKey.trim();
  const binding: ConfirmBinding = {
    kind: ROUTER_KEY_LINK_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: facts.fingerprint,
  };
  const what = `make the Vault ${facts.itemKind} item "${facts.itemName}" (${facts.itemId}) the management key of the router ${facts.instanceId} at ${facts.host}`;
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are linking this key" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, params.now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: ROUTER_KEY_LINK_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that this would ${what}, which lets Arc read and change everything behind that router`,
            reason,
            sessionKey,
            runId: params.runId,
            data: {
              provider: facts.instanceId,
              vaultItemId: facts.itemId,
              ...(facts.sourceType ? { sourceType: facts.sourceType } : {}),
              ...(facts.replaces ? { replaces: facts.replaces } : {}),
            },
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, params.now);
  const provenance = facts.sourceType ? `; the item's provenance is ${facts.sourceType}` : "";
  const replacing = facts.replaces ? `, in place of the item ${facts.replaces}` : "";
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${what}${replacing}. A management key can read and change every account behind the router, and Arc sends it to ${facts.host} for the router panel and the usage reads${provenance}`,
      tool: confirm.tool,
      token,
      intent: "link it",
      factsChanged: "the Vault item or the router's link changed since that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): Verdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
