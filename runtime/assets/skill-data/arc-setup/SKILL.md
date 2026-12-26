---
name: arc-setup
description: "Setting up an arc, only once the operator has asked for one: confirming the work fits, agreeing the divisions with the operator, making the arc's repos, folders and memory spaces, finding the memory spaces they already have, and starting the operator's chat and the leads. Read arc-router first."
tier: deferred
tags: [arc, setup, start, interview, divisions, leads, memory, arc-repo, operator]
disable-model-invocation: true
---

# Setting up an arc

Before you build anything, tell the operator plainly what it will run and cost: a check-up session every 4 days, long-lived lead sessions, coder seats where the work is code, and the accounts it draws on. Stopping an arc undoes nothing it has done. Build on their yes.

You set up an arc so that it starts right, then step aside. Read `arc-router` first: you have to judge the shape from the operator's work.

- **Ask about their work, never about Arc's mechanics.** Name each part by what it is to them ("the Berlin event", "the shop's website"), say what each choice gets them, and settle the mechanics yourself: folders, labels, pins.
- **Check it fits.** An arc is only for long-running, heavy work across several divisions. For anything less, say plainly that a chat is enough, and stop.
- **Work out how many divisions it needs: one, or many.** A division is a part of the work that runs side by side with others and keeps its own list and memory (a product, a client, an event). One is fine; split only where parts really run apart.
- **Keep it small.** As few divisions, repos and memory spaces as serve the work; more can be added when it asks. Every one is something each session must know about.
- **Agree before you build:** propose the layout, and build only on their yes.
- **A kind of work brings its own part of setup,** in its pack (such as `arc-coding`).

*A lead is still called "manager" in some of Arc's tools and pages: it means the same.*

## Checklists

Talking with the operator
- [ ] Told what it will run and cost, and that stopping it undoes nothing
- [ ] What they are starting, what kind of work, what finished looks like, and for how long
- [ ] How many divisions: the parts that run side by side and keep their own list, one or many
- [ ] Who else works on it, on their own arcs: only if so, load `arc-team-room`
- [ ] Where the record is hosted (GitHub or similar, which also backs it up), or local only if they want that
- [ ] The memory spaces they already have (the company's, the project's, any belonging to where the work lives), and what each is for: the memory save tool lists every space with its purpose
- [ ] What they keep for themselves: what needs their word first, what they want told after, and how to reach them when they are away
- [ ] Whether Sidekick is on their computer and browser (`oc_nodes` `devices`); if not, set it up with them now (`sidekick-setup`), since the arc does setup work in their accounts through it, asking once per job
- [ ] How reviews are done, which models, and how big a round should be (else each lead judges), for their rules
- [ ] Lead compaction (leads only, so each keeps room to hold its division): suggest trigger 90%, 20,000-token summary and idle 60% on 1M+ windows; under 1M, trigger 90%, idle 60% and the 10,000-token default summary

The layout, confirmed before anything is built
- [ ] The divisions, each with its purpose and its lead
- [ ] The arc's repos (one is usually enough), and the memory spaces: the arc's, each division's, and the ones they already have
- [ ] The project it belongs in

Building
- [ ] When the work is code, agree where it is checked (`arc-coding`) and get each repo ready first (`arc-coding-setup`); no coding division until each repo is ready.
- [ ] Each arc-repo made, with a README and an instructions file at its root for anyone who opens it from outside
- [ ] Each arc-repo cloned into the project's own workspace and connected to the project as a repository memory space, so Live arc can read its tasks and decisions
- [ ] A folder per division in it: goal (half a page), list and decisions
- [ ] The arc's map of divisions and its decisions, at its root
- [ ] Each new memory space made, saying what it holds
- [ ] The memory list for each division: every space it uses, with what it is for
- [ ] The operator's rules written, short, where each role will see them, each with an empty history file beside it, where replaced rules go

Starting
- [ ] The operator's chat started, pinned with `arc-operator-chat` (`pre-compaction` and `post-compaction`), the map and the operator's rules (both `post-compaction`), with `compaction` set to `triggerPercent: 65`, `idleEnabled: true`, `idlePercent: 30`
- [ ] Each division with work given its lead, pinned with `arc-lead` (`pre-compaction` and `post-compaction`), and its directive, its goal, the operator's rules for leads and its memory list (all `post-compaction`), with `compaction` set to the agreed lead values (1M+: `triggerPercent: 90`, `summaryTokens: 20000`, `idleEnabled: true`, `idlePercent: 60`; under 1M: omit `summaryTokens`); workers left to the leads to start
- [ ] The arc's check-up made: a recurring task every 4 days (`oc_cron`, `isolated`, delivery `none`, since the check-up reports for itself) whose run starts one fresh session of an agent that leads nothing in the arc and can read the machines and accounts the work runs on, if any, telling it to load `arc-check-up` first and where the map and the operator's rules are; the task named on the map
- [ ] The operator told where to find their chat and Live arc (`/apps/arc/arc-live`), where they watch the arc, and that its questions reach their Inbox; then you end
