import { projectParentInvalid } from "./project-refusal.js";

/**
 * The `parentId` param of `project.create`, `project.setup.create` and
 * `project.update`: undefined leaves the parent as it is, null makes the
 * project top level, and a string names the parent, which the store checks.
 */
export function projectParentParam(value: unknown): string | null | undefined {
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw projectParentInvalid();
}
