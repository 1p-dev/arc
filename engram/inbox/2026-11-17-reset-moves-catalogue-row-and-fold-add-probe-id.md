---
date: 2026-11-17
topic: sessions.reset now moves the chat's session_index row in its own store write, so Trash takes a reset harness chat; a Fold add tries its key under an id of its own; the cause of each, what the review changed, and the live checks
---

# A reset moves the catalogue row; a Fold add never borrows an account (2026-11-17)

Fix lane for two findings of roll 120 on dev-host (`.local/arc-build/test-dev-host-120.md`, "Clean up" and section 2).

## Bug A: a reset chat's catalogue row kept its old session id

**What happened.** `sessions.reset` on three closed Claude Code harness chats in dev-host's test project (`agent:claude:acp:b3168526-...`, `a9378f60-...`, `f4a06101-...`) gave each a new session id in the session store, but each `session_index` row kept the old id, still so after a further clean turn on b3168526. `trash.move` then refused each as `trash_generation_conflict` ("The chat changed while the operation was running"): `trashInputForItem` in `runtime/src/trash/chat-trash.ts` compares the catalogue row's id with the store's.

**Cause.** `performGatewaySessionReset` (`runtime/src/gateway/session-reset-service.ts`) moved the catalogue identity only for passthrough chats (`transitionChatSessionIdentity`, the strict compare-and-set). Every other chat's row was caught up later by the usage self-heal (`selfHealUsageTracking` in `runtime/src/sessions/session-index-hooks.ts`, on `llm_output`), which calls `sessionIndexOnStart`. A reset entry is fresh, so `initSessionState` fires no `session_start` after it either. A harness turn runs no model hook at all, so a harness chat's row stayed stale for good. Until it moves, Trash, the turn-failure record (`ensureAndBindSessionGeneration` -> `bindChatSessionIdentity` answers "conflict") and session-input delivery all refuse the chat. An ordinary chat was broken only until its next model reply.

**Fix.** `followChatSessionReset` (`runtime/src/chat-catalog/store.ts`):
- runs in the non-passthrough reset's `updateSessionStoreKeys` commit, so under the store's lock;
- moves the row from whichever id it names, so a row an earlier reset left behind is mended by the next reset;
- zeroes the conversation's usage with `createChatUsageResetPatch()` plus `lastTurnPromptTokens`, as the reset entry zeroes the store's (this also zeroes the row's input, output and total tokens, which `sessionIndexOnStart` kept);
- leaves alone a row whose id, the replaced id or the new id the Trash holds, a deleted row, and another agent's row; a missing row is left for the next turn.
- A catalogue write that throws is logged (`evt=session-reset-catalogue-failed`) and does not undo the reset, whose cleanup (harness close, hooks) has already run: the next reset mends the row. A Trash-held row logs `evt=session-reset-catalogue-kept`.
- The reply runner's role-ordering reset (`runtime/src/auto-reply/reply/agent-runner.ts`, `resetSession`) follows too, right after its store write and only while the store still names the new id (the read and the move are one tick).

**Other paths that change a session id**, checked: the passthrough reset (strict transition, unchanged); `initSessionState` rotation (only empty chats; its `session_start` hook moves the row in the same turn); `sessions.repoint` (`updateChat` after its write, outside the store lock, as before); cron runs (`recordCronRunGeneration`); voice; restore and import (`importChats`); fork (a new key); the Gemini corruption path deletes the entry, and the next turn starts a new one through `session_start`.

**Tests.** `runtime/src/chat-catalog/store.test.ts` ("follows a reset from whichever generation the row names, starting its usage again"); `runtime/src/gateway/session-reset-service.catalogue.test.ts` on real stores in a temp state dir: start a harness chat, take a turn, reset, take a turn, `trash.move` moves it; and a row left behind is mended by a reset, after which `trash.move` answers the already-absent route (the new generation has no transcript yet), which the sidebar's Delete finishes (`ui/src/lib/chat-trash.ts`: `sessions.delete` `stale_absent`, then `trash.cleanupAbsent`).

**dev-host's three stuck chats do not clear by themselves.** Nothing rewrites a stale row after the roll: a harness chat takes no model hook, and there is no startup reindex. The targeted step, after the roll, per chat: `sessions.reset {key}` once (it now moves the row from the stale id), then Delete it; over RPC that is `trash.move {type:"chat", key}`, which answers `alreadyAbsent`, then `sessions.delete {key, sessionId, purgeTranscript:true, internalDeleteKind:"stale_absent"}` and `trash.cleanupAbsent`. Not `session_index.reindex` (whole instance).

**Open (not changed).** A reset of a chat that is in the Trash keeps the chat hidden (the row is left) but moves the store and archives the trashed generation, so a later restore refuses it (`trash_restore_runtime_generation_conflict`). That was so before this fix too; the passthrough reset refuses it up front. Worth a small refusal in `performGatewaySessionReset` if a caller is ever found to reset a trashed chat.

## Bug B: a failed Fold add borrowed an added account's id

**What happened.** Roll 120's first `memory_accounts.add` at the same address as an existing Fold account used that account's id as the Vault probe principal (`fold-source:memory-account:fold-cloud:<account id>`). Its revoke touched only the test item's grant, and nothing of the account changed, but a failed try must never touch or name another account, and a revoke that failed (the revokes are `.catch(() => {})`) would have left the made-up key granted to it.

**Cause.** `addMemoryAccount` (`runtime/src/memory-providers/accounts/service.ts`) took `existing?.id ?? <new id>` as the try's id, so a try at an existing address granted the key it was proving to the existing account's principal and listed spaces as that account.

**Fix.** A try with a key proves it under a fresh `<provider>:<uuid>`. Only once the listing proves the key does the account already at the address get the grant, before its row names the key; then the try's own grant goes, then the old key's grant and the memories are re-keyed as before. Any failure from the listing to the save takes back what the try granted (its own grant, and the account's new grant only if the try created it). A re-add without a key re-proves the account with its own key and grants nothing. The concurrent-add race (another add saved first) hands the grant to the row that was kept, as before.

**Tests.** `runtime/src/memory-providers/accounts/service.test.ts`: a refused key at an added account's address grants and lists only under the try's id, takes that grant back, and leaves the account's row byte-equal; a new key reaches the account before its row names it, then the try's grant and the old key's grant go; the same-key re-add's grant sequence.

## Live checks for the roll

- **A:** in the test project, start a harness chat (or use any chat), take a turn, `sessions.reset {key}`, then `session_index.get {sessionKey}` names the same `sessionId` as `sessions.get`; take a turn and Delete it from the sidebar: it goes to Trash, no "The chat changed while the operation was running". Then the three stuck chats: the targeted step above.
- **B:** with a Vault TEST item holding a made-up token, `memory_accounts.add {provider:"fold-cloud", url:<the address of an added Fold account>, credentialRef}`: refused as before; the Vault audit shows the grant and revoke on the test item for a principal `fold-source:memory-account:fold-cloud:<new uuid>`, never the added account's id; that account's `memory_accounts` row and its own grant are unchanged.
