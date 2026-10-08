/**
 * The capture name of a vault field (BUILD.md, the S8 amendment): the `<name>`
 * of its `/__vault/<name>` binding, never the component id. The canon owns the
 * pattern; a value that is not such a binding names nothing, and the field
 * then says it is not connected to the vault rather than capturing under a
 * guess.
 */
import { VAULT_PATH_PATTERN } from "./canon";

const PREFIX = "/__vault/";

export function vaultNameOf(binding: unknown): string | undefined {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return undefined;
  const path = (binding as { path?: unknown }).path;
  if (typeof path !== "string" || !VAULT_PATH_PATTERN.test(path)) return undefined;
  return path.slice(PREFIX.length);
}
