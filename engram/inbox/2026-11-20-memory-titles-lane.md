# Memory titles lane (2026-11-20)

Lane `arc/memory-titles`, worktree `.worktrees/memory-titles`, based on origin/main aa8bb9d09a (the one registry of memory spaces with refs, provider descriptions and repository spaces). Two rulings from Frank the same day.

## Ruling 1: rename a memory space after it is connected or made

A memory space's title shown here is its provider's own unless a local title overrides it, with one way to set and clear it for every kind (instance, connected, repository), for agents through `memory_accounts` and for the operator on the space's card.

- **One rename**: `memory-space-registry/space-title.ts` `setMemorySpaceTitle({ space, title, actor })`. `space` is a registry id, a ref (`fold-space:`, `fold-community://`, `arc://`), an instance space's slug or a connected memory's source id; `title` is text, or `""` or null to clear. Text goes through `clipDescription(title, TITLE_MAX_CHARS)` (hidden and reordering characters out, 120 characters).
- **Instance spaces keep the rename they had**: their title is the README's first heading, rewritten by `knowledge/memory-systems.ts` `setMemorySystemTitle` with a changelog line. Clearing writes the slug as the heading (a choice made here: an instance space has no provider title other than its own, and removing the H1 would let `titleFromReadme` pick up a `## Summary` heading).
- **Connected and repository spaces**: the registry row's `title` is what is shown and `title_from` says whether it is the provider's or `local`. New column `provider_title` (in `ADDED_COLUMNS`, `player-one-db/memory-spaces-schema.ts`) keeps the provider's own title, written by every listing (`setStoredMemorySpaceDescription`) and every connect (`saveConnectedMemorySpace`), which no longer writes `title` over a local one; clearing (`setStoredMemorySpaceLocalTitle(id, null)`) shows `provider_title` again. Setting a local title on a row older than the column first copies the shown title into `provider_title`. `StoredMemorySpace` carries `titleFrom` and `providerTitle` top-level (`titleFrom` moved out of `StoredDescription`); the registry's connected space carries `localTitle: { providerTitle }` while one is set; the card and the connected view carry `titleFrom: "local"` and `providerTitle`.
- The connect's recorded title is the provider's: `connectChecks` uses the row's `providerTitle` (not a local title) when the call gives none, so a reconnect never writes a local title into `provider_title`.
- A full restore keeps a local title: `memory-space-registry/restore.ts` admits `title_from` (only `local`) and `provider_title`.
- **Runtime method**: `memory_spaces.set_title` (`gateway/server-methods/memory-space-title.ts`, WRITE scope). It replaces `memory_systems.set_title`, which is gone: the UI's instance header used it and nothing else did. It emits `memory_systems.updated` (slug, `set_title`) for an instance space and `context_connections.updated` (`reason: memory_space_title_set`) for a connected one. The changelog actor is `ui` for the operator's own connection, else the agent id a tool sends in its shape only (never `ui` from the loopback), else `agent`. Refusals: `invalid_argument` (no title, or not text), `memory_space_not_found`, `memory_connect_again` (with its step); anything else `memory_space_title_failed`.
- **Agent tool**: `memory_accounts` `update` with `source` and `title` (`agents/tools/memory-accounts-title.ts`); with place or setting fields too, `update_connection` runs first and the rename after, so a refused place renames nothing. `connect` with `title` now connects and then sets that title as a local one (it no longer passes `title` as the connect's seed). The method's refusal code comes back through the loopback error's `gatewayCode`. Main and owner only, as before (`TOOLS_PROVISIONING`, `ownerOnly`, sandboxed agents refused with "Ask the operator's main agent"). `memory_connect_again` joined `PLATFORM_REFUSAL_CODES`.
- **UI**: `ui/src/components/memory-providers/SpaceTitleEditor.tsx`, one control in the instance header's style (pencil, field, check, cancel; an empty save clears, the placeholder says what to), used by the Memory Space page header (`pages/Memories.tsx`, by slug) and the connected memory's card (`ConnectedMemorySheet.tsx`, by registry id, which also says "Called <provider title> at <provider>" while a local title is shown). The call is `ui/src/gateway/memorySpaceTitle.ts`. The old `setMemorySystemTitle` monitor helper is deleted. The heading stays in the DOM (sr-only) while the field is open, so the sheet keeps its dialog title.
- **No local description** (Frank: descriptions are the provider's; edit the Fold project's description, or the repository's `engram/README.md`). Said in the tool's description, the `memory-providers` and `ui-memories` skills and `docs/technical/subsystems/memory-providers.md`.

## Ruling 2: a refusal on a shared Fold source names who can do it

`fold_sources` keeps `source_access_denied` for an agent's change to a source a project it is not part of also uses, worded by `knowledge/fold-sources/shared-source-refusal.ts`: "This agent tried to change (or remove) the Fold Source "<name>" (<id>), which a project it is not part of also uses, so nothing was changed. The operator can, on a project's Fold Sources page, or the main agent can, with fold_sources id=<id>." Main is a member of every project, so it passes. For a source whose Fold project is known to index a git repository it adds: "It indexes the git repository <owner/repo>: linked as a repository space instead, it has a description agents see. The main agent can do that with memory_accounts, or the operator on the Memories page: remove this plain source, then connect the project from its Fold Community account."

- What is known: `knowledge/fold-sources/source-repository.ts` reads `remoteOwner`, `remoteRepo`, `remoteBranch` from the source row's config (written by the catalogue sync for the instance's own endpoints) or the `discovered` copy a promoted row keeps, through `readRepositoryFacts`; `default-service.ts` `toRecord` puts it on `ManualFoldSourceRecord.repository`. Nothing asks Fold for it.
- Limit: a plain source created by hand for a project on a Fold server the instance does not register has no recorded facts, so its refusal has the first step only. Recording the probe's `remote_*` facts at create would close that; not done, to keep `fold_sources` create and update unchanged.
- `fold_sources` still has no description field. The `context-sources` skill says the refusal and its step in a line.

## Commits

- 99366348bf: ruling 1 (registry rename, `memory_spaces.set_title`, tool, UI, skills, docs).
- 545b8ce14a: ruling 2 (the shared-source refusal).
- 82c7581c8c: `tool-refusal.platform-codes.test.ts` guard B names where `renamed.code` comes from.
- 11c75dc424: oxfmt on the title test's restore case.

## Checks (remote runners only, never the build-host)

- runner-a, 545b8ce14a: `pnpm tsgo` green (137 s, peak at the 8 GiB cap).
- runner-b, 545b8ce14a: runtime batch of 20 files (the registry, account and migration tests, the shared-source refusal, `plugin-graph-budget`, `backup/census`, `migrations/marker-writers`, `sqlite-write-census`) green; gateway config 5 files green; platform-tests 6 files (112 tests) green; agents 5 files, one red: guard B of `tool-refusal.platform-codes.test.ts` ("passes renamed.code to a coded-error builder and nothing says where those codes come from"), fixed in 82c7581c8c and green alone on runner-b.
- runner-3, 545b8ce14a: UI `vitest related` (580 files, 6,655 tests, since `memoryAccountsApi.ts` is widely imported), eslint on the 7 changed files, `npm run typecheck`, the skills index builder (484 skills): green. `memory-providers` is 11,971 bytes of its 12,000 guide bytes after trims.
- runner-b, 82c7581c8c: `scripts/check-landing.sh --since aa8bb9d09a` (43 files): lint, plugin-sdk-dts, runtime whole-tree, platform whole-tree and ci-tests green; boundaries red only on `format:check` (the title test's restore case, added after formatting). Fixed in 11c75dc424; `pnpm --dir runtime run format:check` green on runner-3.
- Gotcha: the Write tool wrote `\u202e` and `\u200b` in a test as the literal characters; check a test of hidden characters with `grep -P "[\x{202e}]"` and write them as escapes.

## Curation follow-up

- Related nodes already known: an internal note, `engram/concepts/projects/memory-systems.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
