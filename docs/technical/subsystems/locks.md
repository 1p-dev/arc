# Locks

A lock is a session's claim on something only one session, or only a few, may use at a time: a test runner, a deploy target, a file with one writer, a seat on a machine. There is one pool per installation, and the `lock` tool is how an agent takes, waits for and gives back a claim. It is made like the repository's own `scripts/lock.sh`: a claim names who holds it and why, times out on its own, and wakes whoever was waiting. Which lock to take, and when, is a manager's to say in its directives; the runtime only keeps the pool. This page covers the table, the rules, the wakes, the tool, the gateway methods and who else listens.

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
| `start_by` | set while a claim granted from the queue waits for its session's turn to start: when the lock may go to the next in line. Null once the turn has started, and on a claim taken at once |
| `wait_until` | while `start_by` is set: when the session stops waiting, which counts again if the lock goes on |
| `passed_over`, `passed_over_at` | how often the lock went to the next in line because this session's turn had not started, and when last |
| `created_at`, `updated_at` | milliseconds |

A unique index allows one live claim per session on a resource, so a session that claims again renews its claim rather than queueing behind itself. The CHECKs are the invariants no later image relaxes; the length limits are checked once at the boundary (`runtime/src/locks/validate.ts`). Ended rows are kept for a week (`LOCK_ENDED_RETENTION_MS`) as the record of what happened, then pruned, at most once an hour.

## The modules

`runtime/src/locks/`:

- `decide.ts`, the pool's rules as pure functions over one resource's held and waiting rows.
- `store.ts`, the table. Every change is `changeResource(resource, decide)`: it reads the resource's rows under `BEGIN IMMEDIATE` inside the 1p.db write slot (`runPlayerOneDbWrite`), hands them to the pure decision and writes what it returns, so two claims at once cannot each pass a check the other breaks.
- `service.ts`, the operations every caller uses: `claimLock`, `releaseLock`, `breakLock` and `lockStatus`.
- `grant-start.ts`, which starts a granted claim's time as its session's turn starts.
- `sweeper.ts`, the time-outs and the wakes; `notice.ts`, the text of each wake; `board.ts`, the holders-and-queue view the tool and the gateway answer with; `service-state.ts`, the clock, the delivery and the ids, so tests hand in their own.

## The rules

- An exclusive claim is held alone. A shared claim is held beside other shared claims, up to the smallest `seats` any of them states; none stated is no limit.
- Waiters are served first in, first out. A waiter that cannot be admitted holds back every waiter behind it, so nobody jumps the queue, and an exclusive waiter behind a row of seats is not starved.
- **A granted claim's time starts with its session's turn,** not at the grant: when the grant's entry is written into the chat, when a turn of the session starts (a coding harness reads the grant in its prompt), or when the session claims the lock again. A session that is in a turn already has started, so its time runs from the grant. A claim taken at once starts at once. A coding agent that has a machine seat setting does not start before it holds its seat (and its computer's stream place): its turn is announced before it waits for them, but it cannot read the grant yet, so until then the limit below applies to it as to everybody, and its time starts when the waits are over. A turn that holds nothing but a grant that has gone on in those waits is not run, and its seat is given back. The seat's own claim starts as it always did.
- **A session whose turn has not started five minutes after the grant** (`GRANT_START_LIMIT_MS`) is passed over: the lock goes to the next in line and the session goes back to its own place in the queue, for the rest of its `wait_minutes`. With nobody else waiting, or nobody who can be admitted, it keeps the lock until another session can have it: the first that queues is given it, and while nobody queues a plain `claim` takes it too. Late shared holders that together keep that session out are all passed over, only as many as it takes. A plain claim never goes past a session in the queue. Whoever was passed over least recently is served in its place, so two sessions that both wait for a place to run don't hand the lock to each other past the rest. `lock` `status` shows `turnNotStarted` on such a holder, and `passedOver` and `passedOverAt` on a session that was passed over. A session that read the grant just as the lock went on is told that it does not hold it.
- **What the two sessions are told when a lock goes on.** The one that takes it with its own call reads in the tool result that it holds the lock and until when, with the other in the queue and its `passedOver` count; one that was waiting in the queue gets the `granted` notice. The one passed over is told nothing then: its unread grant is withdrawn, and it is woken with a new `granted` notice when the lock is its own again. If its `wait_minutes` run out first, it leaves the queue and gets `wait-expired` instead.
- **A halt** takes a session out of every queue and gives up a lock whose grant it has not started on (`giveUpUnstartedLocks`), so no later grant starts a session its manager stopped. All the sessions of one halt leave their queues first, so a lock given up never goes to another of them. A lock whose turn has started stays held.
- A session that claims a resource it already holds or waits for renews its claim with the new reason and time-out, and with the new `seats` when it states them. One that asks for the other kind is refused with `kind_mismatch` and told to release first.
- Only a release (the holder's own, or the operator's break), a time-out, a renewal whose new `seats` make room, or a claim that finds a grant not started in its time moves the queue. A harness agent's changed seat count does too: it is written at once on the seats Arc holds or queues for that agent's sessions (`updateSharedLockSeats`), and a shared lock such a session took itself keeps its own `seats`. Any other claim or renewal, a busy answer and a status read fire nothing.
- **The boundary** (`validate.ts`): a resource of at most 120 characters, a reason of at most 300 and a task of at most 200, counted in code points, trimmed, NFC-normalised and one line with no control or invisible character, so two names that differ by a hidden mark are not two locks. `ttl_minutes` defaults to 60 and stops at a day; `wait_minutes` defaults to 120 and stops at a day; `seats` runs from 1 to 1,000. The defaults are `scripts/lock.sh`'s.

