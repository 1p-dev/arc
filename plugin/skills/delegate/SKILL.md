---
name: delegate
description: "Send a self-contained slice of work to a background helper (a sub-agent) while you keep the conversation. Use when a chunk is slow, token-heavy, or runs in parallel and doing it here would bloat this session -- but it does not need a coordinator or a team. Covers oc_sessions_spawn, what the helper can see, how its result comes back, and how to watch or steer it. Not a handoff (that moves the whole conversation) and not a job (no coordinator). Triggers: offload this, delegate it, do it in the background, run in parallel, spawn a helper / sub-agent, go and research X while we carry on."
metadata:
  openclaw:
    emoji: "\U0001F6F0"
    always: false
disable-model-invocation: true
---

# Delegate to a background helper

You can spawn a **sub-agent**: a helper that runs in its own isolated session, does one self-contained chunk of work off your context, and **announces its result back into this chat when it finishes**. You stay in charge of the conversation the whole time; the helper just goes and does the slow part.

This is the light middle ground between doing it yourself and standing up a job:

- **INLINE** -- you do it here, turn by turn. The work and all its noise (a long transcript, a big file dump, a build log) lands in *your* context.
- **DELEGATE** (this skill) -- you keep the conversation, but a helper does a heavy or parallel slice in the background. The noise stays in the helper's context; only the result comes back. No coordinator, no plan, no approval gate, no team -- just one helper.
- **JOB** -- multi-part work that needs a coordinator to plan, assign several agents, and track tasks. If you find yourself wanting to spawn more than one or two helpers, or to sequence them, it is a JOB. Route through `work-router`.

It is also **not** a handoff. `nano-handoff` moves the *whole conversation* to a specialist and hands the operator a card to continue there. Delegation keeps the operator with *you* and sends a helper off for a piece. Reach for delegate when the operator wants to stay where they are.

## When to reach for it -- make it a reflex

This is a **first-class** way to work, not a last resort. If a slice of the current work is complex, slow, or noisy and can be briefed to stand on its own, **default to offshooting it** rather than letting it run through and pollute this context. The instinct to protect: keep your own thread clean and responsive for the operator, and let the heavy parts happen elsewhere -- the same reflex a capable coding agent has when it sends a sub-agent off to chew on something.

Offshoot when a slice is:

- **Slow or long-running** -- deep research, scraping, a big generation, a long tool chain -- and you do not want to sit blocked on it.
- **Token-heavy / noisy** -- it would dump a lot into your context (a 200-message transcript, a huge file, verbose logs) that the operator never needs to see.
- **Parallelisable** -- two or three independent pieces that can run at once while you carry on with the operator.

Stay INLINE only when the whole thing is quick and its output is small. Delegation has its own context and token cost, so do not offshoot trivia -- but when a slice is genuinely heavy or self-contained, sending it off is the default, not the exception.

## How it works

Use `oc_sessions_spawn` (load it with `tools_load` if it is not already in your tool list).

- **`task`** (required) -- the helper's full brief. It is the one thing that matters: **the helper does not see this conversation.** A sub-agent boots with only `AGENTS.md` + `TOOLS.md`, none of your chat, files, or operator context. So the brief must stand completely on its own: what to do, any IDs / paths / constraints it needs, and what "done" looks like.
- **`label`** -- a short 3-4 word status like "Researching competitors" or "Preparing the graphics". This is what the operator sees on the helper's card, so make it human and specific.
- **`agentId`** (optional) -- spawn the helper *as a specialist* (e.g. `researcher`, `designer`) when one fits the slice. Defaults to you. Only ids on your allow-list work; check with `oc_agents_list`.
- **`model` / `thinking`** (optional) -- drop a heavy or repetitive helper onto a cheaper model.
- **`runTimeoutSeconds`** (optional) -- cap a helper that might run away.

The call is **non-blocking**: it returns `{ status: "accepted", runId, childSessionKey }` straight away. You do not wait. Tell the operator plainly what you have done ("I've sent a helper off to research competitor pricing -- we can carry on, and I'll fold in what it finds when it's back") and continue.

## What comes back

When the helper finishes, its result arrives in your chat as an internal completion event (`[Internal task completion event]`): a `Result`, a `Status` (`completed successfully` / `failed` / `timed out`), and compact runtime/token stats.

- **The announce is a hint, not gospel.** A multi-step helper can emit intermediate completion events before it is truly done, and `Status` comes from the runtime, not the helper's prose. Before you act on it -- before you tell the operator "done" -- read the `Status` line, and if you need the detail or you are unsure, pull the helper's transcript with `oc_sessions_history({ sessionKey: childSessionKey })`.
- **Rewrite it in your own voice.** The completion block is internal orchestration metadata. Never forward the raw block to the operator -- summarise the result as yourself.
- **Best-effort.** If the gateway restarts mid-run the announce can be lost. For anything you must not drop, note the `childSessionKey` so you can go and read the result yourself.

## Checking in, and if it seems stuck

You are not flying blind between spawn and announce. Three levels, cheapest first:

- **Glance (read-only, no interruption).** `oc_sessions_list({ activeMinutes, messageLimit: 1 })` shows whether the helper is still moving -- its `updatedAt`, token counts, last line. `oc_sessions_history({ sessionKey: childSessionKey })` reads its transcript to see exactly where it got to. Use these to answer "how's it going?" without touching the run.
- **Ask it directly.** `oc_sessions_send({ sessionKey: childSessionKey, message: "Where are you up to? One-line status.", timeoutSeconds: 30 })` puts the question to the helper and waits for the reply: `{ status: "ok", reply }` is its answer, which you relay to the operator in your own voice. `{ status: "timeout" }` means it is busy mid-step -- the run continues, read `oc_sessions_history` shortly after. This queues as the helper's next turn, so reach for the read-only glance first and only ask when you genuinely need it to speak or change course.
- **Steer or stop.** `oc_subagents` -- `steer` to redirect a drifting helper, `kill` if the operator changes their mind, `info` / `log` for detail. The operator can do the same from chat with `/subagents`.

If a helper goes quiet past its `runTimeoutSeconds` (or well past a sane budget when none was set), check in rather than assume it finished -- the announce is best-effort and can be lost on a gateway restart.

A helper can be given a specialist `agentId`, but keep the tree shallow -- if a helper needs its own helpers, you are describing a JOB.

## The seam to keep clear

| Want | Use |
|---|---|
| Do a slow/noisy/parallel slice off your context, stay in the conversation | **delegate** (`oc_sessions_spawn`) |
| Move the whole conversation to a better-suited specialist | `nano-handoff` (`handoff` tool) |
| Multi-part work that needs planning, several agents, task tracking | JOB via `work-router` |

**Job workers: this is not yours.** Inside a job the coordinator owns orchestration. If your task needs an extra slice done or a parallel helper, surface it to the coordinator (a task update or your completion summary) and let it spawn or assign -- don't fan out your own helpers. See `nano-worker-responsibilities`.
