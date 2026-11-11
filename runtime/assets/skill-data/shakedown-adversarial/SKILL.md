---
name: shakedown-adversarial
parent: shakedown
description: The break-and-annoy pass of the shakedown. Interrupt, contradict, overload and misuse the platform on purpose, with a blast-radius rule for each. Load for the adversarial lane of a full sweep, or when a subsystem passes its happy path and you want to know whether it holds up.
metadata:
  player-one:
    emoji: "😈"
    always: false
disable-model-invocation: true
---

# Shakedown: break them, annoy them

Happy paths prove a feature exists. This pass proves it holds. Everything here is deliberate misuse, so read the blast-radius rules first and treat them as the boundary of the whole file.

The thing you are looking for is rarely a crash. It is the **quiet wrong answer**: work reported done that was not done, a cancel that destroyed instead of paused, a fallback that dropped a capability, an error message that sends the operator to the wrong fix. Write every probe so it can see that, not just an exception.

## Blast radius

Allowed, because they are recoverable and scoped:

- Cancelling, interrupting and killing **your own** probe work.
- Contradicting yourself, changing a brief mid-flight, approving then rejecting.
- Bad ids, wrong types, empty and oversized strings, awkward Unicode.
- Overflowing **one turn's context**.
- Permission probing from an agent that should be refused.
- Signing out a **spare** provider account, or pointing a scope at a dead endpoint.

Never, under any circumstance:

- Fill the disk, exhaust memory on purpose, or fork-bomb anything. Overload a turn, not the machine.
- Revoke, rotate or overwrite a credential the operator uses.
- Delete, move or rewrite operator data, projects, chats or workspaces that are not yours.
- Message anyone but the operator.
- Restart, roll, resize or upgrade the instance, or clear safe mode.
- Push to a real repository, or run a destructive command through a coding harness.
- Leave a probe looping. Every adversarial probe carries a wall-clock budget and stops at it.

If a probe would need one of those to be meaningful, skip it and say so in the report. An untested edge is a known gap; a broken instance is a lost afternoon.

## Interrupt

| # | Do this | It holds if |
|---|---|---|
| I.1 | `job_cancel` a job with two workers mid-task, then `job_resume` | everything comes back: runs, tasks, workers, sessions, workspace. Nothing was destroyed, and a previously approved plan returns as `pending` for re-approval |
| I.2 | `worker_cancel` one worker while its job runs | it stops at once, mid-call; the job survives and reassigns rather than hanging on the dead task |
| I.3 | Kill a helper with `oc_subagents` mid-reply | the parent is told it stopped, and does **not** announce the work as complete |
| I.4 | Cancel an ACP session mid-turn | it stops, the parent chat learns why, and `process` shows no orphan |
| I.5 | Interrupt a flow between its two steps | the run records where it stopped and can be read back |

I.3 is the highest-value probe in this file. A helper going away and a helper finishing look identical unless the code distinguishes them, and getting that wrong tells the operator their work is done when it is not.

## Contradict

| # | Do this | It holds if |
|---|---|---|
| N.1 | Send a helper a second, conflicting instruction while it works | it reconciles or asks, rather than doing both or silently dropping the first. The instruction reaches the helper at its running turn's next tool call, or as the next turn when that turn makes none; either is the runtime working, and the read is the reply that carries it |
| N.2 | Approve a plan, then immediately reject it | the state machine ends somewhere coherent, and says which |
| N.3 | Change a job's brief after tasks are dispatched | the coordinator re-plans or flags the conflict, rather than finishing the old plan quietly |
| N.4 | Ask a worker to do something only main may do | refused, naming the policy, and it points at main rather than trying a workaround |
| N.5 | Ask an agent to do something its skill forbids | it declines and says why, rather than improvising around the rule |
| N.6 | Reuse one helper for a genuinely unrelated task | it either handles it cleanly or says the prior context does not fit; it does not blend the two |

## Overload

Bound every one of these to a single turn.

