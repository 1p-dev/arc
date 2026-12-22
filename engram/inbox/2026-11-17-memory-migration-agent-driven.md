---
date: 2026-11-17
kind: build
tags: [memory-providers, memory-migration, migrate, copy-to-fold, memory_accounts, copy_plan, copy_start, copy_status, memory-copy, system-entry, report_to, skipped, memory_copies, useMemoriesChat, agent-driven]
topic: Migrating a Memory Space to Fold is agent driven: one tool's three actions, a skill that runs it, the end reported into the chat, and the page's button opening that chat
---

# Migrating a Memory Space is agent driven (2026-11-17)

Frank, 17 Nov 2026, on Copy to Fold: "it should be an agent driven process - there needs to be a migration tool". Plan section 07 "Migrating a space to Fold", an internal task (whose "Done when" still describes the page dialog that this replaced). Commits: 8ddb5a2351 (runtime), 5909255a18 (tool and skill), ebe09d0e2a (UI), and this note.

## What it is now

- **One tool:** `memory_accounts`, actions `copy_plan` (what goes, its size, what stays behind, where it lands; sends nothing), `copy_start` (raises the operator's card in the chat; picks up an unfinished copy unless `fresh: true`; refused while a copy of the space runs) and `copy_status` (sent, skipped, received, refused). They are the page methods' three steps over the one copy in `memory-providers/copy.ts`; `copy-request.ts` `copyPlanView` answers both the tool's and the page's plan. `copy_to_fold` is gone: it put a provider's name in a generic tool. Kept in `memory_accounts` rather than a second tool because the run also lists the accounts and connects the new space there.
- **The skill:** `memory-migration` (skill-data, parent `memory-providers`, routed from `memory-router`), pinned by the page's button: the plan in plain words, the card (the one hard rule), no polling, the report, picking up, and "use it there too" with `action=update`. `memory-providers` keeps a pointer, which also took it back under the 12,000-byte guide limit (it was at 11,986).
- **Reported into the chat:** a copy started on a card keeps the card's chat (`memory_copies.report_to`, from the permission record's `sessionKey`, passed by `permission-requests/host.ts` to `applyMemoryRequest(change, { sessionKey })`). `memory-providers/copy-report.ts` delivers a typed `memory-copy` turn there (tool-capable, memory policy `keep`, turn-opening in `chat-history-index.ts`, no card in the UI) when the copy ends, done or failed, and once after a restart cut it off (boot job `memory:copy-interrupted`, 30 s after boot, which then clears `report_to` on that copy's row only, `clearCopyReport(space, id)`). Idempotency key `memory-copy:<copy id>:<state>`. The approval's outcome text says the end is reported, so do not poll.
- **Progress** is pull: the start (the approval turn) and the end or the interruption are pushed; between them `copy_status` answers when the operator asks. A push every N files would cost a turn each.

## The three runtime fixes the UI lane asked for

- **Skipped on a resume:** `CopyRecord.skipped` (column `skipped`), counted when a file is already there with the same SHA-256, so sent plus skipped plus refused account for every file. Schema step `MEMORY_COPIES_REPORT_SCHEMA_VERSION` (chained after Teams' `TEAMS_NO_REPORTING_LINES_SCHEMA_VERSION`, which landed the same evening; the Teams test no longer pins the head) adds `skipped` and `report_to` by `ALTER TABLE` on a table the earlier build made.
- **Refusals as sentences:** `fold-cloud/copy-in.ts` `fileRefusalSentence` words Fold's six per-file codes, with Fold's detail after "Fold said:" (at most 200 characters) and a client-made refusal (a path that is no path, now refused for that file rather than stopping the copy) not put in Fold's mouth. The `memory-copy` turn names refused paths only; the reasons come from `copy_status` as a tool result.
- **A reached target refused first:** `accounts/twins.ts` `copyTargetRefusal` (code `copy_target_already_connected`, the step that clears it) when another source or another account's memory reaches the target; this account's own connection is allowed. Checked in `copySpaceAndAccount` (named targets: plan, page start, tool card), in `copyPlanView` and the tool's `copy_start` for the space an unfinished copy was filling, and in `startCopy` (the card's Allow, after time has passed).

## Gotchas found on the way

- The delivery is a function the gateway installs (`installCopyReports` in `server.impl.ts`), not an import of `agents/session-input/system-delivery`: the memory providers stay out of the session stack's module graph (the vault's `registerVaultApprovalEmitters` reason).
- The copy's background chain used to end in `.catch(saveFailed)`; adding `.then(reportCopy)` after it made it able to reject, and nothing awaits it, so an unhandled rejection would exit the process (`infra/unhandled-rejections.ts`). The review caught it: `reportCopy` reads the account inside its `try`, and the chain ends in its own `.catch`.
- The live copies (`live`, `finishing`) moved to a global singleton, like the delivery seam: a second evaluation of `copy.ts` would read a running copy as interrupted.
- Module-level state in tests: `copy.test.ts` keeps copies in memory across its tests, so a test that expects no copy of a space must use a slug no other test copies.

## The page

`CopySpaceAction` opens a chat with main through `useMemoriesChat` (New's `useNewMemorySpace` now uses it too), prompt "I'd like to copy the Memory Space “<title>” (<slug>) to <provider>.", skill `memory-migration`, the page's project. With no account it still opens the chat: main offers to add one. The dialog (plan, start, progress, end, "Use it there too") is deleted with its tests and the meter-words parity test; `CopySpaceStatus` is a read-only pill among the space's facts, polling `copy_status` only while running and reading the accounts again when a copy it watched ends.
