---
date: 2026-09-16
topic: Default hinted skills trimmed to names no force-loaded body already points at (main 13 -> 3 rows, about 800 tokens a turn), pinned by a new unit test; the duplication audit of the always-on nano layer; and the first dedupe pass the operator approved (tool retry, delegation, nano-good-citizen retired, player-one-system/heal, nano-misc repeats, no nano body names another nano).
---

# Hint redundancy rule + base-prompt duplication audit

## The rule (now enforced)

A hinted skill is a catalogue row (`## Available Skills`, name + description) the agent pays for on every turn. Main's 13 rows cost about 1,070 tokens a turn because the descriptions are long. A hint earns its row only when nothing the role force-loads already names the skill. If a nano body says "load `schedule-router`", the agent reaches it for free, and the row is duplicate cost.

`platform-tests/unit/skills-hint-redundancy.test.ts` pins this for every role with default hints: no hinted name may be force-loaded for that role, nor appear backticked in any of the role's force-loaded SKILL.md bodies, and every hint must resolve to a bundled skill.

## What changed in `runtime/src/agents/prompt-config/config.ts`

- `COMMON_HINTS` is now `["things-we-can-do", "agent-ops"]`. Dropped: player-one-system (nano-platform-reference, nano-main-identity), user-prompt (nano-main-router, nano-follow-through), skill-learning (nano-loop), fold-api (nano-main-router), playwright and toolbox (nano-common-router), search-index and keiro (never reached the cap and no router names them).
- `main` role hints: `["google-workspace"]` + common. Dropped agent-router (nano-main-router), system-knowledge (nano-main-identity), schedule-router (nano-common-router), web-tools (nano-misc), flow-router / flowdown-tools / cron-scheduling (behind the work-router and schedule-router gates).
- `coordinator`: dropped schedule-router and editing-documents (nano-common-router).
- `flowdown-compiler`: dropped flowdown-compiler-system (already force-loaded) and flowdown-compile-coordinator (named by that core).
- `writer`: dropped editing-documents (nano-common-router). `debugger`: dropped job-debugger (its force-loaded core). Both found by the new test, not by hand.
- Byte pins in `prompt-config-precedence.test.ts` and the main assertion in `prompt-config-role-hints.test.ts` updated.

Verified: main on dev-host has no `prompt-config.json` (searched `~/.openclaw` and `/data/state` to depth 4), so it takes the dynamic defaults and the trim lands on the next deploy. `pnpm tsgo` clean; the seven prompt-config test files pass together.

Kept: `things-we-can-do` only, the META catalogue behind "what can you do". `google-workspace` and `agent-ops` were kept in the first cut, then dropped on the operator's ruling that a bundled platform skill needs no hint: context_search is the first call on every boundary and finds them when the topic comes up. Main's table is one row.

## Duplication audit of the always-on layer (main on dev-host, every turn)

Force-loaded bodies for main total about 76 KB, roughly 19k tokens. Four skills are half of it: nano-loop (3.1k), nano-misc (2.9k), nano-common-router (1.8k), nano-saving-memory (1.6k). Rules with more than one home:

1. Failing-tool / tool-not-found retry: nano-loop §2, nano-tool-naming, and the nano-misc `tools_search` bullet. One home: nano-tool-naming.
2. Skill loading: nano-loop "Skills"/"Tools" paragraphs, nano-skill-loading (half of it is the "why" explanation), nano-misc "DO NOT LOAD nano- SKILLS".
3. Save triggers: nano-loop §3 (about a third of the file) and nano-saving-memory both carry the "offer to make it a skill" rule; nano-follow-through has a third copy of the save route.
4. Delegation: nano-delegate, nano-misc "Anything involving another agent: load delegate", nano-loop "Choose the right agent", nano-team.
5. user_prompt: nano-main-router, nano-follow-through §1, nano-misc provider-key bullet.
6. Platform reference: nano-platform-reference (player-one-system) and nano-main-identity (player-one-system again, plus heal, which nano-common-router also routes).
7. Tool policy self-grant: nano-tool-naming and nano-config-safety.
8. Vault: nano-agent-security last sentence and the nano-misc vault-native bullet both end "Load vault-router".
9. resource-guard: nano-main-router and nano-hosting.
10. Rate limiting / hammering: nano-good-citizen, nano-hosting "Hammering", nano-loop retry rule. nano-good-citizen is fully covered by the other two.
11. Destructive-action confirmation: nano-boundaries and the nano-misc dry-run bullet.
12. `[Team chat: ...]` handling: nano-loop, nano-narration, nano-silent-reply.
13. Acknowledge-before-tool-call (nano-loop) versus narrate-before-tool-call with a skip list (nano-narration): overlapping and slightly contradictory.
14. work-router gate: nano-common-router, nano-jobs, nano-follow-through §2.
15. context_search as first call: nano-loop §1 and nano-main-router "Your memory IS context_search".
16. nano-misc repeats itself: two "operator frustrated -> offer higher thinking level / whoami" bullets; two `[system] time:` bullets; web-ui-pages link rule also in nano-common-router.

Content that is reference, not a per-turn rule, and could move to a loaded skill: nano-loop "Fold paths" and "Deep session inspection" (search-router or tool descriptions); nano-misc timer / exec yieldMs / memoryClass / process-poll bullets (tool descriptions); nano-hosting "Outbound SMTP" and "Datacentre IP" (hosting-router, comms-router); nano-common-router public-addresses bullet (player-one-system); nano-saving-memory "Always-on rules versus searchable memory" section (memory-router); nano-skill-loading "Why" section (cut); nano-follow-through red-flag list (cut to the rule).

