/**
 * The roles an operator package's tools can be granted to: the tool groups
 * that carry a profile and stand for a trusted agent. Support, passthrough and
 * Engram are fixed or public surfaces, and a sandboxed agent is never granted
 * an operator tool, so none of them can be named. `coder` is the deprecated
 * alias of `worker` and is not offered as a second spelling.
 *
 * A package's manifest may narrow its grant to some of these (`toolRoles`);
 * without it the grant covers all of them.
 */

import type { ToolGroup } from "./agent-groups.js";

export const OPERATOR_TOOL_ROLES = ["main", "coordinator", "worker"] as const satisfies readonly ToolGroup[];

export type OperatorToolRole = (typeof OPERATOR_TOOL_ROLES)[number];

export function isOperatorToolRole(value: unknown): value is OperatorToolRole {
  return typeof value === "string" && (OPERATOR_TOOL_ROLES as readonly string[]).includes(value);
}
