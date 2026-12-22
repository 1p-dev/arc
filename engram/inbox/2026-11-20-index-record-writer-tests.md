# Tests for the memory provider's own index record writer, and two fixes they found

Date: 2026-11-20. Branch `arc/account-key-connect`, on 4ee152f076 ("Memory accounts: the provider writes its own index records, on no project"). Commits 39d75e873f (fixes) and 4c4b211381 (tests). Doc: `docs/technical/subsystems/memory-providers.md`, "Connected memories".

What the tests pin, through the real stores and a real vault (`runtime/src/memory-providers/accounts/index-record.test-harness.ts`; only the Fold server is mocked):

- `index-record-write.real-store.test.ts`: an account whose key's Vault item belongs to another project connects a repository space (`fold-community://` ref, searched with the record's own grant), connects again and moves onto a new key; an account rekeyed or removed while its space is proved links nothing (`memory_account_changed`, grant taken back); connected once holds when the instance's catalogue row or a plain source at another address appears mid-connect; a connect refused after the write removes what it made and puts the memory's own record back; each connection change sends `context_connections.updated`.
- `index-record-plain-paths.real-store.test.ts`: that key still opens no plain Fold source for another project (`credential_project_access_denied`, from a chat and from the page); `fold_sources` (tool and RPC), `context_connections` and `memory_accounts` never reach the record or its key, the old `connectingMemoryOf` and `memoryIndexRecord` names smuggled in included; the page's edits and deletes refuse the record from the moment its row is written.
- `index-record-write.one-owner.test.ts`: only `memories.ts` imports the writer, only the writer calls `writeMemoryIndexRecord` and `putBackMemoryIndexRecord`, and the old bypass names are in no code.

Bugs found in 4ee152f076 and fixed in 39d75e873f:

1. A connect again refused after the writer rewrote the memory's own record left the row rewritten (new title, and the account's new key where the record still held an older one), then took back the grant for that key: the record named a key its grant no longer opened, so every search of the memory failed until the next connect. Reachable after an account key change whose rekey failed for one memory (the new key cannot open it yet), followed by a connect again refused in the registry step (a project removed meanwhile). `writeMemoryIndexRecord` now returns the row as it was on a rewrite, and the writer puts it back before taking the grant back.
2. The old route sent `context_connections.updated` (for the Default project) through the Fold Sources service; 4ee152f076 sent nothing. `useMemoryAccounts` in the UI reads the Memories page again on that event, so a connect or disconnect an agent made through `memory_accounts` no longer showed on an open page. `accounts/connections-updated.ts` now sends one on connect, update, rekey and disconnect, naming no project.

Proof: on a runner, the new tests at 4ee152f076's code (fix files checked out from it) fail exactly the three that pin these fixes; at 4ee152f076^ 20 of 23 fail, most at the connect itself with "credentialRef belongs to a different project".

Still open, not changed: `addMemoryAccount` saves the account's new key before `rekeyAccountMemories` runs, so a rekey that fails for one memory throws after the account changed and leaves that memory's record on the old key (the old route behaved the same).

Test gotchas: a gateway handler wrapped by `withRefusalLog` calls `respond` with four arguments, so compare `respond.mock.calls[0].slice(0, 2)`. Vitest does not type-check a `*.test-harness.ts`; `pnpm tsgo` caught a `string | undefined` map there that every test run passed.
