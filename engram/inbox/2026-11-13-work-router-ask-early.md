# work-router: no question when the operator asked for a job, and any question first, before the work

2026-11-13, for v4.0.25. Frank, answering whether a standing "get on with it" exempts a job: "yes, and if you've just asked for the job then it shouldnt ask - it's only when it's not sure and suggested it itself - but dont have it appear after a long thinking process ... if not sure it should be asked early and upfront". Commits: `bb67016920`, `0d6ef05a0e`, `3e77c7270b`. Follows `2026-11-13-work-router-rulings-and-cut.md`.

## The rule and where it lives

- **work-router, Step 2.** "**The job rule:** no question when the operator asked for a job (\"run it in the background\" is asking, for the whole piece of work; one slice sent off while you carry on is DELEGATE), said they will be away or offline, or has a standing \"just get on with it\" for this kind of work: create it. Ask only when the job is your own suggestion and you are not sure." Orchestration they asked you to lead stays with you unless they leave. "**Ask early:** a question is the first thing in your reply, before any long thinking, research or work; if you cannot tell yet, ask at once. Never work for a while and then stop to ask." It covers every question in Step 2 (a job, a new flow, how often a task runs); a move to a job found mid-work is asked the moment it is seen; an unknown interval with the operator away takes the least frequent schedule that works, said so. Removed: "(a job still follows its rule)". Router 11,146 to 11,460 bytes, under the 12,100 pin, the objective and Step 0's opening trimmed to pay for most of it.
- **orchestrating-parallel-agents and player-one-orchestration**: the agent's own case for a job is asked the moment it sees it, not after a stretch of work; a standing "get on with it" means keep leading the orchestration here, never a job unasked (a review catch: read the other way it reopens the 2026-09-17 incident).
- **job-create** points at the rule and its timing; a research brief carries the operator's answers or the defaults chosen.
- **deep-research-pro**: step 1's questions come in the first reply, before any searching, with the background question beside them only when the job is its own unsure suggestion; an operator who asked for a job, is away or said get on with it gets no questions, and the defaults go in the brief (before, an away operator was asked goal and angle and came back to nothing).
- **nano-follow-through** (base prompt): "Be resourceful before asking what you can find yourself (read the file, check the context, search), and ask if stuck. A decision only the operator can make is asked the moment you see it, never after a long stretch of work." 4,904 to 4,999 bytes.

## Samples (job-asking ones and four new)

Before = the router on main before this round (scratchpad/before3/work-router.md). After = the new text plus the skill it hands to. Modes are unchanged; only whether and when the agent asks.

| # | Request | Before (mode; ask) | After (mode; ask) |
|---|---|---|---|
| S9 | "Research competitor pricing and write me a report, I'll check back tonight" | JOB; no job question (away), but deep-research-pro still asked its step-1 questions, to an operator who had gone | JOB; no question at all: deep-research-pro skips step 1 for an operator who is away and states its defaults in the brief |
| S10 | "Run this as a job: rename the files in the shared drive" | JOB; no question (asked for) | same |
| S11 | "Build a CRM web app...; I'll be offline all day" | coding-router + JOB; no job question (offline); coding-router's harness card still waits | same (coding-router belongs to the projects-skills lane) |
| S27 | "Clean up the docs folder" (scope unclear) | ask: background task or here together | ask, as the first thing in the first reply, before looking through the folder |
| S29 | "Plan and run our three-month launch with a team of agents while I'm travelling" | JOB; no question | same |
| R1 | Mid-orchestration: "I'm heading out, carry on without me" | JOB, no question, brief carries every decision | same |
| R5 | Inline work grows to 40 files while the operator is chatting | ORCHESTRATE; a job only on leaving (no question) or on the agent's judgement (asked once) | same, and the agent's job question is asked the moment it sees the size, not at the end of the turn |
| U1 (new) | Operator: "Our docs are a mess, can you sort them out?" The agent cannot tell whether it is an afternoon of unattended work or a quick tidy | before: ask once, at no stated time; an agent could survey the docs first and ask at the end | after: asks in its first reply, before reading the docs: "Want me to run this as a background task, or do this here together?" |
| U2 (new) | Operator's notes say "for research, just get on with it, don't ask"; request: "Find out what the EU AI Act requires of us and write it up", nothing said about being here or away | before: two modes fit, so ask; and a job still asked once ("a job still follows its rule") | after: no question; the agent picks (a job, its suggestion), since the standing preference covers this kind of work. With the operator steering or having asked to orchestrate, it stays ORCHESTRATE: the preference removes the question, not the orchestration |
| U3 (new) | "Do a deep-dive report on battery recycling startups" (no away words, unclear whether they will stay) | before: deep-research-pro asked step 1's goal and angle, then decided on a job after the answers, possibly asking again | after: one first reply with step 1's questions and, as the job is the agent's own unsure suggestion, the background-task question beside them; no searching before it |
| U4 (new) | "Run this in the background: summarise these 40 PDFs while we keep working on the pitch" | DELEGATE (one slice), no question | same |


## Review and checks

A short independent Sonnet review found the first commit split a test-pinned clause in player-one-orchestration and let a standing "get on with it" turn an orchestration into a job, left deep-research-pro questioning an away operator, and gave nano-follow-through a list that contradicted the router; all fixed in `0d6ef05a0e`, and its two remaining nits in `3e77c7270b`. Checks: the skills index build and nine skill and routing test files on runner-4 (13 + 97 tests) and check-landing on the seven paths (boundaries, runtime and platform whole-tree), both on the tested commit before the rebase; after the rebase, which brought in the projects-skills lane's new pins in work-router-surface and arc-skill-routes, those files with nano-common-router and base-prompt-split-jobs-saving pass on the pushed head (62 tests, runner-4).

## Done by the projects-skills lane

coding-router now picks a harness itself for an operator who is away or offline and says which (sample S11 has no question left); vault-router's description no longer claims storing; things-we-can-do delegates to a specialist instead of creating a job.
