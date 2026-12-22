# `project_skills_admin` create dropped `visibility`, and the "memory suppressed" notice is deliberate

Lane `fix-memory-suppressed-notice`, 2026-09-06. Source: an agent reply on dev-host
that read `⚠️ Memory suppressed (platform bug): I would have saved -- "Creating
the skill with hint visibility returned search; a separate set_visibility call
was needed." -- but it is a Player One bug or workaround, so it stays unwritten.`

Two things came out of that one line. One is a real defect, now fixed. The other
looked like a defect and is not.

## SUPERSEDED, same day: there is no platform switch

The operator ruled again on 2026-09-06, after the two commits below had landed:
there is no platform flag for suppressing memory. `no-notes` is a testing
variation that lives in the operator's own AGENTS.md on their own instance, and
it is not a platform feature. Lane `remove-memory-prompts-flag` took the
`metadata.player-one.memoryPrompts` switch, `setMemoryPromptsEnabled`, the spawn-time
inheritance and the "Memory suppressed for this session" notice back out of the
runtime. The save-the-lesson prompts are unconditional again, exactly as they
were before 72918cbde.

The section below is the earlier reading and is kept only as the record of how
the switch came to be there. Do not act on it.

## The notice is intended, and no lane should "fix" it (superseded, see above)

The operator instructs their own instance to print that line so a test run does
not pollute the memory stores with notes about the platform. The suppression and
the visible warning are both wanted on that install. A future lane reading the
warning as a leak, and making the suppression silent or routing the observation
to a diagnostics path, would be undoing a deliberate instruction. Ruled by the
operator on 2026-09-06; the memory guidance, `no-notes`, the `memoryPrompts`
switch and `save_memory` were all left untouched.

## The bug the agent found was real

`project_skills_admin` advertises `visibility` (`force` / `hint` / `search` /
`routed`) at the top level of its parameter schema, for every action. Only the
`set_visibility` branch read it. The `create` and `update` branches called
`createProjectSkill({ ...source, files })` and dropped it on the floor, and
`ProjectSkillWriteInput` had no field to carry it anyway.

Nothing failed, which is what made it expensive. A project skill's mark is not
stored on the bundle: `visibilityFor(library, name, config)` derives it from the
project's `skills-config.json`, where a fresh name appears in neither
`forceLoaded` nor `hinted`. So a create asking for `hint` succeeded, returned
`visibility: "search"`, and the caller had to work out for itself that a second
`set_visibility` call was needed.

The design record (an internal plan, locked contract point 2)
says searchable is the default and searchable skills may additionally be marked
always-loaded or hinted. It does not reserve that marking for a separate call,
so the argument is now honoured where it was advertised.

`ProjectSkillWriteInput` takes an optional `visibility`, and both write paths
apply it inside the one mutation that writes the bundle:

- Omitted leaves `skills-config.json` untouched -- a create lands on the derived
  default (`search` for `skills`, `routed` for `skill-data`) and an update keeps
  the mark the skill already had.
- Validated **before** staging, against the same library rule `set_visibility`
  uses (`routed` belongs to `skill-data` and to nothing else), so a refused mark
  never leaves a half-created bundle behind.
- Rolled back with the bundle when a later step throws, and audited as a
  `visibility` row only when a config write actually happened, so a create
  asking for the mark it was going to get anyway writes no config file and no
  audit row.

`setProjectSkillVisibility` now shares the validator and the config computation
rather than keeping its own copy, so the two surfaces refuse on identical
grounds.

## What this does not cover

The gateway RPC `project.skills.create` (`runtime/src/agents/skills/rpc.ts`)
does not accept `visibility` at all: the UI creates, then calls
`project.skills.visibility`. It advertises nothing it drops, so it was left
alone. If a caller ever wants it in one round trip, the store now supports it.

The tool had no test file of its own before this. It has one now
(`runtime/src/agents/tools/project-skills-admin.test.ts`), driving the real
store through a temp state dir.
