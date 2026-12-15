---
name: arc-coding-setup
description: "Experimental: arcs are not in production use yet. Getting an arc's repos ready before any autonomous coding: who does it, sized to the work, what is missing, the audit of any rules and orchestration, the checklist each repo passes on evidence, and the readiness report that hands over to training. Load from arc-setup when the work is code."
tier: deferred
tags: [arc, coding, setup, readiness, repository, agents-md, dev-skills, build, ci, memory, audit, rules]
---

# Getting repos ready for autonomous coding

> **Experimental: arcs are not in production use yet.**

Arc does not do autonomous coding on a repo until it is ready: a pass on every line of the checklist below. Every repo also waits for its index: testing it or coding in it before the index is finished and healthy is forbidden.

## Who does it

- Size it to the work. For one repo or a few, a single worker does it under the existing lead; a setup division with its own lead only when there are many.
- Before touching any repo, the worker reads every `arc-*` skill, starting from `arc-router` (a harness reads their `SKILL.md` files in Arc's repo), to know how leads, workers, directives and memory will use what it prepares.
- Then, repo by repo and before any coding: what's missing, the rules audit and orchestration where there are any, then the checklist. The lead reviews each change with the worker and gives the reason.
- The owner confirms before anything changes. Keep reports to them short, like a normal chat: no walls of text.
- A repo passes on evidence, a link or result per line. A session that did not do the setup checks it and confirms the pass.
- A repo not ready gets no coding division; the operator may still work on it.
- **Creating a repo:** ask whoever owns indexing (usually Ops) to index it and connect its memory space before any code goes in.
- When every repo passes, the worker writes the readiness report (checklists with evidence, agreed rules, memory lists) and saves its lessons; setup ends. Training starts from that report. Only then, if its context is 70% full or more, the worker compacts: an Arc session with `subagents` `compact`; a harness, which cannot compact itself on demand, by its own automatic compaction.

## What's missing

The main step: most repos have too little for an agent to start from. Look for no README or `AGENTS.md`, and no dev skills for build, test, deploy and the like. List the gaps and propose what to add. If it has little or no test coverage, tell the owner plainly that building it may be the first thing needed, and offer it as the next task before proper coding. It can be long or costly, so they may go ahead without it: the repo can still pass, with a strict warning in its `AGENTS.md` that coverage is thin, so each change must be proved another way and say how. Tell them that until it is fixed they will need to confirm changes by hand.

## The rules audit

Only where there are instructions, in the repos and out. Look for loops with no exit (no round limit or decider), blockers (an approver not always there, a person needed mid-run), too many agents, conflicting rules, and rules beyond their file's scope.

Propose a trimmed set, a reason for each change; a loop gets a limit and a named decider. On a front page, move text word for word; list any rewording for the owner in the pull request.

## Orchestration

Only when a repo has its own (agents, review flows): ask the owner to set it aside as a dev skill for non-Arc agents, or to refine or remove it.

## The checklist, per repo

*Moves to the repo-setup skill once that ships.*

The aim: a sensibly organised repo an agent can code in unattended. Whenever you change one, consider how future agents will read and retrieve it: from the repo, a directive, memory, or a combination.

- [ ] `AGENTS.md` routes, not floods: where an incoming agent starts, the important rules, the standard "Read this first" section, links
- [ ] Everything else in dev skills, or in the method the repo already uses for it
- [ ] It works: a fresh agent given only the repo finds where to start and names the important rules
- [ ] Dev skills for build, test, check and deploy, with the exact commands, that run without a person
- [ ] Checks run before every merge: CI on each pull request, or the repo's own way if it is safe (no person needed, nothing unchecked reaches the main branch). The report says which
- [ ] A repository memory space for every repo, whatever its size, on the pinned memory list of every division that works in it. A repo without one does not pass
- [ ] Its index finished and healthy: a search returns the repo's files, current with the branch worked on. Setup waits: no fresh-agent test or pass before it; the report says how long it took
- [ ] Nothing of ours in the repo; one pull request; a note that setup is done
