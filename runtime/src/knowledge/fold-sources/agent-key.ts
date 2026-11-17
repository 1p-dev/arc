/**
 * Which Vault item an agent's `fold_sources` call may send to a source's
 * endpoint: the Vault's agent-key rule (vault/agent-key-destination.ts), the
 * one memory_accounts keeps. A key already goes to an address when a Fold
 * source or a memory account sends it there now, so a source added again, or
 * a second project on a server whose key is already linked, works as before.
 */

import { listManualFoldSources } from "../../context-sources/store.js";
import { listStoredMemoryAccounts } from "../../memory-providers/accounts/store.js";
import { agentKeyDestinationRefusal, LEGACY_EXPOSED_KEY_REASON } from "../../vault/agent-key-destination.js";
import type { VaultRef } from "../../vault/types.js";
import { readFoldSourceCredentialItem } from "../fold-source-credentials.js";
import { normaliseFoldEndpoint } from "./service.js";
import { FoldSourcesError, optionalFoldSourceCredentialRef } from "./types.js";

function sameEndpoint(stored: unknown, endpointUrl: string): boolean {
  try {
    return normaliseFoldEndpoint(stored) === endpointUrl;
  } catch {
    return false;
  }
}

/** The Vault item a stored source names; a damaged row names none. */
function storedItemId(config: Record<string, unknown>): string | undefined {
  try {
    return optionalFoldSourceCredentialRef(config.credentialRef)?.id;
  } catch {
    return undefined;
  }
}

/** Whether a Fold source or a memory account sends this Vault item to this endpoint now. */
function keyAlreadyGoesTo(itemId: string, endpointUrl: string): boolean {
  return (
    listManualFoldSources().some(
      (source) =>
        storedItemId(source.config as Record<string, unknown>) === itemId &&
        sameEndpoint(source.endpointUrl, endpointUrl),
    ) ||
    listStoredMemoryAccounts().some(
      (account) => account.credentialRef?.id === itemId && sameEndpoint(account.url, endpointUrl),
    )
  );
}

/** The refusal when the agent may not send this key to this endpoint, or null. */
export async function foldSourceAgentKeyRefusal(input: {
  agentId: string;
  credentialRef: VaultRef;
  endpointUrl: string;
}): Promise<FoldSourcesError | null> {
  const item = await readFoldSourceCredentialItem(input.credentialRef);
  const refusal = agentKeyDestinationRefusal({
    agentId: input.agentId,
    item,
    alreadyGoesThere: keyAlreadyGoesTo(input.credentialRef.id, input.endpointUrl),
    now: Date.now(),
  });
  if (!refusal) {
    return null;
  }
  const reason =
    refusal === "legacy_exposed"
      ? LEGACY_EXPOSED_KEY_REASON
      : `that Vault item was not typed for this source, and no source or memory account sends it to ${input.endpointUrl} now, so this would send the key somewhere new`;
  return new FoldSourcesError(
    "key_not_for_this_address",
    `Refused: ${reason}. Ask the operator for the key with a secret field in a form card, and use the credential_ref it gives within half an hour, or let them add the source in Project Knowledge. Nothing was changed.`,
  );
}
