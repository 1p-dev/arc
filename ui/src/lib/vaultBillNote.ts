/**
 * The note on a Vault request to use a provider API key. Approving it lets the
 * agent's own commands spend on the provider account, outside the "Needs your
 * OK" check, so the chat card and the Vault Requests list say so in the same
 * words. The runtime decides when it applies (`canBill` on the request).
 */
export const VAULT_BILL_NOTE_LEAD = "This key can bill:";
export const VAULT_BILL_NOTE_REST = "commands that use it spend on the provider account.";

/**
 * The line on a request for a file for a coding harness (`delivery: "file"` on
 * the request): who can read it, and for how long it exists. The harness holds
 * the key while a turn runs, and what it runs can read it as well, so the card
 * and the Vault Requests list say so beside the one thing the asker does not
 * get, which is the key.
 */
export function vaultHarnessFileNote(harnessName: string): string {
  return `${harnessName} can read the file, and so can anything it runs. The file stays for as long as the harness's session lasts, and the agent that asked never gets the key.`;
}

/** "a file for Claude Code in project Site": what a request for a harness's file asks for. */
export function vaultHarnessFileLabel(harnessName: string, projectName: string | undefined): string {
  return `a file for ${harnessName}${projectName ? ` in project ${projectName}` : ""}`;
}

/**
 * The line on a request for a flow's webhook (`flowWebhook` on the request):
 * the webhook only checks each delivery's signature with the key, so a yes
 * neither runs nor bills anything, and the agent that asked does not get it.
 */
export const VAULT_WEBHOOK_NOTE =
  "Only the webhook uses the key, to check that each delivery is signed. The agent that asked never gets it.";

/**
 * The body on a Vault request for a flow to use a connected account: says
 * plainly that edits to the flow keep the grant and agents able to edit the
 * flow can change what it does with the account, until revoked in Vault.
 */
export const VAULT_FLOW_CONNECTION_NOTE =
  "The flow can use this connected account whenever it runs, including after it is changed. Agents that can change the flow can change what it does with the account. Access stays until you revoke it in Vault.";

/**
 * Plain-word summary of what the connected account itself can do, never
 * derived from the flow's binding.
 */
export function vaultFlowConnectionAccessLabel(
  access: "readonly" | "readwrite" | "unknown" | undefined,
): string {
  if (access === "readonly") return "View only";
  if (access === "readwrite") return "Can view and change";
  return "Use this connected account";
}
