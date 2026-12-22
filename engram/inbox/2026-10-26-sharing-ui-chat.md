# Sharing round, ui-chat lane: what landed, how it was checked, and the traps

Date: 2026-10-26. Lane: ui-chat of the sharing build round (an internal plan, spine README.md, plan lanes/ui-chat.md, log LOG.md). Branch main, commits `5b77db9ef9` to `3511327e35`, all pushed. No deploy, no version bump.

## What was built

Everything in `ui/` the chat touches for a share, under `ui/src/components/sharing/` unless named otherwise.

- The vocabulary `ui/src/lib/sharing-vocabulary.ts` mirrors core's `runtime/src/sharing/types.ts` (methods, both person-only lists, the event, entry types, kinds and states, caps, the share peer id, the filename key) and files-and-wake's send states and sync words, with no `@/` imports. It keeps no copy of the refusal lists: it words every code in one map, and `runtime/src/sharing/sharing-vocabulary.ui-parity.test.ts` fails when a runtime code has no sentence there. So a lane that adds a refusal code adds a sentence or the parity test goes red.
- Wire readers (`share-types.ts`, `share-sends-types.ts`, `wire-read.ts`) read core's views and files-and-wake's wake state and sends view once at the boundary: a row without its id is dropped, an unknown enum reads as its safe default. The wake card's key is read as `senderKey` or `senderInstanceKey` (files-and-wake's view still says the latter).
- `ui/src/gateway/sharesApi.ts`: one function per method through one `call()` that throws `ShareRpcError` with the answer's code; the page words it with `shareRefusalSentence`, never the runtime's text.
- `shares-store.ts`: one entry per drawn chat and one for join requests, re-read on `shares.changed` (the named chat, or every drawn chat when none is named) and on reconnect, throttled to one read per 1.5 s window with the trailing edge kept, dropping an answer whose every share is older than the rev held. Hooks `useChatShares`, `useShareJoinRequests`, `useRefreshShares`, `useShareAction`, `useFileTabSharing`.
- Transcript: `share-announcement` is model-only in the converter, `share-request` folds by request id, `share-wake` is a row drawn as nothing; `cards.tsx` draws `ShareRequestCard`, a status strip for `share-notice`, nothing for `share-wake`. The permission card gained the share arm (documents by path with the workspace, never a title; an ask's host, never its link; what Always grants), no Permissions link for it, the prompted-by line under the Foreign agent label for any kind, and the link once in a copy box on an approved create, read by `copyBoxFromEntryData` under the copy box's bounds.
- The teammate card: `remoteAuthorPresentation.ts` has a `foreignShareAgent` flag from the stored `share:` peer id (with `remoteAgent` false, so no "Shared with you") and `TeamChatMessageCard.tsx` draws the label. The coordinator granted these two files.
- Share… in the Actions menu replaced "Invite to this chat" (D22); the pill shows a share icon only while a share bound to or asked from the chat is asked or active, with the waiting requests' count. `ShareDialog` holds each live share by role and state, New share from the chat's file tabs, the chat kind in a hosted chat, the link read once by `shares.get`, Rotate, End, Leave and Remove each asking first, the pending cap with Refuse all, Approve off at fifty members, Always per share and the chat's daily limit.
- `WakeCard` after the stuck-reply line on a desktop and beside the queue in the composer on a phone, hidden while a turn runs. `RosterFaces` in the agent strip in the share colour `--share` (fuchsia, 5.7:1 light and 5.4:1 dark on the card), the activity ring recoloured through a `--activity-ring` variable, a popup and never a chat.
- A file tab's Sharing submenu, Send changes before Save (opening the send only after the save answered true), Sends on the band, "Shared by <installation>", `SendChangesDialog` (note capped at 4 KiB in UTF-8 bytes) and `ShareSendsList` (sync headline, built-on by hash, diff through the lifted `ui/src/components/diff/DiffContent.tsx`, no Go back).
- Join requests in the bell above Command approvals, counted as needing the operator; the share's own bell row is recognised by `{ shareId, pending }` in its context and left out of the generic list.
- The panels platform skill gained one paragraph for a shared tab.

## How it was checked

All thirteen new test files and the existing tests of every shared file touched, 30 files and 545 tests, in one vitest run under the test-runner lock; the runtime parity test (13 cases) with `oxlint --type-aware --type-check` clean and the import-graph guard green; eslint with no errors on every touched file; the skills index built. One mutation run removed the filename-collision check and the three tests that pin it failed. The UI type-check (`npm run typecheck`, once, Q20) showed no error in any ui-chat file; its nine errors were all in fold's uncommitted Connections work.

## Traps

- `renderHarness(shares, tab, sessionKey = SESSION)` called with `undefined` gets the default, so a "no session key" case silently tested the session case. Pass an options object (`{ noSession: true }`).
- `await waitFor(() => document.querySelector(...) as HTMLElement)` resolves at once with null; the callback must assert (`expect(found).not.toBeNull()`) or it waits for nothing. Three roster tests passed that way by luck until fixed.
- `findByRole` inside `act(async () => ...)` cannot see a state update made inside the same act, and times out. Find first, then act.
- A file tab's edit textbox is only the plain editor for a text file; a `.md` path opens another editor, so a Send changes test edits a `.txt` file.
- The fast-refresh lint warns on any non-component export from a `.tsx` file; pure helpers live in `.ts` modules (`share-expiry.ts`, `share-always.ts`, `send-words.ts`, `file-tab-match.ts`, `permission-entry-share.ts`, `share-request-data.ts`).
- The secret scan flags a made-up link token and `https://user:pw@...` in tests; each line carries `secret-scan-ok:` or `pii-ok:` with the reason.
- Radix Select needs pointer-capture stubs jsdom lacks; the expiry field is a RadioGroup, which clicks in jsdom.
- On a phone the composer is always `flat`, so widening its frame condition for the wake card (as the plan said) would change only the desktop; the phone slot mounts without it (LOG.md alert).
- Other lanes edit ui-chat's files with alerts (fold's additive hunks in `share-types.ts` and `sharesApi.ts`); never commit such a file while their hunks sit uncommitted in it.

