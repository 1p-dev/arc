/**
 * `memory_accounts`' copy actions (memory-space-providers, section 07,
 * "Migrating a space to Fold"): what a copy of one of this instance's Memory
 * Spaces would send, put to the operator on a card, and how a copy that
 * started is going. Nothing leaves the instance before Allow; the original is
 * never changed, and moving its projects to the new space is offered, never
 * done unasked.
 */

import { memoryCopyChange } from "../../memory-providers/accounts/requests.js";
import { copyRequestOf } from "../../memory-providers/copy-request.js";
import { latestCopyOf, planCopy, resumeTarget } from "../../memory-providers/copy.js";
import type { MembersContext } from "./memory-accounts-members.js";
import { askForAccess } from "./permission-request-tool.js";

type Result = Record<string, unknown>;
const ok = (data: Result): Result => ({ status: "ok", ...data });
const err = (code: string, message: string): Result => ({ status: "error", error: code, message });

export async function copyToProvider(ctx: MembersContext, params: Record<string, unknown>): Promise<Result> {
  const { space, account, provider, projects, everyProject, ...named } = await copyRequestOf(params);
  // A copy that did not finish is picked up in the space it was filling unless the agent asks for a new
  // one; the card names the space either way, and Allow copies into exactly that.
  const target = named.target ?? (params.fresh === true ? undefined : resumeTarget(space, account.id));
  const plan = await planCopy(space, account);
  const change = memoryCopyChange({
    account,
    provider,
    plan,
    ...(target ? { target } : {}),
    projects,
    everyProject,
  });
  const asking = await askForAccess({
    requesterId: ctx.agentId,
    change,
    reason: `${change.sends} ${typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : "As you asked."}`,
    ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey: ctx.sessionKey, agentId: ctx.agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return ok({
    asked: true,
    pending: true,
    requestId: asking.requestId,
    files: plan.files,
    bytes: plan.bytes,
    left: plan.left,
    note: `${asking.message} The card names the files, their size and what leaves the instance. Nothing leaves before Allow. Tell the operator what stays behind (left) and why.`,
  });
}

export function copyStatus(params: Record<string, unknown>): Result {
  const space = typeof params.space === "string" ? params.space.trim() : "";
  const copy = space ? latestCopyOf(space) : undefined;
  if (!copy) {
    return err("copy_not_found", `No copy of ${space || "that space"} has run here.`);
  }
  const { refused, left, ...rest } = copy;
  return ok({
    ...rest,
    refused,
    left,
    note:
      copy.state === "done"
        ? `Done: ${copy.received} of ${copy.total} files are at the provider with the same bytes${refused.length > 0 ? `, and ${refused.length} were refused with the provider's reason` : ""}. The new space is connected and used by itself; the original is unchanged. Offer to move the original's projects to it, and leave retiring the original to the operator.`
        : copy.state === "failed" || copy.state === "interrupted"
          ? `${copy.state === "failed" ? `Stopped: ${copy.error ?? "it failed"}` : "Interrupted: the instance restarted while it ran"}. Asking again picks up where it stopped${copy.target ? `, in ${copy.target}` : ""}: files already there are not sent twice.`
          : `Running: ${copy.sent} of ${copy.total} sent so far.`,
  });
}
