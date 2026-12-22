> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Backup round integration: seven lanes stacked on lane/bk-integ

Lane {bkint}, the integration lane of the one-click Backup and Restore round (plan an internal plan, contracts `runtime/src/backup/full-contracts.ts`), orchestrated by {a80}, 2026-09-30. Order: main, lane 3 transport, 4 secrets, 1 census, 6 move runtime, 2 restore, 5 UI, 6 panels, 7 skills, each lane's own commits cherry-picked in order (copies of lane 3 inside lanes 4 and 6 dropped by patch id), wiring and cross-lane fixes as their own `backup(integ):` commits.

## Where the lanes met (for anyone touching these files next)

- **One owner per fact, decided at merge.** Lane 1 (exclusions kept as `"all"` plus `excludeJson`, `validateSelectionExclusions`) and lane 5 (resolve "all minus exclusions" into ids at start) both built server-side select all; a80 ruled lane 1's. Lanes 2 and 5 both expanded the v7 import resolution; lane 2's handlers (plan digest, password re-check, background apply) stay, and its `resolveV7Resolution` expands through lane 5's `expandImportResolution` (paging.ts), which gives the default collision rule to every entity the target holds, mapped and missing-dependency collisions included.
- **Pins nobody could see whole.** `gateway/player-one-registrations/registration-order.json` (install.test.ts), the RPC pin's advertised list (`platform-tests/unit/backup-gateway-rpc.test.ts`) and the plugin-graph handler count (`backup-state.plugin-graph.test.ts`, now 25) each named only the methods of the lane that last touched them. Recount from `registerBackupGatewayMethods` (which also registers the paged lists and the move's seven) after any backup method changes.
- **Retired helpers other lanes still called.** Lane 5 removed `listEntityCandidates` (pack.ts) and lane 3 removed `extractAllToDir` (import-archive.ts); lane 1's estimate, lane 2's fresh check and lane 1's tests used them. Packers now count through `count` and list through `list`; tests read parts through `StagedArchive`.
- **The UI contract mirror** (`ui/src/gateway/backupContracts.ts`) must follow every runtime shape change: the parity test compares them member by member. Lane 1's fold (instance in `EntityType`, `ExportScope`, `Selection`), lane 4's `import.unlock` audit action and main's `ExportListItem.exclude` all needed mirror edits, and after the fold the V7 names became aliases on both sides.
- **Audit actors.** Backup handlers are core handlers: `client`, never `connection`. `actorOf(client, connection)` in `backup/gateway.ts` is the one place that names the actor.

## Testing gotchas met

- Whole-project type checks are refused by heavy.sh; `npx oxlint --type-aware --type-check <files>` from `runtime/` (and from `ui/` with `OXLINT_TSGOLINT_PATH` pointing at the runtime's tsgolint) found every cross-lane type error. A lint error in one file can be a cascade: `no-unnecessary-type-assertion` in `backup-state.plugin-graph.test.ts` came from `pack.js`'s type failing on a packer missing `listPage`, and vanished once that was fixed.
- `platform-tests/vitest.config.ts` aliases `player-one/plugin-sdk/curated-models` to `runtime/dist/...`, and `backup/pack.ts` reaches it (pack-chats, chat-attachment-manifest, the media-understanding registry, the Deepgram extension). A worktree with no `runtime/dist` fails 14 backup platform files at import; symlinking the main checkout's `runtime/dist` into the worktree (gitignored) makes them run. The alias breaks the testing-runner rule to point source-safe aliases at `runtime/src/plugin-sdk`.
- `git -c rerere.enabled=true` on every `cherry-pick` and `cherry-pick --continue` replays the same resolutions when a lane is re-stacked (lane 1 went final mid-integration); review each "Staged using previous resolution" before continuing.

## Current retrieval

- an internal note
- an internal note
- [the backup size estimate: accuracy and event-loop stalls](../../../concepts/problems/backup-sizing-estimate-and-event-loop-stalls.md)
