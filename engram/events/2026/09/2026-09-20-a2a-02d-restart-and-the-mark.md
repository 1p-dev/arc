> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A chunk C part 2: what a restart loses, what a reconnect over-reads, and two instruments that lied

Lane `{02d}` of the 2026-09-20 A2A sharing round, on `lane/a2a-02c`. Closing the independent review's K5, K6, K8, K9, K10, K12 and K13 after taking the lane over from `{02c}`.

## The mechanism worth keeping: recovery that lives in a promise does not survive a restart

`reconcileA2aExchange` had exactly one production caller, and it sat inside the promise chain `sendA2aDirectChatMessage` deliberately abandons (`void settled`). Everything F5 built to stop a chat going silent was therefore held in process memory. Two windows, and the second is the common one:

- Restart between the `pending` notice and the reconciled one: the chat keeps "that message has not been confirmed yet" for ever, with no mechanism that could ever close it.
- Restart DURING the host's turn, which is the whole duration of a turn: the chat shows the person's message and nothing after it, which is F5's original sentence.

The delivery states are a SEQUENCE for exactly this reason (`a2a/conversation/delivery-state.ts`): an honest `pending` that nothing ever closes is its own kind of lie.

**The fix is a column, not a cache.** The row already existed -- the peer's first stream frame is a task frame, `a2aInboundFromStreamFrame` turns it into a `task_status`, and `absorbA2aInboundEvent` records it. What was missing was anything tying that row to the chat, because the notices are keyed on the message the person sent. So a boot sweep would have found a task and had nothing it could say about it. `send_idempotency_key` on `a2a_tasks`, stamped write-once on that first frame, is the whole of it; `a2a/conversation/boot-sweep.ts` then reads non-terminal tasks on client-role conversations and continues each sequence through the same door the live path reports through.

**Generalisation for any durable-recovery seam here:** if the only thing that can close a user-visible state lives in a promise, the state is a lie across a restart. Ask what a boot sweep would need to READ, and whether it is on a row.

## The bound on "exactly once" was the lookup, not the key

`a2aCorrelationKey` leaves the task id out and carries the host's transcript entry id, so the same row under a second task id is one message. That part was right. What was wrong was how much came back on a reconnect: with no mark, the hosting side read `REPLY_TAIL_ENTRY_LIMIT` (60) rows, which is every earlier exchange in the conversation. The importer dedupes those with `findIdempotentEntryInTranscriptTailSync` over `IDEMPOTENCY_TAIL_BYTES` (1 MiB), and that module says in its own words that it is not a uniqueness index. So a replay wider than the window appended twice and the person read the answer twice.

The live stream already takes a mark at admission and keeps it in its own closure. Storing it on the task row (`reply_mark`) makes the reconnect ask the same question. Where the mark is unreachable -- compaction, a rewind, or simply more rows than one read walks -- the read answers `mark_not_on_branch` and the watch resynchronises onto the tail, which is the contract `{02y}` wrote down.

**Habit worth keeping:** three docstrings claimed a guarantee the mechanism did not have, and nothing failed, because comments have no tests. When a comment is load-bearing, pin the behaviour or attribute the claim.

## Two instruments that lied, and how they were caught

**A paired e2e assertion that could not fail.** "Keeps one turn on the host when a message crossed and the answer did not come back" killed the host, asserted one user row, and commented that a resend would have made two. The reconciliation had already run against a DEAD socket and answered `unknown`, so a resend would have gone nowhere and still produced one row. The fix is ordering: bring the host back BEFORE the assertion window, then restart the importer so its boot sweep reconciles against something that can answer.

**A grant-scope test that pinned the outcome, not the reason.** Two cases used `"a-task-nobody-has"`. `getTask` builds `a2aTaskKey(grantId, id)`, so an id nobody has is refused whether or not the key carries the grant: removing the scoping would have left both green. The case that constrains the property is a SECOND live grant with its own real task row, named by the first. A control asserting that row exists is part of it, or the case can pass against a harness that wrote nothing.