`agent-ops` (hinted) duplicates nano-misc (edit over write, workspace paths), nano-config-safety and nano-saving-memory (its whole Memory section), and still describes the old `agent-memory` route.

## First dedupe pass (applied 2026-09-16, operator-approved)

- **Tool-not-found / failing-tool retry** has one home: `nano-tool-naming` (Managing Tools). It gained discovery by `tools_search` (never guess a name; `loaded: true` is not dispatchability; no fake-argument probes) and the "same error twice: STOP, one retry at most" rule. `nano-loop` lost its "Tools." line and its "Never loop on a failing tool" paragraph; `nano-misc` lost its tool-state bullet.
- **Delegation** has one home: `nano-delegate`. `nano-loop` lost "Choose the right agent"; `nano-misc` lost "Anything involving another agent: load delegate" (its "message another agent for the operator yourself" line moved into nano-delegate's How).
- **No nano body names another nano skill any more.** Agents were reading "follow `nano-saving-memory`" as a skill to load (the reason the "DO NOT LOAD nano- SKILLS" guard exists). Every such reference now names the section by its heading: "the Saving memory section", "the Delegate section", "the Jobs section", "your loop", "the Managing Tools section", "the Skill Loading section". Touched: nano-loop (frontmatter description and five body lines), nano-saving-memory, nano-main-router, nano-follow-through, nano-team, nano-worker-responsibilities. Rule to keep: a nano refers to another nano by section heading, never by name.
- **`nano-good-citizen` retired.** Removed from `NANO_BASELINE`, the skill folder deleted, added to `DEPRECATED_FORCE_LOADED_SKILLS` so persisted configs are stripped at runtime and on boot. Its content survives in nano-hosting (Hammering, retries) and nano-silent-reply (group chats). The byte-pin test's baseline copy and the nano-skills concept inventory were updated.
- **player-one-system / heal**: `nano-main-identity` is down to "You are Player One" plus the `system-knowledge` pointer. player-one-system stays in nano-platform-reference, heal in nano-common-router.
- **nano-misc repeats**: the two "operator frustrated / higher thinking level" bullets are one (keeps `whoami`, the ask-first rule, the "dearer model is theirs to ask for" line and the instance-default warning); the two `[system] time:` bullets are one; the "never supply an unconfirmed platform link" guard moved onto nano-common-router's `web-ui-pages` line.

Sizes after the pass (body bytes): nano-loop 12242 -> 11368, nano-misc 11513 -> 10425, nano-main-identity 513 -> 180, nano-good-citizen 741 -> 0, nano-tool-naming 1970 -> 2677 (it absorbed the retry rule). Net about 2.2 KB, roughly 550 tokens a turn, on top of the 800 from the hint trim.

Verified: `pnpm tsgo` clean; skills index rebuilds (418 bundled skills, nano-good-citizen absent); seven prompt-config and skill-bundle unit test files pass together.

## Second pass (applied 2026-09-16, operator decisions)

- **Destructive confirmation**: the dry-run rule (list what would change, act only on a yes to that list, "delete the old stuff" asks for the dry run) moved from nano-misc into `nano-boundaries`, which is in `NANO_BASELINE` so every worker carries it. nano-boundaries lost its vaguer "do not make big data changes without asking" sentence.
- **`[Team chat: ...]` exceptions**: left in place by decision. Each sits where the agent would otherwise misapply its own rule; the tokens are not worth the placement.
- **Acknowledgement**: `nano-narration` owns it. One rule: open every operator turn with a line naming the ask and the first action, then narrate visible calls, pre-flight stays silent. nano-loop's "Acknowledge first, then act" paragraph and its team-chat exception are gone; the exception now rides nano-narration's team-chat line.
- **work-router gate**: `nano-common-router` is the only nano that says to load `work-router`. nano-jobs opens with one orientation line (the Routers section decides, work-router creates) and keeps the restricted-policy line, the nested gate and the events. nano-follow-through path 2 hands the investigation to "the mechanism the Routers section picks".

## Worker layer (applied 2026-09-16)

A worker's every-turn prompt is the shared baseline (about 67 KB, roughly 16.8k tokens after the passes above) plus `nano-worker-responsibilities`, `nano-agent-security` and its force-loaded `job-worker-<domain>` core. Everything trimmed in the baseline reached workers automatically. Worker-only duplication found and removed:

- `nano-worker-responsibilities` carried a full copy of the specialist check (context_search agent and template hits, suggest a swap, `teammate(start)`, template-but-no-agent asks main). `nano-delegate` owns all of it. Its Memory section restated the save route; only the worker-specific sentences stay (tight AGENTS.md, project facts surface in the completion summary). 2005 -> 1313 bytes.
- The five domain cores (`job-worker-code`, `-writing`, `-creative`, `-research`, `-sysadmin`) each ended with a "Plan Update" and a "Learning" section. Both are the job-worker contract's job: `job-worker` (loaded per task; the spawn prompt requires it) has "Update the plan" and "Saving task learnings". The cores' "Learning" also told the worker to write `engram/inbox/job-<jobId>.md` after every task, which contradicts job-worker ("ordinary job closure is not a save trigger") and hardcodes a path the save_memory route forbids. Removed from all five; the cores are domain expertise and working style only. About 750 bytes each, and a coder in an ordinary chat no longer carries job close-out rules every turn.

Still worth a look: `job-debugger` is 10 KB (about 2.5k tokens) force-loaded on every debugger turn; and `nano-jobs`' incoming-event bullets (job_status, job_cancel termination states) are creator-side rules that workers rarely need.
