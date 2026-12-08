// The `unlock` argument of the agent's import tools: a Vault item's reference
// or the code itself, exactly one (D-1207: "give the unlock code if needed").
// Light on purpose: the tool descriptions load it, the unlock itself is in
// `import-unlock-run.ts`. The code is taken exactly as given, never trimmed:
// a passphrase may begin or end with a space.

import { MAX_BACKUP_PASSPHRASE_LENGTH } from "../full-contracts.js";

/** What the agent passes: a Vault item's command reference, or the code itself. */
export type AgentUnlockInput = { vaultRef: string } | { code: string };

/** `vault:{<item id>}`, the form `oc_vault` gives as an item's `commandRef`. */
export const VAULT_COMMAND_REF = /^vault:\{([^{}\s]{1,200})\}$/u;

/**
 * Reads the tool's `unlock` argument: exactly one of `vaultRef` and `code`.
 * Undefined when the argument is absent; a refusal when it is malformed.
 */
export function parseAgentUnlock(
  value: unknown,
): AgentUnlockInput | undefined | { refusal: "unlock_invalid" | "vault_ref_invalid"; message: string } {
  if (value === undefined || value === null) {
    return undefined;
  }
  const invalid = {
    refusal: "unlock_invalid" as const,
    message: "unlock must hold exactly one of vaultRef (a Vault item, as vault:{id}) and code.",
  };
  if (typeof value !== "object" || Array.isArray(value)) {
    return invalid;
  }
  const entries = value as Record<string, unknown>;
  if (Object.keys(entries).some((key) => key !== "vaultRef" && key !== "code")) {
    return invalid;
  }
  const hasRef = entries.vaultRef !== undefined;
  const hasCode = entries.code !== undefined;
  if (hasRef === hasCode) {
    return invalid;
  }
  if (hasRef) {
    if (typeof entries.vaultRef !== "string" || !VAULT_COMMAND_REF.test(entries.vaultRef.trim())) {
      return {
        refusal: "vault_ref_invalid",
        message: "vaultRef must be a Vault item's reference, as vault:{id} (oc_vault gives it as commandRef).",
      };
    }
    return { vaultRef: entries.vaultRef.trim() };
  }
  if (
    typeof entries.code !== "string" ||
    entries.code.length === 0 ||
    entries.code.length > MAX_BACKUP_PASSPHRASE_LENGTH
  ) {
    return { refusal: "unlock_invalid", message: "code must be the backup's unlock code, as the user gave it." };
  }
  return { code: entries.code };
}