## A mutation that would have lied, caught before it ran

`{02c}`'s M3 inserted a `listA2aContextsForGrant` loop into `server-handler.ts`. The K13 split moved that symbol to `hosted-task.ts`, so the mutation would have failed to COMPILE and reddened every case in the file -- a harness failure wearing a result's clothes, and one the exit code cannot tell from a killed pin. Dropped, with the reason written into the battery, and the property covered by two mutations that bite on real rows.

**Rule:** a mutation script outlives the file it mutates. After any refactor, re-read the battery's anchors, not just its output.

## An e2e timeout that was the box, and how it was attributed

`conversation-continuity.e2e.test.ts > keeps the same two chats when the importing instance restarts` timed out at 480 s inside a four-file invocation. The decisive measurement was the same file ALONE on the same tree: green in 400 s, where it had taken 923 s in company. The kept temp homes then said why: the host took the post-restart turn in 51 ms while the importer's boot blocked its own event loop for 18.0 s and then 33.2 s at 100%+ CPU, 62.3 s across the boot, with a disk sample timing out at 30 s.

**Two durable facts out of that.** A gateway boot blocks its event loop for 60 to 80 s under load, attributed to `jiti` plugin loading and `resolvePluginImplicitProviders`; that is a product cost, and it is why e2e deadlines correlate with anything else heavy on the box, deploy builds included. And the A2A harness is NOT the leak candidate: `test/a2a/instance-process.ts:179` SIGTERMs, waits, SIGKILLs the process group, sweeps the group again unconditionally, then polls the port and throws if it is still held. ({07}'s dead-SIGKILL defect is in `test/helpers/gateway-e2e-harness.ts`, a different harness.)

## The census red that is nobody's current work

`runtime/src/player-one-db/sqlite-write-census.test.ts > knows every module that writes to SQLite` has been red since the A2A stores landed: seven `a2a/store/*.ts` modules write to `1p.db` and none was declared in `SQLITE_WRITE_MODULES`. It can be reproduced without vitest by running the test's own scan as a grep over `git ls-files src extensions`. Worth knowing because the guard is invisible until a lane runs `src/player-one-db`, which only a lane adding a migration does.

## The danger window starts when you QUEUE, not when the run starts

Recorded because I got it wrong after writing the paragraph above about instruments that lie.

The rule I knew was "never edit a file a live run is reading". On a shared box where every heavy command queues behind a flock, that rule is too weak: a queued run reads whatever the tree holds when the lock finally frees, which can be an hour later. I merged `origin/main` into the worktree 128 seconds after my own checkpoint ladder had taken the lock, so `git merge` rewrote files while its first rungs were reading them. Several rungs came back green, and I threw them away: a green from a run whose tree moved underneath it is not evidence.

**The sharpened rule: the tree is frozen from the moment you queue, not from the moment the run starts.** If something has to change the tree, either do it before queuing or cancel the queued run, change the tree, and re-queue.

Two things that made the recovery cheap and are worth copying:

- **The timestamps were checkable.** `lock.sh status` prints when the holder took the lock, and `git log -1 --format=%cI` prints when the merge landed. Comparing them is what turned "the results look fine" into "the results are contaminated". Without that comparison the run would have been reported.
- **Killing was safe because parentage was walked, not pattern-matched.** `heavy.sh` runs the work under `setsid`, so the whole run is one process group whose id is discoverable from the pid the lock board names: my nohup shell -> `lock.sh run` -> `heavy.sh --inner` -> the group. TERM then KILL on that GROUP left the group empty, no vitest orphans, and the flock released to the next waiter within seconds. A `pkill -f` on any part of that command line would have matched the shell issuing it.

And the judgement call worth stating: stopping a contaminated run early is better for the fleet than letting it finish. It was holding a shared lock that three lanes were queued on, to produce a number that was going to be discarded either way.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
