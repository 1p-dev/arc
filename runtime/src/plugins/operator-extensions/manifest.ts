/**
 * The manifest of an operator extension: the same `1p.plugin.json` a plugin
 * carries, read for the three fields an operator package must state and the
 * one it may (`toolRoles`). Pure: the caller reads the file, this decides what
 * it says.
 *
 * The package layout is fixed (`prompt.md`, `skills/`, `skill-data/`), so the
 * manifest names no paths: nothing in it can point outside the package.
 *
 * `toolRoles` narrows which agents are granted the tools the package's code
 * registers (agents/tools/policy/operator-tool-grant.ts). Without it every
 * operator tool role is; with it, only the roles it names. A name that is not
 * an operator tool role refuses the whole package, like any other manifest
 * fault, rather than being dropped: a typo must not quietly widen or empty a
 * grant the operator meant to state.
 */

import {
  OPERATOR_TOOL_ROLES,
  isOperatorToolRole,
  type OperatorToolRole,
} from "../../agents/tools/policy/operator-tool-roles.js";
import { isSemverRange, isSemverVersion } from "../../infra/semver-range.js";

/**
 * Lowercase ASCII letters, digits and inner hyphens, 1 to 64 characters. Strict
 * on purpose: two ids that differ only by case or Unicode normalization cannot
 * both exist, so an id clash is always an exact string match.
 */
const OPERATOR_EXTENSION_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export type OperatorExtensionManifest = {
  id: string;
  version: string;
  /** Semver range of gateway versions the package works with. */
  gateway: string;
  /** The roles granted the package's tools, in OPERATOR_TOOL_ROLES order; absent means every one. */
  toolRoles?: OperatorToolRole[];
};

export type ManifestVerdict = { ok: true; manifest: OperatorExtensionManifest } | { ok: false; reason: string };

const TOOL_ROLES_FIELD = "toolRoles";
const TOOL_ROLES_NAMES = `${OPERATOR_TOOL_ROLES.slice(0, -1).join(", ")} or ${OPERATOR_TOOL_ROLES.at(-1)}`;

type ToolRolesVerdict = { ok: true; roles: OperatorToolRole[] | undefined } | { ok: false; reason: string };

/** Read the optional `toolRoles` field: absent, or a non-empty list of operator tool roles. */
function parseToolRoles(record: Record<string, unknown>): ToolRolesVerdict {
  if (!Object.prototype.hasOwnProperty.call(record, TOOL_ROLES_FIELD)) {
    return { ok: true, roles: undefined };
  }
  const value = record[TOOL_ROLES_FIELD];
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: `manifest ${TOOL_ROLES_FIELD} must be a non-empty list of ${TOOL_ROLES_NAMES}` };
  }
  for (const role of value) {
    if (!isOperatorToolRole(role)) {
      return {
        ok: false,
        reason: `manifest ${TOOL_ROLES_FIELD} may name only ${TOOL_ROLES_NAMES} (got ${JSON.stringify(role) ?? String(role)})`,
      };
    }
  }
  return { ok: true, roles: OPERATOR_TOOL_ROLES.filter((role) => value.includes(role)) };
}

function field(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Validate a parsed manifest. Every refusal names the field at fault. */
export function parseOperatorExtensionManifest(raw: unknown): ManifestVerdict {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "manifest is not a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  const id = field(record, "id");
  if (!id || !OPERATOR_EXTENSION_ID.test(id)) {
    return { ok: false, reason: "manifest id must be lowercase letters, digits and hyphens (1-64)" };
  }
  const version = field(record, "version");
  if (!version || !isSemverVersion(version)) {
    return { ok: false, reason: "manifest version must be a semver version" };
  }
  const gateway = field(record, "gateway");
  if (!gateway || !isSemverRange(gateway)) {
    return { ok: false, reason: "manifest gateway must be a semver range of gateway versions" };
  }
  const toolRoles = parseToolRoles(record);
  if (!toolRoles.ok) {
    return toolRoles;
  }
  return { ok: true, manifest: { id, version, gateway, ...(toolRoles.roles ? { toolRoles: toolRoles.roles } : {}) } };
}
