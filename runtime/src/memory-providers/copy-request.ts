/**
 * A request to copy a Memory Space to a memory account, checked where it comes
 * in: from the `memory_accounts` tool's card and from the page's
 * `memory_accounts.copy_start`, which both start the one copy in `copy.ts`.
 */

import { FoldSourcesError } from "../knowledge/fold-sources/types.js";
import type { StoredMemoryAccount } from "./accounts/store.js";
import { requireAddableProvider, requireStoredMemoryAccount } from "./accounts/views.js";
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

/** The space and the account only, as a plan of the copy needs them. */
export function copySpaceAndAccount(params: Record<string, unknown>): CopySpaceAndAccount {
  const space = requireSpace(params);
  const account = requireStoredMemoryAccount(params.account);
  const target = text(params.target);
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
