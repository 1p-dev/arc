# Locks

A lock is a session's claim on something only one session, or only a few, may use at a time: a test runner, a deploy target, a file with one writer, a seat on a machine. There is one pool per installation, and the `lock` tool is how an agent takes, waits for and gives back a claim. It is made like the repository's own `scripts/lock.sh`: a claim names who holds it and why, times out on its own, and wakes whoever was waiting. Which lock to take, and when, is a manager's to say in its directives; the runtime only keeps the pool. The design is in [private-repo/1p/plans/arc/sections/06-approvals-secrets-and-locks.md](https://github.com/example-org/private-repo/blob/main/1p/plans/arc/sections/06-approvals-secrets-and-locks.md), "Locks". This page covers the table, the rules, the wakes, the tool, the gateway methods and who else listens.

The word `lock` has older meanings this leaves alone: a flow's conversation locks (`flow_conversation_locks` in orchestration.db, `flow.conversation-locks.*`), the update walkthrough's lock and the file locks the stores take.

## The table

`locks`, in `1p.db` at schema version 62, created by `ensureLocksSchema` in `runtime/src/player-one-db/locks-schema.ts` and chained after teams (61). `runtime/src/locks/store.ts` is the only module that reads or writes it, and `runtime/src/locks/store.one-owner.test.ts` holds the tree to that.

A row is one session's claim on one resource.

| Column | Holds |
|---|---|
| `id` | the claim id |
| `resource` | what is locked, trimmed and lower-cased at the boundary |
| `kind`, `seats` | `exclusive` (one holder) or `shared` (a seat); `seats` only for `shared`, and null is no limit |
| `state` | `held`, `waiting` or `ended` |
| `session_key`, `agent_id`, `arc_team` | the holder: the run's canonical session, its agent and its arc team |
| `task`, `reason` | what the claim is for |
| `wake_mode` | `wake` or `interrupt`: how the session is told about its claim |
| `ttl_ms`, `expires_at` | how long a claim is held once granted; when a held claim times out, or a waiter stops waiting |
| `granted_at`, `ended_at`, `end_reason`, `end_note` | when it was granted and ended, and why: `released`, `expired`, `broken`, `left` or `wait-expired`, with a break's reason as the note |
| `notice` | the wake the store owes the session: `granted`, `expired`, `broken` or `wait-expired`, or null |
| `created_at`, `updated_at` | milliseconds |

A unique index allows one live claim per session on a resource, so a session that claims again renews its claim rather than queueing behind itself. The CHECKs are the invariants no later image relaxes; the length limits are checked once at the boundary (`runtime/src/locks/validate.ts`). Ended rows are kept for a week (`LOCK_ENDED_RETENTION_MS`) as the record of what happened, then pruned, at most once an hour.

## The modules

`runtime/src/locks/`:

- `decide.ts`, the pool's rules as pure functions over one resource's held and waiting rows.
- `store.ts`, the table. Every change is `changeResource(resource, decide)`: it reads the resource's rows under `BEGIN IMMEDIATE` inside the 1p.db write slot (`runPlayerOneDbWrite`), hands them to the pure decision and writes what it returns, so two claims at once cannot each pass a check the other breaks.
- `service.ts`, the operations every caller uses: `claimLock`, `releaseLock`, `breakLock` and `lockStatus`.
- `sweeper.ts`, the time-outs and the wakes; `notice.ts`, the text of each wake; `board.ts`, the holders-and-queue view the tool and the gateway answer with; `service-state.ts`, the clock, the delivery and the ids, so tests hand in their own; `claim-ended.ts`, the listeners told when a claim ends.

## The rules

