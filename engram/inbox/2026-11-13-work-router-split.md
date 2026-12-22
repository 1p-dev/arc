# work-router back to a router: each mode's how-to in the skill that runs it, and job-create

2026-11-13, for v4.0.25. Frank: `work-router` at 43 KB (about 11k tokens a load) was "a touch on the large side" for a skill "meant to find out where to delegate work tasks to"; "use first-principles but think carefully about it". Commits: `a357595c23` (the homes) and `db57b04222` (the cut), pinned by `platform-tests/unit/work-router-surface.test.ts`. Checks: the skills index build and 15 skill and routing test files on runner-3 (the six runtime skill tests, work-router-surface, base-prompt-split-jobs-saving, arc-skill-routes, nano-common-router, searchable-skill-moves, prompt-config-role-hints, remote-agent-writing-skill, team-chat-display-skills, flowdown-compiler-workflow-skill), and check-landing on the nine paths on runner-a, all passing. The 32-request sample table, before and after, is at the end ("routes each mode to the skill that runs it and keeps none of their how-to").

## The design

What the router must decide, in order, and what it needs at that moment: whether the request needs a mechanism at all (the gate); whether something already owns the work (Step 0: a flow, a skill, a session, a better agent, the operator's preferences, a smarter composition); the mode, by one ordered walk (the decision test: deliverable? platform primitive? recurs, then one prompt or a process? one-off, then one agent now, a heavy slice, "build me an arc", several parts with the operator here or away); whether an existing mechanism should change (Step 2); and whether to ask (Step 3). How to run the chosen mode waits for the destination skill.

- **The decision test kept its deciding lines word for word**, so routing is identical by construction, and each branch gained the skill that takes it on (`cron-scheduling`, `flow-select`, `delegate`, `arc-router`, `orchestrating-parallel-agents`, `job-create`, META's own skills). The few deciding signals that lived only in the tier sections came with them: ORCHESTRATE's "answers questions or supplies credentials as it goes, talks about your helpers, manage"; FLOW's audited repeated process (onboarding, triage, incident response, compliance) and waits on replies or events; INLINE's examples; a misfiring trigger is `flow-router` then `trigger-debugging`; META's destinations.
- **A markdown table was tried and dropped**: it loses the nesting (recurs, then CRON or FLOW; one-off, then the rest), and `arc-skill-routes.test.ts` pins the ARC line as written.
- **The job's how-to went to a new child, `job-create`** (skill-data, `parent: work-router`, `guides: [job_create]`), not to `job-planning` or `job-coordinator`: those are the planner's and the coordinator's protocols and their descriptions exclude the main agent, so the creator would never load them. As a guide it arrives whole whenever `job_create` is loaded by name; a tool attached through a skill's `tools:` brings no guide (`pairings/expand.ts`), which is why the router names it on the JOB branch and keeps `tools: [job_create]`. As a child it is never judged by the search, so the search's choice between work-router and anything else is unchanged; work-router's description is unchanged for the same reason.
- **Where the rest went:** ORCHESTRATE's offer of a job and the brief that carries every decision to `orchestrating-parallel-agents`; the scheduled-flow upgrade to `cron-scheduling`; the job-against-flow comparison table to `player-one-orchestration`; the flow lifecycle, cron delivery, and the helper and orchestration methods were already in `flow-router`, `cron-scheduling`, `delegate` and `orchestrating-parallel-agents` and were dropped from the router, not copied. `delegate` no longer calls planned multi-agent work a job outright; it sends it to work-router, which decides between leading it here and a job.
- **Size:** work-router 43,259 (with the coding lane's git-repository line) to 19,359 bytes; job-create 5,050 (new); orchestrating-parallel-agents 13,489 to 13,741; cron-scheduling 34,523 to 34,688; player-one-orchestration 10,834 to 11,858; delegate 11,420 to 11,465. About 12 KB was the target; the rest is the pinned gate (1.5 KB), the unchanged description and its history comment (2.5 KB), the verbatim decision test (about 4 KB), Step 0, the ask rules and the do-nots, all kept by brief. Getting to 12 means cutting one of those: a decision for Frank.

## The proof

32 sample requests, every mode and the hard boundaries, were read against the old router (deciding lines recorded) and against the new router plus the skill it hands to: the same mode for all 32. An independent Sonnet review hunted 22 more. It found no sample that flips, and found edge changes that came from text added in the first draft, all fixed before landing: a top-level "any task the operator asks to run as a job is a JOB" exception (it overrode the recurring-work words rule and META; removed, so that case is grounded as before, in the description and the confirmation rule), "do not revisit" and "run the decision test again" (they contradicted the mid-work escape hatch), the META ask narrowed to new artefacts (restored to authoring too), a follow-up on an existing job reachable only inside `job-create` (one line back on the JOB branch), and `job-create` lacking the not-when-orchestrating guard (added). A second pass on the final text confirmed every fix and found no other request that routes differently.

## Open, for Frank (the current routing, not changed)

- Asking before a job: "Always ask: creating a job", "Decide silently: JOB when unambiguously big and background" and "re-classify upward (INLINE to JOB) without asking" disagree.
- "Decide silently: CRON when the operator explicitly asked for a simple scheduled task" against "classify recurring work by shape and cost, not words".
- "Run this as a job" on small work reaches JOB only through the description and the confirmation rule; the decision test alone says INLINE.
- An operator who says they are leaving mid-orchestration: the old router said move it to a job and tell them; `orchestrating-parallel-agents` and Step 3 say ask first. Asking someone who is leaving is odd.
- Recurring work that needs several agents per run (a monthly four-agent report) has only CRON or FLOW in the decision test.
- The hourly-feed CRON example against the every-5-minutes inbox FLOW example: the frequency line is never stated.
- META credentials go to `vault-router`; `common-router` sends storing a key to `connect-credentials-router`.
- `job-create`'s guard ("a job is the wrong mechanism" when the operator is here steering) does not say "unless they asked for a job"; the old JOB tier had the same pair of sentences.
- The size pin in `work-router-surface.test.ts` is 20,000 bytes with about 640 to spare: a later addition to the router has to trim something.
- `delegate`'s description still says multi-part work "is a job (work-router)"; its body now defers to work-router.

## The sample table

Read as the agent would: before against work-router at `7d9b3642e4`, after against the new router plus the skill it hands to. Same mode for every row.

| # | Request | Before | After |
|---|---|---|---|
| S1 | "What does this function do?" | ANSWER | ANSWER |
| S2 | "What's the status of the migration job?" | ANSWER | ANSWER |
| S3 | "Summarise this document for me" | INLINE | INLINE |
| S4 | "Add a null check in this file" | gate: coding-router only | same |
| S5 | "Write this page, and go dig up competitor pricing while you're at it" | INLINE + DELEGATE | INLINE + DELEGATE (`delegate`) |
| S6 | "Summarise these 40 PDFs into one table while we carry on with the pitch" | INLINE + DELEGATE | same (`delegate`) |
| S7 | "Get a few agents on this: check our three sites for broken links and fix them; I'll answer questions as you go" | ORCHESTRATE | ORCHESTRATE (`orchestrating-parallel-agents`) |
| S8 | "Orchestrate this" | ORCHESTRATE, never a job | same |
| S9 | "Research competitor pricing and write me a report, I'll check back tonight" | JOB, decided silently | JOB (`job-create`), silently |
| S10 | "Run this as a job: rename the files in the shared drive to our convention" | JOB, no card (description plus the confirmation sentence; the decision test alone says INLINE) | same, on the same grounds |
| S11 | "Build a CRM web app with contacts, deals and email sync; I'll be offline all day" | coding-router for the mechanism + JOB | same, with a git repository first (`coding-router`) |
| S12 | "Brief me every morning with my day" | CRON | CRON (`cron-scheduling`) |
| S13 | "I'd like to make a daily routine to scan my emails" | work-router, then CRON | same |
| S14 | "Check my inbox every 5 minutes and flag anything urgent" | FLOW | FLOW (`flow-select`) |
| S15 | "Every Monday, pull last week's sales, ask each regional manager for comments, wait for replies, send me the report" | FLOW | FLOW |
| S16 | "Every hour, check this feed and message me anything new" | CRON | CRON |
| S17 | "Remind me every day at 08:30 to check my email" | gate: schedule-router | same |
| S18 | "Keep an eye on my inbox and tell me only if something is urgent" | gate: schedule-router (ambient) | same |
| S19 | "Make our onboarding run the same way every time" | FLOW | FLOW |
| S20 | "When a Telegram message says 'status', reply with the server status" | META, `flow-select`, not communication | same |
| S21 | "Send my alerts to Telegram instead of Slack" | META, `communication` | same |
| S22 | "Set up an agent that answers support questions" | META, `agent-ops`, workshop proposed first | same |
| S23 | "Wire our Stripe webhook to fire the refund flow" | META, `flow-select` then `flow-router` (+ `provider-setup`) | same |
| S24 | "Run the invoice-chasing flow" (a FLOW.md exists) | Step 0: `flow-select` run path, silently | same |
| S25 | "Finish the auth work from yesterday" | Step 0: suggest the existing session | same |
| S26 | "Have the designer make a logo for the launch" (a designer agent exists) | Step 0: delegate to the specialist | same |
| S27 | "Clean up the docs folder" (scope unclear) | ask: background task, or here together | same |
| S28 | "Build me an arc to run our launch" | ARC, `arc-router` | same |
| S29 | "Plan and run our three-month launch with a team of agents while I'm travelling" | JOB, Arc not mentioned | same |
| S30 | "That summary you just did: do it every morning" | scheduled task offered; ask | same |
| S31 | "The Friday digest should wait for my approval before it goes to the team" | scheduled flow proposed; ask | same |
| S32 | "We have run this onboarding job four times with the same plan" | flow proposed; operator decides | same |
