> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Settings Migrate: the env key goes into the vault first, then connects by reference

Date: 2026-10-16. Area: Settings → Providers "Migrate" (`providers.migrateFromEnv`, `runtime/src/agents/auth-profiles/migrate-from-env.ts`).

## What was broken

Every Migrate click failed, for every provider, with "Raw provider credentials and legacy vault tokens are not accepted; use credentialRef from direct browser capture". `handleMigrateProviderFromEnv` read the env key (for example `OPENAI_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK`) and handed it to `providers.connect` over loopback as `apiKey`. `providers.connect` deliberately refuses raw keys from every caller and takes only a native vault reference (`parseConnectParams` in `runtime/src/gateway/server-methods/providers.ts`). Env keys kept working; only the move failed. A reviewer found it during the Bedrock work, and it predates that work.

Why no test caught it: `platform-tests/unit/providers-migrate-from-env.test.ts` mocked the loopback client and asserted that `apiKey` reached the connect params, so it pinned the bug as the contract and never met the real handler's rule.

## The fix (operator-approved option A)

The migration now writes the key to the vault itself with `storeProviderVaultCredential` (`runtime/src/vault/provider-credentials.ts`, the server-side provider writer that `upsertAuthProfileVaultBacked` already uses), in the stable item for `<provider>:default` (source id `provider-connect:<provider>:default`). It then calls `providers.connect` with `credentialRef` and `profileLabel: "default"`. `providers.connect`'s rule is unchanged. The connect writes only the reference to the auth profile and marks it with `vaultCutover: player-one-vault-v1`, mode `secure`, so `isVaultCutoverCredential` is true and the env fallback is off for that account. The `env.vars` entry is then removed from the config as before; a value baked into the container or unit environment stays, inert, and is reported as `bakedEnvRemains`.

Failure semantics:

- Bedrock's region check (`migratedConnectionEndpoint`) runs before the vault write, so a region the card does not offer writes nothing and leaves the variable working.
- A failed vault write (for example a locked vault, "Vault is locked: key_unwrap_failed") connects nothing and changes no config. The error names the variable and says it stays in the environment, where it keeps working.
- A failed connect after the vault write removes the vault item again when this call created it (`storeProviderVaultCredential` now returns `created`; `discardProviderVaultCredential` deletes without force). Vault deletion is binding-aware, so an item an auth profile already references is kept and the failure is logged without the key.
- The key is never logged, returned or put in an error. `GOOGLE_API_KEY` and `GROQ_API_KEY` stay excluded through `isPlatformCredentialEnvironmentKey`.

## Tests and verification

- New: `runtime/src/gateway/server-methods/providers-migrate-from-env.test.ts` drives the `providers.migrateFromEnv` RPC into the real `providers.connect` handler (the loopback socket is replaced by a direct dispatch) against a real vault, for OpenAI and Amazon Bedrock (us-west-2), plus a locked vault, a failed connect and an unoffered Bedrock region. On the old code 4 of its 5 cases fail with the raw-key refusal; with the fix all 5 pass.
- Updated: `platform-tests/unit/providers-migrate-from-env.test.ts` now asserts the reference, not the key. That suite resolves `player-one/plugin-sdk/agent-runtime` through `runtime/dist`, so it fails to collect in a worktree with no build ("Cannot find module 'player-one/plugin-sdk/agent-runtime'"); linking a built `runtime/dist` in lets it run (13 passed).
- `npx vitest related` on `migrate-from-env.ts` and `provider-credentials.ts` is effectively a whole-suite sweep, because `provider-credentials.ts` sits under the `auth-profiles` barrel. It was stopped after 20 minutes and replaced by the eight test files that import the changed exports or their importers, all green.
- Seen on the way, not caused by this change: `src/agents/tools/tool-refusal.platform-codes.test.ts` guard C fails on main with `agents/tools/providers.ts: invalid_region`, a code added by e9c6a22729 (Bedrock region work) that is classified as neither refusal nor fault.

## Current retrieval

- an internal note
- [provider and account surfaces](../../../concepts/projects/provider-and-account-surfaces.md)
- an internal note
- Operator docs corrected in the same change: `docs/technical/operate/providers.md`, step 2 of "Move a key off an environment variable" (the vault write, the reference connect and the failure behaviour).
