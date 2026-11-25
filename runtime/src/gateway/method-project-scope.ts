/**
 * The method registry's project scope: every gateway method declares, once, whether it is scoped to a project (and
 * how it filters by project) or instance-wide (Frank, 24 Nov 2026). It is a property of every method, not a list of
 * what an app may call.
 *
 * An app's token is bound to the person, and each of its calls is held to the project it carries (`apps/permissions/`):
 * a project-scoped method is let through with its declared filter applied, and an instance-wide or undeclared method
 * holds nothing to a project: this installation's apps are the operator and reach it as the operator's page does
 * (Frank, 24 Nov 2026, 23:00-23:03), and only an app that is not this installation's is refused it.
 * `method-project-scope.test.ts` still fails when a registered method declares nothing, so each says what it is.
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

/** Is this method declared project-scoped: the kind held to the call's project. */
export function isProjectScopedMethod(method: string): boolean {
  return projectScopeOf(method)?.scope === "project";
}
