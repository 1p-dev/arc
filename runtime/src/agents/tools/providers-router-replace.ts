/**
 * `providers` action=connect confirmation when replacing an existing CLIProxyAPI connection (T-1212).
 *
 * Mirrors `providers-key-link.ts`: when `providers.connect` stops before linking a new Vault item and
 * returns `details.routerReplaceConfirm`, this turns it into the standard one-time confirm step
 * (`confirm_required` with a token bound to the existing connection's fingerprint). On a confirmed
 * retry (`confirm` + `reason`), it forwards `acknowledgeReplace` to `providers.connect` and records
 * the confirmed call. Nothing here reads or prints any secret material.
 */

import type { RouterReplaceConfirmFacts } from "../../gateway/server-methods/providers-router-replace.js";
import { parseRouterReplaceChats, routerReplaceChatsLine } from "../../gateway/server-methods/router-replace-chats.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";

export const ROUTER_REPLACE_CONFIRM_KIND = "providers:replace-router";

export type RouterReplaceToolContext = { sessionKey?: string; runId?: string; agentId?: string; sandboxed?: boolean };

export type RouterReplaceDeps = {
  now?: () => number;
};

/** A tool answer that ends the call: a refusal or the confirm step. */
export class RouterReplaceAnswer extends Error {
  constructor(readonly result: { status: "error"; error: string; message: string }) {
    super(result.message);
    this.name = "RouterReplaceAnswer";
  }
}

/** Extract `routerReplaceConfirm` facts from a `providers.connect` error, if present. */
export function routerReplaceFactsOf(error: unknown): RouterReplaceConfirmFacts | undefined {
  const details = (error as { details?: unknown } | undefined)?.details;
  const raw =
    details && typeof details === "object"
      ? (details as { routerReplaceConfirm?: unknown }).routerReplaceConfirm
      : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const f = raw as Record<string, unknown>;
  if (
    typeof f.provider !== "string" ||
    typeof f.existingProfileId !== "string" ||
    typeof f.keyLabel !== "string" ||
    typeof f.isMintedKey !== "boolean" ||
    typeof f.managementKeyLinked !== "boolean" ||
    typeof f.syncedAccountCount !== "number" ||
    !Array.isArray(f.poolNames) ||
    typeof f.fingerprint !== "string" ||
    !f.fingerprint.trim()
  ) {
    return undefined;
  }
  const chats = parseRouterReplaceChats(f.chats);
  return {
    provider: f.provider,
    existingProfileId: f.existingProfileId,
    ...(typeof f.existingBaseUrl === "string" && f.existingBaseUrl.trim()
      ? { existingBaseUrl: f.existingBaseUrl.trim() }
      : {}),
    keyLabel: f.keyLabel,
    ...(typeof f.keyLastChars === "string" && f.keyLastChars.trim() ? { keyLastChars: f.keyLastChars.trim() } : {}),
    isMintedKey: f.isMintedKey,
    managementKeyLinked: f.managementKeyLinked,
    syncedAccountCount: f.syncedAccountCount,
    poolNames: f.poolNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0),
    ...(typeof f.sameRouter === "boolean" ? { sameRouter: f.sameRouter } : {}),
    ...(chats ? { chats } : {}),
    fingerprint: f.fingerprint.trim(),
  };
}

function stop(error: string, message: string): never {
  throw new RouterReplaceAnswer({ status: "error", error, message });
}

/**
 * Connect through `request`; when `providers.connect` holds the write because a CLIProxyAPI
 * connection already exists, run the one-time confirm step and resend with `acknowledgeReplace`.
 */
