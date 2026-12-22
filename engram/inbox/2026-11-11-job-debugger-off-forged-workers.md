# Nothing gives an agent job-debugger: not the words on its card, not a coordinator's hints

Reported by Frank on 2026-11-11: the Prompt tab showed `job-debugger` as force-loaded on a worker. It was `pip` on dev-host, whose role reads "a throwaway test agent. You exist so Frank can test how a restricted tool policy behaves."

## What was wrong

`inferSkillsRoleHint` (`runtime/src/agents/prompt-config/config.ts`) works out a forged agent's worker kind from the words on its card. One branch answered `debugger` for any of "debugger", "quality assurance", "qa", "test engineer", "testing", "troubleshoot", "incident", "bug", and it sat before the coder branch. Creation (`buildForgedSkillsConfig`) then wrote the debugger kind's default skills into the new agent's `prompt-config.json`.

The debugger kind's core skill is `job-debugger` (`agent-profiles/worker-kinds.ts`): the playbook for inspecting how a Player One job ran. It opens "You are the debugger agent" and is 10.6 kB. So a QA tester, a test engineer, an incident responder or a throwaway test agent carried it on every call, for work that has nothing to do with it. A saved force-loaded list is the agent's own and outranks the defaults, so changing the rule alone would not have removed it from an agent already made.

On dev-host, 45 agents had a prompt config. One force-loaded the skill (`pip`); one carried it as a hint from an August build (`test5`), which is left alone.

## What changed

- **The words never make an agent a debugger.** That branch of `inferSkillsRoleHint` is gone. The debugger kind is the built-in Debugger agent alone, by its id. An agent whose card says "test engineer" now falls to the later branches (coder, for "engineer") or to general. The skill is still found by search and loaded by name: its description says any agent may use it.
- **The agents already given it lose it once, in the boot's fill of `agent_profiles`** (`agent-profiles/fill.ts`), which is the step that records each agent's profile in 1p.db. Frank asked for it there and not as a separate migration ("we just made a migration for agents ... to move to the db - find that and add this there"). When a worker's row is written for the first time, or refreshed from a guessed `debugger` to another kind, the debugger kind's core skills leave that agent's `skills.forceLoaded`. The decision is `wasGuessedDebuggerFromWords(row, guess)`; the write is `removeForceLoadedSkillsFromConfig` in `prompt-config/config.ts`, which takes the names from `WORKER_KINDS.debugger.domainSkills`, so nothing spells the skill a second time.
- **Why it is once and not a boot strip.** The file cannot say whether creation or the operator put the skill there. A strip on every boot would undo an operator who adds it in the Prompt tab. The row is the marker: after it says what the agent is, the fill never looks again. The removal comes before the row is written, so a removal that fails is tried again on the next boot.

## Nothing adds it: Frank's rule

Frank, the same day: "nothing should add that debugger thing, it should be done manually - make a note so that our testing for jobs knows how it exists and adds it when needed (and removes it after)".

- **The coordinator's default hint is gone** (`agent-profiles/table.ts`). It was the last place a default named the skill for an agent other than the Debugger. A hint an operator saved on an agent is left as it is; the name is in neither retirement list, so a hint or a force-load added by hand persists.
- **The one holder left is the Debugger agent**, which is not a core agent: `ensureDebuggerAgent` (`registry/provision.ts`) makes it only when the operator runs `/debug`. Frank accepted that as the manual act ("ok, fine - do it").
- **Job testing brings the skill and takes it away.** `dev-skills/testing-live/SKILL.md` has the section "Testing jobs: `job-debugger` is added by hand, and taken off again": load it in the chat with `skills_load` and the `job-debug` toolset for one investigation, or put it on the agent under test's force-loaded list for a run and remove it in the same round, because a result read with it still on is not a result about the product. The product's `shakedown-jobs` skill says the same from the agent's side.
- `platform-tests/unit/prompt-config-role-hints.test.ts` pins it: "gives job-debugger to no agent but the Debugger the operator asks for".

## What it does not cover

- A worker that an operator deliberately gave the skill before this release loses it once too: indistinguishable from creation's doing. Adding it back sticks.
- Until creation writes a chosen row (the profiles plan's phase 2), an agent made after this that the operator gives the skill by hand before its first restart loses it once, at that restart.
- The other word branches (sysadmin, designer, writer, researcher, coder) are untouched. They are the same English matching the repo's rules warn against, and each hands out a domain skill, but none of them is ten kilobytes of off-topic text. The profiles plan removes the inference in its last phase.
- A row already recorded on dev-host as `worker` / `debugger` for `pip` is what triggers the removal there, since dev-host had run the fill before this change.

## Tests

`agent-profiles/fill.test.ts` (first row, a refreshed debugger row, once only, the built-in Debugger kept, a chosen row left alone, and the pure decision) and `platform-tests/unit/prompt-config-role-hints.test.ts` ("never makes an agent a debugger from the words on its card").

## Curation follow-up

Obvious related nodes: `engram/inbox/2026-11-11-agent-profiles-phase-1-the-table.md` (the fill), `engram/concepts/decisions/agent-capability-matching.md`, an internal note (the debugger role's force list), the agent-profiles plan in an internal plan.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
