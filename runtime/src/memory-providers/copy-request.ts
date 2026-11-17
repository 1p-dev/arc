/**
 * A request to copy a Memory Space to a memory account, checked where it comes
 * in: from the `memory_accounts` tool's plan and card, and from the page's
 * `memory_accounts.copy_plan` and `copy_start`, which all reach the one copy
 * in `copy.ts`. A target another source already reaches here is refused at
 * once, before a card is raised or a file sent.
 */

import { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import type { StoredMemoryAccount } from "./accounts/store.js";
import { copyTargetRefusal } from "./accounts/twins.js";
import { requireAddableProvider, requireStoredMemoryAccount } from "./accounts/views.js";
import { planCopy, resumeTarget } from "./copy.js";
import type { AddableProvider } from "./types.js";

export type CopyRequest = {
  space: string;
  account: StoredMemoryAccount;
  provider: AddableProvider;
  /** A space at the provider to copy into: an existing one, or the one a copy that did not finish was filling. Absent, a new one. */
  target?: string;
  projects: string[];
  everyProject: boolean;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type CopySpaceAndAccount = Pick<CopyRequest, "space" | "account" | "provider" | "target">;

function requireSpace(params: Record<string, unknown>): string {
  const space = text(params.space);
  if (!space) {
    throw new FoldSourcesError("memory_space_required", "space is the slug of the Memory Space to copy.");
  }
  return space;
}

/** Refuses a space to copy into that another source or account already reaches here. */
export function requireFreeCopyTarget(account: StoredMemoryAccount, target: string): void {
  const refusal = copyTargetRefusal(account.provider, account.id, target);
  if (refusal) {
    throw refusal;
  }
}

/** The space and the account only, as a plan of the copy needs them, and the target when one is named. */
export function copySpaceAndAccount(params: Record<string, unknown>): CopySpaceAndAccount {
  const space = requireSpace(params);
  const account = requireStoredMemoryAccount(params.account);
  const target = text(params.target);
  if (target) {
    requireFreeCopyTarget(account, target);
  }
  return { space, account, provider: requireAddableProvider(account.provider), ...(target ? { target } : {}) };
}

export async function copyRequestOf(params: Record<string, unknown>): Promise<CopyRequest> {
  requireSpace(params);
  const projects = Array.isArray(params.projects)
    ? params.projects.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    : [];
  const everyProject = params.everyProject === true;
  if (!everyProject && projects.length === 0) {
    throw new FoldSourcesError(
      "projects_required",
      "Name the projects the new space is used in (the original's, usually), or everyProject: true.",
    );
  }
  const { getProject } = await import("../projects/store.js");
  const unknown = projects.filter((id) => !getProject(id));
  if (unknown.length > 0) {
    // Checked now, not after every file has gone.
    throw new FoldSourcesError("project_not_found", `No project with the id ${unknown.join(", ")}.`);
  }
  return { ...copySpaceAndAccount(params), projects, everyProject };
}

/** Where Start would put the files: a new space named from the Readme, the one a copy that did not finish was
 *  filling, or the one the caller named. */
export type CopyTargetView =
  | { kind: "new"; title: string; purpose: string }
  | { kind: "resume"; space: string }
  | { kind: "existing"; space: string };

/** What a copy would send and where, before anything leaves: the page's plan and the tool's. */
export type CopyPlanView = {
  space: string;
  title: string;
  purpose: string;
  account: string;
  /** The provider's name, as the card and the page say it. */
  to: string;
  files: number;
  bytes: number;
  left: Array<{ path: string; why: string }>;
  target: CopyTargetView;
};

/** The plan of a copy, sending nothing. `fresh` leaves an unfinished copy's space aside and plans a new one. */
export async function copyPlanView(params: Record<string, unknown>, fresh = false): Promise<CopyPlanView> {
  const { space, account, provider, target } = copySpaceAndAccount(params);
  const resumes = target || fresh ? undefined : resumeTarget(space, account.id);
  if (resumes) {
    // The plan never offers to pick up in a space the start would refuse.
    requireFreeCopyTarget(account, resumes);
  }
  const plan = await planCopy(space, account);
  return {
    space,
    title: plan.title,
    purpose: plan.purpose,
    account: account.id,
    to: provider.name,
    files: plan.files,
    bytes: plan.bytes,
    left: plan.left,
    target: target
      ? { kind: "existing", space: target }
      : resumes
        ? { kind: "resume", space: resumes }
        : { kind: "new", title: plan.title, purpose: plan.purpose },
  };
}