- An exclusive claim is held alone. A shared claim is held beside other shared claims, up to the smallest `seats` any of them states; none stated is no limit.
- Waiters are served first in, first out. A waiter that cannot be admitted holds back every waiter behind it, so nobody jumps the queue, and an exclusive waiter behind a row of seats is not starved.
- A session that claims a resource it already holds or waits for renews its claim with the new reason and time-out. One that asks for the other kind is refused with `kind_mismatch` and told to release first.
- Only a release (the holder's own, or the operator's break) or a time-out moves the queue. A claim, a queued claim, a renewal, a busy answer and a status read fire nothing.
- **The boundary** (`validate.ts`): a resource of at most 120 characters, a reason of at most 300 and a task of at most 200, counted in code points, trimmed, NFC-normalised and one line with no control or invisible character, so two names that differ by a hidden mark are not two locks. `ttl_minutes` defaults to 60 and stops at a day; `wait_minutes` defaults to 120 and stops at a day; `seats` runs from 1 to 1,000. The defaults are `scripts/lock.sh`'s.

## What wakes a session

A change that ends or grants a claim writes the notice it owes the session in the same transaction as the change. The notices:

| Notice | Who is told | When |
|---|---|---|
| `granted` | the waiter that now holds it | a release, a break or a time-out served the queue |
| `expired` | the old holder | its claim timed out; whoever waited is next |
| `broken` | the holder | the operator broke the claim, with the operator's reason |
| `wait-expired` | a waiter | its `wait_minutes` ran out before the lock came free |

A waiter promoted inside its own claim call is not told: its tool result says so.

The wake goes through the session-input queue the timer's callbacks use: `deliverSystemSessionInput` with a typed system entry of type `lock` (memory policy `omit`, tool-capable, and one that opens a turn in the chat's history), keyed `lock:<claimId>:<notice>` so a repeat after a restart lands once. `on_expire: "wake"`, the default, takes the session's next turn and wakes an idle chat, as a timer does; `interrupt` joins a running turn at its next steering boundary. A waiter's own setting is used for its `granted` notice. The model reads a sentence that says what happened and what to do; the chat shows a short `uiMessage` (`Lock timed out: deploy-mai`). No card draws a `lock` entry yet.

## Durability

The table is the durable record, as cron's store is for a timer, so nothing is lost to a restart:

- One in-process timer is armed for the nearest deadline in the table (`MIN(expires_at)`), at most an hour ahead, and unreferenced so it never holds the process open. When it fires, what fell due is settled and every owed notice is delivered.
- A notice is cleared only once the queue has accepted it. A delivery the queue does not take is tried again in 30 seconds; a wake for a session that no longer exists, or one nothing has taken for a day, is dropped and logged (`evt=lock-notice-dropped`). A notice owed to a coding harness (an ACP session) is dropped without being sent (`reason=harness`): the `agent` command refuses a typed system entry for an ACP turn, so it would only fail in the harness's chat.
- At boot the gateway calls `startLockService` (`gateway/server.impl.ts`) once the session-input queue is bound and started: it prunes, settles what fell due while the gateway was down, sends what a restart cut off and arms the timer. The close handler stops it.

A cron job per expiry was the obvious alternative and was not used: a cron job can only deliver a message, it cannot end the claim and serve the next waiter at that moment, and every lock would be listed among the operator's Scheduled Tasks.

## The tool

`lock` (`runtime/src/agents/tools/lock-tool.ts`) is in the active-agent group (`TOOLS_ANY_ACTIVE`): loadable by every active agent, never force-loaded or hinted, the last member of the `arc` toolset and in the `machines` toolset beside `machines`. It is not in `SUPPORT_TOOLS` or `SANDBOX_BUILTINS`.

| Action | What it does |
|---|---|
| `claim` | Takes it now, or answers `busy` with the board and says to `wait` |
| `wait` | Takes it now, or queues the session and wakes it when it is its turn |
| `release` | Gives it back, or leaves the queue. No notice: the session asked for it |
| `status` | The holders and the queue, of one resource or of all |
| `break` | The operator's: releases every holder of the resource, or the one `claim_id` names, with a reason, and the next waiter is served |

Parameters: `resource`, `reason` (required for `claim`, `wait` and `break`), `task`, `kind`, `seats`, `ttl_minutes`, `wait_minutes`, `on_expire` and `claim_id`. The holder is always the run's own session: its canonical key from `loadSessionEntry`, the agent from the key and the arc team from `readArcTeamPlace`. No parameter names another session.

