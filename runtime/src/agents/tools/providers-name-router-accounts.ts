/**
 * `providers` action=name_router_accounts (A-1201-12): the agent's way to have Arc name the accounts behind a
 * CLIProxyAPI router that have no name yet (`a1`, `a2`…), after a confirm, so each becomes an account here with its
 * own on/off, pin and billing hold. The operator's equivalent is "Name accounts" on the router's window
 * (`routers.panel.nameAccounts`); `connect_router` does the same inside its own confirm.
 *
 * Refused for a sandboxed session. The confirm says what the decision asks it to (D-1201-router-accounts-named-at-
 * connect): other apps using the router will see the names. It is bound to the router's row, address and linked key,
 * so a key or address changed in between asks again. The run itself is `agents/providers/router-account-naming.ts`.
 */

import {
  isCliProxyProviderRecord,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
} from "../../gateway/router-panel/config.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";
import { unnamedRouterAccountRefs } from "../providers/router-account-names.js";
import type { RouterNamingResult } from "../providers/router-account-naming.js";
import { getRouterManagementView } from "../providers/router-management-view.js";
import type { RouterManagementView } from "../providers/router-provider.types.js";
import { getProvider as getProviderDefault, type ProviderRecord } from "../providers/store.js";
import { describeRouterNaming, ROUTER_NAMING_CONFIRM_LINE } from "./providers-connect-router.js";

export const NAME_ROUTER_ACCOUNTS_CONFIRM_KIND = "providers:name-router-accounts";

const SANDBOXED = "providers action=name_router_accounts is not available to a sandboxed session.";

export type NameRouterAccountsToolContext = { sessionKey: string; runId: string; agentId: string; sandboxed?: boolean };

export type NameRouterAccountsDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  getView?: (provider: string) => RouterManagementView | undefined;
  nameAccounts?: (provider: string, params: { by: string }) => Promise<RouterNamingResult>;
  now?: () => number;
};

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

async function nameThroughRuntime(provider: string, params: { by: string }): Promise<RouterNamingResult> {
  const { nameRouterAccounts } = await import("../providers/router-account-naming.runtime.js");
  return await nameRouterAccounts(provider, { ...params, grantConsent: true });
}

export async function executeNameRouterAccounts(
  params: Record<string, unknown>,
  ctx: NameRouterAccountsToolContext,
  deps: NameRouterAccountsDeps = {},
) {
  if (ctx.sandboxed) {
    return err("sandboxed", SANDBOXED);
  }
  const instanceId =
    typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : "cliproxy";
  const record = (deps.getProvider ?? getProviderDefault)(instanceId);
  if (!record || !isCliProxyProviderRecord(record)) {
    return err(
      "not_router",
      `"${instanceId}" is not a connected CLIProxyAPI router. Use action=list to see the connections.`,
    );
  }
  if (!record.enabled) {
    return err("not_router", `${record.id} is switched off, so Arc names nothing behind it.`);
  }
  const itemId = readRouterPanelMeta(record.meta)?.managementKeyVaultItemId;
  const root = normalizeRouterUpstreamRootUrl(record.baseUrl);
  if (!itemId || !root) {
    return err(
      "not_linked",
      `${record.id} has no management key linked, so Arc can't name its accounts. Link one with providers link_router_key.`,
    );
  }
  const unnamed = unnamedRouterAccountRefs((deps.getView ?? getRouterManagementView)(record.id));
  const confirm = toolCallConfirmOf("providers", params);
  const verdict = namingConfirm({
    confirm,
    sessionKey: ctx.sessionKey,
    runId: ctx.runId,
    facts: {
      instanceId: record.id,
      host: new URL(root).host,
      unnamed: unnamed.length,
      fingerprint: [record.id, root, itemId].join("\u0000"),
    },
    now: (deps.now ?? Date.now)(),
  });
  if (!verdict.ok) {
    return err(verdict.error, verdict.message);
  }
  const naming = await (deps.nameAccounts ?? nameThroughRuntime)(record.id, { by: `agent:${ctx.agentId}` });
  verdict.recordConfirmed();
  return {
    status: naming.ok ? "ok" : "error",
    ...(naming.ok ? {} : { error: naming.code }),
    provider: record.id,
    naming,
    note: describeRouterNaming(naming),
  };
}

type NamingFacts = { instanceId: string; host: string; unnamed: number; fingerprint: string };

type Verdict =
  | { ok: true; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

function namingConfirm(params: {
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  facts: NamingFacts;
  now: number;
}): Verdict {
  const { confirm, facts } = params;
  const sessionKey = params.sessionKey.trim();
  const binding: ConfirmBinding = {
    kind: NAME_ROUTER_ACCOUNTS_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: facts.fingerprint,
  };
  const what = `have Arc, on the router ${facts.instanceId} at ${facts.host}, ${ROUTER_NAMING_CONFIRM_LINE}`;
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are naming this router's accounts" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, params.now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: NAME_ROUTER_ACCOUNTS_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that this would ${what}`,
            reason,
            sessionKey,
            runId: params.runId,
            data: { provider: facts.instanceId, host: facts.host },
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, params.now);
  const count =
    facts.unnamed > 0
      ? ` On the router's last read, ${facts.unnamed} account${facts.unnamed === 1 ? " has" : "s have"} no name.`
      : "";
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${what}.${count} Each named account becomes an account here, switched off for every use until it is offered`,
      tool: confirm.tool,
      token,
      intent: "name them",
      factsChanged: "the router's address or its management key changed since that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): Verdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