export async function connectWithRouterReplaceConfirm<T>(params: {
  request: (extra: { acknowledgeReplace?: string }) => Promise<T>;
  toolParams: Record<string, unknown>;
  ctx: RouterReplaceToolContext;
  deps?: RouterReplaceDeps;
}): Promise<T> {
  let facts: RouterReplaceConfirmFacts | undefined;
  try {
    return await params.request({});
  } catch (error) {
    facts = routerReplaceFactsOf(error);
    if (!facts) {
      throw error;
    }
  }
  const { ctx } = params;
  if (ctx.sandboxed) {
    stop("sandboxed", "A sandboxed session cannot replace an existing CLIProxyAPI connection. Ask the operator.");
  }
  const sessionKey = ctx.sessionKey?.trim();
  if (!sessionKey || !ctx.agentId?.trim()) {
    stop(
      "refused",
      "Replacing an existing CLIProxyAPI connection needs a confirm in an agent chat, and this call has none.",
    );
  }
  const verdict = routerReplaceConfirm({
    confirm: toolCallConfirmOf("providers", params.toolParams),
    sessionKey,
    runId: ctx.runId ?? "",
    facts,
    now: (params.deps?.now ?? Date.now)(),
  });
  if (!verdict.ok) {
    stop(verdict.error, verdict.message);
  }
  const result = await params.request({ acknowledgeReplace: facts.fingerprint });
  verdict.recordConfirmed();
  return result;
}

/** Plain description of what replacing an existing CLIProxyAPI connection will do. */
export function describeRouterReplaceSummary(facts: RouterReplaceConfirmFacts): string {
  const addressPart = facts.existingBaseUrl ? ` at ${facts.existingBaseUrl}` : "";
  const keyPart = facts.keyLastChars ? `${facts.keyLabel} (${facts.keyLastChars})` : facts.keyLabel;
  const accountParts: string[] = [];
  if (facts.syncedAccountCount > 0) {
    accountParts.push(
      facts.syncedAccountCount === 1 ? "1 synced account" : `${facts.syncedAccountCount} synced accounts`,
    );
  }
  if (facts.poolNames.length > 0) {
    accountParts.push(`pool places in ${facts.poolNames.join(", ")}`);
  }
  const impact = accountParts.length > 0 ? ` (currently holding ${accountParts.join(" and ")})` : "";
  const unlinkNote =
    facts.managementKeyLinked && facts.sameRouter === false
      ? " Moving to another router address also unlinks its management key."
      : "";
  const rotationNote = facts.isMintedKey
    ? " To rotate the client key on the same router without losing places, order, or billing, keep the same router address, use Rotate client key in Router Settings, or run providers action=connect_router with rotate: true."
    : " To rotate the client key on the same router without losing places, order, or billing, save the new key with the same router address or use Change key in Router Settings.";
  const chatsLine = routerReplaceChatsLine(facts.chats);
  const chatsNote = chatsLine ? ` ${chatsLine}` : "";
  return `replace the existing CLIProxyAPI connection ${facts.existingProfileId}${addressPart} (${keyPart})${impact}. Replacing this connection loses its places and billing settings. Chats set to this router's accounts will run on the new router's accounts with the same names, so a different account may pay.${chatsNote}${unlinkNote}${rotationNote}`;
}

type Verdict =
  | { ok: true; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

function routerReplaceConfirm(params: {
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  facts: RouterReplaceConfirmFacts;
  now: number;
}): Verdict {
  const { confirm, facts } = params;
  const binding: ConfirmBinding = {
    kind: ROUTER_REPLACE_CONFIRM_KIND,
    sessionKey: params.sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: facts.fingerprint,
  };
  const what = describeRouterReplaceSummary(facts);
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({
          tool: confirm.tool,
          why: "you are replacing the existing CLIProxyAPI connection",
        }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, params.now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: ROUTER_REPLACE_CONFIRM_KIND,
            tool: confirm.tool,
            summary: `that this would ${what}`,
            reason,
            sessionKey: params.sessionKey,
            runId: params.runId,
            data: {
              provider: facts.provider,
              existingProfileId: facts.existingProfileId,
              ...(facts.existingBaseUrl ? { existingBaseUrl: facts.existingBaseUrl } : {}),
              keyLabel: facts.keyLabel,
              syncedAccountCount: facts.syncedAccountCount,
              poolNames: facts.poolNames,
              isMintedKey: facts.isMintedKey,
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
      facts: `this ${confirm.tool} call would ${what}`,
      tool: confirm.tool,
      token,
      intent: "replace it",
      factsChanged: "the existing CLIProxyAPI connection changed since that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): Verdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
