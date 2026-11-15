import type { VaultGrant } from "@/gateway/vaultApi";

/** The operator's words for a grant's rights: the runtime's `discover` is "find". */
const ACTION_LABELS: Record<string, string> = {
  discover: "find",
  use: "use",
  read: "read",
  manage: "manage",
  share: "share",
  delete: "delete",
};

function actionWords(actions: readonly string[]): string[] {
  return actions.map((action) => ACTION_LABELS[action] ?? action);
}

/** "find, use": the rights as a plain list. */
export function vaultActionList(actions: readonly string[]): string {
  return actionWords(actions).join(", ");
}

function joined(words: string[], last: "and" | "or"): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} ${last} ${words[words.length - 1]}`;
}

/**
 * The rights as a phrase that needs no column heading: "Can find and use",
 * "Can't use". A row of the Vault's lists shows its rights in a column with no
 * heading over it (operator, 2026-11-15: "not visible columns"), so the words
 * say what the list means.
 */
export function vaultRightsPhrase(actions: readonly string[], effect: "allow" | "deny" = "allow"): string {
  const words = actionWords(actions);
  if (words.length === 0) return effect === "deny" ? "Blocked" : "No rights";
  return effect === "deny" ? `Can't ${joined(words, "or")}` : `Can ${joined(words, "and")}`;
}

/** A grant with an expiry that has passed no longer gives its rights. */
export function vaultGrantExpired(grant: Pick<VaultGrant, "expiresAt">, now: number): boolean {
  return grant.expiresAt !== undefined && grant.expiresAt <= now;
}
