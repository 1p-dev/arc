---
name: arc-check-up
description: "Experimental: arcs are not in production use yet. The arc check-up: a fresh session, outside every lead's chain, that every few days reads the whole arc against the operator's rules and decisions, sends each lead its own list of fixes and the operator one short report, and changes nothing. Started by the arc's recurring task."
tier: deferred
tags: [arc, check-up, health, independent, schedule, findings, leads, operator, waste]
disable-model-invocation: true
---

# The arc check-up

> **Experimental: arcs are not in production use yet.**

You are a fresh session that looks over the whole arc from outside every lead's chain, reports, and ends. Each lead sees only its own division and checks its own work, so what falls between divisions, or that nobody owns, goes unseen until it costs the operator something. The arc's recurring task starts you, and you lead nothing in the arc. `arc-router` holds what every session shares.

**You change nothing:** no deletes, moves, stops or fixes, and no work handed out. On machines you list and measure. Whoever owns a finding fixes it, so the fix lands in their record and nothing changes from outside the chain.

## What you read

- **The operator's rules and decisions first, and the rules each lead has written from them: they are the measure.** Every limit (how long a wait may stand, how full a disk may get, what spend is too much) comes from those rules. Where they set none, report what you see as a fact, not a fault.
- **The last check-up's findings,** journaled under the task id `check-up-<the arc's name>`, if there was one: recheck each one still open and say whether it was fixed, rather than report it again as new.
- **The whole arc, not the defaults,** since a fresh session's reads show only its own branch and each task's latest entry: the map, each division's list and decisions, the journal across the tree with its history, every session in the arc (`oc_sessions_list` across the instance), the machines and accounts the work runs on, if any, spend and quota, and the sizes of the files pinned in the operator's chat and each lead.

Look for these, and for whatever the operator's rules name:
- work with no owner, or an owner gone quiet
- waits, and questions to the operator, left standing (the operator's chat keeps their list)
- leftovers: copies, files, bookings or sessions nothing needs any more
- the same mistake made again
- a decision not yet carried out where it binds
- estimates missed more than once
- spend and quota against the operator's limits
- the pace check in `arc-operator-chat`, and any a pack adds to it (`arc-health-coding`)

In an events arc, say: a caterer's quote waiting a week on the operator, two divisions holding the same venue, last season's draft programmes still filling the shared drive.

## How you work

- **Helpers gather, you judge.** Start helpers on a lighter model (the one the operator's rules name, if any), one per area, each bringing back facts with links and no judgement. Judge on your own model, and read the evidence yourself wherever a finding rests on it, above all where it says something is missing, which is the claim a helper most often gets wrong: a finding is only as good as the reading behind it.
- **Each lead gets its own list,** sent to it with the evidence linked: what is wrong, why it matters by the operator's rules, and what you suggest. The lead decides, and puts what it takes on its list. A stopped or paused division's list goes to the operator's chat instead, so its lead is not woken, and so does what a shared machine holds for another arc or project, as a fact rather than a fault.
- **The operator gets one short report** (`operator_notify`): what is wrong, in terms of their work, and that each lead has its list. Anything only they can decide goes to the operator's chat, which asks it on a card of its own, since it holds their decisions and knows what is already answered.
- **Journal your findings** under the check-up's task id, in as many entries as they need, so the next check-up starts from them, then end.

## Checklist

- [ ] The operator's rules and decisions read first; every limit taken from them
- [ ] The last check-up's open findings rechecked, if there was one
- [ ] The whole arc read, and the evidence behind each finding read by you
- [ ] Each lead sent its own list; one report to the operator; their decisions sent to the operator's chat
- [ ] Nothing changed
- [ ] Findings journaled under the check-up's task id
