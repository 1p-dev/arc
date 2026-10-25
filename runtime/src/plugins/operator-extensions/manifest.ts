/**
 * The manifest of an operator extension: the same `1p.plugin.json` a plugin
 * carries, read for the three fields an operator package must state and the
 * two it may (`toolRoles`, `forceLoad`). Pure: the caller reads the file, this
 * decides what it says.
 *
 * The package layout is fixed (`skills/`, `skill-data/`), so the manifest
 * names no paths: nothing in it can point outside the package.
 *
 * `toolRoles` narrows which agents are granted the tools the package's code
 * registers (agents/tools/policy/operator-tool-grant.ts). Without it every
 * operator tool role is; with it, only the roles it names. A name that is not
 * an operator tool role refuses the whole package, like any other manifest
 * fault, rather than being dropped: a typo must not quietly widen or empty a
 * grant the operator meant to state.
 *
 * `forceLoad` states what the package does to the force-loaded skills:
 * `add` names nano-* skills it ships, which core force-loads wherever it
 * force-loads `nano-guard`; `replace` names bundled skills it ships its own
 * copy of. There is no removal. The checks that need the package's files and
 * the bundle are load.ts's; the shape is checked here, and any fault refuses
 * the whole package, as toolRoles does.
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

/**
 * A skill name in `forceLoad`: one folder name in the same strict shape as an
 * id, which every bundled skill already has. Nothing with a separator, a dot
 * or a case variant can name a folder outside the one meant.
 */
const FORCE_LOAD_SKILL_NAME = OPERATOR_EXTENSION_ID;

/** The prefix every added skill carries: nano-* skills are hidden from search and load like core host rules. */
export const FORCE_LOAD_ADD_PREFIX = "nano-";

/** What a package does to the force-loaded skills. Both lists hold distinct names, in declaration order. */
export type OperatorForceLoad = { add: string[]; replace: string[] };

export type OperatorExtensionManifest = {
  id: string;
  version: string;
  /** Semver range of gateway versions the package works with. */
  gateway: string;
  /** The roles granted the package's tools, in OPERATOR_TOOL_ROLES order; absent means every one. */
  toolRoles?: OperatorToolRole[];
  /** The skills it adds to and replaces in the force-loaded lists; both empty when it states none. */
  forceLoad: OperatorForceLoad;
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

const FORCE_LOAD_FIELD = "forceLoad";
const FORCE_LOAD_KEYS = ["add", "replace"] as const;

type ForceLoadVerdict = { ok: true; forceLoad: OperatorForceLoad } | { ok: false; reason: string };

/** One list of the `forceLoad` field: absent, or distinct skill names. */
function parseForceLoadList(
  record: Record<string, unknown>,
  key: (typeof FORCE_LOAD_KEYS)[number],
): { ok: true; names: string[] } | { ok: false; reason: string } {
  const value = record[key];
  if (value === undefined) {
    return { ok: true, names: [] };
  }
  const label = `manifest ${FORCE_LOAD_FIELD}.${key}`;
  if (!Array.isArray(value)) {
    return { ok: false, reason: `${label} must be a list of skill names` };
  }
  const names: string[] = [];
  for (const name of value) {
    if (typeof name !== "string" || !FORCE_LOAD_SKILL_NAME.test(name)) {
      return {
        ok: false,
        reason: `${label} may name only lowercase skill folders (got ${JSON.stringify(name) ?? String(name)})`,
      };
    }
    if (names.includes(name)) {
      return { ok: false, reason: `${label} names "${name}" twice` };
    }
    names.push(name);
  }
  return { ok: true, names };
}

/** Read the optional `forceLoad` field: absent, or an object with only `add` and `replace`. */
function parseForceLoad(record: Record<string, unknown>): ForceLoadVerdict {
  if (!Object.prototype.hasOwnProperty.call(record, FORCE_LOAD_FIELD)) {
    return { ok: true, forceLoad: { add: [], replace: [] } };
  }
  const value = record[FORCE_LOAD_FIELD];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !(FORCE_LOAD_KEYS as readonly string[]).includes(key))
  ) {
    return { ok: false, reason: `manifest ${FORCE_LOAD_FIELD} must be an object with only add and replace` };
  }
  const lists = value as Record<string, unknown>;
  const add = parseForceLoadList(lists, "add");
  if (!add.ok) {
    return add;
  }
  const replace = parseForceLoadList(lists, "replace");
  if (!replace.ok) {
    return replace;
  }
  const notNano = add.names.find((name) => !name.startsWith(FORCE_LOAD_ADD_PREFIX));
  if (notNano) {
    return {
      ok: false,
      reason: `manifest ${FORCE_LOAD_FIELD}.add may name only ${FORCE_LOAD_ADD_PREFIX}* skills (got "${notNano}")`,
    };
  }
  const both = add.names.find((name) => replace.names.includes(name));
  if (both) {
    return { ok: false, reason: `manifest ${FORCE_LOAD_FIELD} names "${both}" in both add and replace` };
  }
  return { ok: true, forceLoad: { add: add.names, replace: replace.names } };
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
  const forceLoad = parseForceLoad(record);
  if (!forceLoad.ok) {
    return forceLoad;
  }
  return {
    ok: true,
    manifest: {
      id,
      version,
      gateway,
      ...(toolRoles.roles ? { toolRoles: toolRoles.roles } : {}),
      forceLoad: forceLoad.forceLoad,
    },
  };
}
