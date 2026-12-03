/**
 * What tells one credential from another under the same account id, for the operator's yes to an account that bills
 * being in a harness's list (`list.ts`): its Vault item, else a fingerprint of its bytes, else of the signed-in
 * account. Never the bytes or the address themselves. A yes is for the credential it was given to, so a key connected
 * again under the same id (a new key gets `<provider>:default` again) is asked again, as the account's own uses are
 * once the account is removed (`agents/auth-profiles/integrity.ts`). Undefined when nothing tells them apart.
 */

import { createHash } from "node:crypto";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isRouterDerivedProfile } from "../../agents/providers/router-management-view.js";
import { resolveRouterAccountFamily } from "./router-family.js";

const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

export function credentialIdentity(store: AuthProfileStore, profileId: string): string | undefined {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return undefined;
  }
  // A sign-in held on a computer is one account per computer: its computer is its identity.
  if (credential.type === "machine") {
    return `machine:${fingerprint(`${credential.provider}:${credential.nodeId}`)}`;
  }
  const ref =
    credential.type === "api_key" ? credential.keyRef : credential.type === "token" ? credential.tokenRef : undefined;
  const secret =
    credential.type === "api_key" ? credential.key : credential.type === "token" ? credential.token : undefined;
  // A derived router account's billing yes is bound to both the router client credential and the upstream routerRef,
  // so rotating the router key or swapping the upstream account behind aN invalidates the yes.
  if (isRouterDerivedProfile(store.profiles as Record<string, unknown>, profileId)) {
    const metadataRef = typeof credential.metadata?.routerRef === "string" ? credential.metadata.routerRef.trim() : "";
    const routerRef = metadataRef || resolveRouterAccountFamily(store, profileId)?.ref || "";
    const keyPart = ref?.id
      ? `ref:${ref.source}:${ref.provider}:${ref.id}`
      : secret
        ? `key:${fingerprint(secret)}`
        : "";
    return routerRef || keyPart ? `router:${fingerprint(`${keyPart}:${routerRef}`)}` : undefined;
  }
  if (ref?.id) {
    return `ref:${fingerprint(`${ref.source}:${ref.provider}:${ref.id}`)}`;
  }
  if (secret) {
    return `key:${fingerprint(secret)}`;
  }
  const account = credential.email ?? credential.metadata?.accountId;
  return account ? `account:${fingerprint(account)}` : undefined;
}