**Who may call it.** A sandboxed session is refused every action (`sandbox_forbidden`), and a run with no session has nothing to hold a lock for (`no_session`). `break` needs the turn's owner flag (`senderIsOwner`); without it the answer is `operator_only` and a sentence saying to ask the operator or wait for the claim to time out. The owner flag alone decides.

## The gateway methods

`runtime/src/gateway/server-methods/locks.ts`, classified in `runtime/src/gateway/method-scopes.ts`.

| Method | Scope | Params | Answer |
|---|---|---|---|
| `locks.status` | `operator.read` | `{ resource? }` | `{ locks }`: the board, holders and queue |
| `locks.break` | `operator.admin` | `{ resource, reason, claimId? }` | the break's outcome; logged as `evt=lock-break-requested` with the actor |

A malformed resource or reason is an `INVALID_REQUEST` frame. There is no page for locks yet.

## When a claim ends

`changeResource` hands every row its change ended to `emitLockClaimsEnded` once the transaction has committed, whatever ended it. A module that must know registers with `onLockClaimEnded`; a listener runs after the commit and outside the write slot, so it cannot hold up or undo the change, and one that throws is logged (`evt=lock-claim-ended-listener-failed`) and never fails the lock call. The listener set is a global singleton, so a second copy of the module in a bundle shares it. The one listener today is the seat keys' (`runtime/src/seat-keys/boot.ts`), which ends a seat's key the moment its claim ends ([Seat keys](../runtime/auth.md#seat-keys)).

A halt (`runtime/src/agents/session-branch-halt.ts`) takes each halted session out of every queue it waits in, as its own release of a wait does: no notice to it, and the queue behind it is served (`leaveLockQueues`). A queued claim counts as pending work, so an idle session waiting on a lock is halted rather than left: on roll 52 a harness that queued and ended its turn was killed between turns, the kill found nothing pending, and the grant started it again. Its held claims stay until released or timed out.

A chat moved to the Trash gives up all its locks (`runtime/src/trash/chat-trash-locks.ts`, after `trash.move` commits): the moved chats first leave every queue they wait in, then release what they hold, as their own releases would, so the queue behind is served and no chat moved to the Trash with them is granted a lock and woken. On roll 55 a trashed harness held its lock to its time-out, and the time-out's notice then tried three times to run a turn in the trashed chat. A restore gives nothing back. A position's last holder gives up its locks the same way when a replacement takes the position over (`releaseLocksOfSessions` in `locks/service.ts`, the one implementation both use; `runtime/src/agents/team-chat/position-takeover.ts`), since the replacement cannot know how far the work under them got, and the start's result names them. The `lock` tool's board marks the caller's own claims `yours: true`, since a coding harness does not know its own session key.

## Machine seats

A seat on a machine is a shared claim on `machine:<name>` with no `seats` limit (`runtime/src/canon/machine-seat.ts`), so no claim shuts anyone out. The `machines` tool reads the pool through `listActiveLockRows` to show who sits where; it makes and ends no claim. See [Machines](machines.md#seats).

## Backups

The backup census leaves the table behind (`leave` in `runtime/src/backup/census.ts`): its rows name the source's sessions and time out on their own.

## The skills

Arc's protocol skills leave which lock to take, and when, to the skill for the work: `arc-coding` says it for code (a coder's brief names the lock; a harness takes it with `lock` on the Player One MCP, which has `wait`, since a grant or a time-out reaches it as a system notice, and no `break`, since its turn is never the operator's), and `arc-recovery` says that a replacement's locks are released, since it cannot know the state of the work under them. The `machines` skill takes a seat with `lock` before starting work on a machine and gives it back after.

## Related

- [Arc](arc.md)
- [Machines](machines.md)
- [Auth, devices and API keys](../runtime/auth.md)
- [Tools and tool policy](../runtime/tools.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
