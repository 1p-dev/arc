# Vault

This page explains how [Vault and sandboxing](https://docs.1p.dev/parts/vault/) works.

Vault answers one question: how does an API key, password or private key reach the process that needs it without passing through a model, a transcript or a log. The answer is a split. Values are encrypted in a database the runtime owns, while everything an agent handles is searchable metadata plus an opaque reference. A native launcher injects the value into one child process as it runs, and strips it out of what that process prints.

The password-manager comparison leaks in one place: a password manager reveals values to whoever unlocks it, where Vault has no general reveal surface. Stored credentials are never displayed after creation, to an agent or to the operator; the only exceptions are non-captured `secure-note` items (readable under an explicit `read` grant) and runtime-minted backup unlock or move codes (revealable to a signed-in admin's browser via `backup.export.revealCode`, audited as `backup_code_reveal`).

## The store

`runtime/src/vault/store.ts` owns an SQLite database at `<stateDir>/vault.db`, currently schema version 8, upgraded in place and set to mode `0600` off Windows.

What is and is not encrypted:

| Encrypted | Stored as ordinary rows |
|---|---|
| Each item version's material | Item id, kind, title, description, tags, aliases, provenance, status, version, project, creator, access mode, dates, expiry |
| The per-database fingerprint key | Grants, access requests, access events, audit records, use bindings, sessions |

Encryption is envelope-shaped. `runtime/src/vault/crypto.ts` mints a random 32-byte data key per record and encrypts with `aes-256-gcm`, binding the vault id, record type, record id and version in as additional authenticated data, then wraps that key through a key provider, so the database never holds its own unlocking key. Providers are tiered `external`, `mounted-file`, `environment` and `memory` (`runtime/src/vault/key-provider.ts`); a normal install auto-creates an owner-only `keyring.json` under the state directory at mode `0600`, and `PLAYER_ONE_VAULT_KEY_FILE` names a mounted file instead. A missing key never generates a replacement: the store reports `locked` and keeps the ciphertext for recovery.

## Items and references

Kinds are `secret-text`, `secure-note`, `api-key`, `private-key`, `certificate`, `password`, `oauth-bundle` and `credential-bundle` (`VAULT_ITEM_KINDS` in `runtime/src/vault/types.ts`).

What an agent holds is a `VaultRef`, `{ source: "vault", provider: "player-one", id }`, with a command form `vault:{<item-id>}`. Neither carries the value nor permission to use it, and both survive sharing, rotation and new versions because the item id is immutable. Only a `secure-note` can have its content enter model context, under an explicit `read` grant.

## Grants

A grant names a resource, a principal, an optional project scope, a set of actions, an allow or deny effect and an optional expiry; the evaluator is generic and sits outside Vault at `runtime/src/access-control/evaluator.ts`. Principal types are `operator`, `main-agent`, `agent`, `project`, `trusted-agents` and `integration`; actions are `discover`, `use`, `read`, `manage`, `share` and `delete`.

`authorizeVaultAction` (`runtime/src/vault/policy.ts`) orders its checks.

1. A sandboxed or passthrough agent is refused before any grant is read.
2. An operator context is allowed.
3. The main assistant is allowed `discover` in every project, and nothing else globally.
4. An `integration` principal can only obtain `use`, never a discovery or model-readable surface.
5. Everything else runs through the evaluator, where a matching deny short-circuits ahead of any allow.

An undefined `projectId` matches every project, which is how global scope works; an agent grant is normally pinned to one project and does not follow the agent elsewhere. Creating an item gives its creator every action in its home project, plus `read` for a secure note. Widening past that is an operator act: `grantProjectId: "all"` is operator-only, and an item set to `operator-managed` (the switch reads "Only operators can share") needs an operator decision for every change.

Connected accounts follow the same boundary in `runtime/src/connections/service.ts`. Only the installation's owner agent (`main-agent`) receives an unasked `discover` and `use` grant on a connection in its project; every other agent and every flow principal (`flow:<workspace>:<flow>`) waits for an explicit operator grant in Vault. On upgrade, `2026-12-23-backfill-flow-connection-grants` backfills `discover` and `use` grants for existing accepted builds that declare a connected account in their execution project so pre-existing flows keep working (running immediately on unlock if Vault is locked at boot). New flows, copies, or renames request approval through the existing Vault approval card when built or switched on (and send a request to Inbox if a run encounters a missing grant), showing the connected account's own access level. An operator-made flow that is permitted to call the installation's owner agent (`main`) through `flow.runtime.callAgent` remains subject to the build's sealed `runtimeAgents` list and the owner agent's own connection scope.

On an item's page the Share panel renders grants as removable chips, projects in one row and agents grouped by scope project, with an "Anywhere" row for global entries.

## Requests, and the card in chat

An agent without access submits a metadata-only request through `oc_vault` `access_request`. The result says only that the request waits for the operator, that Arc resumes the chat when it is decided, and that the agent does not need to poll: whether to end its turn or carry on with other work is the agent's to judge (`VAULT_REQUEST_PENDING_TEXT`). The operator gets a deduplicated notification deep-linking to `/admin/vault?request=<id>`, and the request also lands in the chat that raised it as a `vault-approval` transcript entry (`runtime/src/vault/approval-entries.ts`), on the same append-only lifecycle as command approvals. Simple requests carry inline approve and deny; a scope too wide for a card gets a review link. Deciding it resumes that chat with a deferred session-input turn: at once when the chat is idle, and right after the current turn when the chat is still working, never steered into that turn, because the request's own entry lands on the same session lane only when the turn ends. `VaultStore.approveAccessRequest` writes the grant, the decision and both access events in one transaction.

Administration is not an agent surface: `oc_vault_manage` is `ownerOnly` and hard-excluded for every agent by `runtime/src/agents/tools/policy/tool-hard-exclusions.ts`, with a second fail-closed gate in `runtime/src/gateway/tools-invoke-http.ts`. See [Tools and tool policy](../runtime/tools.md).

A harness agent is a recipient too: a `harness` principal named by its agent id (the seeded `claude` and `codex`, or one made since), granted discover and use and nothing else, asked for with `access_request` `access: "file"` and delivered as a file that lasts for the harness's session. Who counts as a harness recipient is the harness permission rules' answer (`harnessRecipientOf` in `runtime/src/agents/harness-permissions/policy.ts`, read here through `resolveVaultHarnessId` in `vault/access.ts`): only an agent whose own row names a harness, so an ordinary agent is never one. The grant rules themselves stay in the Vault (`vault/policy.ts`, `vault/service.ts`). The card says "a file for <agent> in project <project>" and that the agent, and what it runs, can read it. Deleting a harness agent removes the Vault's grants to it as a harness recipient (`forgetHarnessRecipient`, recorded as the operator's act), so an agent made later under the same id inherits none. See [Coding harness](coding-harness.md#keys-a-harness-reads-as-files).

A signed flow webhook is a recipient as well: an `integration` principal `flow-webhook:<workspaceId>:<flowName>:<trigger>`, each part with `%` and `:` escaped as `%25` and `%3A` so that no two webhooks share a spelling (`runtime/src/vault/flow-webhook-principal.ts`; a name with neither keeps its plain spelling). An agent asks for it with `access_request`, `principalType: "integration"` and `access: "use"`, copying the principal from `flow_triggers_list`'s `vaultPrincipalId`. The service, not the tool, decides whether the request may stand, when it is raised and again when the operator approves it, since the flow may have changed in between (`checkFlowWebhookGrant` in `runtime/src/vault/flow-webhook-grant.ts`): the trigger must exist, sign with exactly the requested item, and ask in the target's project, and the grant is `use` alone. The item is compared as the Vault holds it now: an id the flow wrote before a merge of duplicate items resolves through the merge's redirect to the surviving item. The item check ties the grant to the secret the trigger itself declares, so the ingress and the grant agree on one item. It does not stop an agent naming an item, because the agent writes the flow and can declare any item id it knows as `signingSecretRef`: the operator's approval, on a card that names the item, is the gate. The facts come from the flows through a lookup the gateway registers (`runtime/src/flowdown/ingress/flow-webhook-facts.ts`), because the Vault sits under provider-auth in the module graph; with none registered every webhook request is refused. The chat card names the webhook and its flow as the recipient, each name in its own code-style chip and never inside quotation marks, because an agent chose it and a name holding a quotation mark could otherwise finish the card's sentence, and carries no can-bill note, and the resumed turn tells the agent the grant is the webhook's, not its own. A grant an operator wrote through the admin endpoint for a flow or trigger name containing `:` or `%` was written in the old unescaped spelling, so it no longer matches: that webhook refuses its deliveries until the grant is asked for and approved again.

## Secure execution

`createExecTool` (`runtime/src/agents/bash-tools.exec.ts`) recognises four mutually exclusive ways a command can carry Vault authority: literal `vault:{item-id}` references in the top-level command, `exec.vaultBinding` for a destination-scoped HTTP proxy binding, `exec.connectionRef` for a connected account, and `exec.vaultImport` for a credential-generating command.

Wrapper (`player-one-vault`), binding, connection and import forms always force the local `gateway` host and run as the gateway process's own user, the node user on a tenant (`prepareAgentExecRuntime` in `runtime/src/infra/exec-runtime.ts`). Bare `vault:{item-id}` references also work on paired macOS and Linux POSIX shells whose Sidekick advertises `vault.substitute`; Windows nodes, PowerShell/`cmd` and companions without `vault.substitute` refuse them. The broker session is registered for that uid (`uid:<process.getuid()>`), and the broker serves the data socket only to a peer with exactly that uid, so the capability in the child's environment is usable by the gateway's children and nothing else. Binding validation and broker registration happen before spawn, so an unauthorised reference fails without running anything, and the broker session closes when the process settles. A sandboxed agent's commands still run in its jail (`runtime/src/agents/sandbox/*`); the jail, not the Vault, is the boundary against an agent that goes looking. The previous per-agent Linux principals and loopback SSH transport were removed under the single-user model (operator ruling 2026-09-07; history at tag `identity-separation-last`).

The launcher is the Go service under `services/vault/`, installed as `player-one-vault` and reaching a broker over `/run/player-one-vault/control.sock` on Linux. It takes three shapes:

```
player-one-vault <consumer> --password 'vault:{item-id}'      # into child argv
player-one-vault env NAME='vault:{item-id}' <consumer>        # into that variable
player-one-vault file NAME='vault:{item-id}' -- <consumer>    # a temporary file path
```

The consumer is a real child process, keeping its terminal, signals and exit status. `services/vault/internal/redact/writer.go` removes exact secret byte sequences from stdout and stderr, replacing them with `[REDACTED]`, and makes no claim about transformed or encoded forms. A granted use replaces generic [command approval](../runtime/tools.md#permission-modes-and-command-approvals) where every reference stays inside its own `player-one-vault` segment; heredocs, redirects, strict inline evaluation and obfuscation fail immediately rather than opening an approval wait. References are prepared from the command as written, so on the gateway host a `file` binding whose reference the shell would fill in (`NAME=vault:$ref` in a loop), or an `env` one written `NAME=vault:{${ref}}`, is refused before the command starts (`runtime/src/agents/bash-tools.exec-vault-expanded-refs.ts`). Vault authority does not cross an SSH hop.

## Getting a secret in

Nothing model-authored supplies material. Three write paths:

**Typed into a card.** A secret field in a card (a `VaultField` bound to `/__vault/<name>`, inside a `FormFlow`; [UI cards](ui-cards.md) covers the card itself) renders masked. The card carries one capture ticket per such field, issued by `ui.cards.get` to the operator's own chat only and bound to the card, the field, the session, the round and the revision. The browser stages the raw bytes with `PUT /__jobs__/vault/capture/<ticket>` (`?persist=1` when "Save permanently" is ticked) under bearer authentication, and nothing reaches the vault until the answer is accepted: then the runtime saves it under the field's `persist` name, or a `capture-` name, and the answer the agent receives carries the reference alone. Captures are same-origin unless `PLAYER_ONE_VAULT_ALLOW_LOOPBACK_ORIGINS` is set for local development, which reflects the exact loopback origin and never a wildcard.

**Generated.** `oc_vault` `generate` mints a value server-side, 16 to 256 characters (default 32) in `hex`, `base64url`, `alphanumeric` or paste-safe `printable`; reusing a name rotates that item and keeps its reference. `reveal: true` returns the value once in that receipt, and no later read surface exists.

**Produced by a command.** `exec.vaultImport` runs the source as the runtime's own user, suppresses its output, and uploads the bytes once over a loopback-only capability capped at 1 MiB with a two-minute lifetime. `isDirectLoopbackVaultImport` (`runtime/src/vault/import-http.ts`) demands loopback remote and local addresses, an exact `127.0.0.1:<port>` host, no `Origin` and no forwarding headers.

**Minted by the runtime.** A credential the runtime itself mints for an agent to hand on, a telephony line's key (`runtime/src/voice/telephony/secrets.ts`), goes straight into an `api-key` item through the same agent-import path (`saveAgentImportedVaultCredential`): owned by the agent in the chat's project, granted every action but `read`, and the caller gets the reference only. The machine seat keys an older build made went the same way; each one's item is removed when the boot sweep ends the key ([Auth, devices and API keys](../runtime/auth.md#seat-keys)).

**Line endings at the write and read boundaries.** `normalizeVaultMaterialForKind` (`runtime/src/vault/service.ts`) runs on every `createItem`, `replaceItem`, `replaceForIntegration` and kind-changing metadata update. Single-line kinds (`api-key`, `password`, and single-line `secret-text`) strip trailing CR/LF so a key imported from file or command output or pasted into a textarea cannot break an HTTP header when substituted verbatim; `api-key` and `password` also refuse embedded CR/LF, and all three refuse input consisting solely of line breaks (`VaultInvalidMaterialError`). On read, `trimSingleLineVaultMaterialOnRead` runs on every consumer material read (`authorizeUseSession` for `player-one-vault` substitution, env/file delivery and broker HTTP injection, `resolveForIntegration`, `resolveForHarnessMcp`, `resolveForRemoteHarnessKeyFile`, `readManagedMaterialForValidation`, `consumeLease`, backup code reads, recovery reads, and masking), stripping at most one trailing CR, LF or CRLF from existing single-line items (`api-key`, `password`, and single-line `secret-text`) without rewriting the stored bytes; full backup exports and metadata-only updates keep the raw stored bytes untouched. Multi-line `secret-text` values and multi-line kinds (`private-key`, `certificate`, `secure-note`, `oauth-bundle`, `credential-bundle`) stay byte-exact on both write and read.

**What proves a capture.** An item typed into a card's secret field has the primary provenance source `user-prompt`, and that is the only proof a connection setup accepts for a client secret (Google Workspace, Microsoft 365, Dropbox, OneDrive and Box; `hasUserPromptCaptureSource` in `runtime/src/vault/provenance.ts`). The capture also tags the item `user-prompt` and `user-supplied`, but those are labels: the agent-import path (`exec.vaultImport`, `oc_vault` `generate`, the loopback import route and the telephony mint) refuses them; previously an agent could import its own value wearing both and pass as typed by the user. Writing either onto an item that is not a capture, or relabelling an item's source as `user-prompt`, is the operator's alone (`operatorOnlyMetadataChange`).

Provider, voice and channel credentials resolve references server-side under an integration principal derived from the destination.

## Process inspection

Process inspection is the first Vault resource that is not an item: `capability:process-inspection`, carrying the label the operator surfaces read from the catalogue rather than holding a copy of. Reading another process on the host, its command line and its environment among them, needs that capability, and `authorizeVaultCapability` answers it through the same `evaluateResourceAccess` as an item grant, with the same principal matching, deny precedence and project scoping. Under the Conservative and Most things permission modes there is no shortcut for the main agent, so nobody holds it until it is granted. The exceptions are an agent under the Everything [permission mode](../runtime/tools.md#permission-modes-and-command-approvals) (`processInspectionAsks` in `runtime/src/canon/exec-permission-modes.ts`) and runs with full elevated execution (`elevated: full`), both of which skip the capability check. The gate is applied where the command actually runs rather than where its host routing labelled it. Grants and requests live in two additive tables beside the item ones, and `oc_vault_manage` gains `capability_grants`, `capability_grant`, `capability_grant_revoke`, `capability_requests` and `capability_request_decide`, mirroring the item actions; the Vault Requests tab lists capability requests and grants in a Capabilities section of its own, below the item requests, and approving one opens a review naming the capability, the agent and its scope and what the agent tried (#753). A request the exec guard raises also reaches the bell, linked to the request, and deciding it does not resume the chat that asked.

## The audit trail

Admin > Vault (`/admin/vault`) is path-driven with three tabs: Items (`/admin/vault/items`), Requests (`/admin/vault/requests`) and Activity (`/admin/vault/activity`). One item has the same three views under `/admin/vault/<itemId>`.

Activity holds two records. Access events cover sharing and ownership (`request-created`, `request-approved`, `request-denied`, `grant-created`, `grant-revoked`, `access-mode-changed`) with actor, target, effect and actions, and are append-only. Audit records cover use: timestamp, item, action, principal, consumer, an outcome of `allowed`, `denied` or `error`, and a detail code. Neither carries material; a denial code such as `policy_denied` beside a consumer id names the principal an integration authorises as.

An audit record that only read or resolved, with the outcome `allowed`, is kept for 72 hours: an integration resolving a provider key on every secrets refresh (`integration_use`), a lease or use session spent, an access check, a listing. Writes, deletions, sharing and grant changes, administration and every refusal or error stay. The list is an allowlist (`isVaultReadAudit` in `runtime/src/vault/types.ts`), so an action nobody has classified is kept. A background pass trims them about every six hours, with a jitter drawn afresh each time, and never in the boot path: its first pass waits until the gateway has been ready for 30 minutes (`runtime/src/vault/audit-trim-sweep.ts`). It deletes in batches of about 20 ms with a pause between them and walks the timestamp index from where its last pass stopped, so a pass with nothing to delete is one indexed query and writes nothing. A vault in incremental auto-vacuum gives the freed pages back to the disk in steps after each pass. Every vault file created since the trim starts in that mode. An older file is turned over once, by the sweep after a pass and never at boot, when at least half of it and at least 50 MB is free and no more than 64 MB is in use: one `VACUUM` (`VaultStore.convertToIncrementalAutoVacuum`), which holds the gateway for its run, about 0.3 s for a file shaped like mai's after its first trim (481 MB down to 31 MB). A file over those limits keeps its size and reuses its free pages for new rows. SQLite runs the rewrite as one transaction, so a failure or a crash in the middle of it leaves the file as it was; a failure is not tried again until the gateway restarts, and the sweep logs the duration and the sizes before and after.

Deletion is binding-aware: the runtime checks broker bindings, live config and auth profiles, and registered plugin references, then fails closed with `VaultItemInUseError` if any remain. Bypassing that needs the audited string `force-delete:<item-id>`. An unresolvable reference never falls back to a plaintext source: that consumer is disabled and reported at startup.

## What leaves the installation

A full backup of the state directory snapshots `vault.db` while the runtime stays online, validated with `PRAGMA quick_check`. The WAL and SHM files and the key ring are excluded, so ciphertext and its unlocking key are never archived together.

A full backup from Admin > Backups never copies `vault.db` either. With "Include secrets" ticked, and only in an encrypted backup, items leave one at a time through `VaultService.exportItemsForBackup` as lines of `instance/vault/items.jsonl` (metadata, current material, grants, status, creator), each read audited as `backup_export`. A restore writes them back through `VaultStore.importItem`, the owner call beside `createItem`: it keeps the source id, so every `vault:{id}` reference resolves unchanged, re-encrypts the material under the target's own key and fingerprint key, recreates the grants, and never overwrites an id the target already holds; each write is audited as `backup_import`. The key ring never travels, and platform-managed credentials (`isPlatformManagedVaultItem`, `runtime/src/vault/managed-items.ts`) neither leave nor land: the target keeps its own. Unticked, the backup names each item by title and kind, without material, so the restore's checklist can list what to re-enter. Code: `runtime/src/backup/instance-vault.ts`.

A project bundle from Admin > Backups (`/admin/backups`) does not contain the vault database. It carries entity and config payloads, in which secret-named values are replaced by a sentinel unless the export runs with the Secrets option, labelled "credentials and API keys, encrypted with a passphrase you choose". It is off by default, requires operator re-authentication and a passphrase, and encrypts every archive part with `age`. See [Backup and restore](backup-restore.md).

## Where the boundary ends

Vault reduces routine exposure; it does not contain a deliberately hostile command. An authorised child can read or transmit whatever value it is handed, and a same-uid or privileged host observer is outside the model. Revoking access blocks future use but cannot recall a value already given to a running process.

## Related

- [Sandboxed agents](sandbox.md)
- [Projects](projects.md)
- [Models, providers and routing](models.md)
- [Backup and restore](backup-restore.md)
- [Tools and tool policy](../runtime/tools.md)
- [UI cards](ui-cards.md)
- [Vault and sandboxing](https://docs.1p.dev/parts/vault/), the customer page this explains
