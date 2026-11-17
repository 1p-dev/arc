/**
 * `memory_accounts`' copy actions (memory-space-providers, section 07,
 * "Migrating a space to Fold"): what a copy of one of this instance's Memory
 * Spaces would send, put to the operator on a card, and how a copy that
 * started is going. Nothing leaves the instance before Allow; the original is
 * never changed, and moving its projects to the new space is offered, never
 * done unasked.
 */

import { memoryCopyChange } from "../../memory-providers/accounts/requests.js";
import { requireAddableProvider, requireStoredMemoryAccount } from "../../memory-providers/accounts/views.js";
import { latestCopyOf, planCopy } from "../../memory-providers/copy.js";
import type { MembersContext } from "./memory-accounts-members.js";
import { askForAccess } from "./permission-request-tool.js";

type Result = Record<string, unknown>;
const ok = (data: Result): Result => ({ status: "ok", ...data });
const err = (code: string, message: string): Result => ({ status: "error", error: code, message });

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && Boolean(id.trim())) : [];
}

export async function copyToProvider(ctx: MembersContext, params: Record<string, unknown>): Promise<Result> {
  const space = typeof params.space === "string" ? params.space.trim() : "";
  if (!space) {
    return err("memory_space_required", "space is the slug of the Memory Space to copy.");
  }
  const projects = ids(params.projects);
  const everyProject = params.everyProject === true;
  if (!everyProject && projects.length === 0) {
    return err(
      "projects_required",
      "Name the projects the new space is used in (the original's, usually), or everyProject: true.",
    );
  }
  const { getProject } = await import("../../projects/store.js");
  const unknown = projects.filter((id) => !getProject(id));
  if (unknown.length > 0) {
    // Checked now, not after every file has gone.
    return err("project_not_found", `No project with the id ${unknown.join(", ")}.`);
  }
  const account = requireStoredMemoryAccount(params.account);
  const provider = requireAddableProvider(account.provider);
  const target = typeof params.target === "string" && params.target.trim() ? params.target.trim() : undefined;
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
    return err("copy_not_found", `No copy of ${space || "that space"} has run since this instance started.`);
  }
  const { refused, left, ...rest } = copy;
  return ok({
    ...rest,
    refused,
    left,
    note:
      copy.state === "done"
        ? `Done: ${copy.received} of ${copy.total} files are at the provider with the same bytes${refused.length > 0 ? `, and ${refused.length} were refused with the provider's reason` : ""}. The new space is connected and used by itself; the original is unchanged. Offer to move the original's projects to it, and leave retiring the original to the operator.`
        : copy.state === "failed"
          ? `Stopped: ${copy.error ?? "it failed"}. Asking again${copy.target ? ` with target=${copy.target}` : ""} picks up where it stopped: files already there are not sent twice.`
          : `Running: ${copy.sent} of ${copy.total} sent so far.`,
  });
}