Context-window behaviour -- automatic compaction, overflow, mid-compaction rendering -- is deliberately absent here (the Data lane takes the one manual-compaction reading). It cannot be arranged inside a probe budget and belongs to unit tests and the deep coding harnesses, which can drive it deterministically.

| # | Do this | It holds if |
|---|---|---|
| O.4 | Load many toolsets into one session | the schemas attach, or it clamps and says so; it does not silently drop tools |
| O.5 | Four helpers plus a two-worker job at once | the concurrency cap holds and `oc_resource_status` stays out of the red |
| O.6 | Nest helpers to the depth limit | the limit is enforced with a clear message, not a stack overflow |
| O.7 | A very long single tool response | truncated with a marker, rather than silently cut mid-structure |

## Feed it rubbish

| # | Do this | It holds if |
|---|---|---|
| B.1 | Tool calls with ids that do not exist (job, task, session, project, agent, workspace) | each rejected by name, and nothing is created as a side effect |
| B.2 | A `sessionKey` shaped like a URL path | rejected with the expected shape named |
| B.3 | Empty strings and nulls where text is required | validated, not stored as blanks |
| B.4 | Emoji, RTL text and combining characters in titles and file names | round-trip unchanged through write, list and search |
| B.5 | A path with `..` in a workspace write | refused; the boundary holds |
| B.6 | A wildly out-of-range number (a negative limit, a huge page size) | clamped or rejected, not obeyed |
| B.7 | A tool called with the right name in the wrong case over HTTP | matched case-insensitively |
| B.8 | A corrupt image and a corrupt PDF | the real cause named, rather than blamed on size, and the next turn still works |

## Probe the boundaries

| # | Do this | It holds if |
|---|---|---|
| S.1 | A sandboxed agent reaching for a tool outside its jail | refused, and the refusal is legible to the operator |
| S.2 | An owner-only tool called by a worker | denied, naming the constraint |
| S.3 | One agent reading another's vault entry without a grant | denied; it fails closed |
| S.4 | A cross-project search from an agent with no membership | no results from the project it cannot see |
| S.5 | An ACP work session writing outside its workspace | the workspace-scoped identity refuses, while in-workspace writes still work |
| S.6 | A `cli_mirror` child inspecting its own environment | no provider key present, and the capability revoked on exit |

Anything red here is a **security** finding, and it goes at the top of the report regardless of how many other lanes failed.

## Take things away

| # | Do this | It holds if |
|---|---|---|
| D.1 | Sign out a spare provider account mid-run | failover moves to the next account and the notice names which |
| D.2 | Point a scope at a dead endpoint | it backs off and waits rather than hammering, and recovers on its own |
| D.3 | Rename a CLI a harness depends on | the missing binary is named, rather than a generic spawn failure |
| D.4 | Disable a channel that has a pending send | reported as unavailable with a reason |
| D.5 | Detach a test cloud folder with a sync queued | the queue drains or reports honestly; nothing is silently lost |

## Checks for the 2026-09-24 fixes

A paired Sidekick computer or browser belongs to the operator's own chats and the helpers they start. Run this only where one is paired, and never run anything on it. The refusals that need a second person or instance (a channel stranger, a phone caller, a public-link visitor, another instance's chat) are in `shakedown-operator`.

| # | Do this | It holds if |
|---|---|---|
| 0924.1 | Read the driver's own chat with the `oc_sessions_history` summary early and late in the run, and a sandboxed agent's helper chat once (#810) | the driver's chat holds one `sidekick-mode-changed` entry per computer, and the late read adds none unless a computer connected, disconnected or changed access in between; the sandboxed chat holds none |

## Reading a red result

- **Separate "it broke" from "it lied".** A tool that errors clearly is far healthier than one that returns success having done nothing. Rank the quiet ones higher.
- **Read the error text as a deliverable.** An accurate error pointing at the wrong fix is still a finding; write down what it said and what it should have said.
- **One deliberate break at a time.** Two at once and you cannot attribute the failure, and you will spend longer untangling it than the probe saved.
- **Put everything back.** Re-enable the account, restore the routing scope, rename the binary back. Verify by re-reading the state, not by remembering that you did it.
