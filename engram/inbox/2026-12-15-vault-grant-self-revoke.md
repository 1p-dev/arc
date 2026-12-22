# Vault grant self-revoke by recipient or requester

`VaultService.revokeGrant` (`runtime/src/vault/service.ts`) now allows a non-sandboxed, non-passthrough agent to revoke an `allow` grant without `share` authority, even on `operator-managed` or cross-project items, in two narrowing-only cases:

1. **Grant recipient:** the grant targets that exact agent (`principalType === "agent"` matching `context.agentId || context.principalId`, or `principalType === "main-agent"` with `context.mainAgent === true`) and its `projectId` is either unset (global) or matches `context.projectId`.
2. **Requesting agent:** the grant is a single-agent grant (`principalType === "agent"` with non-empty `principalId`) and an approved `allow` row in `vault_access_requests` linked to `grant_id` (`VaultStore.listApprovedAccessRequestsForGrant` in `runtime/src/vault/store.ts`, indexed by `idx_vault_access_requests_grant`) names that exact agent and `context.projectId` as `requester` with `request.target` matching the grant's `(principalType, principalId, projectId)`.

## Boundaries kept closed

- **Narrowing only:** `grant.effect !== "allow"` never takes the self-revoke path, because removing a `deny` grant widens access.
- **No broad-grant self-revoke:** `project` and `trusted-agents` grants never match on either the recipient or the requester path, so one agent cannot strip shared access from sibling agents.
- **Project-scoped identity:** an agent in another project cannot revoke a grant scoped to a different project or requested from a different project.
- **Excluded principals:** sandboxed, passthrough, harness and integration contexts remain excluded from self-revoke; harness `oc_vault` also continues to refuse `grant_revoke` at the tool boundary.

All self-revocations still run through `VaultStore.removeGrant` (writing a `grant-revoked` row to `vault_access_events` and bumping `policyEpoch`), refresh the index, invalidate active leases and use sessions, and write a durable `revoke` / `allowed` row to `vault_audit`.
