---
name: delegate
description: "Everything you do WITH a sub-agent (a background helper). Spawn one to run a self-contained slice off your context while you keep the conversation, then fold in its result; reuse an existing helper for a follow-up; check on, steer, or stop one; read its transcript. Reach for it whenever a slice is slow, token-heavy, or parallel and running it here would bloat this session -- but it needs no coordinator or team. Tools: oc_sessions_spawn, oc_sessions_send, oc_sessions_history, oc_subagents. Not a handoff (that moves the whole conversation) and not a job (no coordinator). Triggers: offload/delegate this, do it in the background, run in parallel, spawn a helper / sub-agent, go research X while we carry on, reuse the helper, also do Y, check on / steer / kill the subagent."
metadata:
  openclaw:
    emoji: "\U0001F6F0"
    always: false
disable-model-invocation: true
---

# Delegate to a background helper

A **sub-agent** runs one self-contained slice of work in its own isolated session, off your context, and **announces the result back into this chat when it finishes**. You keep the conversation the whole time.

Treat it as a first-class default: when a slice is heavy, slow, noisy, or parallel and can be briefed to stand on its own, offshoot it rather than letting it run through and bloat this thread. Keep trivia inline. A single helper running one slice while you keep the conversation is delegate; multi-part work with a coordinator is a job (`work-router`). To send the slice to a *different* specialist agent, pass their `agentId` when you spawn (detecting them: `nano-delegate`).

## Spawn one

The `oc_sessions_spawn` tool. Non-blocking -- returns `{ status: "accepted", runId, childSessionKey }` straight away. **Keep the `childSessionKey`** -- you need it to reuse or check on the helper.

- **`task`** (required) -- the full brief. **The helper cannot see this conversation:** it boots with only `AGENTS.md` + `TOOLS.md`, none of your chat, files, or operator context. So the brief must stand alone -- what to do, the IDs / paths / constraints it needs, and what *done* looks like.
- **`taskType`** (required) -- the kind of work, so the helper's MODEL is routed to match: **`coding`** (build / write / test / debug / refactor / review code), **`research`** (research / analysis / deep reasoning), or **`general`** (everything else). Get this right: a coding helper on `general` runs on the chat model, not a coding one. For coding work specifically, read **`coding-router`** first -- it also decides whether a specialised harness beats an in-platform helper. Use `general` when unsure.
- **`label`** -- a 3-4 word status for the helper's card ("Researching competitors", "Preparing the graphics"). The operator sees it, so make it human.
- **`agentId`** (optional) -- the specialist to spawn as (see *Find a specialist first* below); defaults to you. Only allow-listed ids work.
- **`model` / `thinking`** (optional) -- drop a heavy or repetitive helper onto a cheaper model. **`runTimeoutSeconds`** (optional) -- cap one that might run away.

**Find a specialist first.** Before you spawn, search for an agent that already owns this work rather than cloning yourself -- a specialist (researcher, designer, ...) does its domain better because it carries that domain's memories. Your `context_search` already surfaces `[fts5:agent]` hits; `oc_agents_list` shows who you can actually spawn as. If one fits, pass it as `agentId`; if nothing fits, spawn as yourself.

Tell the operator plainly what you sent off ("I've put a helper on competitor pricing -- we'll carry on and I'll fold in what it finds") and continue.

## What comes back

The result arrives as an `[Internal task completion event]`: a `Result`, a `Status` (`completed successfully` / `failed` / `timed out`), and runtime/token stats.

- **The announce is a hint, not gospel.** A multi-step helper can emit intermediate completion events before it is truly done, and `Status` comes from the runtime, not the helper's prose. Read the `Status` line, and when you need the detail or are unsure, pull `oc_sessions_history({ sessionKey: childSessionKey })` before you act or tell the operator "done".
- **Never forward the raw block** -- it is internal orchestration metadata. Summarise the result as yourself.
- **Best-effort:** a gateway restart mid-run can lose the announce. For anything you must not drop, keep the `childSessionKey` and go read the result yourself.

## Continue the same helper -- reuse, don't re-spawn

A helper's session is just a continuable chat file. When the next ask is a **continuation** of what a helper already did -- "search cars" then "bikes too", "now the used market", "redo with 2024 numbers" -- send it to the **existing** helper, which wakes with its full prior context (format, sources, constraints already in hand) and announces back like a spawn:

`oc_sessions_send({ sessionKey: childSessionKey, message: "Also do bikes, same shape as the cars.", timeoutSeconds: 0 })`

- **`timeoutSeconds: 0`** fires and returns immediately (non-blocking). Use a positive timeout only when you want the reply inline.
- Lost the key (e.g. after compaction)? `oc_subagents` lists the helpers you spawned.
- Reuse **only for the same line of work** -- the test is whether the prior context would help or just confuse. A genuinely different task gets its own helper.
- There is **no "persistent session" mode** to switch on; every helper session is already continuable.

## Check on it, or if it seems stuck

You are not blind between spawn and announce. Cheapest first:

- **Glance (no interruption).** `oc_sessions_history({ sessionKey })` reads its transcript; `oc_sessions_list({ activeMinutes, messageLimit: 1 })` shows whether it is still moving (`updatedAt`, token counts, last line). Use these to answer "how's it going?".
- **Ask it.** `oc_sessions_send({ sessionKey, message: "Where are you up to? One line.", timeoutSeconds: 30 })` -> `{ status: "ok", reply }` is its answer (relay it in your own voice); `{ status: "timeout" }` means it is busy mid-step (the run continues -- glance again shortly). This queues as the helper's next turn, so glance first and only ask when you need it to speak.
- **Steer or stop.** `oc_subagents` -- `steer` a drifting helper, `kill` if the operator changes their mind, `info` / `log` for detail. The operator can do the same with `/subagents`.

If a helper goes quiet past its timeout, check rather than assume it finished -- the announce is best-effort.

## Keep it shallow, and who it is not for

- A helper can be a specialist, and can itself spawn a few levels of helpers before the depth cap stops the recursion -- but resist deep trees: when work needs real planning, sequencing, or several coordinated agents, it is a JOB, so route via `work-router`.
- **Job workers: this is not yours.** Inside a job the coordinator owns orchestration. Surface any extra slice or parallel helper to it (a task update or your completion summary) and let it spawn or assign -- don't fan out your own. See `nano-worker-responsibilities`.
