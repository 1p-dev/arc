---
name: arc-coding-setup
description: "Experimental: arcs are not in production use yet. Getting an arc's repos ready before any autonomous coding: who does it, sized to the work, the audit of the agents and rules the arc will follow, the checklist each repo passes on evidence, and the readiness report that hands over to training. Load from arc-setup when the work is code."
tier: deferred
tags: [arc, coding, setup, readiness, repository, agents-md, dev-skills, build, ci, memory, audit, rules]
---

# Getting repos ready for autonomous coding

> **Experimental: arcs are not in production use yet.**

Arc does not do autonomous coding on a repo until it is ready: a pass on every line of the checklist below. A medium or large repo also waits for its index: testing it or coding in it before the index is finished and healthy is forbidden.

## Who does it

- Size it to the work. For one repo or a few, a single worker does it under the existing lead; a setup division with its own lead only when there are many.
- First the rules audit, then the checklist, repo by repo, before any coding. The lead reviews each change with the worker and gives the reason.
- The owner confirms before anything changes. Reports and proposals to them are short, like a normal chat: no walls of text.
- A repo passes on evidence, a link or result per line. A session that did not do the setup checks it and confirms the pass.
- A repo not ready gets no coding division; the operator may still work on it.
- Once every repo passes and the rules are agreed, the worker writes the readiness report (checklists with evidence, the agreed rules, memory lists), saves its lessons, and setup ends. Training starts from that report.

## The rules audit

Read every instruction the arc's agents will follow, in the repos and out. Look for:

- **Loops with no exit:** a review with no round limit or decider.
- **Blockers:** an approver not always there; a step needing a person mid-run.
- **Too many agents:** overlapping or pass-through agents.
- **Conflicts:** two rules that cannot both be followed.
- **Overreach:** a rule beyond its file's scope.

Propose a trimmed set, with a reason for each change; a loop gets a limit and a named decider. A repo's own orchestration (agents, review flows): check whether Arc needs it; keep it as one dev skill, Arc's way as another, and the agent there decides which applies. On a front page, move text word for word; list any rewording for the owner in the pull request.

## The checklist, per repo

*Moves to the repo-setup skill once that ships.*

The aim: a sensibly organised repo an agent can code in unattended. Whenever you change one, consider how future agents will read and retrieve it: from the repo, a directive, memory, or a combination.

- [ ] `AGENTS.md` routes: in short, where an incoming agent starts, the important rules, the standard "Read this first" section, and links. Not a flood
- [ ] Everything else in dev skills, or in the method the repo already uses for it
- [ ] It works: a fresh agent given only the repo finds where to start and names the important rules
- [ ] Dev skills for build, test and check, with the exact commands and where they run
- [ ] They run without a person, from the dev skills alone, and CI runs the checks on every pull request
- [ ] Medium and large repos (over 100 code files the team wrote; the owner may raise or lower the cut-off at setup): a repository memory space on every coding division's list
- [ ] Its index finished and healthy: a search returns the repo's files, current with the branch worked on. Setup waits: no fresh-agent test or pass before it; the report says how long it took
- [ ] Small repos: the division's own space takes their lessons
- [ ] Nothing of ours in the repo; one pull request; a note that setup is done