## What wakes a session

A change that ends or grants a claim writes the notice it owes the session in the same transaction as the change. The notices:

| Notice | Who is told | When |
|---|---|---|
| `granted` | the waiter that now holds it | a release, a break, a time-out or a renewal with new `seats` served the queue |
| `expired` | the old holder | its claim timed out; whoever waited is next |
| `broken` | the holder | the operator broke the claim, with the operator's reason |
| `wait-expired` | a waiter | its `wait_minutes` ran out before the lock came free |

A waiter promoted inside its own claim call is not told: its tool result says so.

The wake goes through the session-input queue the timer's callbacks use: `deliverSystemSessionInput` with a typed system entry of type `lock` (memory policy `omit`, tool-capable, and one that opens a turn in the chat's history), keyed `lock:<claimId>:<notice>` so a repeat after a restart lands once; a claim granted again after it was passed over adds the count (`:2`). A `granted` notice always uses `steerMode: "interrupt"` so a waiter that stayed in a running turn receives the grant at its next steering boundary and an idle chat still wakes immediately on FIFO fallback. `on_expire: "wake"`, the default, takes the session's next turn and wakes an idle chat for timeout and break notices, as a timer does; `interrupt` joins a running turn at its next steering boundary. Before a `granted` notice is enqueued (`sweeper.ts`), right before `session-input` steers or dispatches it (`gateway.ts` / `service.ts`), before an armed steer pushes (`steering-armed.ts`), at pi's `steeringQueue.drain()` seam (`pi-embedded-runner/run/drop-stale-lock-grants.ts`), and again at session/harness lane entry (`pi-embedded-runner/run.ts` and `commands/agent.ts` `skipTurn`), the runtime checks `isLockClaimHeld` and drops or skips the notice if the claim is no longer held or has expired; ending a held claim (release, break, or time-out) also cancels any queued, armed, or unread steered `granted` delivery (`withdrawMidTurnSteer`). The model reads a sentence that says what happened and what to do; the chat shows a short `uiMessage` (`Lock timed out: deploy-mai`). No card draws a `lock` entry yet.

**A grant that cannot be delivered.** The queue gives an input up after its tries, for example when a harness's computer stays away. For a `granted` notice the lock is then passed on (`undelivered-grant.ts`): the claim ends as released, the next in line is served at once, and the row's `end_note` says why. A claim its session has renewed since the grant is left alone. The session's chat gets a line that names the lock, and its lead a `team-chat-undelivered` notice that names the lock and the session (`agents/session-input/lock-grant-notice.ts`). A harness reads only its prompts, so its next prompt says it too, once (`acp/harness-lock-note.ts`), unless it has queued for that lock again.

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

A claim's end tells no module outside the pool. There was a claim-ended hook (`claim-ended.ts`, `onLockClaimEnded`, fired by `changeResource` after its commit) whose one listener ended a machine seat's key the moment its claim ended; it went with machine seat keys (lane G of the harness agents round, 21 November 2026, [Machines](machines.md#a-harness-on-another-machine)).

## Machine seats

A seat on a machine is a shared claim on `machine:<name>` with no `seats` limit (`runtime/src/canon/machine-seat.ts`), so no claim shuts anyone out. The `machines` tool reads the pool through `listActiveLockRows` to show who sits where; it makes and ends no claim. See [Machines](machines.md#seats).

## Backups

The backup census leaves the table behind (`leave` in `runtime/src/backup/census.ts`): its rows name the source's sessions and time out on their own.

## The skills

Arc's skills leave which lock to take, and when, to the operator's rules and the directive: `arc-worker` has a worker lock anything only one session may use at a time while it uses it, as its directive says, and `arc-coding` has a lead write in the operator's rules which lock each shared thing of code needs (a test runner, a deploy target, a branch). A harness takes one with `lock` on the Player One MCP, which has `wait`, since a grant or a time-out reaches it as a system notice, and no `break`, since its turn is never the operator's. The locks a position's last holder held are released when a replacement takes the position, since it cannot know the state of the work under them ([Arc](arc.md#positions-and-the-hand-over)). The `machines` skill takes a seat with `lock` before starting work on a machine and gives it back after.

## Related

- [Arc](arc.md)
- [Machines](machines.md)
- [Auth, devices and API keys](../runtime/auth.md)
- [Tools and tool policy](../runtime/tools.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
