import type { VaultStoredItem } from "../vault/types.js";
import { optionalEmail } from "./google-workspace-config.js";

/**
 * The account a reconnect starts from, for the provider's sign-in to open on: the address the
 * connection recorded when it was made. A first connect has none, and the provider asks.
 */
export function reconnectAccountHint(item: Pick<VaultStoredItem, "metadata">, source: string): string | undefined {
  return source === "connected-bundle" ? optionalEmail(item.metadata.provenance?.accountHint) : undefined;
}
