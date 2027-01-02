/**
 * Non-secret process marker recording whether this runtime's Sign in with
 * Player One OIDC client secret is held in Vault custody.
 *
 * Kept in `canon/` with zero runtime imports so lightweight synchronous
 * readiness checks (such as `isPlayerOneVoiceProxyReady`) can see that the
 * instance OIDC client secret is available in the Vault after boot has
 * ingested and cleared `PLAYER_ONE_OIDC_CLIENT_SECRET` from `process.env`.
 *
 * This module never holds secret material; only the non-secret Vault item id.
 */

type VaultManagedOidcClientSecretState = {
  itemId: string | null;
  issuer: string | null;
  clientId: string | null;
  revision: number;
};

const VAULT_MANAGED_OIDC_CLIENT_SECRET_STATE_KEY = Symbol.for("player-one.oidc.vaultCustodyState");

function custodyState(): VaultManagedOidcClientSecretState {
  const host = globalThis as Record<PropertyKey, unknown>;
  let state = host[VAULT_MANAGED_OIDC_CLIENT_SECRET_STATE_KEY] as VaultManagedOidcClientSecretState | undefined;
  if (!state) {
    state = { itemId: null, issuer: null, clientId: null, revision: 0 };
    host[VAULT_MANAGED_OIDC_CLIENT_SECRET_STATE_KEY] = state;
  }
  return state;
}

export function setVaultManagedOidcClientSecretId(
  itemId: string | null,
  scope?: { issuer?: string | null; clientId?: string | null },
): void {
  const normalized = typeof itemId === "string" ? itemId.trim() : "";
  const state = custodyState();
  if (normalized.length === 0) {
    if (state.itemId !== null || state.issuer !== null || state.clientId !== null) {
      state.revision += 1;
    }
    state.itemId = null;
    state.issuer = null;
    state.clientId = null;
    return;
  }
  const issuer = typeof scope?.issuer === "string" ? scope.issuer.trim() : "";
  const clientId = typeof scope?.clientId === "string" ? scope.clientId.trim() : "";
  const nextIssuer = issuer.length > 0 ? issuer : null;
  const nextClientId = clientId.length > 0 ? clientId : null;
  if (state.itemId !== normalized || state.issuer !== nextIssuer || state.clientId !== nextClientId) {
    state.revision += 1;
  }
  state.itemId = normalized;
  state.issuer = nextIssuer;
  state.clientId = nextClientId;
}

export function getVaultManagedOidcClientSecretRevision(): number {
  return custodyState().revision;
}

export function bumpVaultManagedOidcClientSecretRevision(): void {
  custodyState().revision += 1;
}

export function getVaultManagedOidcClientSecretId(): string | null {
  return custodyState().itemId;
}

export function hasVaultManagedOidcClientSecret(): boolean {
  return custodyState().itemId !== null;
}

export function hasVaultManagedOidcClientSecretFor(
  issuer: string | undefined | null,
  clientId: string | undefined | null,
): boolean {
  const state = custodyState();
  if (state.itemId === null || state.issuer === null || state.clientId === null) {
    return false;
  }
  const normalizedIssuer = typeof issuer === "string" ? issuer.trim() : "";
  const normalizedClientId = typeof clientId === "string" ? clientId.trim() : "";
  return normalizedIssuer === state.issuer && normalizedClientId === state.clientId;
}
