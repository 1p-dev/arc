/**
 * The note on a Vault request to use a provider API key. Approving it lets the
 * agent's own commands spend on the provider account, outside the "Needs your
 * OK" check, so the chat card and the Vault Requests list say so in the same
 * words. The runtime decides when it applies (`canBill` on the request).
 */
export const VAULT_BILL_NOTE_LEAD = "This key can bill:";
export const VAULT_BILL_NOTE_REST = "commands that use it spend on the provider account.";