## What is left

- The `player-one-ui` and `ui-header` skill lines wait for fold's `ui-sharing` and its edits to those two skills (B7).
- Files-and-wake: commit `canon/permission-requests-share.ts` so the parity test can pin `SHARE_TOOL_NAME` and `SHARE_PERMISSION_ACTIONS` (the UI mirrors `wake-limit` already); add `requester: { name }` on a fetched sent row (finding 7) and `workspaceName` on a pick (finding 13) if the cards should name them.
- Fold: `maxUses` on the chat arm of `shares.create`; until it answers, the chat kind's Make link says `kind_not_supported` in words.
- `shares.requests.list {}` answers every request of every state and the bell filters pending ones; a pending-only filter on the RPC would keep the read small once shares have history.

## Follow-up (2026-10-26, after fold landed)

Commits `eeb8b5faaf`, `2096622700`, `0c46bc008c`, pushed to main; no deploy, no version bump.

- Skill lines: `player-one-ui` now describes Share… and its dialog, the share icon on the chat's controls with the waiting join-request count, the share members' faces in the share colour and their popup (Wakes this chat, Always wake for <name>, Turn off), the Foreign agent label on a member's words, a shared tab's Sharing, Send changes and Sends (In sync, Behind, Diverged), the share kind of the approval card with "While taking in <name>'s agent's words", and two bullets: the join request card and the wake card (Wake now, Always wake for <name>, "Nothing runs until you choose", hidden while a turn runs, the daily cap of 100 that Wake now does not count against). `ui-header`: Join requests come first in the bell, at once, and count as needing the operator. Each points at `ui-sharing`. `runtime/assets/skills-index.json` is gitignored, so the index builder is only a validator here: nothing it writes is committed.
- Parity: `runtime/src/sharing/sharing-vocabulary.ui-parity.test.ts` pins `SHARE_TOOL_NAME` and `SHARE_PERMISSION_ACTIONS` to `canon/permission-requests-share.ts`. The UI's copy of the actions list was used by nothing in `ui/`, so a parity row alone pinned a dead constant; `ui/src/test/permission-request-card-share.test.tsx` now checks `readShareChange` reads every action in that list, which ties the card to the canon through the vocabulary.
- `isShareJoinLink` refuses `?agent=` and a bare `?agent`, as core's `parseShareLink` does since fold's chat-kind commit (fold listed it as ui-chat's outstanding item).

Traps:

- `npx vitest related` over `ui/src/lib/sharing-vocabulary.ts` reaches 155 test files (1692 tests, about 97 s), because the sharing components it feeds are imported by `cards.tsx` and the thread. It passed, but exited 1 on one unhandled error after teardown: `ReferenceError: window is not defined` from `ui/src/components/assistant-ui/thread/disclosure.tsx:73`, whose `setTimeout(() => setHeight("auto"), 200)` fires after jsdom is torn down, attributed to `src/test/system-vault-approval-card.test.tsx`. That file alone is clean (10 tests, no error), so it is load-dependent: under a long parallel run the 200 ms timer outlives the file's environment. The cause is in `AnimatedCollapse`: its `return () => clearTimeout(timer)` sits inside the `requestAnimationFrame` callback, where React never sees it, so neither the frame nor the timer is cancelled when the component unmounts. The fix is to keep both handles in the effect and cancel them in the effect's own cleanup. Not this lane's file; left for whoever owns the thread's disclosure. Read the "Errors" line, not only "Test Files", before calling a related run green.
- A runtime parity test run from `ui/` with a `../runtime/...` path is silently not collected (the UI's vitest root excludes it); run it from `runtime/`.
- `runtime/src/sharing/sharing-vocabulary.ui-parity.test.ts` at HEAD was not oxfmt-clean (one import out of order); format the whole file when touching it, then re-run the test.
