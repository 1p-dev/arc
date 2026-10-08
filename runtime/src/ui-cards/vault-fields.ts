import { VAULT_PATH_PATTERN } from "../canon/a2ui-chat-catalogue.mjs";
import type { CardSpec } from "./types.js";

/**
 * A card's vault fields, read off its stored, normalised spec: every
 * `VaultField` whose `value` binds `/__vault/<name>` (the canon owns the
 * pattern and refuses any other binding before storage). The `<name>` is the
 * capture's name and the key a press carries the field under is the bound
 * path without its leading slash, `__vault/<name>`, the way every other field
 * of a press is keyed (`spec-fields.ts`). What the vault stores the capture
 * as (name, title, kind, tags, aliases) comes from here, from the card the
 * agent showed, never from the browser.
 */

export type VaultFieldPersist = {
  name: string;
  title?: string;
  description?: string;
  kind?: string;
  tags?: string[];
  aliases?: string[];
};

export type CardVaultField = {
  /** The `<name>` of `/__vault/<name>`. */
  name: string;
  path: string;
  /** The key a press carries the field's ticket id under. */
  key: string;
  label: string;
  /** The kind a new item takes when `persist` names none. */
  kind?: string;
  persist?: VaultFieldPersist;
};

const VAULT_KEY_PREFIX = "__vault/";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

function readPersist(raw: unknown): VaultFieldPersist | undefined {
  if (!isPlainObject(raw) || typeof raw.name !== "string" || !raw.name) {
    return undefined;
  }
  return {
    name: raw.name,
    title: optionalString(raw.title),
    description: optionalString(raw.description),
    kind: optionalString(raw.kind),
    tags: stringList(raw.tags),
    aliases: stringList(raw.aliases),
  };
}

/** Is this a press value key for a vault field (`__vault/<name>`)? */
export function isVaultValueKey(key: string): boolean {
  return key.startsWith(VAULT_KEY_PREFIX);
}

/** The card's vault fields by their press key, in spec order; the first field wins a repeated name. */
export function collectVaultFields(spec: Pick<CardSpec, "components">): Map<string, CardVaultField> {
  const fields = new Map<string, CardVaultField>();
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component) || component.component !== "VaultField") {
      continue;
    }
    const binding = component.value;
    const path = isPlainObject(binding) && typeof binding.path === "string" ? binding.path : undefined;
    if (!path || !VAULT_PATH_PATTERN.test(path)) {
      continue;
    }
    const name = path.slice("/__vault/".length);
    const key = path.slice(1);
    if ([...fields.values()].some((field) => field.name.toLowerCase() === name.toLowerCase())) {
      continue;
    }
    fields.set(key, {
      name,
      path,
      key,
      label: optionalString(component.label) ?? name,
      kind: optionalString(component.kind),
      persist: readPersist(component.persist),
    });
  }
  return fields;
}
