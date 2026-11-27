---
name: arc-coding-setup
description: "Experimental: arcs are not in production use yet. Getting an arc's repos ready before any autonomous coding: the setup division that comes first, the audit of the agents and rules the arc will follow, the checklist each repo passes on evidence, and the readiness report that hands over to training. Load from arc-setup when the work is code."
tier: deferred
tags: [arc, coding, setup, readiness, repository, agents-md, dev-skills, build, ci, memory, audit, rules]
---

# Getting repos ready for autonomous coding

> **Experimental: arcs are not in production use yet.**

Arc does not do autonomous coding on a repo until it is ready: a pass on every line of the checklist below. Until then, the only coding work an arc starts is getting it ready.

## The setup division

- When an arc involves code, setup starts a setup division before any coding division, to get each repo ready with its owner.
- Keep it small: one lead and one worker, taking the repos one at a time.
- The worker first runs the rules audit, then works through the checklist for each repo.
- The owner confirms before anything changes: one proposal per repo, and one for the arc's agents and rules.
- A repo passes only on evidence: a link or a result for each line. A session that did not do the setup checks it and confirms the pass.
- A repo that is not ready gets no coding division; the operator may still work on it with a person watching.
- When every repo passes and the rules are agreed, the division writes its readiness report (each repo's checklist and evidence, the agreed agents and rules, each division's memory list), saves its lessons and ends. Training starts from that report.

## The rules audit

Read every instruction the arc's agents will follow: the repos' rule files, the operator's harness files, each agent's instructions, the arc's rules and any review set-up. Look for:

- **Loops with no exit:** a review with no round limit or decider; agents waiting on each other.
- **Blockers:** an approver not always there; a step needing a person mid-run.
- **Too many agents:** overlapping jobs, or agents that only pass work along.
- **Conflicts:** two rules that cannot both be followed.
- **Overreach:** a rule beyond its file's scope.
- **Stale lines:** dead links, retired names, tools no longer used.

Propose a trimmed set: which agents stay, merge or go, and each rule kept, moved or dropped, with a reason. A loop gets a limit and a named decider. The owner confirms each change first. On a repo's front page, move text word for word; a rule you would reword or drop is listed for the owner in the pull request.

## The checklist, per repo

*Held here until the general repo-setup skill ships; it then moves there.*

- [ ] `AGENTS.md` a short front page: the standard "Read this first" section, the rules everyone needs, links
- [ ] Each harness the arc uses gets it: a started harness names a rule only `AGENTS.md` holds
- [ ] Dev skills for build, test and check, with the exact commands and where they run
- [ ] They run without a person: a fresh worker runs them from the dev skills alone, and CI runs the checks on every pull request
- [ ] Medium and large repos (more than 100 code files, counting what the team wrote; size is decided once and written into the file): a repository memory space on every coding division's list, found by a search, offered by `save_memory`
- [ ] Small repos: the division's own space takes their lessons
- [ ] Nothing of ours in the repo; one pull request; a note that setup is done
