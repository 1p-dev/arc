/**
 * The method registry's project scope: every gateway method declares, once, whether it is scoped to a project (and
 * how it filters by project) or instance-wide (Frank, 24 Nov 2026). It is a property of every method, not a list of
 * what an app may call.
 *
 * An app's token is bound to the person, and each of its calls is held to the project it carries (`apps/permissions/`):
 * a project-scoped method is let through with its declared filter applied; an instance-wide method refuses an app
 * token; and a method that declares nothing refuses an app token too, so a new method is safe by default until it
 * declares a scope. `method-project-scope.test.ts` fails when a registered method has none.
 *
 * The declarations are in `method-project-scope-declarations.ts`; the shapes in `project-scope-types.ts`.
 */

import {
  INSTANCE_WIDE_FAMILIES,
  INSTANCE_WIDE_METHODS,
  PROJECT_SCOPED_METHODS,
} from "./method-project-scope-declarations.js";
import type { ProjectScope } from "./project-scope-types.js";

export type { ProjectFilter, ProjectScope, RowsFilter } from "./project-scope-types.js";

const INSTANCE: ProjectScope = { scope: "instance" };

/** The method's declared project scope, or undefined when it declares none. */
export function projectScopeOf(method: string): ProjectScope | undefined {
  if (Object.hasOwn(PROJECT_SCOPED_METHODS, method)) {
    return PROJECT_SCOPED_METHODS[method];
  }
  if (INSTANCE_WIDE_METHODS.has(method) || INSTANCE_WIDE_FAMILIES.some((prefix) => method.startsWith(prefix))) {
    return INSTANCE;
  }
  return undefined;
}

/** Is this method declared project-scoped: the only kind an app token reaches. */
export function isProjectScopedMethod(method: string): boolean {
  return projectScopeOf(method)?.scope === "project";
}
