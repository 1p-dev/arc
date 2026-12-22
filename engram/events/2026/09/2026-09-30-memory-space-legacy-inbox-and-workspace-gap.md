> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Memory Spaces: stranded legacy inbox notes (#900) and the workspace-registry gap (#901)

Date: 2026-09-30. Reported on v0.3.255; both checked against main at 8d948adc5 before any change, and neither was fixed there.

## What was broken on main

- **#901.** `workspaceAddress` in `runtime/src/knowledge/memory-space-provider.ts` threw a permanent `memory_workspace_not_registered` fault whenever no row in `workspaces` contained the Space's root, even when the Space's files, contracts and Fold index were intact. The coordinator's preflight path (`disableMemoryAfterPreflightFailure`) then set `sleep_enabled = 0` for good. The only notice was an Engram system event queued into the main session (`enqueueSystemEvent`, in memory, prefixed to the next turn), so the operator could easily never hear of it. The #775 work in v0.3.257 (per-Space cooldowns) covers run outcomes only, not this preflight target fault. Main also added a new route into the gap: `agents.delete` now removes the agent's `workspaces` row (3cbc854e1, v0.3.257) but leaves the agent's Memory Space registered, so a delete with files kept strands that Space's folder.
- **#900.** Nothing ever read legacy inbox routes beside a modern Space. The active inbox of a modern row is always `<root>/memory/inbox` (`memorySystemInboxPath`). A baseline test even pinned a root `inbox/legacy.md` on a modern row as "unrelated legacy route". The legacy-to-modern migrations are LLM-driven skills (`modernise-memory-space`, `migrate-memory-systems`); there was no code path that moved or admitted legacy inbox notes.

## What changed

- `runtime/src/knowledge/memory-space-container.ts`: when no registered workspace contains a Space, `planMemorySpaceContainerRepair` decides whether the platform may register `row.workspace_path` itself: the root is an ordinary directory with contracts; the registered folder exists and contains the root; the folder does not contain the state dir, the config home or the workspace base (so a registration can never expose Player One's own state); and for an agent Space, the owner still has an agent workspace row (a deleted agent's folder stays unregistered, the operator decides). Repair goes through `ensureNamedWorkspaceForLocalPath` (owner-managed, named after the folder), then an fyi bell notice. Otherwise the fault stays, with a reason saying why and a remediation naming the folder.
- `runtime/src/memory-spaces/operator-notice.ts`: `notifyOperatorOfMemorySpace` posts to the operator channel (`notifyOperator` in `channels/operator/registry.ts`, bell plus routed channels), best effort, dynamic import. Source `{ kind: "agent", agentId: "system" }`, the resource watcher's convention.
- `runtime/src/engram/operator-notices.ts`: `engramOperatorBellNotice` sends `memory_fault` (every permanent Space disable, both the preflight and the accepted-outcome paths) and the new `memory_advisory` to the bell as well as the main chat. Self-resolving notices stay chat-only.
- `runtime/src/knowledge/memory-space-legacy-inbox.ts`: legacy routes for a modern Space are its own `engram/inbox` and root `inbox`, plus `engram/inbox` and `fold/engram/inbox` in its workspace when it is an agent primary at `<workspace>/memory`. A folder inside another registered Space's root is that Space's. Files are copied (temp dotfile, sha256 verified, hard-linked into place, never over an existing file; a clash with different content gets `<stem>.legacy-<sha8><ext>`), originals untouched, and each is recorded in `<root>/system/legacy-inbox.json` keyed by route, name and hash, so a consolidated copy is never re-admitted. All writes stay inside the Space's root. Folders, links, files over 64 MiB, clashes and held-back notes are reported.
- `runtime/src/memory-spaces/baseline.ts`: the modern baseline admits on every check (daily, and forced before launch). What is left comes back as `code: memory_space_legacy_inbox_unadmitted` on a healthy or repaired result. The coordinator treats a healthy or repaired baseline that carries a code as an advisory: `memory_advisory` notice once when the code first appears (the stored `baseline_code` remembers it), cleared by the first check that finds nothing.
- Migrations (introducedIn 0.3.278; corrected 2026-10-19, this record first said 0.3.277, but v0.3.277 was already released without them and commit `f9ae54f05d` set both to 0.3.278, the first release that ships them): `2026-09-30-memory-space-workspace-gap-resume` re-enables Spaces with `sleep_enabled = 0`, a permanent memory_space fault coded `memory_workspace_not_registered`, and no run started since the fault; it keeps the fault columns as history and clears `baseline_next_check_at` like an operator re-enable. `2026-09-30-memory-legacy-inbox-admission` runs the admission once for every modern Space and holds back a note whose name this Space already consolidated (from `engram_runs.inbox_items_cleared_json`), because that is most likely the copy an operator made by hand; held notes are recorded as held so the baseline surfaces them instead of admitting a duplicate.

## Gotchas found on the way

- An extra `await` on the healthy baseline path of `maintainMemoryBaseline` broke `keeps work queued without a failure until routed provider authentication is ready` in `coordinator.test.ts`: that test drives `start()` and one `flushMicrotasks()`, so one more tick in the scan leaves the queue empty when it asserts. The advisory notify only awaits when there is a new code.
- `platform-tests` files formatted with the runtime's oxfmt binary from the repo root print "No config found"; the result matched the files' existing style.
- `heavy.sh` refuses whole-project type checks; `npx oxlint --type-aware --type-check <files>` prints nothing on success (probe with a deliberate error to trust it).

## Operator rulings (2026-09-30)

- `agents.delete` stays as it is. With files kept, the agent's primary Space stays registered with no workspace row; the repair deliberately does not re-register a deleted agent's folder, so the Space faults and the operator is told on the bell.
- `workspaceDelete` now refuses a workspace that holds a registered Memory Space no other registered workspace contains, naming each Space and saying to move it to Trash or unregister it on the Memories page first (`cannot_delete_workspace_holding_memory_spaces`). A Space another workspace also contains (nested) does not block. Agent deletion removes its workspace rows through `forgetAgentWorkspaces`, not `workspaceDelete`, so it is unaffected. Callers of `workspaceDelete`: the `workspace.delete` RPC (the UI toasts the message verbatim), the `workspace_delete` tool, and project setup's rollback of a workspace it just created.
- The duplicate guard by name (hold back a legacy note whose name the Space already consolidated) is accepted.
- Ongoing admission from the old routes stays: an agent or an old skill still writing to `engram/inbox` must not strand notes again.

## Current retrieval

- [Memory systems](../../../concepts/projects/memory-systems.md) (workspace-registry gap repair and legacy inbox admission)
- an internal note (permanent target faults and bell notices)
- an internal note (the `workspaceDelete` refusal)
- Updated alongside the change: [`docs/technical/memory/engram.md`](../../../../docs/technical/memory/engram.md) and the `heal-engram` and `modernise-memory-space` skills (`runtime/assets/skill-data/`).
