/**
 * The shapes of a method's project scope and the builders the declarations use (`method-project-scope.ts`).
 *
 * A project-scoped method says how it filters by project:
 * - `chat`: it acts on the chat the request names, in one of these parameters, which must be filed in the project. A
 *   request that names none is refused, so no handler default (the main chat) is reached.
 * - `pin`: its handler filters on this parameter; the gate hands it the project when the request names none, and
 *   refuses any other.
 * - `job`: it acts on the job named in `jobId`, which the project must link.
 * - `stamp`: it names nothing and is held to the project the call carries.
 * A method that returns rows of more than its one chat or job names a row filter, which drops the rows of another
 * project from the answer (`app-result-filters.ts`).
 */

export type ProjectFilter =
  | { by: "chat"; params: readonly string[] }
  | { by: "pin"; param: "project" | "projectId" }
  | { by: "job" }
  | { by: "stamp" };

export type RowsFilter = "tree" | "waiting" | "teamTree" | "members";

export type ProjectScope = { scope: "project"; filter: ProjectFilter; rows?: RowsFilter } | { scope: "instance" };

export const chat = (params: readonly string[], rows?: RowsFilter): ProjectScope => ({
  scope: "project",
  filter: { by: "chat", params },
  ...(rows ? { rows } : {}),
});
export const pin = (param: "project" | "projectId", rows?: RowsFilter): ProjectScope => ({
  scope: "project",
  filter: { by: "pin", param },
  ...(rows ? { rows } : {}),
});
export const job = (): ProjectScope => ({ scope: "project", filter: { by: "job" } });
export const stamp = (): ProjectScope => ({ scope: "project", filter: { by: "stamp" } });
