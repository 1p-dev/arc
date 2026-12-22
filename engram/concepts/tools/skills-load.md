---
created: 2026-05-11
updated: 2026-09-13
---
# `skills_load`

`skills_load` can load one skill or multiple skills in one call.

Skill notes attach from the two notes homes keyed by skill name — the agent's workspace folder ("Skill notes from user's folder") then the shared custom-skills folder ("Skill notes from shared folder") — regardless of where the SKILL.md resolved. Jailed agents get only their workspace notes. See `decisions/skill-notes-channel.md`.

`skills_promote` was folded into this tool as `persistent: true`.

## Call Shapes

- `skill: string` loads one skill and preserves the legacy single-skill output format.
- `skills: string[]` loads multiple names in parallel and returns one merged document with each skill block separated by `---`.

Names are deduped after trimming. There is no per-call max-skill cap; callers
can pass every known-needed name in one request. Misses are reported with
per-name suggestions. When all names miss, the result starts with `# No skills
matched: ...`.

## Output Budget

The tool owns a soft output budget below the gateway's generic
`TOOL_RESULT_MAX_CHARS`. Multi-skill loads include whole skills until the budget
is reached, then omit remaining skills with a named warning and a suggestion to
load them separately or use `preview:true`. A skill should not be delivered
half-cut by the tool.

Before calling `skills_load`, agents should check whether the skill body is
already in context from this session, a force-loaded skill, or
`persistent:true`. Re-loading emits the full `SKILL.md` and `NOTES.md` again for
no new information.

## Teaching Rule

The tool description and JSON schema descriptions own call-shape guidance. Do not update every SKILL.md that casually mentions `skills_load` just to teach the array form. Update skill files only when they actually teach the call shape.

The tool description should tell agents not to make sequential `skills_load` calls when they already know the names.

## Search/load consistency (2026-09-13)

`skills_search` can discover a live workspace skill outside its catalogue or
newer than the five-minute sweep. `skills_load` (and sandbox load) therefore
uses a **workspace rescue only on a catalogue miss**: refresh the workspace
`skills/` source, then use the search walk to explain or resolve the result.
The normal prompt-build, force-load and RPC paths retain pure catalogue lookup;
a scan per miss on those hot paths recreated an 858 ms turn-start defect.

The rescue widens the explicit tool, not the catalogue invariant: durable
workspace skills still belong under `<workspace>/skills/`. A body loaded from
elsewhere reports its source and cannot be reconstructed by a later persistent
pin; move it under `skills/` to make that pin durable. Miss output names the
paths actually consulted so a search-only result is diagnosable.

## Voice Exception

Voice call startup pins `channel-voice` in `SessionEntry.loadedSkills` for the duration of the call instead of asking the model to call `skills_load` in-stream. This uses the same persistent-skill storage as `skills_load(persistent:true)`, but is owned by the voice lifecycle so speech rules are present on the first spoken turn.

## History

- 2026-05-11: Multi-skill loading added and tool-description-owned usage teaching recorded.
- 2026-05-11: Persistent skill loading added via `persistent: true`, replacing `skills_promote`.
- 2026-06-16: Recorded the voice lifecycle loaded-skill exception.
- 2026-06-29: Removed the max-3 cap, added budget-aware whole-skill output, and
  recorded the "already loaded, do not reload" rule.
- 2026-07-02: Notes render from both homes (user folder + shared folder) with
  per-source headings, decoupled from SKILL.md resolution.
