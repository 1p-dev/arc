/**
 * `providers` action=connect with a Vault key that links only after a confirm (T-ed83194ae649): a key stored for
 * another provider, going to the host that provider already sends it to (1p-provider's client key connected as
 * player-one-provider, both on providers.1p.dev), or a key the asking agent put in the Vault itself, going to a custom
 * endpoint. Frank's rule is "don't lock agents down; confirm instead": the refusal becomes the confirm step every tool
 * takes (`agents/confirm/call.ts`). The gateway decides whether a link may go at all
 * (`vault/provider-credential-destination.ts`); a different host stays refused whatever is confirmed.
 *
 * - The first connect answers `confirm_required`, naming the item, the provider it was stored for (or that this agent
 *   put it there) and the host it would go to, with a token bound to this call, this chat's run and the item's version.
 * - The same call with `confirm` and `reason` connects it, carrying `confirmedLink` (the item and host) to the gateway,
 *   and is recorded.
 * - Refused for a sandboxed session, and when this agent, in its chat's project, holds no use of the item in the Vault
 *   (the Vault keeps its per-project and per-agent approvals; an operator's share to this project counts).
 * - The key never enters the chat: nothing here reads its value.
 */

import { createVaultAgentContext } from "../../vault/access.js";
import type { ConfirmedKeyLink, KeyLinkConfirmFacts } from "../../vault/provider-credential-destination.js";
import { getVaultService } from "../../vault/runtime.js";
import { VaultAccessDeniedError, type VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";

export const KEY_LINK_CONFIRM_KIND = "providers:link-stored-key";

export type KeyLinkToolContext = { sessionKey?: string; runId?: string; agentId?: string; sandboxed?: boolean };

export type KeyLinkDeps = {
  /** Whether this agent, in its chat's project, holds use of the item (the Vault's own check). */
  holdsUse?: (itemId: string, ctx: KeyLinkToolContext) => Promise<boolean>;
  now?: () => number;
};

/** A tool answer that ends the call: a refusal or the confirm step. */
export class KeyLinkAnswer extends Error {
  constructor(readonly result: { status: "error"; error: string; message: string }) {
    super(result.message);
    this.name = "KeyLinkAnswer";
  }
}

/** The facts of a link the gateway holds for a confirm (`providerConnectErrorShape`), from a refused request. */
export function keyLinkFactsOf(error: unknown): KeyLinkConfirmFacts | undefined {
  const details = (error as { details?: unknown } | undefined)?.details;
  const facts =
    details && typeof details === "object" ? (details as { keyLinkConfirm?: unknown }).keyLinkConfirm : undefined;
  if (!facts || typeof facts !== "object") {
    return undefined;
  }
  const f = facts as Record<string, unknown>;
  if (
    (f.reason !== "other-provider" && f.reason !== "own-import") ||
    typeof f.itemId !== "string" ||
    typeof f.itemTitle !== "string" ||
    typeof f.itemVersion !== "number" ||
    typeof f.provider !== "string" ||
    typeof f.host !== "string"
  ) {
    return undefined;
  }
  return {
    reason: f.reason,
    itemId: f.itemId,
    itemTitle: f.itemTitle,
    itemVersion: f.itemVersion,
    provider: f.provider,
    host: f.host,
    ...(typeof f.originalProvider === "string" ? { originalProvider: f.originalProvider } : {}),
    ...(typeof f.createdBy === "string" ? { createdBy: f.createdBy } : {}),
    ...(f.generated === true ? { generated: true } : {}),
  };
}

async function holdsUseInVault(itemId: string, ctx: KeyLinkToolContext): Promise<boolean> {
  let context: VaultAuthorizationContext;
  try {
    context = createVaultAgentContext(
      { agentId: ctx.agentId, sessionKey: ctx.sessionKey },
      { consumer: "providers", purpose: "connect a stored key to a provider" },
    );
  } catch {
    return false;
  }
  return await agentHoldsUse(await getVaultService(), context, itemId);
}

/** The Vault's own answer: does this agent, in its project, hold use of the item (its grants and the operator's shares). */
export async function agentHoldsUse(
  service: Pick<VaultService, "checkItemAccess">,
  context: VaultAuthorizationContext,
  itemId: string,
): Promise<boolean> {
  const answer = await service.checkItemAccess(context, { itemId, mode: "use" }).catch((error: unknown) => {
    if (error instanceof VaultAccessDeniedError) {
      return undefined;
    }
    throw error;
  });
  return answer?.allowed === true;
}

function stop(error: string, message: string): never {
  throw new KeyLinkAnswer({ status: "error", error, message });
}

/**
 * Connect through `request`; when the gateway holds the link for a confirm, run the confirm step. Returns what the
 * connect returned; throws `KeyLinkAnswer` for a refusal or the confirm step, and the gateway's own error otherwise.
 */
export async function connectWithKeyLinkConfirm<T>(params: {
  request: (extra: { confirmedLink?: ConfirmedKeyLink }) => Promise<T>;
  toolParams: Record<string, unknown>;
  ctx: KeyLinkToolContext;
  deps?: KeyLinkDeps;
}): Promise<T> {
  let facts: KeyLinkConfirmFacts | undefined;
  try {
    return await params.request({});
  } catch (error) {
    facts = keyLinkFactsOf(error);
    if (!facts) {
      throw error;
    }
  }
  const { ctx } = params;
  if (ctx.sandboxed) {
    stop("sandboxed", "A sandboxed session can't connect a key stored for something else. Ask the operator.");
  }
  const sessionKey = ctx.sessionKey?.trim();
  if (!sessionKey || !ctx.agentId?.trim()) {
    stop("refused", "This key links only after a confirm in an agent's own chat, and this call has none.");
  }
  if (!(await (params.deps?.holdsUse ?? holdsUseInVault)(facts.itemId, ctx))) {
    stop(
      "refused",
      `You don't hold use of the Vault item "${facts.itemTitle}" (${facts.itemId}) in this chat's project, so it can't be connected from here. The operator grants it on the Vault page (oc_vault action=access_request asks).`,
    );
  }
  const verdict = keyLinkConfirm({
    confirm: toolCallConfirmOf("providers", params.toolParams),
    sessionKey,
    runId: ctx.runId ?? "",
    facts,
    now: (params.deps?.now ?? Date.now)(),
  });
  if (!verdict.ok) {
    stop(verdict.error, verdict.message);
  }
  const result = await params.request({ confirmedLink: { itemId: facts.itemId, host: facts.host } });
  verdict.recordConfirmed();
  return result;
}

/** What the confirm says the call would do, in the words the record keeps. */
function whatItDoes(facts: KeyLinkConfirmFacts): string {
  const item = `the Vault item "${facts.itemTitle}" (${facts.itemId})`;
  if (facts.reason === "other-provider") {
    return `connect ${item}, stored for ${facts.originalProvider}, as ${facts.provider}'s key, which sends it to ${facts.host}, the host ${facts.originalProvider} already sends it to`;
  }
  const made = facts.generated ? "generated in the Vault by this agent" : "put in the Vault by this agent";
  return `connect ${item}, a key ${made} (${facts.createdBy}) and stored for no provider, as the key of the custom endpoint ${facts.provider}, which sends it to ${facts.host}`;
}

type Verdict =
  | { ok: true; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

function keyLinkConfirm(params: {
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  facts: KeyLinkConfirmFacts;
  now: number;
}): Verdict {
  const { confirm, facts } = params;
  const binding: ConfirmBinding = {
    kind: KEY_LINK_CONFIRM_KIND,
    sessionKey: params.sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    // A key replaced, or a destination moved, after the token was issued asks again.
    fingerprint: [facts.reason, facts.itemId, String(facts.itemVersion), facts.provider, facts.host].join("\u0000"),
  };
  const what = whatItDoes(facts);
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are connecting this key" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, params.now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: KEY_LINK_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that this would ${what}`,
            reason,
            sessionKey: params.sessionKey,
            runId: params.runId,
            data: {
              provider: facts.provider,
              vaultItemId: facts.itemId,
              host: facts.host,
              why: facts.reason,
              ...(facts.originalProvider ? { originalProvider: facts.originalProvider } : {}),
              ...(facts.createdBy ? { createdBy: facts.createdBy } : {}),
            },
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, params.now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${what}. The key is not read or shown; no other host can take it`,
      tool: confirm.tool,
      token,
      intent: "connect it",
      factsChanged: "the Vault item or where it would go changed since that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): Verdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
