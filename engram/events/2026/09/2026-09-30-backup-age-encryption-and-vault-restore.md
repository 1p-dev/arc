> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Backup secrets lane: age encryption over node:crypto, vault restore by id, unlock and the re-check

Lane {bk4} "secrets" of the one-click Backup and Restore round (plan an internal plan, lane 4; contracts `runtime/src/backup/full-contracts.ts`), branch `lane/bk-secrets`, 2026-09-30.

## Decision: age over node:crypto, no `age-encryption` dependency (plan unknown 6)

Measured on the dev box (Node 22.19): the `age-encryption` npm package (0.3.1, BSD-3, by the age author) does stream, through WHATWG TransformStreams in 64 KiB chunks, but every cipher is pure-JavaScript noble on the main thread. ChaCha20-Poly1305: noble 136 MiB/s against node:crypto's 1211 MiB/s, so a 5 GB backup costs about 37 s of event-loop CPU instead of about 4 s. scrypt at work factor 18: noble 1.1 s synchronous (blocking the event loop, 256 MiB on the JS heap) against node:crypto's 0.77 s on the libuv thread pool. It would also add `@noble/post-quantum` to the lockfile. We need only the scrypt recipient and the binary format, so `runtime/src/backup/part-encryption.ts` implements age v1 over `crypto.scrypt`, `hkdfSync`, HMAC-SHA256 and the `chacha20-poly1305` cipher. The orchestrator approved it.

Verification: the C2SP/CCTV age vectors (age/testdata at commit 4448f2097b2daa812c91a26141f9f36c2096b9ca, 0BSD/CC0/Unlicense) are in `runtime/test/fixtures/age-cctv/`: every scrypt vector, plus the header, stanza, MAC and STREAM vectors, which run with the vector's own `file key` since X25519 is not implemented. The folder is marked `binary` in `runtime/.gitattributes`: `header_crlf` and `stanza_spurious_cr` contain CRLF that git's `text=auto eol=lf` would otherwise normalise, and binary also keeps the x25519 test identities out of the secret scanner's diff.

## Interop recipe (the age CLI reads a passphrase only from a terminal)

`age -p` and `age -d` take the passphrase from the terminal, never stdin or the environment. `script` (util-linux) gives it one: `printf 'pass\n' | script -qec "age -d -o out in.age" /dev/null`; for `age -p` send the passphrase twice (confirmation). `backup-encryption.test.ts` does this when `age` and `script` are on PATH and skips otherwise. Checked on 2026-09-30 with the official FiloSottile/age v1.2.1 linux-amd64 release (tarball sha256 7df45a6c...; its Sigsum proof's leaf signature verified against age's second published release key, key hash 19d64e3c...; log inclusion and witness cosignatures not verified, no Go toolchain here): age decrypts our parts at work factor 18, and we decrypt `age -p` output. The binary lived only in a scratchpad and was deleted.

## Gotchas found

- Backup RPC handlers run as core handlers: `handleGatewayRequest` passes `{ req, params, client, isWebchatConnect, respond, context }` (`runtime/src/gateway/server-methods.ts:410`), never `connection`. `backup/gateway.ts`'s local `GatewayApi` type still declared the old plugin shape `connection?.principal?.id`, so every backup audit row's actor was "unknown", and a re-check fed `connection` would always refuse. The type now has `client`; `signedInUserId(client)` (`backup/reauth.ts`) names the user.
- The plugin loader evaluates the backup domain a second time, so process-wide state (the scrypt queue, the unlock registry, the rate limiters) lives on `Symbol.for` global singletons.
- A new module reached from `vault/store.ts` counts against the vault seam's module budget (`runtime/src/plugin-sdk/budgets/vault.json`); `vault/managed-items.ts` raised it 3538 to 3539 with a recorded measurement.
- `archiver`'s `append` resolves only once the entry is consumed, so a buffer handed to it can be zeroed right after (`packVaultForBackup`).

## What exists now

- `part-encryption.ts`: `BackupPassphrase` (zeroable bytes that never print), `checkBackupPassphrase` (contract bounds, JS string length), `passphrasePartEncryption` (one file key, salt and scrypt per part), streaming decrypt, `checkPassphraseAgainstHeader`, `AgePartReader` and `openAgePart` (yauzl random access, each chunk authenticated before release), `readAgeHeaderBase64`. One scrypt at a time, process-wide.
- `VaultStore.importItem` and `VaultService.exportItemsForBackup` / `importItemFromBackup` (operator only, audited `backup_export` / `backup_import`): ids kept, re-encrypted under the target's key, grants, status and creator carried, never overwrites, never writes a platform-managed credential. `vault/managed-items.ts` owns `isPlatformManagedVaultItem`.
- `backup/instance-vault.ts`: `exportVaultItems`, `packVaultForBackup`, `listOmittedVaultItems`, `importVaultItems`, `readVaultItemsJsonl`.
- `backup/import-unlock.ts` and the `backup.import.unlock` RPC (operator.admin): 10 wrong passphrases per import lock it for 15 minutes; the passphrase is held in memory for that import only.
- `backup/reauth.ts`: `verifyReauthProof` against the device's signed-in user, 5 wrong passwords per user lock for 15 minutes, fails closed with `reauth_unavailable`.

## Related files noted at capture

Quick corrections made: none. Obvious related Engram files: an internal note (now `easy-vault.md`; backup section: vault items now leave item by item through the owner call, only encrypted), and the backup-restore concept if one exists.

## Current retrieval

- an internal note
- an internal note
