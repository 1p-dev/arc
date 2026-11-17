/**
 * `memory_accounts`' migration actions (memory-space-providers, section 07,
 * "Migrating a space to Fold"): the same three steps as the page's methods,
 * over the one copy in `memory-providers/copy.ts`.
 *
 * - `copy_plan` says what would go, its size, what stays behind and where it
 *   would land, and sends nothing.
 * - `copy_start` puts that to the operator on a card in this chat. Nothing
 *   leaves before Allow, and the end is reported back into this chat.
 * - `copy_status` follows it, and says when a restart cut it off.
 *
 * A copy that did not finish is picked up in the space it was filling unless
 * the agent asks for a new one (`fresh`). The original is never changed, and
 * moving its projects to the new space is offered, never done unasked. The
 * steps and the words are the memory-migration skill's.
 */

import { memoryCopyChange } from "../../memory-providers/accounts/requests.js";
import { copyPlanView, copyRequestOf, requireFreeCopyTarget } from "../../memory-providers/copy-request.js";
import { latestCopyOf, planCopy, resumeTarget } from "../../memory-providers/copy.js";
import type { MembersContext } from "./memory-accounts-members.js";
import { askForAccess } from "./permission-request-tool.js";

type Result = Record<string, unknown>;
const ok = (data: Result): Result => ({ status: "ok", ...data });
const err = (code: string, message: string): Result => ({ status: "error", error: code, message });

function runningRefusal(space: string): Result | null {
  const latest = latestCopyOf(space);
  return latest?.state === "running"
    ? err(
        "copy_already_running",
        `A copy of ${space} is already running: ${latest.sent} of ${latest.total} sent. Follow it with action=copy_status; its end is reported in the chat that started it.`,
      )
    : null;
}

export async function copyPlan(params: Record<string, unknown>): Promise<Result> {
  const plan = await copyPlanView(params, params.fresh === true);
  return ok({
    plan,
    ...(latestCopyOf(plan.space)?.state === "running" ? { running: true } : {}),
    note: `Nothing was sent. Tell the operator in plain words what goes (files, size), what stays behind (left) and why, and where it lands (target: ${plan.target.kind === "resume" ? "picking up the copy that did not finish" : plan.target.kind === "existing" ? "the space named" : "a new space"}). Then action=copy_start raises the card.`,
  });
}

export async function copyStart(ctx: MembersContext, params: Record<string, unknown>): Promise<Result> {
  const { space, account, provider, projects, everyProject, ...named } = await copyRequestOf(params);
  const running = runningRefusal(space);
  if (running) {
    return running;
  }
  // A copy that did not finish is picked up in the space it was filling unless the agent asks for a new
  // one; the card names the space either way, and Allow copies into exactly that.
  const resumed = named.target ? undefined : params.fresh === true ? undefined : resumeTarget(space, account.id);
  if (resumed) {
    // A named target was checked as it came in; the one picked up is checked before the card asks.
    requireFreeCopyTarget(account, resumed);
  }
  const target = named.target ?? resumed;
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
    target: named.target
      ? { kind: "existing", space: named.target }
      : resumed
        ? { kind: "resume", space: resumed }
        : { kind: "new", title: plan.title },
    note: `${asking.message} The card names the files, their size, what leaves the instance and where they go. Nothing leaves before Allow, and you are told the answer. Once it runs, its end is reported into this chat.`,
  });
}

export function copyStatus(params: Record<string, unknown>): Result {
  const space = typeof params.space === "string" ? params.space.trim() : "";
  const copy = space ? latestCopyOf(space) : undefined;
  if (!copy) {
    return err("copy_not_found", `No copy of ${space || "that space"} has run here.`);
  }
  const skipped = copy.skipped > 0 ? `, ${copy.skipped} already there and not sent again` : "";
  const refused =
    copy.refused.length > 0 ? `, ${copy.refused.length} refused with the provider's reason (refused)` : "";
  return ok({
    ...copy,
    note:
      copy.state === "done"
        ? `Done: ${copy.received} of ${copy.total} files are at the provider with the same bytes (${copy.sent} sent${skipped}${refused}). The new space is connected and used by itself; the original is unchanged. Offer to use it in the original's other projects too, and leave retiring the original to the operator.`
        : copy.state === "failed" || copy.state === "interrupted"
          ? `${copy.state === "failed" ? `Stopped: ${copy.error ?? "it failed"}` : "Interrupted: the instance restarted while it ran"}, after ${copy.sent} of ${copy.total} sent${skipped}${refused}. action=copy_start picks it up${copy.target ? ` in ${copy.target}` : ""} where it stopped, on a new card: files already there are not sent twice.`
          : `Running: ${copy.sent} of ${copy.total} sent${skipped}${refused}. Its end is reported in the chat that started it.`,
  });
}
