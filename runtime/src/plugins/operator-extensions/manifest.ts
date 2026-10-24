/**
 * The manifest of an operator extension: the same `1p.plugin.json` a plugin
 * carries, read for the three fields an operator package must state. Pure:
 * the caller reads the file, this decides what it says.
 *
 * The package layout is fixed (`prompt.md`, `skills/`, `skill-data/`), so the
 * manifest names no paths: nothing in it can point outside the package.
 */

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
};

export type ManifestVerdict = { ok: true; manifest: OperatorExtensionManifest } | { ok: false; reason: string };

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
  return { ok: true, manifest: { id, version, gateway } };
}
