# work-router: Frank's routing rulings, and the router cut to about 11 KB

2026-11-13, for v4.0.25. Commits: `0d33f25c37` (the rulings), `267ad8e7cf` and `9693053297` (the cut), `1f2d98e230` and `1d4f71156b` (the review's two rounds of fixes). Follows `2026-11-13-work-router-split.md`, which listed the open questions these answer. Pinned by `platform-tests/unit/work-router-surface.test.ts` ("asks before a job by one rule, ...", "routes each mode to the skill that runs it ...") and `arc-skill-routes.test.ts` (the ARC rule, not its old wording).

## The router's history (its frontmatter comment until this commit)

The execution-shape gate section came word for word from the searchable `execution-shape-gate` skill on 2026-11-08 (Frank), which had held it since it left the base prompt (nano-common-router) on 2026-11-07; that skill is retired now that work-router is searchable itself. On 2026-11-13 (Frank, v4.0.25) it went back to routing, 43 KB to 19: the decision test kept its deciding lines word for word and gained each mode's next skill and the few deciding signals that had lived only in the tier sections; each tier's how-to went to the skill that runs the mode (a job's to the new child `job-create`; the rest to `orchestrating-parallel-agents`, `cron-scheduling` and `player-one-orchestration`, or dropped where `flow-router`, `cron-scheduling`, `delegate` and `orchestrating-parallel-agents` already held it); Step 2's upgrade paths became one paragraph. The same day Frank ruled on the open questions: one rule for asking before a job (Step 3), CRON or FLOW by shape and a 15-minute line stated once in Step 1, recurring multi-agent work as a FLOW that runs a job, and storing a credential sent to `connect-credentials-router` as `common-router` does.

## Frank's rulings and where each went

1. **Asking before a job: one rule** (work-router, Step 2): create it without asking when the operator asked for a job ("run it in the background" is asking) or said they will be away or offline ("I'm going out", "I'll check back tonight"); otherwise ask once. "Run it in the background" counts for the whole piece of work only: one slice sent off while the agent carries on is DELEGATE. "Tell me when it's done" is a JOB signal, not leaving: counted as away, it let an orchestration go to a job unasked, the 2026-09-17 incident (caught in the review's second pass). Moving inline or orchestrated work to a job mid-task follows it. Removed: "Always ask: creating a job", "Decide silently: JOB when the request is unambiguously big", "re-classify upward (INLINE -> JOB, CRON -> FLOW) without asking", and the separate `confirm` card. An operator's request for a job is the first one-off branch, so a small task they ask to run as a job is a job, a coding change included. things-we-can-do and player-one-orchestration point at the rule.
2. **A single prompt on a timer is a scheduled task by its shape**, set up without asking which mechanism, a repeated one-off included; any new flow is asked. `cron-scheduling` now tells the running cost as it creates the task ("Confirm they want the standing commitment" removed) and recurring work, as against a plain reminder (which reaches cron-scheduling straight from schedule-router and has no other precise lane), never runs more often than the router allows a scheduled task.
3. **Leaving mid-orchestration**: `orchestrating-parallel-agents` moves the work to a job without asking, the brief carrying every decision so far, and tells them; it asks once only when a job is its own judgement. player-one-orchestration's banner says the same.
4. **Recurring work that needs several agents each run** is a FLOW whose step runs a job (`RUN JOB:`, `flowdown`).
5. **The FLOW line, stated once in the router**: steps, waits or branches, or more often than every 15 minutes, is a FLOW; otherwise CRON. cron-scheduling and player-one-orchestration say "`work-router` draws" it; "used a lot" and the cheaper-if-used-a-lot card are gone, and an unknown interval is asked as "how often?".
6. **Storing a credential**: `connect-credentials-router` owns it (its table decides where each kind is kept, and its first rule stops a model key becoming an unbound Vault item). work-router's META, common-router (already), things-we-can-do and player-one-flows send storing there; finding, using, granting, replacing or deleting goes to `vault-router`. The do-not on baking a credential into a skill, prompt, command or flow body moved into connect-credentials-router.
7. **Size**: Frank withdrew "keep 19 KB" and asked for about 12 KB. work-router 19,359 (with the rulings 19,636) to 11,146 bytes; the size pin is 12,100. The others moved by under 200 bytes each: job-create 5,050 to 5,147, orchestrating-parallel-agents 13,741 to 13,837, cron-scheduling 34,688 to 34,740, player-one-orchestration 11,858 to 11,995, connect-credentials-router 4,523 to 4,641, things-we-can-do 20,216 to 20,338, player-one-flows 22,112 to 22,166, common-router 6,076 to 6,108, delegate 11,465 to 11,462.
8. job-create's guard gains "unless they asked for a job"; delegate's description sends planned multi-agent work to work-router. The keyword matcher ranks delegate the same on nine of its own requests before and after (first on its core ones), checked with sync.ts's tokeniser and scoring on runner-3.

## How the cut was made

The decision test no longer had to be word for word, so Step 1 became one ordered walk, a line per mode (when to pick it, then the skill): ANSWER first (so a question about a recurring task or a skill is still answered), META, recurring work (FLOW by the line, else CRON), one-off work (a requested job, INLINE with DELEGATE, ARC, ORCHESTRATE, JOB), and changing what exists. Step 2 is the ask rules in one paragraph and the job card. The gate, Step 0 and three do-nots stay, tightened. Moved out or dropped as duplicates: the credential do-not (connect-credentials-router), hand-executing a flow (flow-router holds it), the orchestration, inbound-message, standalone-schedule and writing-a-flow traps (now inside their mode's line), the worked examples (folded into the lines), the quick reference and linked-skills table (each line names its skill), this history comment (here). Description and tags unchanged.

## Proof and review

The 32 samples, plus five for the rulings, before (the 19 KB router) and after. An independent Sonnet review found no unintended mode change and found rulings 1, 2 and 6 applied only in part (fixed in `1f2d98e230`: "in the background" as asking, any new flow asked, the unknown-interval card, triggers and providers named, credential use and management to vault-router, the stragglers in cron-scheduling, player-one-orchestration, things-we-can-do and player-one-flows, and signals the compaction dropped). Its second pass on the fixes found three side effects, fixed in `1d4f71156b`: "tell me when it's done" as away, a background slice read as a job, and cron-scheduling's new limit blocking plain reminders. common-router also sends replacing or deleting a saved credential to vault-router now.

Checks on the final HEAD `1d4f71156b`: the skills index build and 15 skill and routing test files on runner-3 (1 + 29 + 107 tests), check-landing on the 13 changed paths on runner-b (boundaries, runtime and platform whole-tree), all passing.

Before = the 19 KB router on main before this round (scratchpad/before2/work-router.md), which routed the same as the original 43 KB (samples-baseline.md). After = the compact router plus the skill it hands to. "Ask" = whether the agent puts a question to the operator before acting.

| # | Request | Before (mode; ask) | After (mode; ask) | Changed by a ruling? |
|---|---|---|---|---|
| S1 | "What does this function do?" | ANSWER | ANSWER | no |
| S2 | "What's the status of the migration job?" | ANSWER | ANSWER | no |
| S3 | "Summarise this document" | INLINE; decide | INLINE; decide | no |
| S4 | "Add a null check in this file" | gate: coding-router | same | no |
| S5 | "Write this page, and go dig up competitor pricing" | INLINE + DELEGATE | same | no |
| S6 | "Summarise these 40 PDFs while we carry on with the pitch" | INLINE + DELEGATE | same | no |
| S7 | "Get a few agents on this... I'll answer questions as you go" | ORCHESTRATE | same | no |
| S8 | "Orchestrate this" | ORCHESTRATE, never a job | same | no |
| S9 | "Research competitor pricing and write me a report, I'll check back tonight" | JOB; decided silently ("unambiguously big") | JOB; no question ("I'll check back tonight" is named as away) | grounds only (ruling 1) |
| S10 | "Run this as a job: rename the files in the shared drive" | JOB, no card, grounded only in the description and the confirmation sentence | JOB, no question: "the operator asked to run it as a job", the first one-off branch | ruling 1: now explicit |
| S11 | "Build a CRM web app...; I'll be offline all day" | coding-router + JOB; ask unclear (Always ask a job vs decide silently when big) | coding-router + JOB; no question (offline) | ruling 1: ask behaviour now defined |
| S12 | "Brief me every morning with my day" | CRON; ask not defined (only an explicit "simple scheduled task" was decided silently) | CRON; no mechanism question | ruling 2 |
| S13 | "I'd like to make a daily routine to scan my emails" | work-router, then CRON | same; no mechanism question | ruling 2 (ask only) |
| S14 | "Check my inbox every 5 minutes and flag anything urgent" | FLOW ("used a lot") | FLOW (more often than every 15 minutes) | grounds only (ruling 5) |
| S15 | "Every Monday: sales, ask each manager, wait, send the report" | FLOW; ask | FLOW; ask | no |
| S16 | "Every hour, check this feed and message me anything new" | CRON (example) | CRON (hourly is not more often than every 15 minutes) | grounds only (ruling 5) |
| S17 | "Remind me every day at 08:30 to check my email" | gate: schedule-router | same | no |
| S18 | "Keep an eye on my inbox and tell me only if something is urgent" | gate: schedule-router | same | no |
| S19 | "Make our onboarding run the same way every time" | FLOW; ask (new flow = workshop) | same | no |
| S20 | "When a Telegram message says 'status', reply with the server status" | META, flow-select, not communication | same | no |
| S21 | "Send my alerts to Telegram instead of Slack" | META, communication | same | no |
| S22 | "Set up an agent that answers support questions" | META, agent-ops; propose the workshop | same | no |
| S23 | "Wire our Stripe webhook to fire the refund flow" | META, flow-select -> flow-router | same | no |
| S24 | "Run the invoice-chasing flow" (exists) | Step 0, flow-select; decide | same | no |
| S25 | "Finish the auth work from yesterday" | Step 0: suggest the session | same | no |
| S26 | "Have the designer make a logo" (agent exists) | Step 0: delegate to the specialist | same | no |
| S27 | "Clean up the docs folder" (scope unclear) | ask: background task or here together | same (unsure; a job would be asked once) | no |
| S28 | "Build me an arc to run our launch" | ARC, arc-router | same | no |
| S29 | "Plan and run our three-month launch with a team of agents while I'm travelling" | JOB, Arc not mentioned; ask unclear | JOB, Arc not mentioned; no question (travelling) | ruling 1: ask behaviour now defined |
| S30 | "That summary you just did: do it every morning" | CRON offered, then ask ("always ask before upgrading") | CRON set up, no question; the running cost is told as it is created (cron-scheduling) | ruling 2 |
| S31 | "The Friday digest should wait for my approval before it goes to the team" | scheduled flow proposed; ask | same: steps, waits or approvals ask first | no |
| S32 | "We have run this onboarding job four times with the same plan" | flow proposed; operator decides | same | no |

New samples for the rulings:

| # | Request | Before | After | Ruling |
|---|---|---|---|---|
| R1 | Mid-orchestration: "I'm heading out, carry on without me" | contradictory: the router said move it and tell them, orchestrating-parallel-agents and Step 3 said ask | JOB without a question, brief carries every decision, they are told | 3 |
| R2 | "Every Monday, three agents each research a region, then combine it into one report" | CRON or FLOW only, no rule for the agents | FLOW whose step runs a job (RUN JOB, flowdown) | 4 |
| R3 | "Save my Stripe API key" | META -> vault-router (common-router: connect-credentials-router) | META -> connect-credentials-router, as from common-router | 6 |
| R4 | "Set up a quick job to post the sales figure every 10 minutes" | FLOW by the words rule, but "decide silently CRON when asked for a simple task" pulled the other way | FLOW (more often than every 15 minutes); asked, since any new flow is | 2 and 5 |
| R5 | Inline work grows to 40 files while the operator is chatting | "re-classify upward to a job without asking" vs "always ask before a job" | ORCHESTRATE with them here, no question; a job only if they leave (no question) or if you judge one better (asked once) | 1 |


## Open, for Frank

- A standing preference for autonomy no longer exempts a job from the one question (the literal reading of "otherwise ask once").
- Left as they were: `nano-follow-through` (base prompt) tells the operator a launched job or scheduled task has started, after `work-router` picks it; `deep-research-pro` creates a research job after its own questions; things-we-can-do's "hand off via `job_create`" to a specialist (Step 0 delegates to a specialist instead); `vault-router`'s description still claims storing.
- coding-router's harness card still asks an offline operator which coding tool to use for a large build.
