# Sharing round, fold lane: public links and chat invites on the share store, and the Sharing page

Date: 2026-10-26. Lane: fold of the sharing build round (an internal plan, spine README.md, plan lanes/fold.md, log LOG.md). Branch main, commits `833a6019fd` (C1), `a5393e9f11` (C2), `e17ab78efc` (C3) and `e1e51c30b2` (contract pins), with LOG.md alerts and records `85836624f3`, `4cd2267bd3`, `9af7abce1e`, `81d51da317`, `bae268597a` and `7eea002fba`. All pushed. No deploy, no version bump.

## What was built

A public link is a share of kind `agent` and a chat invite a share of kind `chat`. Schema 58 (`player-one-db/share-kinds-schema.ts`) adds three satellites keyed on core's `shares(local_id)` with `ON DELETE CASCADE`: `share_agent_links`, `share_agent_conversations` and `share_rooms`. The old `a2a_open_*` and `a2a_chat_invites` tables go in a one-time migration (`migrations/2026-10-26-share-kinds-fold.ts`, done marker the runner's own `player_one_migration:` key), which revokes any `@open` grant named only by an old row; a rollback that recreates the old tables empty is dropped again at boot (`a2a/open/fold-drop.ts`).

Both kinds keep their own modules (`a2a/open/` for the wire, turn and limits of a public link; `a2a/invites/` for the join, host admission and link builder) and only their stores, entry points, authority and tokens changed. Each kind has a share arm (`a2a/open/share-arm.ts`, `a2a/invites/share-arm.ts`) that checks core's D8 authority first (`requireWidening`, `requireNarrowing`) and then runs the kind's existing checks. Core's `sharing/service.ts` and `sharing/rpc.ts` dispatch by kind. Tokens for both kinds are derived from the instance link secret at the share's generation, the same rule as files shares (Q12), so the owner's person can read a link again through `shares.get`, and a rotation moves the generation. A public link keeps its `/__a2a__/open/<token>` address; a chat invite is core's `/__a2a__/join/<token>?agent=<hostAgentId>`, read by core's one parser, and `shares.join` hands such a link to the chat arm.

The visitor's admission on a public link is unchanged: anyone holding the address, no request (the operator's ruling of 2026-09-20). A chat join is admitted only on a live paired grant of the invite's publication, and its refusal tokens are unchanged. Deleting an agent closes its public link, withdraws the invites into its hosted chats and hands its other shares to core once (`a2a/open/agent-deleted.ts`).

Gone: the eleven `a2a.open.*` and `a2a.chat.*` methods, their handlers, scopes, hello pins and protocol schemas, the `open*`, `invite` and `join` actions of `a2a_connections`, and the PAIRING-scope checks on these paths. The Agent Sharing page is Sharing with five tabs (Shared by you, Requests, Shared with you, Pairing, People & agents); Join from a link takes any share link. `ui-sharing` replaced `ui-agent-sharing`.

## How it was checked

Every touched and new test file under the test-runner lock, in batches; C3's last battery was 90 files and 1136 tests, with the import-graph guard and the SQLite write census. Hostile tables became real tests (`a2a/open/agent-kind.hostile.test.ts`, `a2a/invites/chat-kind.hostile.test.ts`), driven through core's real `shares.*` handlers, the real join route and the real admissions. Type-aware oxlint with `--type-check` on every touched runtime file. UI: touched tests, `vitest related` (371 files, 4045 tests), eslint, and one `npm run typecheck` at the lane's end, clean. Platform skill tests and the skills index build. The e2e journeys were rewritten but run only in CI (D21).

## Traps

- Derived tokens are identical for two callers at the same generation, so two concurrent opens of a public link both "succeeded". `markA2aOpenPublicationOpen` now answers null when its own UPDATE changed no row, and the loser refuses.
- Core's `parseShareLink` takes an `http:` link only in the two-instance test mode (finding 22). The e2e instances are on `http://127.0.0.1`, so any journey that joins by link must start the joiner with `A2A_TWO_INSTANCE_TEST_ENV` beside the harness provider (`runtime/test/a2a/chat-invite-shares.ts` exports it). The old chat link parser did not have this rule.
- A chat link asked as a files share reaches the owner's join route, gets the decoy and would leave a member row `asked` for ever. Core's `askToJoin` now refuses a link carrying `agent=` by kind; the share tool's chat join must call `joinChatShare`.
- The secret scanner flags any `token: <expression>` or `token = <expression>` line, read values included. Mark each with `// secret-scan-ok: <why>`, or restructure (pass `params.link.token` through rather than copying it into a local object).
- After a refused commit, the deletions are already staged, so `git add -- <deleted path>` fails with "did not match any files". Stage only the paths that exist, then commit with the full pathspec.
- The SQLite write census and other tests that read `git ls-files` cannot see a new file until it is staged; `git add -N` the new files before running them.
- `npx oxfmt` on a shared file reformats other lanes' uncommitted lines; format only owned files.
- The page tests crashed with "projects is not iterable" once the Pairing tab mounted `PublishSection` by default; the fixtures need `projects`.

## What is left

The `share` tool's chat kind (`create { kind: "chat" }` through `createShare`, `ask` with a chat link through `joinChatShare`), for files-and-wake's follow-up; ui-chat's `isShareJoinLink` still accepts an empty `agent=`; a stale comment in `platform-tests/unit/sandbox-jail-floor-mirror.test.ts:76` naming the old `invite` action; listing joined rooms in Shared with you (TODO.md).
