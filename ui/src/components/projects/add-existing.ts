import type { GatewayClient } from "@/gateway/client";
import {
  bulkUpdateContextConnections,
  ContextConnectionsRequestError,
  type ContextConnectionsBulkUpdateRequest,
} from "@/gateway/contextConnectionsApi";
import { readProjectMembership, type ProjectMembership } from "@/hooks/useProjectLinks";
import { linkEntity, type Project, type ProjectEntityType } from "@/monitors/projects";

/**
 * Add existing, on a list's empty state in a project with none of its items
 * (operator, 2026-11-12): every item of the kind, in every project, read
 * without moving the project selector, and the chosen ones added to the
 * project on screen with the call the Project page makes for that kind. The
 * shared shape and its reads and writes are here; the kinds are in
 * `add-existing-kinds.ts`.
 */

/** One row: the item, the projects it is in, and, when it cannot be added on its own, why. */
export type ExistingItem = {
  id: string;
  name: string;
  projectIds: string[];
  locked?: string;
};

export type ExistingRead = {
  items: ExistingItem[];
  /** Projects whose members could not be read: no row can say whether it is in them. */
  unread: string[];
  /** How many there are in all, when the read holds only the newest of them. */
  total?: number;
};

/** What adding did: the ids now in the project, every refusal in the runtime's words, and how to undo a move. */
export type AddOutcome = {
  added: string[];
  refused: string[];
  undo?: () => Promise<void>;
};

/** A question before the change: the runtime's confirmations, or what the change does elsewhere (a job's move). */
export type Question = { title: string; messages: string[]; confirmLabel: string };

/** The runtime asks before this change: its sentences, and the same call confirmed. */
export class ConfirmationNeeded extends Error {
  constructor(
    readonly question: Question,
    readonly confirm: () => Promise<AddOutcome>,
  ) {
    super(question.messages.join(" "));
    this.name = "ConfirmationNeeded";
  }
}

/** What one opening of the sheet shares between its reads: the search, and each project's members once read. */
export type ReadContext = { search: string; memberships: Map<string, Promise<ProjectMembership>> };

export type ExistingKind = {
  /** The read's key, so each kind is read afresh. */
  key: string;
  one: string;
  many: string;
  read: (gateway: GatewayClient, projects: readonly Project[], context: ReadContext) => Promise<ExistingRead>;
  add: (gateway: GatewayClient, projectId: string, items: readonly ExistingItem[]) => Promise<AddOutcome>;
  /** The search goes to the runtime with the read (jobs), rather than filtering what was read. */
  serverSearch?: boolean;
  /** Asked before adding, when adding changes something elsewhere; null when it does not. */
  ask?: (items: readonly ExistingItem[], projectName: (id: string) => string, here: string) => Question | null;
  /** What adding does that a person would not expect, said under the sheet's description. */
  note?: string;
};

/** Reads at once: one per project, so hundreds of projects do not mean hundreds of requests in flight. */
export const MEMBERSHIP_READS_AT_ONCE = 6;

/**
 * Every project's members of one kind, each read as the list pages read the
 * one on screen, a few at a time and each once per opening. A project whose
 * read fails is left out and named in `unread`; the others still answer.
 */
export async function membershipByProject(
  gateway: GatewayClient,
  entityType: ProjectEntityType,
  projects: readonly Project[],
  context: ReadContext,
): Promise<{ byProject: Map<string, ProjectMembership>; unread: string[] }> {
  const byProject = new Map<string, ProjectMembership>();
  const unread: string[] = [];
  let next = 0;
  const reader = async () => {
    while (next < projects.length) {
      const project = projects[next++];
      const key = `${entityType}\u0000${project.id}`;
      let pending = context.memberships.get(key);
      if (!pending) {
        pending = readProjectMembership(gateway, entityType, project.id);
        context.memberships.set(key, pending);
      }
      try {
        byProject.set(project.id, await pending);
      } catch {
        context.memberships.delete(key);
        unread.push(project.id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MEMBERSHIP_READS_AT_ONCE, projects.length) }, reader));
  return { byProject, unread };
}

/** The projects, of those read, that an item is in. */
export const projectsWhere = (projects: readonly Project[], read: ReadonlyMap<string, unknown>, inProject: (projectId: string) => boolean) =>
  projects.filter((project) => read.has(project.id) && inProject(project.id)).map((project) => project.id);

/** The runtime's confirmations, answered as the Project page answers them (ProjectContextPanel.tsx). */
const PUBLIC_WRITE = "public_write_confirmation_required";
const SANDBOX = "sandbox_target_confirmation_required";

/** `context_connections.bulk_update` "ensure", the Project page's call for agents, Memory Spaces and Workspaces. */
export async function connect(gateway: GatewayClient, request: ContextConnectionsBulkUpdateRequest, ids: readonly string[]): Promise<AddOutcome> {
  try {
    const result = await bulkUpdateContextConnections(gateway, request);
    const failed = result.results.filter((item) => item.status === "failed");
    const refusedIds = new Set(failed.map((item) => item.entityId));
    return {
      added: ids.filter((id) => !refusedIds.has(id)),
      refused: failed.map((item) => item.message || `${item.entityId} could not be added.`),
    };
  } catch (cause) {
    if (!(cause instanceof ContextConnectionsRequestError)) throw cause;
    const asks = cause.issues.filter((issue) => issue.code === PUBLIC_WRITE || issue.code === SANDBOX);
    if (asks.length > 0) {
      const confirmed: ContextConnectionsBulkUpdateRequest = {
        ...request,
        ...(asks.some((issue) => issue.code === PUBLIC_WRITE) ? { confirmPublicWrite: true } : {}),
        ...(asks.some((issue) => issue.code === SANDBOX) ? { confirmSandboxTargets: true } : {}),
      };
      throw new ConfirmationNeeded(
        { title: "Confirm this project change", messages: asks.map((issue) => issue.message), confirmLabel: "Confirm project change" },
        () => connect(gateway, confirmed, ids),
      );
    }
    // A refusal (a customer-facing agent, say) in the runtime's own sentences; nothing went in.
    return { added: [], refused: cause.issues.length > 0 ? cause.issues.map((issue) => issue.message) : [cause.message] };
  }
}

/** `project.link`, the Project page's call for teams and jobs, one item at a time. */
export async function link(gateway: GatewayClient, entityType: ProjectEntityType, projectId: string, ids: readonly string[]): Promise<AddOutcome> {
  const results = await Promise.allSettled(ids.map((id) => linkEntity(gateway, projectId, entityType, id)));
  return {
    added: ids.filter((_, index) => results[index].status === "fulfilled"),
    refused: results.flatMap((result) =>
      result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : "The project change failed."] : []),
  };
}
